import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	BARE_NAME,
	effectiveEntry,
	initializerRange,
	objectAt,
	payloadObject,
	publishingFiles,
} from '@/checks/publish-payload.js'
import { closeOf, objectEntries, scan, splitTopLevel } from '@/checks/source.js'

/**
 * `EVT-13` — an update event announces the entity's own tracked change.
 *
 * An entity loaded by a repository keeps a snapshot (`TrackedEntity` of
 * `@turystack/entity`): `isDirty()` says whether anything changed,
 * `changes()` says what, as `{ field: { before, after } }`, only for real
 * changes. The update writes only the dirty fields, and the event carries
 * exactly what the entity tracked:
 *
 *     role.rename(input.name)
 *     const dirty = role.isDirty()
 *     if (!dirty) { return role }
 *     const changes = role.changes()
 *     const saved = await this.roleRepository.update(role)
 *     this.publisherService.publish(RoleUpdated, { ...data, changes, identifier })
 *
 * Read in the publishing files `gate:event-identifier-from-fact` reads
 * (use-cases, orchestrators, `*.handler.ts`, `*.scheduler.ts`, a class
 * decorated `@Handler(`; tests left out), for every `publish(Event, payload)`
 * whose payload carries a `changes` entry and whose event announces an
 * update:
 * - its contract declares `changes` — the schema given to
 *   `defineEvent('<domain>.<fact>', schema)` (any `*.event.ts`, or the file
 *   itself) holds a `changes:` key, inline or in the same-file or
 *   `*.schema.ts` `const` it is built from (`x.extend({ changes })`,
 *   followed through the chain of `const`s), so `MembershipRoleChanged` is
 *   read as surely as `RoleUpdated`;
 * - or, when the contract is not readable, its name says so: the event name
 *   ends in `_updated`/`_changed`, or the constant in `Updated`/`Changed`.
 *   An `*_updated` event is read whatever its contract says.
 * An event whose payload has no `changes` (a `cart_updated` carrying the new
 * state) is not this law's business and is not inspected.
 *
 * Two findings, both `EVT-13`:
 * - `changes` does not come from an entity's `changes()`: it must be
 *   `<x>.changes()`, a same-file `const` assigned from it, or an object
 *   literal holding a spread of it (`{ ...role.changes(), ...extra }` — an
 *   aggregate whose change also lives in another table merges its own
 *   entries). A hand-built object or a helper (`changesOf(before, after)`)
 *   recomputes by hand what the entity already tracks, and drifts from it —
 *   a field the write never touched.
 * - the publish is not guarded by that entity's `isDirty()` in its own
 *   function. The result of `x.isDirty()` — the call, or a `const` holding
 *   it (`const dirty = x.isDirty()`) — must be either:
 *   - negated, the whole condition or a top-level `||` or `&&` operand of
 *     an `if` before the publish that returns or throws:
 *     `if (!dirty) { return }`, `if (!dirty || other) { return }` (past it
 *     the entity is dirty), `if (!dirty && !permissionsChanged) { return }`
 *     (an aggregate whose change also lives in another table), and their
 *     `!(dirty && other)` / `!(dirty || permissionsChanged)` forms;
 *   - or positive, the whole condition or a top-level `&&` operand of an
 *     `if` whose block holds the publish: `if (dirty && moved) { … }`. A
 *     mere `||` operand (`if (dirty || other)`) may publish a clean entity
 *     and is not counted; nor is a non-negated early return
 *     (`if (dirty) { return }`) or an `if` that neither returns nor throws.
 *   Without it an update that changed nothing still writes and announces.
 *
 * Limits: the guard is looked for by position in the enclosing function, not
 * by control flow; a `changes` passed in as a parameter is not traced to its
 * caller and is a finding (the publish cannot be shown to carry the entity's
 * change); a payload from another file or a spread of a call is not read.
 */

const UPDATE_NAME = /[_-](?:updated|changed)$/

const UPDATED_NAME = /[_-]updated$/

const UPDATE_CONSTANT = /(?:Updated|Changed)$/

const UPDATED_CONSTANT = /Updated$/

const DEFINE_EVENT =
	/\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*defineEvent\s*(?:<[^(]*>)?\s*\(\s*(['"])([^'"]+)\2/g

const CONST_DECLARATION = /\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/g

const RECEIVER_CHANGES =
	/^((?:this\s*\.\s*)?[A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)*)\s*\??\.\s*changes\s*\(\s*\)$/

type Declaration = {
	name: string
	/** The schema argument, in code. */
	schema: string
}

/** Event constant → its name and schema, from every `defineEvent(...)`. */
function eventDeclarations(sources: string[]): Map<string, Declaration> {
	const declarations = new Map<string, Declaration>()

	for (const source of sources) {
		const { code } = scan(source)

		for (const match of source.matchAll(DEFINE_EVENT)) {
			const open = code.indexOf('(', code.indexOf('defineEvent', match.index))
			const close = closeOf(code, open)
			const schema =
				close === -1 ? undefined : splitTopLevel(code, open + 1, close)[1]

			declarations.set(match[1], {
				name: match[3],
				schema: schema ? code.slice(schema[0], schema[1]) : '',
			})
		}
	}

	return declarations
}

/** `const` name → initializer, in code, from every source given. */
function constants(sources: string[]): Map<string, string> {
	const held = new Map<string, string>()

	for (const source of sources) {
		const { code } = scan(source)

		for (const match of code.matchAll(CONST_DECLARATION)) {
			const range = initializerRange(code, match[1])

			if (range && !held.has(match[1])) {
				held.set(match[1], code.slice(range[0], range[1]))
			}
		}
	}

	return held
}

/**
 * Whether a schema declares `changes`: `true`/`false` when it can be read to
 * its root (a `z.` literal, or a `const` chain ending in one), `undefined`
 * when the chain leaves the files read.
 */
function declaresChanges(
	schema: string,
	held: Map<string, string>,
	seen = new Set<string>(),
): boolean | undefined {
	if (/\bchanges\s*:/.test(schema)) {
		return true
	}

	const root = /^\s*\(?\s*([A-Za-z_$][\w$]*)/.exec(schema)?.[1]

	if (!root || seen.has(root)) {
		return undefined
	}

	if (root === 'z') {
		return false
	}

	const initializer = held.get(root)

	if (initializer === undefined) {
		return undefined
	}

	return declaresChanges(
		initializer,
		held,
		new Set([
			...seen,
			root,
		]),
	)
}

/** Whether the first argument of a publish names an event announcing an update. */
function isUpdateEvent(
	text: string,
	declarations: Map<string, Declaration>,
	held: Map<string, string>,
): boolean {
	const literal = /^(['"])([^'"]+)\1$/.exec(text)

	if (literal) {
		return UPDATE_NAME.test(literal[2])
	}

	const constant = /([A-Za-z_$][\w$]*)$/.exec(text)?.[1]

	if (!constant) {
		return false
	}

	const declaration = declarations.get(constant)

	if (!declaration) {
		return UPDATE_CONSTANT.test(constant)
	}

	const declares = declaresChanges(declaration.schema, held)

	if (declares === true) {
		return true
	}

	if (declares === false) {
		return (
			UPDATED_NAME.test(declaration.name) || UPDATED_CONSTANT.test(constant)
		)
	}

	return UPDATE_NAME.test(declaration.name) || UPDATE_CONSTANT.test(constant)
}

function normalized(receiver: string): string {
	return receiver.replace(/\s+/g, '').replace(/\?\./g, '.')
}

type Origin =
	| {
			ok: true
			receivers: string[]
	  }
	| {
			ok: false
			found: string
	  }

/** What a `changes` value is built from. */
function originOf(
	code: string,
	range: [
		number,
		number,
	],
	seen: Set<string>,
): Origin {
	const text = code
		.slice(range[0], range[1])
		.trim()
		.replace(/\s+as\s+[\w$.<>[\]|\s]+$/, '')
	const fromEntity = RECEIVER_CHANGES.exec(text)

	if (fromEntity) {
		return {
			ok: true,
			receivers: [
				normalized(fromEntity[1]),
			],
		}
	}

	if (BARE_NAME.test(text)) {
		const initializer = seen.has(text)
			? undefined
			: initializerRange(code, text)

		if (!initializer) {
			return {
				found: `\`${text}\`, a value this function received`,
				ok: false,
			}
		}

		return originOf(
			code,
			initializer,
			new Set([
				...seen,
				text,
			]),
		)
	}

	const open = objectAt(code, range)

	if (open !== undefined) {
		const receivers: string[] = []

		for (const entry of objectEntries(code, code, open)) {
			if (entry.spread === undefined) {
				continue
			}

			const inner = originOf(code, entry.value, seen)

			if (inner.ok) {
				receivers.push(...inner.receivers)
			}
		}

		if (receivers.length > 0) {
			return {
				ok: true,
				receivers,
			}
		}

		return {
			found: 'an object built by hand',
			ok: false,
		}
	}

	const call = /^([A-Za-z_$][\w$.]*)\s*\(/.exec(text)

	return {
		found: call ? `\`${call[1]}(...)\`` : `\`${text.slice(0, 40)}\``,
		ok: false,
	}
}

/** `[open, close]` of the body of the function enclosing `at`. */
function enclosingBody(
	code: string,
	at: number,
): [
	number,
	number,
] {
	const stack: number[] = []

	for (let index = 0; index < at; index += 1) {
		if (code[index] === '{') {
			stack.push(index)
		} else if (code[index] === '}') {
			stack.pop()
		}
	}

	if (stack.length === 0) {
		return [
			0,
			code.length,
		]
	}

	const outer = stack[0]
	const isClassBody = /\bclass\b[^;{}]*$/.test(
		code.slice(Math.max(0, outer - 300), outer),
	)
	const open = isClassBody && stack.length > 1 ? stack[1] : outer

	return [
		open,
		closeOf(code, open),
	]
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The `x.isDirty()` call of one receiver, or of any when none is known. */
function dirtyCall(receivers: string[]): string {
	if (receivers.length === 0) {
		return '[A-Za-z_$][\\w$.]*\\s*\\??\\.\\s*isDirty\\s*\\(\\s*\\)'
	}

	return `(?:${receivers
		.map(
			(receiver) =>
				`${receiver
					.split('.')
					.map(escapeRegExp)
					.join('\\s*\\??\\.\\s*')}\\s*\\??\\.\\s*isDirty\\s*\\(\\s*\\)`,
		)
		.join('|')})`
}

/** The text without surrounding whitespace and enclosing parentheses. */
function unwrapped(text: string): string {
	let current = text.trim()

	while (
		current.startsWith('(') &&
		closeOf(current, 0) === current.length - 1
	) {
		current = current.slice(1, -1).trim()
	}

	return current
}

/** The top-level operands of `text` around `operator` (`&&` or `||`). */
function operands(text: string, operator: '&&' | '||'): string[] {
	const parts: string[] = []
	let depth = 0
	let start = 0

	for (let at = 0; at < text.length; at += 1) {
		const character = text[at]

		if ('([{'.includes(character)) {
			depth += 1
		} else if (')]}'.includes(character)) {
			depth -= 1
		} else if (depth === 0 && text.startsWith(operator, at)) {
			parts.push(text.slice(start, at))
			start = at + operator.length
			at += operator.length - 1
		}
	}

	parts.push(text.slice(start))

	return parts
}

/**
 * An early-return condition that fires when the entity is clean: the negated
 * result is the whole condition or a top-level `||` or `&&` operand, or the
 * condition is `!(…)` around a `&&` or `||` holding the positive result.
 */
function exitsWhenClean(
	condition: string,
	isPositive: (operand: string) => boolean,
	isNegated: (operand: string) => boolean,
): boolean {
	const whole = unwrapped(condition)
	const negatedGroup = /^!\s*\(/.exec(whole)

	if (negatedGroup) {
		const open = negatedGroup[0].length - 1

		if (closeOf(whole, open) === whole.length - 1) {
			const inner = whole.slice(open + 1, -1)

			return [
				...operands(inner, '&&'),
				...operands(inner, '||'),
			].some(isPositive)
		}
	}

	return [
		...operands(whole, '||'),
		...operands(whole, '&&'),
	].some(isNegated)
}

/**
 * A condition around the publish that holds only when the entity is dirty:
 * the result is the whole condition or a top-level `&&` operand; as a
 * top-level `||` operand it is not a guard.
 */
function publishesWhenDirty(
	condition: string,
	isPositive: (operand: string) => boolean,
): boolean {
	const whole = unwrapped(condition)

	if (operands(whole, '||').length > 1) {
		return false
	}

	return operands(whole, '&&').some(isPositive)
}

/** Whether the publish at `at` is guarded by the receivers' `isDirty()`. */
function isGuarded(code: string, at: number, receivers: string[]): boolean {
	const [open, close] = enclosingBody(code, at)
	const body = code.slice(open, close)
	const call = dirtyCall(receivers)
	const aliases: string[] = []

	for (const match of body.matchAll(
		/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=([^;\n]*)/g,
	)) {
		const holdsCall = new RegExp(call).test(match[2])

		if (holdsCall) {
			aliases.push(escapeRegExp(match[1]))
		}
	}

	const token =
		aliases.length > 0
			? `(?:${call}|\\b(?:${aliases.join('|')})\\b(?!\\s*[.(:]))`
			: call
	const mentions = new RegExp(token)
	const exactly = new RegExp(`^${token}$`)
	const isPositive = (operand: string) => exactly.test(unwrapped(operand))
	const isNegated = (operand: string) => {
		const bare = unwrapped(operand)

		return bare.startsWith('!') && isPositive(bare.slice(1))
	}

	for (const match of body.matchAll(/\bif\s*\(/g)) {
		const conditionOpen = open + (match.index ?? 0) + match[0].length - 1

		if (conditionOpen > at) {
			break
		}

		const conditionClose = closeOf(code, conditionOpen)

		if (conditionClose === -1) {
			continue
		}

		const condition = code.slice(conditionOpen + 1, conditionClose)

		if (!mentions.test(condition)) {
			continue
		}

		let blockOpen = conditionClose + 1

		while (/\s/.test(code[blockOpen] ?? '')) {
			blockOpen += 1
		}

		const lineEnd = code.indexOf('\n', blockOpen)
		const blockClose =
			code[blockOpen] === '{'
				? closeOf(code, blockOpen)
				: lineEnd === -1
					? code.length
					: lineEnd
		const block = code.slice(blockOpen, blockClose)
		const contains = blockOpen < at && at < blockClose
		const exits =
			!contains &&
			/\b(?:return|throw)\b/.test(block) &&
			exitsWhenClean(condition, isPositive, isNegated)
		const wraps = contains && publishesWhenDirty(condition, isPositive)

		if (exits || wraps) {
			return true
		}
	}

	return false
}

export const updatedEventFromEntityChanges: Check = {
	id: 'updated-event-from-entity-changes',
	rules: [
		'EVT-13',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = await publishingFiles(context)
		const contractFiles = context.files.filter((file) =>
			/\.(?:event|schema)\.ts$/.test(file),
		)
		const contracts = await Promise.all(
			contractFiles.map((file) => context.read(file)),
		)
		const declared = eventDeclarations(contracts)
		const declaredConstants = constants(contracts)
		let judged = 0

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)
			const declarations = new Map([
				...declared,
				...eventDeclarations([
					source,
				]),
			])
			const held = new Map([
				...constants([
					source,
				]),
				...declaredConstants,
			])

			for (const call of code.matchAll(/\.\s*publish\s*\(/g)) {
				const at = call.index ?? 0
				const open = at + call[0].length - 1
				const close = closeOf(code, open)

				if (close === -1) {
					continue
				}

				const [event, payloadRange] = splitTopLevel(code, open + 1, close)

				if (!event || !payloadRange) {
					continue
				}

				const eventText = source.slice(event[0], event[1]).trim()

				if (!isUpdateEvent(eventText, declarations, held)) {
					continue
				}

				const payload = payloadObject(code, payloadRange)

				if (payload === undefined) {
					continue
				}

				const entry = effectiveEntry(source, code, payload, 'changes')

				if (!entry) {
					continue
				}

				judged += 1

				const eventName =
					/([A-Za-z_$][\w$]*)$/.exec(eventText)?.[1] ?? eventText
				const origin = originOf(code, entry.value, new Set())

				if (!origin.ok) {
					violations.push({
						file,
						line: lineOf(source, entry.offset),
						message: `${eventName} carries changes from ${origin.found} — EVT-13: an event announcing an update carries what the entity tracked; take changes from <entity>.changes() (directly, through a const, or spread with extra entries: { ...role.changes(), ...extra }), never a hand-built object or a helper that diffs two copies`,
						rule: 'EVT-13',
					})
				}

				const receivers = origin.ok ? origin.receivers : []

				if (isGuarded(code, at, receivers)) {
					continue
				}

				const who =
					receivers.length > 0
						? receivers.map((receiver) => `${receiver}.isDirty()`).join(' / ')
						: '<entity>.isDirty()'

				violations.push({
					file,
					line: lineOf(source, at),
					message: `${eventName} is published without a ${who} guard — EVT-13: an update that changed nothing writes nothing and announces nothing; name the result (const dirty = ${receivers[0] ?? 'entity'}.isDirty()) and return early with if (!dirty) { return … } before the write — or publish inside if (dirty) { … }`,
					rule: 'EVT-13',
				})
			}
		}

		return conclude(
			'updated-event-from-entity-changes',
			violations,
			judged,
			'update event(s) carrying changes',
		)
	},
}
