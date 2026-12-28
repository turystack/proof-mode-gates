import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { isSuffixedOperation } from '@/checks/operation-files.js'

/**
 * `REP-11` · `EVT-13` — a write is not a lock, and a write that changes
 * nothing is not an event.
 *
 * Two operations that read rows, check a rule and write must not both pass on
 * the same stale rows. Writing `updated_at` alone does hold the row until the
 * transaction ends, which is why it gets used as a lock; but it bumps the
 * column every reader trusts as "last edited", and the use-case that makes it
 * — told every write publishes (`EVT-9`) — then announces a change that never
 * happened. The repository's row lock (`lock: 'update'` on a read) holds the
 * rows without writing them.
 *
 * Two findings, in operation files (`use-cases/**`, `orchestrators/**`, tests
 * left out):
 * - `REP-11`: a repository write whose data is only `updated_at` —
 *   `updateMany({ data: { updated_at: now }, where })`,
 *   `updateById(id, { updated_at: now })`;
 * - `EVT-13`: an operation that publishes while every write it makes is such
 *   a dummy — the event announces nothing.
 */

/** A write through a repository: `orderRepository.updateMany(`, `this.x.upsert(`. */
const REPOSITORY_WRITE =
	/\b[A-Za-z_$][\w$]*Repository\s*\.\s*(insert|update|upsert|softDelete|delete|purge|restore)(\w*)\s*\(/g

const PUBLISH = /\.\s*publish\s*\(/

/** Comments and strings blanked to spaces, so offsets still match the file. */
function code(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
		.replace(/\/\/[^\n]*/g, (match) => ' '.repeat(match.length))
		.replace(/(['"`])(?:\\.|(?!\1)[^\\\n])*\1/g, (match) =>
			' '.repeat(match.length),
		)
}

const OPENERS: Record<string, string> = {
	'(': ')',
	'[': ']',
	'{': '}',
}

/** The index just past the bracket that closes the one at `start`. */
function closing(source: string, start: number): number {
	const stack: string[] = []

	for (let index = start; index < source.length; index += 1) {
		const character = source[index] ?? ''
		const closer = OPENERS[character]

		if (closer) {
			stack.push(closer)
			continue
		}

		if (character === stack.at(-1)) {
			stack.pop()

			if (stack.length === 0) {
				return index + 1
			}
		}
	}

	return source.length
}

/** The text's top-level comma-separated parts, brackets kept whole. */
function parts(text: string): string[] {
	const found: string[] = []
	let depth = 0
	let current = ''

	for (const character of text) {
		if (OPENERS[character]) {
			depth += 1
		}

		if (character === ')' || character === ']' || character === '}') {
			depth -= 1
		}

		if (character === ',' && depth === 0) {
			found.push(current.trim())
			current = ''
			continue
		}

		current += character
	}

	if (current.trim()) {
		found.push(current.trim())
	}

	return found
}

/**
 * The keys of an object literal (`{ a: 1, b }`), or `undefined` when it is
 * not a literal or a key cannot be read (a spread, a computed key).
 */
function literalKeys(text: string): string[] | undefined {
	const trimmed = text.trim()
	const isLiteral = trimmed.startsWith('{') && trimmed.endsWith('}')

	if (!isLiteral) {
		return undefined
	}

	const keys: string[] = []

	for (const part of parts(trimmed.slice(1, -1))) {
		const key = /^([A-Za-z_$][\w$]*)\s*(?::|$)/.exec(part)

		if (!key) {
			return undefined
		}

		keys.push(key[1] ?? '')
	}

	return keys
}

/** The value of `name:` among an object literal's top-level parts. */
function property(text: string, name: string): string | undefined {
	const trimmed = text.trim()
	const isLiteral = trimmed.startsWith('{') && trimmed.endsWith('}')

	if (!isLiteral) {
		return undefined
	}

	for (const part of parts(trimmed.slice(1, -1))) {
		const value = new RegExp(`^${name}\\s*:\\s*([\\s\\S]*)$`).exec(part)

		if (value) {
			return value[1]
		}
	}

	return undefined
}

/**
 * The data a write sends: `data:` of its options for a write by predicate
 * (`updateMany`, `upsert`), the second argument for a write by key
 * (`updateById(id, data)`).
 */
function writtenData(
	method: string,
	suffix: string,
	call: string,
): string | undefined {
	const argumentsOfCall = parts(call.slice(1, -1))
	const byKey = suffix === 'ById' || suffix === 'ByKey'

	if (byKey) {
		return argumentsOfCall[1]
	}

	const first = argumentsOfCall[0] ?? ''

	if (method === 'update' || method === 'upsert') {
		return property(first, 'data')
	}

	return undefined
}

function onlyUpdatedAt(data: string | undefined): boolean {
	const keys = data === undefined ? undefined : literalKeys(data)

	return keys?.length === 1 && keys[0] === 'updated_at'
}

export const noDummyWriteLock: Check = {
	id: 'no-dummy-write-lock',
	rules: [
		'REP-11',
		'EVT-13',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter(isSuffixedOperation)

		for (const file of files) {
			const source = code(await context.read(file))
			let writes = 0
			const dummies: number[] = []

			for (const match of source.matchAll(REPOSITORY_WRITE)) {
				writes += 1

				const open = (match.index ?? 0) + match[0].length - 1
				const call = source.slice(open, closing(source, open))
				const data = writtenData(match[1] ?? '', match[2] ?? '', call)
				const dummy = onlyUpdatedAt(data)

				if (!dummy) {
					continue
				}

				dummies.push(match.index ?? 0)
				violations.push({
					file,
					line: lineOf(source, match.index ?? 0),
					message: `a write whose only data is updated_at — a write is not a lock: it bumps the column every reader trusts and changes nothing else; read the rows the check counts with the repository's lock: 'update' inside the transaction`,
					rule: 'REP-11',
				})
			}

			const onlyDummies = dummies.length > 0 && dummies.length === writes
			const publishes = PUBLISH.exec(source)

			if (onlyDummies && publishes) {
				violations.push({
					file,
					line: lineOf(source, publishes.index),
					message:
						'publishes an event while its only write is an updated_at bump — nothing changed, so nothing is announced; an event is a real state change',
					rule: 'EVT-13',
				})
			}
		}

		return conclude(
			'no-dummy-write-lock',
			violations,
			files.length,
			'operation file(s)',
		)
	},
}
