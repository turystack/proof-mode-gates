import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	changedIn,
	enclosingEnd,
	isWithin,
	loopsOf,
	type Range,
	statementEnd,
} from '@/checks/loops.js'
import { isSuffixedOperation, operationKind } from '@/checks/operation-files.js'
import { isProjectSource, isTestFile } from '@/checks/project-source.js'
import { classesOf, closeOf, scan, skipSpace } from '@/checks/source.js'

const RULE = 'UC-9'

const HANDLER = /(?:^|\/)src\/.+\.handler\.ts$/

const READ_METHOD = /^(?:find\w*|exists|count\w*|aggregate\w*|query)$/
const WRITE_METHOD = /^(?:insert|update|upsert|delete|restore)\w*$/

const OPERATION_TYPE =
	/(?<![\w$.])([\w$]+)\s*:\s*([A-Z]\w*(?:UseCase|Orchestrator|Flow|Step))\b/g
const READ_OPERATION = /^(?:Get|Find|List|Count|Search|Resolve)(?=[A-Z])/
/** `GetOrCreateCart` writes, whatever its first verb says. */
const READS_AND_WRITES = /(?:Or|And)(?:Create|Update|Insert|Save|Register|Open)/
type Step = {
	at: number
	/** Offset of the `)` of the call. */
	end: number
	/** What the message calls it: `orderRepository.findMany()`. */
	label: string
	/** Asks for the row's lock: a step of the write that follows. */
	locks: boolean
	writes: boolean
}

type Callable = {
	/** How the file calls it: `this.balanceOf` or `readPage`. */
	name: string
	range: Range
}

/** The functions of the file a loop can call: the class's methods and the local ones. */
function callablesOf(source: string, code: string): Callable[] {
	const callables: Callable[] = []

	for (const { members } of classesOf(source)) {
		for (const [index, member] of members.entries()) {
			if (member.kind === 'constructor') {
				continue
			}

			callables.push({
				name: `this.${member.name}`,
				range: [
					member.nameOffset + member.name.length,
					members[index + 1]?.offset ?? enclosingEnd(code, member.nameOffset),
				],
			})
		}
	}

	for (const match of code.matchAll(/\bfunction\s+([\w$]+)\s*(?=[<(])/g)) {
		const start = match.index + match[0].length
		const open = code.indexOf('(', start)
		const body = code.indexOf('{', closeOf(code, open))

		callables.push({
			name: match[1],
			range: [
				start,
				body === -1 ? start : closeOf(code, body),
			],
		})
	}

	for (const match of code.matchAll(
		/\b(?:const|let)\s+([\w$]+)\s*=\s*(?=(?:async\s*)?(?:\([^=;]*?\)\s*(?::[^=;]+?)?|[\w$]+\s*)=>)/g,
	)) {
		const start = match.index + match[0].length

		callables.push({
			name: match[1],
			range: [
				start,
				statementEnd(code, start),
			],
		})
	}

	return callables
}

/** Whether the arguments ask for the row's lock: `{ lock: 'update' }`. */
const asksLock = (code: string, open: number, end: number) =>
	/\block\s*:/.test(code.slice(open, end))

/** Every read and write written in the code, whoever runs it. */
function stepsOf(code: string): Step[] {
	const steps: Step[] = []
	const operations = new Map(
		[
			...code.matchAll(OPERATION_TYPE),
		].map(([, name, type]) => [
			name,
			type,
		]),
	)
	const repositories = new Set(
		[
			...code.matchAll(/(?<![\w$.])([\w$]+)\s*:\s*[A-Z]\w*Repository\b/g),
			...code.matchAll(/(?<![\w$.])([\w$]+)\s*:\s*Repository\s*</g),
			...code.matchAll(
				/\bconst\s+([\w$]+)\s*=\s*(?:this\s*\.\s*)?\w*[rR]epository\s*(?=[;\n])/g,
			),
		].map(([, name]) => name),
	)

	for (const match of code.matchAll(
		/(?<![\w$])([\w$]+)\s*\??\.\s*([\w$]+)\s*(?=[<(])/g,
	)) {
		const [, receiver, method] = match
		const type = operations.get(receiver)
		const end = match.index + match[0].length
		const open =
			code[end] === '<' ? skipSpace(code, closeOf(code, end) + 1) : end
		const label = `${receiver}.${method}()`

		if (code[open] !== '(') {
			continue
		}

		const close = closeOf(code, open)
		const locks = asksLock(code, open, close)

		if (type !== undefined && method === 'execute') {
			const reads = READ_OPERATION.test(type) && !READS_AND_WRITES.test(type)

			steps.push({
				at: match.index,
				end: close,
				label,
				locks,
				writes: !reads,
			})
			continue
		}

		if (!repositories.has(receiver) && !/[rR]epository$/.test(receiver)) {
			continue
		}

		const reads = READ_METHOD.test(method)

		if (reads || WRITE_METHOD.test(method)) {
			steps.push({
				at: match.index,
				end: close,
				label,
				locks,
				writes: !reads,
			})
		}
	}

	return steps
}

/** A read the function was given, walked page by page: `await read({ page })` in a `while`. */
function givenReadsIn(
	code: string,
	[start, end]: Range,
	callables: Callable[],
) {
	return [
		...code
			.slice(start, end)
			.matchAll(
				/\bawait\s+((?:read|find|list|load|fetch|get)(?:[A-Z]\w*)?)\s*(?=\()/g,
			),
	]
		.filter(([, name]) => callables.every((callable) => callable.name !== name))
		.map((match) => ({
			at: start + match.index,
			end: closeOf(code, start + match.index + match[0].length),
			found: `${match[1]}()`,
			through: ', the read it was given',
		}))
}

/** Whether the code of a range uses the name — as a value, never as the key of a property. */
function mentions(code: string, range: Range, name: string): boolean {
	return new RegExp(
		`(?<![\\w$]|(?<!\\.\\.)\\.)${name.replace(/\$/g, '\\$')}(?![\\w$]|\\s*:)`,
	).test(code.slice(...range))
}

/**
 * `UC-9` — a read never runs once per item.
 *
 * In a use-case, orchestrator, flow, step or handler: a repository's `find…`,
 * `exists`, `count…`, `aggregate` or `query`, or the `execute` of an injected
 * operation whose class starts with Get, Find, List, Count, Search or Resolve,
 * inside a `for`, a `while`, or the callback of `map`, `forEach`, `flatMap`,
 * `reduce`, `Array.from` or a helper that runs over a list
 * (`mapWithConcurrency`, `inBatchesOf`) — written there, or reached
 * through a method of the class or a function of the file. What a `for…of`
 * walks is read once and passes.
 *
 * **A loop that only tries again** is no list: in a `while`, a `do` or a
 * `for (;;)` a read is a finding when it asks by something the turn changes
 * (`page`, a cursor, `ids[index]`). The same question asked until its answer
 * changes — a poll, an optimistic retry — passes.
 *
 * **A loop that writes** is allowed over few records in a transaction, and what
 * each turn reads to write goes with it: beside a write, or a read with `lock`,
 * of the same turn, a read passes. How many turns there are is no text to read —
 * a set that grows with the customer is the reviewer's to refuse.
 *
 * Not read: a port or a provider's client (it may only answer one at a time)
 * and what an operation does inside its own `execute`.
 */
export const noReadInLoop: Check = {
	id: 'no-read-in-loop',
	rules: [
		RULE,
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const operation =
				operationKind(file) !== undefined || isSuffixedOperation(file)

			return (
				(operation || HANDLER.test(file)) &&
				isProjectSource(context, file) &&
				!isTestFile(file)
			)
		})

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)
			const steps = stepsOf(code)

			const callables = callablesOf(source, code)

			/** The functions of the file called in a range. */
			const calledIn = ([start, end]: Range) =>
				callables.flatMap((callable) => {
					const written = callable.name
						.replace(/\$/g, '\\$')
						.replace('.', '\\s*\\.\\s*')

					return [
						...code
							.slice(start, end)
							.matchAll(new RegExp(`(?<![\\w$.])${written}\\s*(?=[<(])`, 'g')),
					].map(({ 0: text, index }) => ({
						at: start + index,
						callable,
						end: closeOf(code, code.indexOf('(', start + index + text.length)),
					}))
				})

			/** What a range does, its own functions followed. */
			const reachedFrom = (range: Range, seen: Callable[] = []): Step[] => [
				...steps.filter(({ at }) => isWithin(at, range)),
				...calledIn(range)
					.filter(({ callable }) => !seen.includes(callable))
					.flatMap(({ callable }) =>
						reachedFrom(callable.range, [
							...seen,
							callable,
						]),
					),
			]

			const turns = loopsOf(code).flatMap((loop) => {
				const callback = callables.find(({ name }) => name === loop.callback)

				return loop.turns.map((turn) => ({
					loop,
					range: callback ? callback.range : turn,
					turn,
				}))
			})
			const judged = new Set<number>()

			// The innermost loop first: its turn is what a write must share.
			for (const { loop, range, turn } of turns.sort(
				(left, right) =>
					left.range[1] - left.range[0] - (right.range[1] - right.range[0]),
			)) {
				const writesInTurn = reachedFrom(range).some(
					(step) => step.writes || step.locks,
				)
				const isFinding = (step: Step) => !step.writes && !writesInTurn
				const direct = steps
					.filter((step) => isWithin(step.at, range))
					.map((step) => ({
						at: step.at,
						end: step.end,
						found: isFinding(step) ? step.label : undefined,
						through: '',
					}))
				const indirect = calledIn(range).map(({ at, callable, end }) => ({
					at,
					end,
					found: reachedFrom(callable.range, [
						callable,
					]).find(isFinding)?.label,
					through: ` through ${callable.name}()`,
				}))
				const changed = loop.isCounted ? changedIn(code, loop) : undefined

				for (const { at, end, found, through } of [
					...direct,
					...indirect,
					...(loop.isCounted ? givenReadsIn(code, range, callables) : []),
				]) {
					const asksAgain =
						changed !== undefined &&
						![
							...changed,
						].some((name) =>
							mentions(
								code,
								[
									at,
									end,
								],
								name,
							),
						)

					// Judged with the turn it belongs to; an outer loop does not judge it again.
					if (judged.has(at) || asksAgain) {
						continue
					}

					judged.add(at)

					if (!found) {
						continue
					}

					violations.push({
						file,
						line: lineOf(source, range === turn ? at : loop.at),
						message: `${found} runs once per turn of a \`${loop.kind}\`${through} — one statement reads them all (a relation in \`with\`, \`inArray\` over the ids, \`countBy\`, \`aggregate\` with \`by\`); only writes loop, over few records in a transaction`,
						rule: RULE,
					})
				}
			}
		}

		return conclude(
			'no-read-in-loop',
			violations.sort((left, right) =>
				left.file === right.file
					? (left.line ?? 0) - (right.line ?? 0)
					: left.file.localeCompare(right.file),
			),
			files.length,
			'operation(s) and handler(s)',
		)
	},
}
