import {
	designValidated,
	type HistoryEntry,
	isApproved,
	needsDesign,
	PARTS,
	type Part,
	type Subtask,
	startOf,
	type Task,
} from '@/board-model.js'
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
	/** The rungs that prove it, on what the part changed; format, lint and coverage wait for the delivery's own run. */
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
			'e2e',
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
		title: 'screen E2E',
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

/** `backend` → 3: the number a person knows the part by. */
export function partNumber(part: Part): number {
	return PARTS.indexOf(part) + 1
}

export function isPart(value: unknown): value is Part {
	return (PARTS as readonly unknown[]).includes(value)
}

export function isDelivery(task: Task | undefined): boolean {
	return task?.subtasks !== undefined
}

/**
 * The parts a delivery has, from what it changes. A screen that waits for no
 * contract has no draft: it is made once.
 */
export function partsFor(task: Task): Part[] {
	const has = (field: 'data' | 'effects' | 'operations' | 'scheduled') =>
		(task.impact?.[field] ?? []).length > 0
	const screens = (task.impact?.screens ?? []).length > 0
	const contract = has('operations')
	const server = contract || has('data') || has('effects') || has('scheduled')
	const present: Record<Part, boolean> = {
		backend: server || !screens,
		contract,
		e2e: screens,
		frontend: screens,
		'frontend-draft': screens && contract,
	}

	return PARTS.filter((part) => present[part])
}

export function subtaskOf(task: Task, part: Part): Subtask | undefined {
	return task.subtasks?.find((subtask) => subtask.part === part)
}

/** The parts this one still waits for. */
export function waitingOn(task: Task, part: Part): Part[] {
	return PART_RULES[part].after.filter((before) => {
		const subtask = subtaskOf(task, before)

		return subtask !== undefined && subtask.status !== 'done'
	})
}

/** The parts another task never holds: the contract comes first, with the draft (`HRN-59`). */
const FREE: readonly Part[] = [
	'contract',
	'frontend-draft',
]

/**
 * The tasks of `dependsOn` that hold this part (`HRN-59`): the frontend waits for
 * their contract alone, or for the whole of one that has none, the rest for the
 * whole of each. A task that is replaced
 * or not on the board is never ready.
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

		const contract = subtaskOf(other, 'contract')
		const contractReady = part === 'frontend' && contract?.status === 'done'

		return other.status !== 'done' && !contractReady
	})
}

/** Whether all this part waits for in that task is its contract. */
export function waitsForContract(
	tasks: Task[],
	part: Part,
	id: string,
): boolean {
	const other = tasks.find((candidate) => candidate.id === id)

	return (
		part === 'frontend' &&
		other !== undefined &&
		subtaskOf(other, 'contract') !== undefined
	)
}

/** `T-3`, or `T-3 contract` for the part that waits for nothing else of it. */
export function heldText(tasks: Task[], part: Part, ids: string[]): string {
	return ids
		.map((id) => (waitsForContract(tasks, part, id) ? `${id} contract` : id))
		.join(' and ')
}

/** The open parts that nothing holds: not a part, not a person, not another task. */
export function startableParts(tasks: Task[], task: Task): Part[] {
	return (task.subtasks ?? []).flatMap(({ part, status }) => {
		const open = isPart(part) && status === 'open'

		return open &&
			partStartProblems(task, part).length === 0 &&
			heldBy(tasks, task, part).length === 0
			? [
					part,
				]
			: []
	})
}

/** `backend after T-3`: the first open part another task holds. */
export function heldNote(tasks: Task[], task: Task): string | undefined {
	return (task.subtasks ?? []).flatMap(({ part, status }) => {
		const held =
			isPart(part) && status === 'open' ? heldBy(tasks, task, part) : []

		return isPart(part) && held.length > 0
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

/** Why this part may not start, or nothing when it may. */
export function partStartProblems(task: Task, part: Part): string[] {
	const waiting = waitingOn(task, part)

	return [
		...(waiting.length > 0
			? [
					`it starts after ${waiting.join(' and ')}, with the gates of each green`,
				]
			: []),
		...owedByPerson(task, part).map((owed) => `${owed} comes first`),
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
 * The part starts, on the board. Starting one that was done reopens it: what was
 * built on it was proved against something that is about to change.
 */
export function startPart(task: Task, part: Part, at: string): void {
	const after = partsAfter(part)

	for (const subtask of task.subtasks ?? []) {
		const isThis = subtask.part === part
		const builtOnIt = after.some((later) => later === subtask.part)

		if (isThis || builtOnIt) {
			subtask.status = isThis ? 'doing' : 'open'
			delete subtask.doneAt
			delete subtask.startedAt
		}

		if (isThis) {
			subtask.startedAt = at
		}
	}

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

export function finishPart(task: Task, part: Part, at: string): void {
	const subtask = subtaskOf(task, part)

	if (subtask) {
		subtask.status = 'done'
		subtask.doneAt = at
	}
}
