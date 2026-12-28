import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { type OperationNode, operationNodes } from '@/checks/operation-graph.js'
import { upperFirst, wordsOf } from '@/checks/project-source.js'
import { classesOf, closeOf, type Member, scan } from '@/checks/source.js'
import { writesOf } from '@/checks/webhook-queue.js'

/** The deletes that answer the row; `purge…`, `deleteManyByIds` and `deleteManyByKeys` answer a count or nothing. */
const ANSWERS_ROW = new Set([
	'deleteById',
	'softDeleteById',
])
const ANSWERS_ROWS = new Set([
	'deleteMany',
	'softDeleteMany',
])

const DELETION =
	/^(?:Delete|Remove)([A-Z]\w*?)(?:From[A-Z]\w*)?(?:UseCase|Orchestrator|Flow)$/
const OPERATION_CALL =
	/\bthis\s*\.\s*((?:delete|remove)(\w+)(?:UseCase|Orchestrator))\s*\.\s*execute\s*\(/g
const LOOP = /\b(?:for|while)\b(?:\s+await)?\s*\(/g
const EACH =
	/(?:\.\s*(?:flatMap|forEach|map|reduce)|\bmapWithConcurrency)\s*\(/g
const NO_RECORD =
	/^\)?\s*:\s*(?:Promise\s*<\s*(void|boolean|true|undefined)\s*>|(void|boolean|true|undefined))\s*\{/
const READ =
	/\bconst\s+([\w$]+)\s*(?::[^=;]*)?=\s*await\s+this\s*\.\s*(\w+)\s*\.\s*(\w+)\s*\(/g
const RETURN = /(?<![.\w$])return\b(?:[ \t]+([^\n;]*))?/g

type Range = [
	number,
	number,
]

type Deletion = {
	index: number
	/** Whether a field and its method read the record this operation deletes. */
	reads: (field: string, method: string) => boolean
	/** What deletes it, for the message. */
	origin: string
}

type Answer = {
	index: number
	said: string
}

/** Whether a resource is the table's, whose prefix may stay out: `Product` of `billing_catalog_product`. */
const isOfTable = (resource: string, table: string) =>
	`_${table}`.endsWith(
		`_${wordsOf(resource)
			.map((word) => word.toLowerCase())
			.join('_')}`,
	)

const isWithin = (index: number, [from, to]: Range) =>
	from < index && index < to

/** The stretches of code that run once per item: a loop's body, a list's callback. */
function repeatedRanges(code: string): Range[] {
	const loops = [
		...code.matchAll(LOOP),
	].map((match): Range => {
		const body = code.indexOf(
			'{',
			closeOf(code, match.index + match[0].length - 1),
		)

		return [
			body,
			closeOf(code, body),
		]
	})
	const callbacks = [
		...code.matchAll(EACH),
	].map((match): Range => {
		const open = match.index + match[0].length - 1

		return [
			open,
			closeOf(code, open),
		]
	})

	return [
		...loops,
		...callbacks,
	]
}

/** The `{` of every block an offset sits in, from the outermost. */
function blocksAt(code: string, from: number, index: number): number[] {
	const open: number[] = []

	for (let at = from; at < index; at += 1) {
		if (code[at] === '{') {
			open.push(at)
		} else if (code[at] === '}') {
			open.pop()
		}
	}

	return open
}

/** `execute` of the operation's class, and where it ends. */
function executeOf({ name, source }: OperationNode, code: string) {
	const unit = classesOf(source).find((candidate) => candidate.name === name)
	const position =
		unit?.members.findIndex((member) => member.name === 'execute') ?? -1
	const execute: Member | undefined = unit?.members[position]

	if (!unit || !execute?.parameters) {
		return undefined
	}

	return {
		end:
			unit.members[position + 1]?.offset ??
			closeOf(code, code.indexOf('{', unit.offset)),
		nameOffset: execute.nameOffset,
		start: execute.parameters[1],
	}
}

type Execute = NonNullable<ReturnType<typeof executeOf>>

/**
 * The delete a use-case is about, by its repository: the one of the resource
 * it is named after or, whatever its name, its last write, when nothing but
 * that table is written and no row is created in it.
 */
function deletionOfUseCase(
	node: OperationNode,
	code: string,
	execute: Execute,
): Deletion | undefined {
	const resource = DELETION.exec(node.name)?.[1]
	const writes = writesOf(node.source, code)
	const repeated = repeatedRanges(code)
	const isOne = (index: number) =>
		!repeated.some((range) => isWithin(index, range))
	const named = writes
		.filter(
			({ index, method, table }) =>
				resource !== undefined &&
				isOfTable(resource, table) &&
				(ANSWERS_ROW.has(method) || ANSWERS_ROWS.has(method)) &&
				isOne(index),
		)
		.at(-1)
	const last = writes.at(-1)
	const isOnlyDelete =
		last !== undefined &&
		(ANSWERS_ROW.has(last.method) ||
			(ANSWERS_ROWS.has(last.method) &&
				/\bconst\s+\[\s*\w+\s*\]\s*=\s*await\s+$/.test(
					code.slice(0, last.index),
				))) &&
		isOne(last.index) &&
		last.index > execute.start &&
		last.index < execute.end &&
		blocksAt(code, execute.start, last.index).length === 1 &&
		writes.every(
			({ method, table }) =>
				table === last.table && /^(?:update|(?:softD|d)elete)/.test(method),
		)
	const deletion = named ?? (isOnlyDelete ? last : undefined)

	if (!deletion) {
		return undefined
	}

	const field = /this\s*\.\s*(\w+)/.exec(code.slice(deletion.index))?.[1] ?? ''

	return {
		index: deletion.index,
		origin: `${field}.${deletion.method}`,
		reads: (reader, method) => reader === field && method.startsWith('find'),
	}
}

/** The row an `execute` answers with, when it is not the deleted one. */
function answerOf(
	code: string,
	{ end, nameOffset, start }: Execute,
	deletion: Deletion,
): Answer | undefined {
	const declared = NO_RECORD.exec(code.slice(start, end))
	const type = declared?.[1] ?? declared?.[2]

	if (type) {
		return {
			index: nameOffset,
			said: `answers \`${type}\``,
		}
	}

	const returns = [
		...code.slice(start, end).matchAll(RETURN),
	].flatMap((match) => {
		const index = start + match.index
		const blocks = blocksAt(code, start, index)
		const isNested = blocks.some((open) =>
			/(?:=>|\bfunction\b[^{}]*\))\s*$/.test(code.slice(start, open)),
		)
		const isContinued = /^\s*(?:[.?&|=<>[(+]|as\b)/.test(
			code.slice(index + match[0].length),
		)

		return isNested
			? []
			: [
					{
						block: blocks.at(-1),
						index,
						value: isContinued ? '…' : (match[1] ?? '').trim(),
					},
				]
	})
	const isAnnotated = /^\)?\s*:/.test(code.slice(start, end))

	if (!isAnnotated && returns.every(({ value }) => value === '')) {
		return {
			index: nameOffset,
			said: 'answers nothing',
		}
	}

	const read = new Set(
		[
			...code.slice(start, deletion.index).matchAll(READ),
		]
			.filter(([, , field = '', method = '']) => deletion.reads(field, method))
			.map(([, name]) => name),
	)
	const block = blocksAt(code, start, deletion.index).at(-1)
	const answered = returns.find(
		(candidate) =>
			candidate.index > deletion.index &&
			candidate.block === block &&
			(candidate.value === 'true' || read.has(candidate.value)),
	)

	return (
		answered && {
			index: answered.index,
			said:
				answered.value === 'true'
					? 'answers `true`'
					: `answers \`${answered.value}\`, the row read before the delete`,
		}
	)
}

/**
 * Backend `UC-19` — a delete returns the deleted record, as the repository
 * answered it.
 *
 * It reads the use-cases, orchestrators and flows of `domains/`. A use-case is
 * a delete when it is named `Delete…`/`Remove…` after the table whose row it
 * deletes (`DeleteProduct`, `billing_catalog_product`) — the children it
 * deletes too are steps of it — or when its last write, in the body of
 * `execute`, deletes one row of the only table it writes and creates none in.
 * An orchestrator or a flow is one when it is named after the same resource as
 * a delete it calls (`DeleteUserFlow` → `deleteUserOrchestrator`). A finding
 * is one that answers `void`, `boolean` or `true`, or returns the `const` it
 * read before the delete.
 *
 * Children deleted as a step of another write are not a finding, nor is a
 * delete that touches no repository: a file, a provider's object.
 *
 * Limits: a delete of many rows (`DeleteProductStocks`, or one inside a loop),
 * a `purge…`, a `deleteManyByIds` (they answer a count), a deletion written as
 * an `update`, a composition named after another word than the delete it calls
 * (`RemoveMember` → `deleteMembershipUseCase`), and a row read before that is
 * returned through a method, a spread, a private method or another block are
 * not read.
 */
export const deleteReturnsRecord: Check = {
	id: 'delete-returns-record',
	rules: [
		'UC-19',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const nodes = (await operationNodes(context)).filter(
			({ file, kind }) => file.startsWith('domains/') && kind !== 'step',
		)

		const deletionOf = (
			node: OperationNode,
			visited: string[] = [],
		): Deletion | undefined => {
			const { code } = scan(node.source)
			const execute = executeOf(node, code)

			if (!execute || visited.includes(node.name)) {
				return undefined
			}

			if (node.kind === 'use-case') {
				return deletionOfUseCase(node, code, execute)
			}

			const resource = DELETION.exec(node.name)?.[1]
			const repeated = repeatedRanges(code)

			for (const match of code.matchAll(OPERATION_CALL)) {
				const [, field = '', called] = match
				const targets = nodes.filter(({ name }) => name === upperFirst(field))
				const isDelete =
					called === resource &&
					targets.length > 0 &&
					!repeated.some((range) => isWithin(match.index, range)) &&
					targets.every((target) =>
						deletionOf(target, [
							...visited,
							node.name,
						]),
					)

				if (isDelete) {
					return {
						index: match.index,
						origin: field,
						reads: (reader) =>
							reader === `get${resource}UseCase` ||
							reader === `find${resource}UseCase`,
					}
				}
			}

			return undefined
		}

		for (const node of nodes) {
			const { code } = scan(node.source)
			const execute = executeOf(node, code)
			const deletion = deletionOf(node)
			const answer =
				execute && deletion ? answerOf(code, execute, deletion) : undefined

			if (deletion && answer) {
				violations.push({
					file: node.file,
					line: lineOf(node.source, answer.index),
					message: `\`${node.name}\` deletes a record and ${answer.said} — return the deleted record, as \`${deletion.origin}\` answered it`,
					rule: 'UC-19',
				})
			}
		}

		return conclude(
			'delete-returns-record',
			violations,
			nodes.length,
			'operation(s)',
		)
	},
}
