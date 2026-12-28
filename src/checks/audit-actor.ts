import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { initializerRange, publishingFiles } from '@/checks/publish-payload.js'
import { closeOf, scan, splitTopLevel } from '@/checks/source.js'

/**
 * `ADT-6` — who acted comes from the authenticated context, never from what
 * a producer writes (`@turystack/nestjs-audit`).
 *
 * The guarantee is structural: `@turystack/nestjs-events` puts the actor
 * block (`actor_kind`, `actor_user_id`, `session_id`, `client`,
 * `ip_address`, `user_agent`) in the envelope of **every** publish, read off
 * the context `@turystack/nestjs-context` keeps, and the audit worker writes
 * the envelope's block — never the payload's. So this gate checks what
 * would break or bypass that guarantee, in a project that declares an audit
 * catalogue (`defineAuditAction(`):
 *
 * - **The publisher can read the context**: some `package.json` of the
 *   project (outside `node_modules`) has `@turystack/nestjs-context` in its
 *   `dependencies` — a dev dependency is no runtime. Without it every event
 *   carries no block and the whole trail reads as `system`.
 * - **No audited fact carries an actor**: the `defineEvent` of every fact an
 *   action names in `from` declares none of `actor_kind`, `actor_user_id`,
 *   `ip_address`, `user_agent` — read in the call, in the same-file `const`
 *   schema it names, and in the same-file schemas that one `.extend`s,
 *   `.merge`s or spreads (`...base.shape`).
 * - **No producer builds the block**: in a use-case, orchestrator, handler
 *   or scheduler (the files `gate:event-identifier-from-fact` reads), a
 *   `publish(<audited fact>, payload)` — the payload inline or in a same-file
 *   `const` — writes none of those keys (`key:`, `'key':`, or the shorthand
 *   `{ key }`) and calls neither `auditActor(` nor `actorOfContext(`; and no
 *   producer calls `encodePayload(` or `wrapEnvelope(` — the envelope is the
 *   publisher's to write. `auditActor()` elsewhere (a controller, a log) is
 *   fine: it reads, it never writes a fact.
 *
 * Only audited facts are judged: an event no action names may carry an
 * address (a "new sign-in" alert mails it), and `session_id`/`client` are
 * never judged — a fact may be about a session (`session_revoked`). What the
 * gate cannot see — a fact declared in another package, a schema imported
 * from another file — is counted in the summary, never passed in silence.
 * Comments are blanked before reading; the libraries that implement the
 * guarantee are exempt.
 */

const LIBRARIES = new Set([
	'@turystack/nestjs-audit',
	'@turystack/nestjs-events',
])

const SOURCE_FILE = /\.(?:[cm]?ts|tsx)$/
const NOT_SOURCE =
	/\.(?:test|spec|e2e\.test|fixture)\.[cm]?tsx?$|\.d\.[cm]?ts$|(?:^|\/)(?:node_modules|dist|build|coverage)\//

const ACTOR_KEYS = 'actor_kind|actor_user_id|ip_address|user_agent'

/** `key:`, `'key':`, `"key":` or the shorthand `{ key }` / `, key,` — in the source, strings kept. */
const ACTOR_KEY = new RegExp(
	`(?:^|[{,\\s(])(?:['"]?(${ACTOR_KEYS})['"]?\\s*\\??\\s*:|(${ACTOR_KEYS})\\s*(?=[,}]))`,
	'g',
)

const ENVELOPE_BUILDER = /\b(encodePayload|wrapEnvelope)\s*\(/g

const ACTOR_READER = /\b(actorOfContext|auditActor)\s*\(/g

const DEFINE_AUDIT_ACTION = /\bdefineAuditAction\s*\(/g

/** A same-file schema another one builds on. */
const SCHEMA_REFERENCE =
	/\b([A-Za-z_$][\w$]*)\s*\.\s*(?:extend|merge|shape|pick|omit|partial|required|and)\b/g

function isSource(file: string): boolean {
	return SOURCE_FILE.test(file) && !NOT_SOURCE.test(file)
}

/** The source with comments blanked and strings kept: quoted keys stay readable. */
function withoutComments(source: string): string {
	const { code, literals } = scan(source)
	const out = code.split('')

	for (const literal of literals) {
		for (let at = literal.start; at < literal.end; at += 1) {
			out[at] = source[at]
		}
	}

	return out.join('')
}

async function packageName(
	context: CheckContext,
	file: string,
): Promise<string | undefined> {
	try {
		return (
			JSON.parse(await context.read(file)) as {
				name?: string
			}
		).name
	} catch {
		return undefined
	}
}

/** Whether some manifest of the project needs `@turystack/nestjs-context` at runtime. */
async function dependsOnContext(context: CheckContext): Promise<boolean> {
	for (const file of context.files) {
		const isManifest =
			/(?:^|\/)package\.json$/.test(file) &&
			!/(?:^|\/)node_modules\//.test(file)

		if (!isManifest) {
			continue
		}

		try {
			const manifest = JSON.parse(await context.read(file)) as {
				dependencies?: Record<string, string>
			}

			if (
				manifest.dependencies &&
				Object.hasOwn(manifest.dependencies, '@turystack/nestjs-context')
			) {
				return true
			}
		} catch {
			// an unreadable manifest declares nothing
		}
	}

	return false
}

/** The names an action's `from:` lists — one contract or an array of them. */
function factNames(code: string, open: number, close: number): string[] {
	const body = code.slice(open + 1, close)
	const match = /\bfrom\s*:\s*(\[[^\]]*\]|[A-Za-z_$][\w$.]*)/.exec(body)

	if (!match) {
		return []
	}

	return [
		...match[1].matchAll(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g),
	].map((name) => name[0].split('.').at(-1) as string)
}

type Declaration = {
	file: string
	source: string
	/** Comments blanked, strings kept. */
	text: string
	/** Comments and strings blanked: where calls and brackets are found. */
	code: string
	open: number
	close: number
}

/** `const <Name> = defineEvent(…)` anywhere in the project's source. */
async function eventDeclarations(
	context: CheckContext,
	files: string[],
): Promise<Map<string, Declaration>> {
	const declarations = new Map<string, Declaration>()

	for (const file of files) {
		const source = await context.read(file)

		if (!source.includes('defineEvent')) {
			continue
		}

		const { code } = scan(source)
		const text = withoutComments(source)

		for (const match of code.matchAll(
			/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*defineEvent\s*\(/g,
		)) {
			const open = match.index + match[0].length - 1
			const close = closeOf(code, open)

			if (close !== -1) {
				declarations.set(match[1], {
					close,
					code,
					file,
					open,
					source,
					text,
				})
			}
		}
	}

	return declarations
}

/**
 * Every range of the file a `defineEvent`'s schema is written in: the
 * argument, the same-file `const` it names, and — transitively — the
 * same-file schemas those build on. `unresolved` counts a name the file
 * does not declare (an import).
 */
function schemaRanges(declaration: Declaration): {
	ranges: [
		number,
		number,
	][]
	unresolved: number
} {
	const { code, open, close } = declaration
	const [, schema] = splitTopLevel(code, open + 1, close)
	const ranges: [
		number,
		number,
	][] = []
	const seen = new Set<string>()
	let unresolved = 0

	const visit = (start: number, end: number) => {
		ranges.push([
			start,
			end,
		])

		const slice = code.slice(start, end)
		const names = [
			...slice.matchAll(SCHEMA_REFERENCE),
			...slice.matchAll(/^\s*([A-Za-z_$][\w$]*)\s*$/g),
		].map((match) => match[1])

		for (const name of names) {
			if (seen.has(name) || name === 'z') {
				continue
			}

			seen.add(name)

			const range = initializerRange(code, name)

			if (range) {
				visit(range[0], range[1])
			} else {
				unresolved += 1
			}
		}
	}

	if (schema) {
		visit(schema[0], schema[1])
	} else {
		ranges.push([
			open,
			close,
		])
	}

	return {
		ranges,
		unresolved,
	}
}

function actorKeysIn(
	text: string,
	start: number,
	end: number,
): {
	key: string
	offset: number
}[] {
	const found: {
		key: string
		offset: number
	}[] = []

	for (const match of text.slice(start, end).matchAll(ACTOR_KEY)) {
		const key = match[1] ?? match[2]

		found.push({
			key,
			offset: start + match.index + match[0].indexOf(key),
		})
	}

	return found
}

export const auditActorFromEnvelope: Check = {
	id: 'audit-actor-from-envelope',
	rules: [
		'ADT-6',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []

		if (context.files.includes('package.json')) {
			const name = await packageName(context, 'package.json')

			if (name && LIBRARIES.has(name)) {
				return conclude(
					'audit-actor-from-envelope',
					[],
					0,
					'audit action(s)',
					' — this is the library that carries the block',
				)
			}
		}

		const sources = context.files.filter(isSource)
		const actions: {
			file: string
			line: number
			facts: string[]
		}[] = []

		for (const file of sources) {
			const source = await context.read(file)

			if (!source.includes('defineAuditAction')) {
				continue
			}

			const { code } = scan(source)

			for (const match of code.matchAll(DEFINE_AUDIT_ACTION)) {
				const open = match.index + match[0].length - 1
				const close = closeOf(code, open)

				if (close === -1) {
					continue
				}

				actions.push({
					facts: factNames(code, open, close),
					file,
					line: lineOf(source, match.index),
				})
			}
		}

		if (actions.length === 0) {
			return conclude('audit-actor-from-envelope', [], 0, 'audit action(s)')
		}

		const hasContext = await dependsOnContext(context)

		if (!hasContext) {
			violations.push({
				file: actions[0].file,
				line: actions[0].line,
				message:
					'the project declares audit actions but no package has @turystack/nestjs-context in its dependencies — the publisher reads who acted from it at runtime; without it every event carries no actor block and the whole trail reads as system',
				rule: 'ADT-6',
			})
		}

		const declarations = await eventDeclarations(context, sources)
		const audited = new Set<string>()
		const unseen = new Set<string>()
		let unresolvedSchemas = 0

		for (const action of actions) {
			for (const fact of action.facts) {
				if (audited.has(fact)) {
					continue
				}

				audited.add(fact)

				const declaration = declarations.get(fact)

				if (!declaration) {
					unseen.add(fact)
					continue
				}

				const { ranges, unresolved } = schemaRanges(declaration)
				unresolvedSchemas += unresolved
				const reported = new Set<number>()

				for (const [start, end] of ranges) {
					for (const { key, offset } of actorKeysIn(
						declaration.text,
						start,
						end,
					)) {
						if (reported.has(offset)) {
							continue
						}

						reported.add(offset)
						violations.push({
							file: declaration.file,
							line: lineOf(declaration.source, offset),
							message: `${fact} is an audited fact and declares ${key} — who acted rides in the envelope's actor block, read off the authenticated context; a payload that carries it could name anyone`,
							rule: 'ADT-6',
						})
					}
				}
			}
		}

		for (const file of await publishingFiles(context)) {
			const source = await context.read(file)
			const { code } = scan(source)
			const text = withoutComments(source)

			for (const call of code.matchAll(ENVELOPE_BUILDER)) {
				violations.push({
					file,
					line: lineOf(source, call.index),
					message: `${call[1]}( in a producer writes the envelope by hand — the publisher of @turystack/nestjs-events writes it, actor block included; publish the fact and nothing else`,
					rule: 'ADT-6',
				})
			}

			for (const call of code.matchAll(/\.\s*publish\s*\(/g)) {
				const open = call.index + call[0].length - 1
				const close = closeOf(code, open)

				if (close === -1) {
					continue
				}

				const [event, payload] = splitTopLevel(code, open + 1, close)
				const eventName = event
					? code.slice(event[0], event[1]).trim().split('.').at(-1)
					: undefined

				if (!payload || !eventName || !audited.has(eventName)) {
					continue
				}

				const argument = code.slice(payload[0], payload[1]).trim()
				const held = /^[A-Za-z_$][\w$]*$/.test(argument)
					? initializerRange(code, argument)
					: undefined
				const [start, end] = held ?? payload

				for (const { key, offset } of actorKeysIn(text, start, end)) {
					violations.push({
						file,
						line: lineOf(source, offset),
						message: `the payload of ${eventName}, an audited fact, writes ${key} — who acted rides in the envelope's actor block, read off the authenticated context, never in the fact`,
						rule: 'ADT-6',
					})
				}

				for (const reader of code.slice(start, end).matchAll(ACTOR_READER)) {
					violations.push({
						file,
						line: lineOf(source, start + reader.index),
						message: `${reader[1]}( in the payload of ${eventName}, an audited fact, builds the actor block by hand — the publisher writes it into the envelope`,
						rule: 'ADT-6',
					})
				}
			}
		}

		const asides = [
			unseen.size > 0
				? `${unseen.size} fact(s) declared outside this project's source not read (${[
						...unseen,
					]
						.sort()
						.join(', ')})`
				: '',
			unresolvedSchemas > 0
				? `${unresolvedSchemas} schema(s) imported from another file not read`
				: '',
		].filter(Boolean)

		return conclude(
			'audit-actor-from-envelope',
			violations,
			actions.length,
			'audit action(s)',
			asides.length > 0 ? ` — ${asides.join('; ')}` : '',
		)
	},
}
