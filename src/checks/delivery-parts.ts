import {
	isIsoDate,
	MODES,
	PART_STATUSES,
	PARTS,
	type Part,
	SIZES,
	type Task,
} from '@/board-model.js'
import {
	type Item,
	isOnly,
	isPart,
	isPiece,
	itemName,
	itemsOf,
} from '@/items.js'
import { partReportPath, partReportProblems } from '@/part-report.js'
import {
	crossingItems,
	isDelivery,
	PART_RULES,
	partsFor,
	waitingOn,
} from '@/parts.js'
import { isPlace, sharedPlace } from '@/places.js'
import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'
import { labelOf, readBoard, tasksOf } from '@/checks/harness.js'

/** The section `turystack-blueprint` › `DOC-21` gives a feature's reason. */
const WHY_HEADING = /^#{2,3}\s+Por que existe\s*$/
const HEADING = /^#{1,3}\s/
const WHY_CELLS = 4

/** Why the record of a discovery is not one, or nothing when it is. */
async function discoveryProblem(
	context: CheckContext,
	task: Task,
): Promise<string | undefined> {
	const named = typeof task.discovery === 'string' ? task.discovery : ''
	const [page = '', feature = ''] = named.split(/#(.*)/s)
	const onDisk = context.files.includes(page)

	if (!onDisk || feature === '') {
		return `is ${task.size} and names no discovery — \`discovery\` is the page and the row of *Por que existe* that turystack-product-discovery wrote, blueprint/content/domains/sales/index.mdx#Aviso de vento`
	}

	const lines = (await context.read(page)).split('\n')
	const start = lines.findIndex((line) => WHY_HEADING.test(line))
	const after = start === -1 ? [] : lines.slice(start + 1)
	const end = after.findIndex((line) => HEADING.test(line))
	const cells = (end === -1 ? after : after.slice(0, end))
		.filter((line) => line.trimStart().startsWith('|'))
		.map((line) =>
			line
				.split('|')
				.slice(1, -1)
				.map((cell) => cell.trim()),
		)
		.find(([first]) => first === feature)
	const answered =
		cells?.length === WHY_CELLS && cells.every((cell) => cell !== '')

	return answered
		? undefined
		: `names ${JSON.stringify(feature)} as its discovery, and *Por que existe* of ${page} has no such row with its four cells answered`
}

/** What is wrong with where one part stands. */
function statusProblems(subtask: Item): string[] {
	const { doneAt, startedAt, status } = subtask
	const known = (PART_STATUSES as readonly unknown[]).includes(status)

	if (!known) {
		return [
			`is ${JSON.stringify(status ?? null)} — a part is ${PART_STATUSES.join(', ')}`,
		]
	}

	const started = isIsoDate(startedAt)
	const ended = isIsoDate(doneAt)
	const agrees =
		status === 'open'
			? !startedAt && !doneAt
			: started && (status === 'done' ? ended : !doneAt)

	return agrees
		? []
		: [
				`is ${status} and its startedAt and doneAt do not say so`,
			]
}

/** Where a part comes in the list: the pieces are side by side, in any order. */
function orderOf(part: Part): number {
	return isPiece(part) ? PARTS.indexOf('backend') : PARTS.indexOf(part)
}

/** Why the list has not the items the impact asks for, or nothing when it has. */
function listProblem(task: Task): string | undefined {
	const parts = itemsOf(task).map(({ part }) => part)
	const expected = partsFor(task)
	const isComplete = expected.every((part) => parts.includes(part))
	const isAsked = parts.every((part) => expected.includes(part))
	const isOrdered = parts.every((part, index) => {
		const before = parts[index - 1]

		return (
			before === undefined ||
			orderOf(before) < orderOf(part) ||
			(isPiece(before) && isPiece(part))
		)
	})

	return isComplete && isAsked && isOrdered
		? undefined
		: `has the parts ${parts.join(', ') || 'none'}, and its impact asks for ${expected.join(', ')} — each once, in that order, and only backend and frontend may have several items, side by side`
}

/** What is wrong with how one item is written: its id, its title, its places. */
function shapeProblems(task: Task, item: Item, index: number): string[] {
	const { id, part, places, title } = item
	const owes = !isOnly(task, item)
	const expected = `${task.id}.${index + 1}`
	const isTitled = typeof title === 'string' && title.trim() !== ''
	const isPlaced =
		Array.isArray(places) && places.length > 0 && places.every(isPlace)

	return [
		...((owes || id !== undefined) && id !== expected
			? [
					`item ${index + 1} has id ${JSON.stringify(id ?? null)}, not ${expected} — an id is the task and the place in the list`,
				]
			: []),
		...((owes || title !== undefined) && !isTitled
			? [
					`item ${index + 1} (${part}) has no title — it says what it delivers, in the product's words`,
				]
			: []),
		...((owes || places !== undefined) && isPiece(part) && !isPlaced
			? [
					`item ${index + 1} (${part}) has no places — they are the folders only it writes, from the repository's root`,
				]
			: []),
		...(places !== undefined && !isPiece(part)
			? [
					`item ${index + 1} (${part}) has places — only a piece of the code has`,
				]
			: []),
	]
}

/** The items at work that write in the same place as this one, each pair once. */
function crossingProblems(task: Task, item: Item): string[] {
	const items = itemsOf(task)

	return crossingItems(task, item)
		.filter((other) => items.indexOf(other) > items.indexOf(item))
		.map(
			(other) =>
				`${itemName(task, item)} and ${itemName(task, other)} are doing at the same time and both write ${sharedPlace(item.places ?? [], other.places ?? [])} — one waits for the other, or their places part`,
		)
}

/** What is wrong with when an item opened. */
function orderProblems(task: Task, item: Item): string[] {
	const name = itemName(task, item)
	const waiting = waitingOn(task, item.part).map((before) =>
		itemName(task, before),
	)
	const changed = itemsOf(task).filter(
		({ doneAt, part }) =>
			PART_RULES[item.part].after.includes(part) &&
			doneAt !== undefined &&
			(item.startedAt ?? '') < doneAt,
	)

	return [
		...(waiting.length > 0
			? [
					`${name} started before ${waiting.join(' and ')} — a part opens with the gates of the ones before it green`,
				]
			: []),
		...changed.map(
			(before) =>
				`${name} started before ${itemName(task, before)} was done (${before.doneAt}) — what it was built on changed after it`,
		),
	]
}

/** What is wrong with the report a done item closed on. */
async function reportProblems(
	context: CheckContext,
	task: Task,
	item: Item,
): Promise<string[]> {
	const path = partReportPath(task, item)
	const kept = context.files.includes(path)
	let report: unknown

	try {
		report = kept ? JSON.parse(await context.read(path)) : undefined
	} catch {
		report = undefined
	}

	return partReportProblems(report, task, item).map(
		(text) => `${itemName(task, item)} is done, and ${text}`,
	)
}

/** What is wrong with the items of one delivery. */
async function partProblems(
	context: CheckContext,
	task: Task,
): Promise<string[]> {
	const items = itemsOf(task)
	const list = listProblem(task)
	const written = items.flatMap((item, index) =>
		shapeProblems(task, item, index),
	)

	if (list || written.length > 0) {
		return [
			...(list
				? [
						list,
					]
				: []),
			...written,
		]
	}

	const problems: string[] = []

	for (const item of items) {
		const name = itemName(task, item)

		problems.push(...statusProblems(item).map((text) => `${name} ${text}`))

		if (item.status === 'open') {
			if (task.status === 'done') {
				problems.push(`is done and its ${name} part is open`)
			}

			continue
		}

		if (task.status === 'open') {
			problems.push(`is open and its ${name} part has started`)
		}

		if (task.status === 'done' && item.status === 'doing') {
			problems.push(`is done and its ${name} part is still doing`)
		}

		problems.push(...orderProblems(task, item))

		if (item.status === 'doing') {
			problems.push(...crossingProblems(task, item))
		}

		if (item.status === 'done') {
			problems.push(...(await reportProblems(context, task, item)))
		}
	}

	return problems
}

/**
 * `BRD-11`, `BRD-12` — a delivery is one contract, the pieces of its code and
 * one proof. The pieces wait for the contract and run side by side, each in its
 * own places; the proof waits for all of them, each on its green gates.
 *
 * A task with no `subtasks`, `mode` or `size` is a small change and nothing here
 * reads it. What a person owes in each mode is `plan-approved`'s.
 */
export const deliveryParts: Check = {
	id: 'delivery-parts',
	rules: [
		'BRD-11',
		'BRD-12',
	],
	async run(context: CheckContext) {
		const found = await readBoard(context)
		const violations: Violation[] = []
		const tasks = (found ? tasksOf(found.board) : []).filter(
			(task) =>
				task.status !== 'superseded' &&
				(isDelivery(task) ||
					task.mode !== undefined ||
					task.size !== undefined),
		)

		for (const [index, task] of tasks.entries()) {
			const where = labelOf(task, index)
			const flag = (rule: string, message: string) =>
				violations.push({
					file: found?.file ?? '',
					message: `${where} ${message}`,
					rule,
				})
			const delivery = isDelivery(task)
			const sized = (SIZES as readonly unknown[]).includes(task.size)
			const moded = (MODES as readonly unknown[]).includes(task.mode)

			if (!sized) {
				flag(
					'BRD-12',
					`has size ${JSON.stringify(task.size ?? null)} — it is ${SIZES.join(', ')}, by what it reaches`,
				)
			}

			if (delivery !== moded) {
				flag(
					'BRD-12',
					delivery
						? `has mode ${JSON.stringify(task.mode ?? null)} — a delivery is made in ${MODES.join(' or ')}, which the person picks once`
						: 'has a mode and no parts — only a delivery has one',
				)
			}

			if (task.size === 'medium' || task.size === 'large') {
				const problem = await discoveryProblem(context, task)

				if (problem) {
					flag('BRD-12', problem)
				}
			}

			if (!delivery) {
				continue
			}

			const isList = Array.isArray(task.subtasks)

			if (!isList || !task.subtasks?.every((entry) => isPart(entry?.part))) {
				flag(
					'BRD-11',
					`has subtasks that are not a list of { part, status }, with { id, title, places } where a part has several — a part is ${PARTS.join(', ')}`,
				)
				continue
			}

			for (const problem of await partProblems(context, task)) {
				flag('BRD-11', `· ${problem}`)
			}
		}

		return conclude(
			'delivery-parts',
			violations,
			tasks.length,
			'delivery(ies) and sized task(s)',
		)
	},
}
