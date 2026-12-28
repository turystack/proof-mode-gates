import type { CheckContext } from '@/types.js'

import { isSuffixedOperation } from '@/checks/operation-files.js'
import { closeOf, objectEntries, scan } from '@/checks/source.js'

/**
 * What the publish-side event checks share: which files publish, and how a
 * payload is read when it is not written inline at the `publish(...)`.
 *
 * `gate:event-identifier-from-fact` (`EVT-7`) and
 * `gate:updated-event-from-entity-changes` (`EVT-13`) both read the payload of
 * a `publish(Event, payload)` — one its `identifier`, the other its
 * `changes`. The payload is an object literal at the call, a same-file
 * `const` holding one, or either with the entry reached through a spread
 * (`{ ...base }`, `{ ...{ identifier } }`). A spread of anything else — a
 * call, a value from another file — is not followed: what it carries is not
 * readable here, and guessing would only invent findings.
 */

/** A background handler or a scheduled job, by name. */
const BACKGROUND_FILE = /\.(?:handler|scheduler)\.ts$/

const TEST_FILE = /\.(?:test|spec)\.ts$/

const SOURCE_FILE = /\.ts$/

const UNREAD = /(?:^|\/)(?:node_modules|dist|build|coverage)\/|\.d\.ts$/

/** A class decorated `@Handler(` — a queue consumer or a scheduled job. */
const HANDLER_DECORATOR = /@Handler\s*\(/

export const BARE_NAME = /^[A-Za-z_$][\w$]*$/

/**
 * The files whose `publish(...)` the event checks read: use-cases,
 * orchestrators, and the background side — `*.handler.ts`, `*.scheduler.ts`
 * and any other file holding a class decorated `@Handler(` (a stream, queue
 * or schedule consumer). Tests are left out.
 */
export async function publishingFiles(
	context: CheckContext,
): Promise<string[]> {
	const files: string[] = []

	for (const file of context.files) {
		const candidate =
			SOURCE_FILE.test(file) && !TEST_FILE.test(file) && !UNREAD.test(file)

		if (!candidate) {
			continue
		}

		const byPath = isSuffixedOperation(file) || BACKGROUND_FILE.test(file)

		if (byPath) {
			files.push(file)
			continue
		}

		const { code } = scan(await context.read(file))

		if (HANDLER_DECORATOR.test(code)) {
			files.push(file)
		}
	}

	return files
}

function escaped(name: string): string {
	return name.replace(/\$/g, '\\$')
}

/** `[from, to)` trimmed of surrounding whitespace. */
function trimmed(
	code: string,
	from: number,
	to: number,
): [
	number,
	number,
] {
	let start = from
	let end = to

	while (start < end && /\s/.test(code[start])) {
		start += 1
	}

	while (end > start && /\s/.test(code[end - 1])) {
		end -= 1
	}

	return [
		start,
		end,
	]
}

/**
 * The range of the initializer of a same-file `const name = …` /
 * `let name = …`, in code.
 */
export function initializerRange(
	code: string,
	name: string,
):
	| [
			number,
			number,
	  ]
	| undefined {
	const declaration = new RegExp(
		`\\b(?:const|let)\\s+${escaped(name)}\\s*(?::[^=]+)?=\\s*`,
	).exec(code)

	if (!declaration) {
		return undefined
	}

	const start = declaration.index + declaration[0].length
	let depth = 0
	let at = start

	for (; at < code.length; at += 1) {
		const character = code[at]

		if ('([{'.includes(character)) {
			depth += 1
		} else if (')]}'.includes(character)) {
			if (depth === 0) {
				break
			}

			depth -= 1
		} else if (character === ';' && depth === 0) {
			break
		} else if (character === '\n' && depth === 0) {
			const before = code.slice(start, at).trimEnd()
			const after = code.slice(at + 1).trimStart()
			const continues =
				/[+\-*/,=?:|&.(]$/.test(before) || /^[.?:+\-*/|&]/.test(after)

			if (!continues) {
				break
			}
		}
	}

	return trimmed(code, start, at)
}

/**
 * The range of the default value of a parameter or a destructured binding
 * named `name`: `(identifier = randomUUID())`, `(at: Date = new Date())`,
 * `{ at = new Date() }`.
 */
export function defaultRange(
	code: string,
	name: string,
):
	| [
			number,
			number,
	  ]
	| undefined {
	const binding = new RegExp(
		`[({,]\\s*(?:(?:public|private|protected|readonly)\\s+)*${escaped(name)}\\s*\\??\\s*(?::\\s*[^=,(){};]+)?=(?![=>])\\s*`,
	).exec(code)

	if (!binding) {
		return undefined
	}

	const start = binding.index + binding[0].length
	let depth = 0
	let at = start

	for (; at < code.length; at += 1) {
		const character = code[at]

		if ('([{'.includes(character)) {
			depth += 1
		} else if (')]}'.includes(character)) {
			if (depth === 0) {
				break
			}

			depth -= 1
		} else if ((character === ',' || character === ';') && depth === 0) {
			break
		}
	}

	return trimmed(code, start, at)
}

/**
 * The offset of the `{` when the range is exactly one object literal
 * (an `as …` / `satisfies …` after it allowed).
 */
export function objectAt(
	code: string,
	range: [
		number,
		number,
	],
): number | undefined {
	const [start, end] = trimmed(code, range[0], range[1])

	if (code[start] !== '{') {
		return undefined
	}

	const close = closeOf(code, start)

	if (close === -1 || close >= end) {
		return undefined
	}

	const rest = code.slice(close + 1, end)
	const whole = rest.trim() === '' || /^\s*(?:as|satisfies)\b/.test(rest)

	return whole ? start : undefined
}

/**
 * The object literal a payload argument is: written at the call, or a
 * same-file `const` holding one.
 */
export function payloadObject(
	code: string,
	range: [
		number,
		number,
	],
	seen = new Set<string>(),
): number | undefined {
	const inline = objectAt(code, range)

	if (inline !== undefined) {
		return inline
	}

	const text = code.slice(range[0], range[1]).trim()

	if (!BARE_NAME.test(text) || seen.has(text)) {
		return undefined
	}

	const initializer = initializerRange(code, text)

	if (!initializer) {
		return undefined
	}

	return payloadObject(
		code,
		initializer,
		new Set([
			...seen,
			text,
		]),
	)
}

export type PayloadEntry = {
	/** Offset of the entry, for the line a finding is filed on. */
	offset: number
	/** `[start, end)` of the value expression in the code. */
	value: [
		number,
		number,
	]
}

/**
 * The entry `key` the object literal at `open` ends up with: the last one
 * written, an entry carried by a later spread overriding an earlier key — the
 * order the object is built in. A spread is followed into an inline object
 * literal or a same-file `const` holding one.
 */
export function effectiveEntry(
	source: string,
	code: string,
	open: number,
	key: string,
	seen = new Set<string>(),
): PayloadEntry | undefined {
	let found: PayloadEntry | undefined

	for (const entry of objectEntries(source, code, open)) {
		if (entry.key === key) {
			found = {
				offset: entry.offset,
				value: entry.value,
			}
			continue
		}

		if (entry.spread === undefined) {
			continue
		}

		const name = code.slice(entry.value[0], entry.value[1]).trim()
		const inner = payloadObject(code, entry.value, seen)
		const nested =
			inner === undefined
				? undefined
				: effectiveEntry(
						source,
						code,
						inner,
						key,
						new Set([
							...seen,
							name,
						]),
					)

		if (nested) {
			found = nested
		}
	}

	return found
}
