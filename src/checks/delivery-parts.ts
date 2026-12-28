import {
	isIsoDate,
	MODES,
	PART_STATUSES,
	PARTS,
	type Part,
	SIZES,
	type Subtask,
	type Task,
} from '@/board-model.js'
import { partReportPath, partReportProblems } from '@/part-report.js'
import {
	isDelivery,
	isPart,
	PART_RULES,
	partsFor,
	subtaskOf,
	waitingOn,
} from '@/parts.js'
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
function statusProblems(subtask: Subtask): string[] {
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

/** What is wrong with the parts of one delivery. */
async function partProblems(
	context: CheckContext,
	task: Task,
	subtasks: Subtask[],
): Promise<string[]> {
	const names = subtasks.map((subtask) => subtask?.part)
	const expected = partsFor(task)

	if (names.join() !== expected.join()) {
		return [
			`has the parts ${names.join(', ') || 'none'}, and its impact asks for ${expected.join(', ')} — they are ${PARTS.join(', ')}, in that order, and the impact says which`,
		]
	}

	const problems: string[] = []

	for (const subtask of subtasks) {
		const part = subtask.part as Part
		const where = `${part} `

		problems.push(...statusProblems(subtask).map((text) => where + text))

		if (subtask.status === 'open') {
			if (task.status === 'done') {
				problems.push(`is done and its ${part} part is open`)
			}

			continue
		}

		if (task.status === 'open') {
			problems.push(`is open and its ${part} part has started`)
		}

		if (task.status === 'done' && subtask.status === 'doing') {
			problems.push(`is done and its ${part} part is still doing`)
		}

		const waiting = waitingOn(task, part)

		if (waiting.length > 0) {
			problems.push(
				`${where}started before ${waiting.join(' and ')} — a part opens with the gates of the ones before it green`,
			)
		}

		for (const before of PART_RULES[part].after) {
			const { doneAt } = subtaskOf(task, before) ?? {}

			if (doneAt && (subtask.startedAt ?? '') < doneAt) {
				problems.push(
					`${where}started before ${before} was done (${doneAt}) — what it was built on changed after it`,
				)
			}
		}

		if (subtask.status === 'done') {
			const path = partReportPath(task.id ?? '', part)
			const kept = context.files.includes(path)
			let report: unknown

			try {
				report = kept ? JSON.parse(await context.read(path)) : undefined
			} catch {
				report = undefined
			}

			problems.push(
				...partReportProblems(report, task.id ?? '', subtask).map(
					(text) => `${where}is done, and ${text}`,
				),
			)
		}
	}

	return problems
}

/**
 * `BRD-11`, `BRD-12` — a delivery's parts open one after the other, each on the
 * green gates of the one before.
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
					`has subtasks that are not a list of { part, status } — a part is ${PARTS.join(', ')}`,
				)
				continue
			}

			for (const problem of await partProblems(
				context,
				task,
				task.subtasks ?? [],
			)) {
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
