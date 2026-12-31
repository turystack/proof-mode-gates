/**
 * The board's shape, in one place.
 *
 * The board is `.board`, at the root of the repository: `board.json` says whose it is, and
 * `tasks/T-n.json` holds one task each, so two people never write to the same
 * file. It is the record of every task a project was built from, read by the gates, the selector and the docs' Board
 * tab. Each reader used to carry its own idea of a status, a phase or an
 * approval, and two ideas of one record drift the first time either is
 * touched — so the board's types and its legal moves live here and nowhere
 * else. What an id cited by a task looks like lives in `@/docs-ids.js`.
 */

import { parseId } from '@/docs-ids.js'

/** The six fields of a task's impact, in the order every reader lists them. */
export const IMPACT_FIELDS = [
	'data',
	'rules',
	'operations',
	'effects',
	'screens',
	'scheduled',
] as const

export type ImpactField = (typeof IMPACT_FIELDS)[number]

/**
 * The execution phases, in the fixed order `turystack-harness` runs them. The
 * frontend is not one: it comes validated from the Design, and `contract`
 * proves the real API equals what that frontend was validated against.
 */
export const PHASES = [
	'data',
	'domain',
	'routes',
	'async',
	'contract',
	'e2e',
] as const

export type Phase = (typeof PHASES)[number]

/** Which phases must show evidence when an impact field is non-empty. */
export const PHASES_BY_IMPACT: Record<ImpactField, Phase[]> = {
	data: [
		'data',
	],
	effects: [
		'domain',
		'async',
	],
	operations: [
		'domain',
		'routes',
		'contract',
	],
	rules: [
		'domain',
	],
	scheduled: [
		'async',
	],
	screens: [
		'contract',
		'e2e',
	],
}

/** The phases an impact implies, in execution order. */
export function phasesFor(impact: Impact | undefined): Phase[] {
	const needed = new Set<Phase>()

	for (const field of IMPACT_FIELDS) {
		if ((impact?.[field] ?? []).length > 0) {
			for (const phase of PHASES_BY_IMPACT[field]) {
				needed.add(phase)
			}
		}
	}

	return PHASES.filter((phase) => needed.has(phase))
}

/** The board's statuses, in the order the board page lists its columns. */
export const STATUSES = [
	'open',
	'doing',
	'blocked',
	'done',
	'superseded',
] as const

export type Status = (typeof STATUSES)[number]

export const BOARD_SCHEMA = 'turystack.board/3'

/**
 * What a task reaches, by name: what the board page prints on a card and
 * filters by. The impact says it in the product's words; this says where.
 */
export const TOUCH_FIELDS = [
	'apps',
	'apis',
	'domains',
	'consumers',
	'schedules',
	'events',
] as const

export type TouchField = (typeof TOUCH_FIELDS)[number]

/** Where the test of a case stands. */
export const CASE_STATES = [
	'planned',
	'passed',
	'failed',
] as const

/** What shows a task working, and the files each kind is kept as. */
export const EVIDENCE_EXTENSIONS = {
	gif: [
		'gif',
		'webp',
	],
	image: [
		'jpg',
		'png',
		'webp',
	],
	video: [
		'mp4',
		'webm',
	],
} as const

export type EvidenceKind = keyof typeof EVIDENCE_EXTENSIONS

/** `file` and `poster` are relative to the board's folder. */
export type Evidence = {
	caption?: string
	file?: string
	kind?: string
	poster?: string
}

/** What a person answered on the bar; `default` is a rule nobody is asked about. */
export type CaseAnswer = 'default' | 'missing' | 'pending' | 'right' | 'wrong'

/**
 * A case of a task. One a screen brought names where its answer is (`from`)
 * and nothing else of it is written on the board: the text, the ids and the
 * answer are read from that file ({@link CASE_REF}). One with no screen
 * carries its own `text` and `proves`.
 */
export type Case = {
	/** Read from the file `from` names; never written on the board. */
	answer?: CaseAnswer
	from?: string
	id?: string
	level?: string
	proves?: string | null
	state?: string
	/** The file of the test that proves it, from the repository's root. */
	test?: string
	text?: string
}

export type Impact = Partial<Record<ImpactField, string[]>>

export type HistoryEntry = {
	at?: string
	by?: string
	status?: string
}

export type Delivery = {
	at?: string
	report?: string
	/** What `turystack-code-review` answered, as JSON (`HRN-51`). */
	review?: string
	specHash?: string
}

/** The parts of a delivery, in the order the work goes through them. */
export const PARTS = [
	'contract',
	'frontend-draft',
	'backend',
	'frontend',
	'e2e',
] as const

export type Part = (typeof PARTS)[number]

/** Where one part of a delivery stands. A question holds the agent, not the part. */
export const PART_STATUSES = [
	'open',
	'doing',
	'done',
] as const

/**
 * One item of a delivery: the contract, a piece of the code or the proof. Who
 * leads it, what it waits for and where its report is all follow from `part`, so
 * none of them is written on the board. `id`, `title` and `places` are owed when
 * the part has several items (`@/items.js`).
 */
export type Subtask = {
	doneAt?: string
	/** `T-48.2`: the task, and the place in this list. */
	id?: string
	part?: string
	/** The folders only this piece writes while others are at work. */
	places?: string[]
	startedAt?: string
	status?: string
	/** What it delivers, in the product's words. */
	title?: string
}

/**
 * How the person takes part: `together`, the contract and the screen are made in
 * the conversation and validated there; `talk`, they decide what it does, say
 * yes once, and validate the screen at the end.
 */
export const MODES = [
	'together',
	'talk',
] as const

/** What a task reaches, as `turystack-product-discovery` measures it. */
export const SIZES = [
	'small',
	'medium',
	'large',
] as const

export type Task = {
	/** A person approved the list this task is on, once, cases included (`BRD-8`). */
	approvedAt?: string | null
	approvedBy?: string | null
	blockedBy?: string | null
	cases?: Case[]
	/** A person's yes to changing the frozen contract in this task (`HRN-39`). */
	contractChangeApprovedAt?: string | null
	contractChangeApprovedBy?: string | null
	covers?: string[]
	deliveries?: Delivery[]
	dependsOn?: string[]
	/** A person validated the docs and the running frontend (`HRN-38`). */
	designValidatedAt?: string | null
	designValidatedBy?: string | null
	/** The commit they said yes on: what the contract is frozen at. */
	designValidatedCommit?: string | null
	/** The row the discovery left in the docs: `<page>#<first cell>`. */
	discovery?: string
	evidence?: Evidence[]
	history?: HistoryEntry[]
	id?: string
	impact?: Impact
	intent?: string
	/** A name that groups deliveries, and nothing more. */
	milestone?: string
	mode?: string
	/** The git `user.name` of who answers for it; never an e-mail. */
	owner?: string
	size?: string
	status?: string
	/** The parts of a delivery; a small change is one flat task, without them. */
	subtasks?: Subtask[]
	supersededBy?: string | null
	title?: string
	touches?: Partial<Record<TouchField, string[]>>
}

export type Board = {
	project?: string
	schema?: string
	tasks?: Task[]
}

/** A task id: `T-n`, n a positive number written with no leading zero. */
export const TASK_ID = /^T-[1-9]\d*$/

/** The file of a task, named by its id. */
export const TASK_FILE = /^(T-[1-9]\d*)\.json$/

/** A test case id, global to the board: `TC-n`. */
export const CASE_ID = /^TC-[1-9]\d*$/

/** The levels a case is proven at. */
export const CASE_LEVELS = [
	'unit',
	'database',
	'component',
	'e2e',
] as const

/**
 * Where a case was answered: the file the review bar writes, `#`, the case's
 * id in it — `.review/cases/orders.json#refund-partial`.
 */
export const CASE_REF =
	/^(?!\/)(?!.*\.\.)([^#]+\.json)#([A-Za-z0-9][A-Za-z0-9._-]*)$/

/**
 * The only legal moves of a task (decision D2). `done` and `superseded` are
 * terminal: a change to delivered work is a new task, never a reopened one.
 */
export const TRANSITIONS: Record<Status, readonly Status[]> = {
	blocked: [
		'open',
		'doing',
		'superseded',
	],
	doing: [
		'blocked',
		'done',
		'superseded',
	],
	done: [],
	open: [
		'doing',
		'blocked',
		'superseded',
	],
	superseded: [],
}

/** `T-12` → 12, for ordering; anything else sorts after every numbered task. */
export function taskNumber(id: string | undefined): number {
	const match = /^T-(\d+)$/.exec(id ?? '')

	return match ? Number(match[1]) : Number.POSITIVE_INFINITY
}

export function byTaskId(left: Task, right: Task): number {
	const numberOrder = taskNumber(left.id) - taskNumber(right.id)

	if (numberOrder) {
		return numberOrder
	}

	// Code-point order, not locale order: the same board sorts the same
	// way on every machine.
	return (left.id ?? '') < (right.id ?? '')
		? -1
		: (left.id ?? '') > (right.id ?? '')
			? 1
			: 0
}

/** The delivery a task was last closed by. Deliveries are append-only. */
export function lastDelivery(task: Task): Delivery | undefined {
	const deliveries = task.deliveries ?? []

	return deliveries[deliveries.length - 1]
}

/**
 * An ISO date — `2026-10-03` — or an ISO instant, that names a real day.
 *
 * History, approvals and deliveries are compared as text, which only orders
 * them correctly while every one of them is ISO. `yesterday` sorts after every
 * date there is.
 */
export function isIsoDate(value: unknown): value is string {
	if (typeof value !== 'string') {
		return false
	}

	const match =
		/^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(
			value,
		)

	if (!match) {
		return false
	}

	const day = new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]))

	const sameYear = day.getUTCFullYear() === +match[1]

	if (!sameYear) {
		return false
	}

	const sameMonth = day.getUTCMonth() === +match[2] - 1

	if (!sameMonth) {
		return false
	}

	const sameDate = day.getUTCDate() === +match[3]

	return sameDate
}

/**
 * When work on a task started: the first history entry whose status is
 * `doing` or `done` (D2). A task that went straight to `done` started there.
 */
export function startOf(task: Task): string | undefined {
	return startEntry(task)?.at
}

function startEntry(task: Task): HistoryEntry | undefined {
	const history = task.history
	const hasHistory = Array.isArray(history)

	return (hasHistory ? history : []).find(
		(entry) => entry?.status === 'doing' || entry?.status === 'done',
	)
}

/** A signature: text naming somebody, not a blank and not a flag. */
export function isSignature(value: unknown): value is string {
	if (typeof value !== 'string') {
		return false
	}

	const trimmed = value.trim()

	return trimmed !== ''
}

/** Whether a person validated the Design this task comes from. */
export function designValidated(task: Task | undefined): boolean {
	const signed = isSignature(task?.designValidatedBy)

	if (!signed) {
		return false
	}

	const dated = isIsoDate(task?.designValidatedAt)

	return dated
}

/**
 * Whether this task goes through the Design: what it changes reaches a screen or
 * the API. A worker or an internal rule does not (`HRN-36`).
 */
export function needsDesign(task: Task): boolean {
	return (
		(task.impact?.screens ?? []).length > 0 ||
		(task.impact?.operations ?? []).length > 0
	)
}

/**
 * Whether a person signed a change to the frozen contract for this task.
 * Unlike the plan's, this approval comes mid-task, so its date is not compared
 * with the start.
 */
export function contractChangeApproved(task: Task | undefined): boolean {
	const signed = isSignature(task?.contractChangeApprovedBy)

	if (!signed) {
		return false
	}

	const dated = isIsoDate(task?.contractChangeApprovedAt)

	return dated
}

/** Whether a person approved the list this task is on. */
export function isApproved(task: Task | undefined): boolean {
	const signed = isSignature(task?.approvedBy)

	if (!signed) {
		return false
	}

	return isIsoDate(task?.approvedAt)
}

/**
 * The impact as the phases read it: its `rules`, when the task does not list
 * them, are the rule ids among what it covers.
 */
export function impactOf(task: Task | undefined): Impact | undefined {
	const impact = task?.impact

	if (impact === null || typeof impact !== 'object' || impact.rules) {
		return impact
	}

	const covers = task?.covers
	const coversIsList = Array.isArray(covers)

	return {
		...impact,
		rules: (coversIsList ? covers : []).filter((id) => {
			const parsed = typeof id === 'string' ? parseId(id) : undefined

			return parsed?.kind === 'rule'
		}),
	}
}

/**
 * What is wrong with the signature of a started task: a name, a date, and a
 * date no later than the start. An approval after the fact is a description.
 */
export function approvalProblems(
	task: Task,
	started: string | undefined = startOf(task),
): string[] {
	const { approvedAt: at, approvedBy: by } = task
	const status = task.status ?? 'unset'
	const signed = isSignature(by)

	if (!signed) {
		return [
			`is ${status} and nobody approved the list it is on — the change started before anyone said it was the right one`,
		]
	}

	if (at === null || at === undefined || at === '') {
		return [
			`is ${status} and its approval has no date — nobody can tell whether it came before the work`,
		]
	}

	const dated = isIsoDate(at)

	if (!dated) {
		return [
			`approved on ${JSON.stringify(at)}, which is not an ISO date`,
		]
	}

	const startedOnIsoDate = isIsoDate(started)

	if (!startedOnIsoDate) {
		return []
	}

	// A day is written where the person is, and an instant in UTC: the latest day
	// it was anywhere is fourteen hours ahead.
	const startDay =
		started.length > 10
			? new Date(Date.parse(started) + 14 * 3_600_000).toISOString()
			: started
	const approvedLate = at.slice(0, 10) > startDay.slice(0, 10)

	return approvedLate
		? [
				`approved on ${at}, after work started on ${started} — an approval after the fact is a description`,
			]
		: []
}
