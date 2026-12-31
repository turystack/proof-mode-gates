import {
	designValidated,
	type HistoryEntry,
	isApproved,
	needsDesign,
	PARTS,
	type Part,
	startOf,
	type Task,
} from '@/board-model.js'
import { type Item, isPiece, itemName, itemNamed, itemsOf } from '@/items.js'
import { sharedPlace } from '@/places.js'
import type { AgentId } from '@/run-model.js'

/**
 * A delivery and its parts: which ones it has, what each waits for, and what a
 * person owes before each. The gate, `run-event` and the panel all read it from
 * here, so what one refuses the others call by the same name.
 */

type PartRule = {
	/** The parts that are `done` before this one starts. */
	after: readonly Part[]
	/** The agent that answers for it, whoever else works on it. */
	lead: AgentId
	/** The rungs that prove it, on what the part changed; format, lint and coverage wait for the delivery's own run, and no E2E closes a piece. */
	rungs: readonly string[]
	title: string
}

export const PART_RULES: Record<Part, PartRule> = {
	backend: {
		after: [
			'contract',
		],
		lead: 'framer',
		rungs: [
			'typecheck',
			'structure',
			'test',
		],
		title: 'backend',
	},
	contract: {
		after: [],
		lead: 'framer',
		rungs: [
			'typecheck',
			'structure',
		],
		title: 'contract',
	},
	e2e: {
		after: [
			'backend',
			'frontend',
		],
		lead: 'commissioner',
		rungs: [
			'e2e',
		],
		title: 'E2E and proofs',
	},
	frontend: {
		after: [
			'contract',
			'frontend-draft',
		],
		lead: 'finisher',
		rungs: [
			'typecheck',
			'structure',
			'test',
		],
		title: 'frontend',
	},
	'frontend-draft': {
		after: [],
		lead: 'finisher',
		rungs: [
			'typecheck',
			'structure',
		],
		title: 'frontend without contract',
	},
}

/** What the item delivers, or what its part is called. */
export function itemTitle({ part, title }: Item): string {
	return title ?? PART_RULES[part].title
}

export function isDelivery(task: Task | undefined): boolean {
	return task?.subtasks !== undefined
}

/**
 * The parts a delivery has, each with one item or more, from what it changes. The
 * draft is the screen of a conversation, `together`: in `talk`, or with no
 * contract to wait for, the screen is made once. What only
 * changes data or a rule is proved by its own tests, and has no E2E.
 */
export function partsFor(task: Task): Part[] {
	const has = (field: 'data' | 'effects' | 'operations' | 'scheduled') =>
		(task.impact?.[field] ?? []).length > 0
	const screens = (task.impact?.screens ?? []).length > 0
	const contract = has('operations')
	const reached = contract || has('effects') || has('scheduled')
	const server = reached || has('data')
	const present: Record<Part, boolean> = {
		backend: server || !screens,
		contract,
		e2e: screens || reached,
		frontend: screens,
		'frontend-draft': screens && contract && task.mode === 'together',
	}

	return PARTS.filter((part) => present[part])
}

/** The items this part still waits for: a piece the contract, the proof every piece. */
export function waitingOn(task: Task, part: Part): Item[] {
	return itemsOf(task).filter(
		(item) =>
			PART_RULES[part].after.includes(item.part) && item.status !== 'done',
	)
}

/** The other items at work now that write a folder of this one. */
export function crossingItems(task: Task, item: Item): Item[] {
	const name = itemName(task, item)

	return itemsOf(task).filter(
		(other) =>
			itemName(task, other) !== name &&
			other.status === 'doing' &&
			sharedPlace(item.places ?? [], other.places ?? []) !== undefined,
	)
}

/** The parts another task never holds: the contract comes first, with the draft (`HRN-59`). */
const FREE: readonly Part[] = [
	'contract',
	'frontend-draft',
]

/** Whether all the code of a delivery is done: only its proof is left. */
function isBuilt(task: Task): boolean {
	const items = itemsOf(task)

	return (
		items.length > 0 &&
		items.every(({ part, status }) => part === 'e2e' || status === 'done')
	)
}

/** What a part waits for in a task it depends on, when it is not the whole task. */
export function neededOf(
	tasks: Task[],
	part: Part,
	id: string,
): 'code' | 'contract' | undefined {
	const other = tasks.find((candidate) => candidate.id === id)
	const items = other ? itemsOf(other) : []
	const hasContract = items.some((item) => item.part === 'contract')

	if (part === 'frontend' && hasContract) {
		return 'contract'
	}

	return isPiece(part) && items.length > 0 ? 'code' : undefined
}

/**
 * The tasks of `dependsOn` that hold this part (`HRN-59`): the frontend waits for
 * their contract alone, a piece for their code, and the proof for the whole of
 * each. A task that is replaced or not on the board is never ready.
 */
export function heldBy(tasks: Task[], task: Task, part: Part): string[] {
	const isList = Array.isArray(task.dependsOn)

	if (!isList || FREE.includes(part) || inConversation(task, part)) {
		return []
	}

	return (task.dependsOn ?? []).filter((id) => {
		const other = tasks.find((candidate) => candidate.id === id)

		if (!other || other.status === 'superseded') {
			return true
		}

		const needed = neededOf(tasks, part, id)
		const contract = itemsOf(other).find((item) => item.part === 'contract')
		const isReady =
			(needed === 'contract' && contract?.status === 'done') ||
			(needed === 'code' && isBuilt(other))

		return other.status !== 'done' && !isReady
	})
}

/** `T-3`, `T-3 contract` or `T-3 code`: what is waited for in each. */
export function heldText(tasks: Task[], part: Part, ids: string[]): string {
	return ids
		.map((id) =>
			[
				id,
				neededOf(tasks, part, id),
			]
				.filter(Boolean)
				.join(' '),
		)
		.join(' and ')
}

/** The open items that nothing holds: not an item, not a person, not another task. */
export function startableItems(tasks: Task[], task: Task): Item[] {
	return itemsOf(task).filter(
		(item) =>
			item.status === 'open' &&
			itemStartProblems(task, item).length === 0 &&
			heldBy(tasks, task, item.part).length === 0,
	)
}

/** `backend after T-3 code`: the first open part another task holds. */
export function heldNote(tasks: Task[], task: Task): string | undefined {
	return itemsOf(task).flatMap(({ part, status }) => {
		const held = status === 'open' ? heldBy(tasks, task, part) : []

		return held.length > 0
			? [
					`${PART_RULES[part].title} after ${heldText(tasks, part, held)}`,
				]
			: []
	})[0]
}

/** What the lists say of a contract nobody started, which comes before the rest. */
export const CONTRACT_READY = 'contract ready to start'

function isBuiltOn(part: Part, base: Part): boolean {
	return PART_RULES[part].after.some(
		(before) => before === base || isBuiltOn(before, base),
	)
}

/** Every part built on this one, however far. */
export function partsAfter(part: Part): Part[] {
	return PARTS.filter((candidate) => isBuiltOn(candidate, part))
}

/**
 * Whether a part is the conversation itself: in `together`, the contract and the
 * draft. A screen that waits for no contract has no draft, so there it is the
 * screen that the person validates.
 */
export function inConversation(task: Task, part: string | undefined): boolean {
	const draft = partsFor(task).includes('frontend-draft')
		? 'frontend-draft'
		: 'frontend'

	return task.mode === 'together' && (part === 'contract' || part === draft)
}

/**
 * When the work a person approves first started. In `together` that is after the
 * conversation, with the backend or the complete frontend.
 */
export function buildStartOf(task: Task): string | undefined {
	const delivery = isDelivery(task)

	if (!delivery || task.mode !== 'together') {
		return startOf(task)
	}

	return (task.subtasks ?? [])
		.filter(({ part }) => !inConversation(task, part))
		.flatMap(({ startedAt }) => startedAt ?? [])
		.sort()[0]
}

/** Whether the work a person approves has started, on any task. */
export function buildStarted(task: Task): boolean {
	if (task.status === 'done') {
		return true
	}

	const delivery = isDelivery(task)

	if (delivery && task.mode === 'together') {
		return buildStartOf(task) !== undefined
	}

	return task.status === 'doing'
}

/**
 * Whether a person owes this task the validation of its screen now. In `talk` it
 * comes at the end, and only for a screen.
 */
export function designOwed(task: Task): boolean {
	const validated = designValidated(task)

	if (validated) {
		return false
	}

	const delivery = isDelivery(task)

	if (delivery && task.mode === 'talk') {
		return task.status === 'done' && (task.impact?.screens ?? []).length > 0
	}

	return buildStarted(task) && needsDesign(task)
}

/** The cases a task owes before any code, answered by the person (`BRD-5`, `BRD-6`). */
function casesOwed(task: Task): string[] {
	const cases = task.cases ?? []
	const unanswered = cases.filter(
		({ answer }) =>
			answer === 'missing' || answer === 'pending' || answer === 'wrong',
	)

	if (cases.length === 0) {
		return [
			'the test cases, and it has none',
		]
	}

	return task.mode === 'together' && unanswered.length > 0
		? [
				`the answer to ${unanswered.map(({ id }) => id).join(', ')}, on the bar`,
			]
		: []
}

/** What a person still has to say before this part starts. */
export function owedByPerson(task: Task, part: Part): string[] {
	const conversing = inConversation(task, part)

	if (conversing) {
		return []
	}

	const approved = isApproved(task)
	const validated = designValidated(task)
	const beforeTheBuild = task.mode === 'together' && needsDesign(task)

	return [
		...(approved
			? []
			: [
					'the approval of the list',
				]),
		...(beforeTheBuild && !validated
			? [
					'the validation of the screen and the contract',
				]
			: []),
		...casesOwed(task),
	]
}

/** Why this item may not start, or nothing when it may. */
export function itemStartProblems(task: Task, item: Item): string[] {
	const waiting = waitingOn(task, item.part)

	return [
		...(waiting.length > 0
			? [
					`it starts after ${waiting.map((before) => itemName(task, before)).join(' and ')}, with the gates of each green`,
				]
			: []),
		...crossingItems(task, item).map(
			(other) =>
				`${itemName(task, other)} is doing and writes in the same place, ${sharedPlace(item.places ?? [], other.places ?? [])}`,
		),
		...owedByPerson(task, item.part).map((owed) => `${owed} comes first`),
	]
}

/**
 * The day is the one on the wall: the other dates of the task are written by who
 * reads it there, and at night the UTC day is already the next one. The same day
 * as the last entry keeps its order only when written as it was.
 */
function historyDate(history: HistoryEntry[], at: string): string {
	const last = history[history.length - 1]?.at ?? ''
	const day = new Date(at)
	const local = [
		day.getFullYear(),
		day.getMonth() + 1,
		day.getDate(),
	]
		.map((part) => String(part).padStart(2, '0'))
		.join('-')

	return last.length > 10 ? at : local
}

/**
 * The item starts, on the board. Starting one that was done reopens it: what was
 * built on it was proved against something that is about to change.
 */
export function startItem(task: Task, name: string, at: string): void {
	const started = itemNamed(task, name)

	if (!started) {
		return
	}

	const after = partsAfter(started.part)

	for (const item of itemsOf(task)) {
		const isThis = item === started

		if (isThis || after.includes(item.part)) {
			item.status = isThis ? 'doing' : 'open'
			delete item.doneAt
			delete item.startedAt
		}
	}

	started.startedAt = at

	if (task.status !== 'doing') {
		const history = task.history ?? []

		task.history = [
			...history,
			{
				at: historyDate(history, at),
				by: 'harness',
				status: 'doing',
			},
		]
		task.status = 'doing'
		task.blockedBy = null
	}
}

export function finishItem(task: Task, name: string, at: string): void {
	const item = itemNamed(task, name)

	if (item) {
		item.status = 'done'
		item.doneAt = at
	}
}
