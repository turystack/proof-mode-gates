import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { handlerClasses } from '@/checks/receivers.js'
import { scan } from '@/checks/source.js'

/**
 * Events and the handlers that consume them.
 *
 * The laws here are all about the same thing from two sides: a message that
 * arrives twice, or out of order, or from a version of the producer nobody
 * remembers deploying, must still be reducible to a decision. Everything below
 * is a declaration that makes that possible.
 */

/**
 * `event.name` dotted by domain, lowercase: `iam.role_created`,
 * `order.cancellation-requested`.
 */
const EVENT_NAME_SHAPE = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/

export function eventNameIsWellFormed(name: string): boolean {
	return EVENT_NAME_SHAPE.test(name)
}

/** A read of the payload: `.data`, `['data']`, or `{ data }` destructured. */
const READS_DATA =
	/\.\s*data\b|\[\s*['"`]data['"`]\s*\]|\{[^{}]*\bdata\b[^{}]*\}\s*[:)=]/

/** The event handed whole to an operation: `<x>.execute(<param>)`, or as the input's only field, `<x>.execute({ <param> })`. */
const HANDS_ON =
	/\.\s*execute\s*\(\s*(?:[A-Za-z_$][\w$]*|\{\s*[A-Za-z_$][\w$]*\s*,?\s*\})\s*[,)]/

/**
 * An `allEvents` handler parses nothing itself only when it hands the event,
 * whole, to the operation that parses it by the producer's contract, and
 * never reads the payload on its own.
 */
function handsTheWholeEvent(body: string): boolean {
	return !READS_DATA.test(body) && HANDS_ON.test(body)
}

export const eventNameShape: Check = {
	id: 'event-name-shape',
	rules: [
		'EVT-1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => /\.event\.ts$/.test(file))
		let names = 0

		for (const file of files) {
			const source = await context.read(file)

			for (const match of source.matchAll(
				/(?:name:\s*|defineEvent\(\s*)'([^']+)'/g,
			)) {
				names += 1

				const wellFormed = eventNameIsWellFormed(match[1])

				if (wellFormed) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, match.index ?? 0),
					message: `'${match[1]}' is not <domain>.<past-tense-fact>, lowercase — the name is what a subscriber filters on, so its shape is part of the contract`,
					rule: 'EVT-1',
				})
			}
		}

		return conclude('event-name-shape', violations, names, 'event name(s)')
	},
}

/**
 * `EVT-7` — an event carries an identifier a consumer can deduplicate on.
 *
 * Delivery is at-least-once in every broker worth using. Without an id the
 * consumer cannot tell a redelivery from a second real occurrence, and the
 * difference is a double charge.
 */
export const eventIdentifier: Check = {
	id: 'event-identifier',
	rules: [
		'EVT-7',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => /\.event\.ts$/.test(file))

		for (const file of files) {
			const source = await context.read(file)

			const carriesIdempotencyKey =
				/\b(?:eventId|messageId|idempotencyKey|identifier)\b/.test(source)

			if (carriesIdempotencyKey) {
				continue
			}

			violations.push({
				file,
				message:
					'no identifier (or eventId/messageId) — delivery is at-least-once, so without an id a redelivery is indistinguishable from a second occurrence',
				rule: 'EVT-7',
			})
		}

		return conclude('event-identifier', violations, files.length, 'event(s)')
	},
}

/**
 * `BGH-2` — a background handler validates its input like any other entry point.
 *
 * A queue is not a trusted caller. The message was serialized by a producer
 * that may be a version behind, and the handler is where that stops being
 * someone else's problem.
 *
 * The validation is the declaration: a `@Handler` whose options name
 * `schema`, `event` or `events` hands `execute` the record already parsed by
 * that schema (`@turystack/nestjs-events`), so the class owes no parse of its
 * own — parsing again would run a transform twice. A `dynamodb-stream`
 * handler is exempt too: it receives `TableChange<T>`, already checked by the
 * lib against the table's declared attributes. Only a handler that declares
 * none of them parses in its own code.
 *
 * An `{ allEvents: true }` handler that hands each delivered event whole to
 * the operation it calls, never reading the payload itself, is exempt as
 * well: the lib delivers every event of the bus with `data` unparsed because
 * no one schema fits them, so the parse belongs where the name is resolved to
 * its producer's contract — the operation, as `AuditTrailHandler` does in
 * its library. A handler of that kind that reads `.data` in its own body
 * owes the parse there.
 *
 * Each exemption is per class, read from that `@Handler` decorator's own
 * literal — never a regex over the file, so a comment naming the stream or a
 * schema exempts nothing, and a file holding an exempt handler and an
 * undeclared one still owes the undeclared class its parse. The parse is
 * looked for in code (comments and strings blanked), outside the exempt
 * classes.
 */
/**
 * The handlers the libraries ship, each parsing its own payload:
 * `NotificationHandler` of `@turystack/nestjs-notifications`, and
 * `AuditTrailHandler` of `@turystack/nestjs-audit` (each fact by its event's
 * schema, each row by its action's).
 */
const LIBRARY_HANDLER =
	/\bextends\s+(?:NotificationHandler|AuditTrailHandler)\b/

export const handlerSchema: Check = {
	id: 'handler-schema',
	rules: [
		'BGH-2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) =>
			/\.handler\.[cm]?ts$/.test(file),
		)

		for (const file of files) {
			const source = await context.read(file)
			const scanned = scan(source)
			const handlers = handlerClasses(source, scanned)
			// A handler that declares its schema (`schema`, `event`, `events`)
			// receives the record the lib already parsed; a stream handler, a
			// change the lib already checked against the table; one whose body
			// is a library handler — `@turystack/nestjs-notifications`
			// (`extends NotificationHandler`) or `@turystack/nestjs-audit`
			// (`extends AuditTrailHandler`) — parses in the library, on the
			// event's schema.
			const exempt = handlers.filter(
				(handler) =>
					handler.validated ||
					(handler.allEvents &&
						handsTheWholeEvent(
							scanned.code.slice(handler.open, handler.close + 1),
						)) ||
					handler.kind === 'dynamodb-stream' ||
					LIBRARY_HANDLER.test(
						scanned.code.slice(handler.offset, handler.close + 1),
					),
			)

			if (handlers.length > 0 && exempt.length === handlers.length) {
				continue
			}

			// The code that has to parse: everything but the exempt classes.
			let judged = scanned.code

			for (const handler of exempt) {
				judged =
					judged.slice(0, handler.offset) +
					' '.repeat(handler.close + 1 - handler.offset) +
					judged.slice(handler.close + 1)
			}

			const parsesPayload =
				/\.\s*(?:parse|safeParse|parseAsync|safeParseAsync)\s*\(/.test(judged)

			if (parsesPayload) {
				continue
			}

			const first = handlers.find((handler) => !exempt.includes(handler))

			violations.push({
				file,
				...(first
					? {
							line: lineOf(source, first.offset),
						}
					: {}),
				message: `${
					first ? `${first.name || 'the handler'} ` : ''
				}never parses its message — a queue is not a trusted caller; the producer may be a version behind. Declare { schema } / { event } / { events } on its @Handler (the lib parses each record) or parse it`,
				rule: 'BGH-2',
			})
		}

		return conclude('handler-schema', violations, files.length, 'handler(s)')
	},
}

/**
 * `IDP-4` — the idempotency key is derived from what the operation *does*.
 *
 * A key taken from the request id changes on every retry, which makes it a
 * unique id with an idempotent name. The fingerprint has to come from the
 * operation's own inputs, or the second attempt is a second write.
 */
export const idempotencyFingerprint: Check = {
	id: 'idempotency-fingerprint',
	rules: [
		'IDP-4',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) =>
			/\.(?:use-case|handler|adapter)\.ts$/.test(file),
		)
		let keys = 0

		for (const file of files) {
			const source = await context.read(file)

			for (const match of source.matchAll(
				/idempotencyKey\s*[:=]\s*([^,\n)]+)/g,
			)) {
				keys += 1

				const derivesKeyFromRandomness =
					/\b(?:randomUUID|uuid(?:v[1-8])?|nanoid|generateId|requestId|Date\.now)\b/.test(
						match[1],
					)

				if (!derivesKeyFromRandomness) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, match.index ?? 0),
					message:
						'the key is generated per attempt — a fresh value on every retry is a unique id wearing an idempotent name; derive it from the operation inputs',
					rule: 'IDP-4',
				})
			}
		}

		return conclude(
			'idempotency-fingerprint',
			violations,
			keys,
			'idempotency key(s)',
		)
	},
}

export const BACKEND_EVENT_CHECKS: Check[] = [
	eventIdentifier,
	eventNameShape,
	handlerSchema,
	idempotencyFingerprint,
]
