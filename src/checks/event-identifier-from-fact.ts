import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	BARE_NAME,
	defaultRange,
	effectiveEntry,
	initializerRange,
	payloadObject,
	publishingFiles,
} from '@/checks/publish-payload.js'
import { closeOf, scan, splitTopLevel } from '@/checks/source.js'

/**
 * `EVT-7` — the value of an event's `identifier` is derived from the fact.
 *
 * Two checks hold `EVT-7` from two sides. `event-identifier` reads the
 * declaration (`*.event.ts`): the contract carries an identifier at all. This
 * one reads the value, where it is built — the `publish(...)` of a use-case,
 * an orchestrator, or a background handler or scheduled job
 * (`*.handler.ts`, `*.scheduler.ts`, a class decorated `@Handler(`) — because
 * a declared identifier filled with `uuidv7()` — or a row id freshly made with
 * `generateId()` — is still useless: the consumer
 * deduplicates on `identifier` + the event name, and a value generated at
 * publish time changes on every retry, so the retry of a fact reads as a
 * second fact.
 *
 * The payload is read where it is written at the call, or in a same-file
 * `const` passed to it (`publish(Event, payload)`); the `identifier` it ends
 * up with may come from a spread (`{ ...base }`, `{ ...{ identifier } }`)
 * of such a literal — the last one written wins, as it does at runtime.
 *
 * The value is accepted when it is `eventIdentifier(...)` (the helper of
 * `@turystack/nestjs-events`, which joins with an escaped separator and
 * refuses a missing part), a property path off persisted data (`event.id`,
 * `input.provider_event_id`), or a same-file `const` built from either. A
 * random or clock source anywhere inside it — the helper's arguments
 * included, and the default value of a parameter feeding it
 * (`(at = new Date())`) — is a finding; so is a literal (every occurrence
 * collapses into one key) and a hand-made join (no escaping, so two facts
 * can meet). The clock sources include `dayjs()`, `moment()` and luxon's
 * `DateTime.now()` with no argument; `dayjs(updated.updated_at)` is a
 * persisted instant and passes.
 *
 * An event that declares how its identifier is built —
 * `defineEvent(name, schema, { identifier: (fact) => [fact.order_id] })` — is
 * judged there, once, for a random or clock source; a publish then leaves it
 * out and there is nothing to read at the call.
 *
 * A notification is held to the same rule: `notificationService.send(topic,
 * { identifier, recipients, payload })` (`@turystack/nestjs-notifications`)
 * keys the inbox row and every delivery by its `identifier`
 * (`<topic>:<user_id>:<identifier>`, `<channel>:<topic>:<recipient>:<identifier>`
 * — derived, never generated), and the worker records and delivers once per
 * key. So the input's `identifier` is judged like an event's, and a finding
 * there says it is the notification's: a random or clock value notifies a
 * retry twice, a literal notifies the scenario once ever.
 *
 * Comments and string contents are blanked before reading, so a word in
 * either is never a finding.
 */

/** The name a `.send(` is called on (`notificationService` in `this.notificationService.send(`). */
const RECEIVER = /[A-Za-z_$][\w$]*\s*$/

/** A notification sender's name: `notificationService`, `notifications`. */
const NOTIFICATION_SENDER = /^notification(?:s|Service)$/i

/**
 * `notificationService.send(topic, input)`: a notification sender's name and
 * two arguments. Its `identifier` is read from the input only — a key of that
 * name inside the payload is the topic's data.
 */
function isNotificationSend(
	code: string,
	callIndex: number,
	argumentCount: number,
): boolean {
	const receiver = RECEIVER.exec(
		code.slice(Math.max(0, callIndex - 120), callIndex),
	)

	return (
		argumentCount === 2 &&
		receiver !== null &&
		NOTIFICATION_SENDER.test(receiver[0].trim())
	)
}

const NOTIFICATION_CONTEXT =
	'notification identifier: the worker records and delivers once per identifier (inbox, e-mail, WhatsApp, push), so it must come from the fact and be unique for the sending scenario — '

const FORBIDDEN: Array<{
	pattern: RegExp
	why: string
}> = [
	{
		pattern:
			/\b(?:uuidv[1-8]|uuid|v[1-8]|randomUUID|nanoid|ulid|createId|cuid|generateId)\s*\(/,
		why: 'a random id is a new value on every retry, so the consumer cannot tell a redelivered fact from a second one',
	},
	{
		pattern: /\brandomUUID\b/,
		why: 'a random id is a new value on every retry, so the consumer cannot tell a redelivered fact from a second one',
	},
	{
		pattern: /\bcrypto\s*\./,
		why: 'a value from crypto is random: a retry gets a new one and the consumer cannot deduplicate',
	},
	{
		pattern: /\bMath\s*\.\s*random\b/,
		why: 'a random value changes on a retry and the consumer cannot deduplicate',
	},
	{
		pattern: /\bDate\s*\.\s*now\b/,
		why: 'the clock at publish time is not the fact: a retry reads another instant',
	},
	{
		pattern: /\bnew\s+Date\s*\(/,
		why: 'the clock at publish time is not the fact: a retry reads another instant — pass the persisted timestamp',
	},
	{
		pattern: /\bperformance\s*\.\s*now\b/,
		why: 'the clock at publish time is not the fact: a retry reads another instant',
	},
	{
		pattern: /\b[\w$]*[Cc]lock[\w$]*\s*\.\s*(?:now|timestamp)\s*\(/,
		why: 'a clock read at publish time is not the fact: a retry reads another instant — pass the timestamp the write persisted',
	},
	{
		pattern: /\b(?:dayjs|moment)\s*(?:\.\s*utc\s*)?\(\s*\)/,
		why: 'a date library called with no argument reads the clock at publish time: a retry reads another instant — pass the timestamp the write persisted',
	},
	{
		pattern: /\bDateTime\s*\.\s*(?:now|local|utc)\s*\(\s*\)/,
		why: 'DateTime with no argument reads the clock at publish time: a retry reads another instant — pass the timestamp the write persisted',
	},
	{
		pattern: /\bTemporal\s*\.\s*Now\b/,
		why: 'the clock at publish time is not the fact: a retry reads another instant — pass the timestamp the write persisted',
	},
]

const PROPERTY_PATH =
	/^(?:this\s*\.\s*)?[A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*|\[\s*\d+\s*\])*!?$/

const HELPER_CALL = /^eventIdentifier\s*\(/

/**
 * What a bare name holds, in code: the initializer of a same-file
 * `const`/`let`, else the default value of a parameter or a destructured
 * binding of that name. `undefined` is a value the operation received.
 */
function heldBy(code: string, name: string): string | undefined {
	const range = initializerRange(code, name) ?? defaultRange(code, name)

	return range ? code.slice(range[0], range[1]) : undefined
}

type Judgement =
	| {
			ok: true
	  }
	| {
			ok: false
			message: string
	  }

/** The two values of a `condition ? a : b`: which fact it is, each judged on its own. */
function branchesOf(text: string):
	| [
			string,
			string,
	  ]
	| undefined {
	const match = /^[^?:{}()]+\?\s*([\w$.]+)\s*:\s*([\w$.]+)$/.exec(text)

	return match
		? [
				match[1],
				match[2],
			]
		: undefined
}

function judge(expression: string, code: string, seen: Set<string>): Judgement {
	const text = expression.trim().replace(/\s+as\s+[\w$.<>[\]|\s]+$/, '')

	for (const { pattern, why } of FORBIDDEN) {
		const match = pattern.exec(text)

		if (match) {
			return {
				message: `identifier uses \`${match[0].replace(/\s+/g, '')}\` — ${why}; build it with eventIdentifier(...) from persisted fields`,
				ok: false,
			}
		}
	}

	if (HELPER_CALL.test(text)) {
		const open = text.indexOf('(')
		const close = closeOf(text, open)
		const wholeCall = close === text.length - 1

		if (wholeCall) {
			for (const [start, end] of splitTopLevel(text, open + 1, close)) {
				const argument = text.slice(start, end).trim()

				if (!BARE_NAME.test(argument) || seen.has(argument)) {
					continue
				}

				const initializer = heldBy(code, argument)

				if (initializer === undefined) {
					continue
				}

				const inner = judge(
					initializer,
					code,
					new Set([
						...seen,
						argument,
					]),
				)

				if (!inner.ok) {
					return inner
				}
			}

			return {
				ok: true,
			}
		}
	}

	if (BARE_NAME.test(text)) {
		if (seen.has(text)) {
			return {
				ok: true,
			}
		}

		const initializer = heldBy(code, text)

		if (initializer === undefined) {
			// A parameter or a destructured value: data the operation received.
			return {
				ok: true,
			}
		}

		return judge(
			initializer,
			code,
			new Set([
				...seen,
				text,
			]),
		)
	}

	if (PROPERTY_PATH.test(text)) {
		return {
			ok: true,
		}
	}

	const choice = branchesOf(text)

	if (choice) {
		const refused = choice
			.map((branch) => judge(branch, code, seen))
			.find((judged) => !judged.ok)

		return (
			refused ?? {
				ok: true,
			}
		)
	}

	const literal =
		/^['"`]/.test(text) && closeQuote(text) && !text.includes('${')

	if (literal) {
		return {
			message:
				'identifier is a literal — every occurrence of the event collapses into one key and the consumer drops all but the first; build it with eventIdentifier(...) from persisted fields',
			ok: false,
		}
	}

	return {
		message:
			'identifier is built by hand — a join without escaping lets two facts meet on one key; build it with eventIdentifier(...) from persisted fields',
		ok: false,
	}
}

/** The whole expression is one quoted literal (contents already blanked). */
function closeQuote(text: string): boolean {
	const quote = text[0]
	const end = text.indexOf(quote, 1)

	return end === text.length - 1
}

/** The `identifier` of each `defineEvent(name, schema, { identifier })`. */
function declaredIdentifiers(
	source: string,
	code: string,
): [
	number,
	number,
][] {
	return [
		...code.matchAll(/\bdefineEvent\s*(?:<[^(]*>)?\s*\(/g),
	].flatMap((call) => {
		const open = (call.index ?? 0) + call[0].length - 1
		const options = splitTopLevel(code, open + 1, closeOf(code, open))[2]
		const payload = options && payloadObject(code, options)
		const entry = payload && effectiveEntry(source, code, payload, 'identifier')

		return entry
			? [
					[
						entry.value[0],
						entry.value[1],
					] as [
						number,
						number,
					],
				]
			: []
	})
}

export const eventIdentifierFromFact: Check = {
	id: 'event-identifier-from-fact',
	rules: [
		'EVT-7',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = await publishingFiles(context)
		let judged = 0

		for (const file of context.files.filter((name) =>
			name.endsWith('.event.ts'),
		)) {
			const source = await context.read(file)
			const { code } = scan(source)

			for (const [start, end] of declaredIdentifiers(source, code)) {
				judged += 1

				const text = code.slice(start, end)
				const taken = FORBIDDEN.find(({ pattern }) => pattern.test(text))

				if (taken) {
					violations.push({
						file,
						line: lineOf(source, start),
						message: `the event's identifier uses \`${taken.pattern.exec(text)?.[0].replace(/\s+/g, '')}\` — ${taken.why}; name fields of the fact`,
						rule: 'EVT-7',
					})
				}
			}
		}

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)

			for (const call of code.matchAll(/\.\s*(publish|send)\s*\(/g)) {
				const open = (call.index ?? 0) + call[0].length - 1
				const close = closeOf(code, open)

				if (close === -1) {
					continue
				}

				const ranges = splitTopLevel(code, open + 1, close)
				const notification =
					call[1] === 'send' &&
					isNotificationSend(code, call.index ?? 0, ranges.length)

				// A `.send(` of anything but the notification sender is no
				// publication (an SDK client's, an HTTP one's).
				if (call[1] === 'send' && !notification) {
					continue
				}

				const judgedRanges = notification ? ranges.slice(1) : ranges

				for (const range of judgedRanges) {
					const payload = payloadObject(code, range)

					if (payload === undefined) {
						continue
					}

					const entry = effectiveEntry(source, code, payload, 'identifier')

					if (!entry) {
						continue
					}

					judged += 1

					const verdict = judge(
						code.slice(entry.value[0], entry.value[1]),
						code,
						new Set(),
					)

					if (verdict.ok) {
						continue
					}

					violations.push({
						file,
						line: lineOf(source, entry.offset),
						message: notification
							? `${NOTIFICATION_CONTEXT}${verdict.message}`
							: verdict.message,
						rule: 'EVT-7',
					})
				}
			}
		}

		return conclude(
			'event-identifier-from-fact',
			violations,
			judged,
			'event identifier(s)',
		)
	},
}
