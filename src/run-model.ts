import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
	link,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	stat,
	unlink,
	writeFile,
} from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import {
	contractChangeApproved,
	designValidated,
	IMPACT_FIELDS,
	type Impact,
	type ImpactField,
	isIsoDate,
	PARTS,
	type Part,
	PHASES_BY_IMPACT,
	type Phase,
	type Task,
} from '@/board-model.js'
import { ITEM_ID, itemName, itemsOf } from '@/items.js'
import { PART_RULES } from '@/parts.js'
import type { CheckContext } from '@/types.js'

import { readBoard, tasksOf } from '@/checks/harness.js'
import {
	BOARD_DIRECTORY,
	BOARD_FILE,
	isEntitySchema,
	isRouteContract,
	RUNS_DIRECTORY,
	TASKS_DIRECTORY,
} from '@/checks/project-root.js'
import { answeredCases } from '@/checks/review-cases.js'

/**
 * Who is working and on what, in one place.
 *
 * `turystack-harness` › `05-implementation.md` hands each part of the work to
 * one named agent, and a person wants to see them at work. What they see must
 * not live in a chat: a status written from memory drifts from the disk,
 * scrolls away and dies with the session. So a run is a file,
 * `.board/runs/<id>/run.json`, and every reader (the `status` command and the
 * `run-consistent` gate) takes its types and its rules from here.
 * Two ideas of when an agent "passed" is how a gate and a panel come to
 * disagree.
 */

export const RUN_SCHEMA = 'turystack.run/1'

/**
 * Three cycles: the third routed failure stops the run at pending-hitl
 * (`HRN-30`) — nothing is tried a fourth time without a person.
 */
export const MAX_CYCLES = 3

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * The agents of the harness, by the names the owner gave them, in the order
 * the work goes through them. The Foreman is the main session: it hands the
 * work out and writes no code.
 */
export const AGENTS = [
	{
		id: 'foreman',
		name: 'Foreman',
		phase: 'coordination',
	},
	{
		id: 'architect',
		name: 'Architect',
		phase: 'product',
	},
	{
		id: 'mason',
		name: 'Mason',
		phase: 'data',
	},
	{
		id: 'framer',
		name: 'Framer',
		phase: 'domain',
	},
	{
		id: 'plumber',
		name: 'Plumber',
		phase: 'routes, events',
	},
	{
		id: 'inspector',
		name: 'Inspector',
		phase: 'security',
	},
	{
		id: 'surveyor',
		name: 'Surveyor',
		phase: 'contract',
	},
	{
		id: 'finisher',
		name: 'Finisher',
		phase: 'screens',
	},
	{
		id: 'commissioner',
		name: 'Commissioner',
		phase: 'e2e',
	},
	{
		id: 'certifier',
		name: 'Certifier',
		phase: 'review',
	},
] as const

export type AgentId = (typeof AGENTS)[number]['id']

export const AGENT_IDS: readonly AgentId[] = AGENTS.map((agent) => agent.id)

/**
 * What the Framer may also do itself on a change too small for one agent each.
 * It then owes the proof of every part it covers.
 */
export const COVERABLE: readonly AgentId[] = [
	'mason',
	'plumber',
	'surveyor',
]

export const AGENT_STATUSES = [
	'pending',
	'running',
	'passed',
	'failed',
	'blocked',
	'n/a',
] as const

export type AgentStatus = (typeof AGENT_STATUSES)[number]

export const RUN_STATUSES = [
	'running',
	'blocked',
	'pending-hitl',
	'done',
] as const

export type RunStatus = (typeof RUN_STATUSES)[number]

export const EVIDENCE_KINDS = [
	'test',
	'gate',
	'report',
	'capture',
] as const

export type EvidenceKind = (typeof EVIDENCE_KINDS)[number]

/**
 * What the timeline records. The contract's list plus `evidence` and `block`:
 * both are moves a person reading the timeline needs to see, and filing them
 * under another kind would make the timeline lie about what happened. And
 * `resume`: the person's decision that let a `pending-hitl` run move again.
 */
export const EVENT_KINDS = [
	'start',
	'rung',
	'evidence',
	'finish',
	'fail',
	'route',
	'block',
	'question',
	'answer',
	'gap',
	'scope',
	'na',
	'close',
	'resume',
	'rebase',
] as const

export type EventKind = (typeof EVENT_KINDS)[number]

/** The statuses that owe a reason: a person reading the panel asks "why". */
export const NEEDS_REASON: readonly AgentStatus[] = [
	'failed',
	'blocked',
	'n/a',
]

export type RungRecord = {
	at: string
	command: string
	exit: number
	name: string
}

export type Evidence = {
	/** When it was recorded — what ties it to one attempt of the agent. */
	at: string
	kind: EvidenceKind
	ref: string
}

export type AgentRun = {
	/** Parts of other agents this one does itself, on a small change. */
	covers?: AgentId[]
	/** What it was given to do, in a few words: the panel shows it. */
	doing?: string
	ended_at?: string
	evidence: Evidence[]
	/** Globs this agent may write — its slice of the plan (`HRN-34`). */
	files: string[]
	id: AgentId
	/** Which item of the part, `T-48.2`, when the part has several. */
	item?: string
	/** The part of the delivery it is on, when the task has parts. */
	part?: Part
	phase: string
	reason?: string
	/** Where this agent sent its failure: the owner of the root cause. */
	returned_to?: AgentId
	rungs: RungRecord[]
	started_at?: string
	status: AgentStatus
}

export type Question = {
	answer?: string
	/** Agents, or items of a delivery: `finisher` is every Finisher, `T-48.3` one. */
	blocks: string[]
	/** The docs id the answer became — `SALES-9` — once it is written down. */
	decided_as?: string
	id: string
	options: string[]
	status: 'open' | 'answered'
	text: string
}

export type Gap = {
	needed_by: AgentId
	status: 'open' | 'closed'
	symbol: string
}

export type OutOfScope = {
	agent: AgentId
	at: string
	decision: 'accepted' | 'reverted' | null
	file: string
	/** Which item the agent was on, when the part has several. */
	item?: string
}

export type RunEvent = {
	agent: AgentId
	at: string
	/** Which item the agent was on, when the part has several. */
	item?: string
	kind: EventKind
	message: string
}

export type Run = {
	agents: AgentRun[]
	/** What the work's branch is measured against for out-of-scope files. */
	base: string
	/**
	 * Where HEAD left `base` when the run started (or was last rebased).
	 * Kept because the base ref may not outlive the run: a merged pull
	 * request's branch is deleted, and the stack above it still needs a
	 * point to measure from.
	 */
	base_sha: string
	branch: string
	cycle: number
	/** The task has parts: they say who waits for whom, not the agents' order. */
	delivery?: boolean
	ended_at?: string
	events: RunEvent[]
	gaps: Gap[]
	out_of_scope: OutOfScope[]
	pr: string | null
	questions: Question[]
	schema: typeof RUN_SCHEMA
	started_at: string
	status: RunStatus
	/** `T-n`, a task of the board, or `W-n`, work that has none. */
	task: string
	/** What the work is, when no task of the board says it. */
	title?: string
}

export const QUESTION_ID = /^Q-[1-9]\d*$/

/**
 * What a run is of: a task of the board, or work that has none (`W-n`), such as
 * a discovery, a defect, a change of look.
 */
export const RUN_ID = /^[TW]-[1-9]\d*$/

export function isBoardless(id: string): boolean {
	return id.startsWith('W-')
}

/** `.board/runs/<id>/run.json`, repository-relative. */
export function runPath(task: string): string {
	return `${RUNS_DIRECTORY}/${task}/run.json`
}

const RUN_FILE = new RegExp(
	`^${escapeRegExp(RUNS_DIRECTORY)}/([^/]+)/run\\.json$`,
)

/** A run file's path → its id, or undefined when the path is not one. */
export function taskOfRunPath(file: string): string | undefined {
	return RUN_FILE.exec(file)?.[1]
}

export function isAgentId(value: unknown): value is AgentId {
	if (typeof value !== 'string') {
		return false
	}

	return AGENT_IDS.includes(value as AgentId)
}

export function agentName(id: string): string {
	return AGENTS.find((agent) => agent.id === id)?.name ?? id
}

/** `Finisher`, or `Finisher (T-48.3)` when several may be at work. */
export function agentTitle({
	id,
	item,
}: Pick<AgentRun, 'id' | 'item'>): string {
	return item ? `${agentName(id)} (${item})` : agentName(id)
}

/** An event of an agent, saying its item when the part has several. */
export function eventOf(
	{ id, item }: Pick<AgentRun, 'id' | 'item'>,
	at: string,
	kind: EventKind,
	message: string,
): RunEvent {
	return {
		agent: id,
		at,
		...(item
			? {
					item,
				}
			: {}),
		kind,
		message,
	}
}

/** Whether an open question holds this agent, by its name or by its item. */
export function isHeldBy(
	{ blocks, status }: Question,
	{ id, item }: Pick<AgentRun, 'id' | 'item'>,
): boolean {
	return (
		status === 'open' &&
		(blocks.includes(id) || (item !== undefined && blocks.includes(item)))
	)
}

/** What a question may hold: an agent, or an item of a delivery. */
export function isBlockable(value: unknown): value is string {
	return isAgentId(value) || (typeof value === 'string' && ITEM_ID.test(value))
}

/**
 * A fresh run: every agent `pending`, cycle 1, one `start` event. The Architect
 * of a board's task is `n/a`: the product was decided before the task existed.
 */
export function newRun(
	task: string,
	branch: string,
	now: Date,
	base = 'main',
	baseSha = '0'.repeat(40),
): Run {
	const at = now.toISOString()
	const boardless = isBoardless(task)

	return {
		agents: AGENTS.map((agent) => ({
			evidence: [],
			files: [],
			id: agent.id,
			phase: agent.phase,
			rungs: [],
			...(agent.id === 'architect' && !boardless
				? {
						reason: 'decided before the task was written',
						status: 'n/a' as const,
					}
				: {
						status: 'pending' as const,
					}),
		})),
		base,
		base_sha: baseSha,
		branch,
		cycle: 1,
		events: [
			{
				agent: 'foreman',
				at,
				kind: 'start',
				message: `run started on ${branch}`,
			},
		],
		gaps: [],
		out_of_scope: [],
		pr: null,
		questions: [],
		schema: RUN_SCHEMA,
		started_at: at,
		status: 'running',
		task,
	}
}

/** The phases each agent works in; `e2e` is asked for by the screens alone. */
const PHASES_OF: Partial<Record<AgentId, Phase[]>> = {
	commissioner: [
		'e2e',
	],
	finisher: [
		'e2e',
	],
	framer: [
		'domain',
	],
	inspector: [
		'routes',
		'async',
	],
	mason: [
		'data',
	],
	plumber: [
		'routes',
		'async',
	],
	surveyor: [
		'contract',
	],
}

/** The impact fields that give an agent work; none for who the impact never decides. */
function fieldsCalling(id: AgentId): ImpactField[] {
	const phases = PHASES_OF[id] ?? []

	return IMPACT_FIELDS.filter((field) =>
		PHASES_BY_IMPACT[field].some((phase) => phases.includes(phase)),
	)
}

function notCalledReason(id: AgentId): string {
	const fields = fieldsCalling(id)
	const last = fields[fields.length - 1]
	const before = fields.slice(0, -1).join(', ')

	return `the task's impact has no ${before ? `${before} or ${last}` : last}`
}

function hasField(impact: Impact | undefined, field: ImpactField): boolean {
	return (impact?.[field] ?? []).length > 0
}

/**
 * Marks `n/a` who the impact of a flat task gives nothing to do, and returns
 * them. An impact that says nothing decides nothing, and the Certifier is never
 * among them: every delivery is reviewed.
 */
export function settleByImpact(
	run: Run,
	impact: Impact | undefined,
): AgentId[] {
	const saysNothing = !IMPACT_FIELDS.some((field) => hasField(impact, field))

	if (saysNothing || run.delivery || isBoardless(run.task)) {
		return []
	}

	const settled = run.agents.filter(({ id, status }) => {
		const fields = fieldsCalling(id)
		const called = fields.some((field) => hasField(impact, field))

		return status === 'pending' && fields.length > 0 && !called
	})

	for (const agent of settled) {
		agent.status = 'n/a'
		agent.reason = notCalledReason(agent.id)
	}

	return settled.map(({ id }) => id)
}

/** Who was `n/a` by the impact alone, and the impact now gives work to. */
export function calledSince(run: Run, impact: Impact | undefined): AgentRun[] {
	return run.agents.filter(({ id, reason, status }) => {
		const fields = fieldsCalling(id)
		const byImpact =
			status === 'n/a' && fields.length > 0 && reason === notCalledReason(id)

		return byImpact && fields.some((field) => hasField(impact, field))
	})
}

export function agentOf(run: Run, id: AgentId): AgentRun {
	const found = run.agents.find((agent) => agent.id === id)

	if (!found) {
		throw new Error(`${run.task} has no agent ${id} in its run.json`)
	}

	return found
}

/**
 * Who builds on whom. The backend runs in one line; the screens go beside it;
 * both meet in the E2E, and the review reads the whole.
 */
const FLOW: Partial<Record<AgentId, AgentId[]>> = {
	architect: [
		'mason',
		'finisher',
	],
	commissioner: [
		'certifier',
	],
	finisher: [
		'commissioner',
	],
	framer: [
		'plumber',
	],
	inspector: [
		'surveyor',
	],
	mason: [
		'framer',
	],
	plumber: [
		'inspector',
	],
	surveyor: [
		'commissioner',
	],
}

/**
 * Every agent whose work stands on this one's, in flow order.
 *
 * When a failure reopens the data, the routes' pass was earned on the old
 * schema; leaving it `passed` would let the run close on proof of code that no
 * longer exists.
 */
export function downstreamOf(id: AgentId): AgentId[] {
	const seen = new Set<AgentId>()
	const queue = [
		...(FLOW[id] ?? []),
	]

	while (queue.length > 0) {
		const next = queue.shift() as AgentId
		const visited = seen.has(next)

		if (!visited) {
			seen.add(next)
			queue.push(...(FLOW[next] ?? []))
		}
	}

	return AGENT_IDS.filter((candidate) => seen.has(candidate))
}

/** Every agent this one builds on, in flow order: the reverse of downstream. */
export function upstreamOf(id: AgentId): AgentId[] {
	return AGENT_IDS.filter((candidate) => downstreamOf(candidate).includes(id))
}

/**
 * Whether anybody gave this agent work. Outside the board, and on a delivery
 * led by one or two agents, the others are not part of it.
 */
export function isInvolved(run: Run, agent: AgentRun): boolean {
	const boardless = isBoardless(run.task)

	if (!boardless && !run.delivery) {
		return true
	}

	return (
		agent.status !== 'pending' ||
		agent.started_at !== undefined ||
		agent.reason !== undefined
	)
}

/** Every agent this one waits for: upstream, involved and not settled. */
export function waitsFor(run: Run, id: AgentId): AgentRun[] {
	if (run.delivery) {
		return []
	}

	return upstreamOf(id)
		.map((upstream) => agentOf(run, upstream))
		.filter((agent) => {
			if (agent.status === 'passed' || agent.status === 'n/a') {
				return false
			}

			return isInvolved(run, agent)
		})
}

/** Who answers for a part: its agent, or the one covering it. */
export function ownerOf(run: Run, id: AgentId): AgentRun {
	const covering = run.agents.find((agent) => agent.covers?.includes(id))

	return covering ?? agentOf(run, id)
}

/**
 * The time a command records, strictly after the run's last event.
 *
 * Proof is counted from an agent's `started_at`, and two commands landing in
 * the same millisecond would otherwise make last attempt's green rung look
 * like this attempt's. Events are append-only and now strictly ordered.
 */
export function stamp(run: Run, now: Date): string {
	const last = Date.parse(run.events[run.events.length - 1]?.at ?? '')
	const noEvent = Number.isNaN(last)
	const time = noEvent ? now.getTime() : Math.max(now.getTime(), last + 1)

	return new Date(time).toISOString()
}

/** The rungs and evidence of the agent's current attempt, and nothing older. */
export function currentAttempt(agent: AgentRun): {
	evidence: Evidence[]
	rungs: RungRecord[]
} {
	const since = agent.started_at ?? ''

	return {
		evidence: agent.evidence.filter((item) => (item.at ?? '') >= since),
		rungs: agent.rungs.filter((rung) => rung.at >= since),
	}
}

type Owed = {
	evidence: EvidenceKind[]
	rungs: string[]
}

/**
 * What each agent's `finish` must show, beyond green rungs and some evidence.
 *
 * A green `lint` proves nothing about a migration, so each agent names the
 * rung its part is proved by. The Plumber owes the `e2e` rung because that is
 * where the routes run, and the Surveyor because that is where the real OpenAPI
 * is compared with the contract. Whoever reads instead of writing (Architect,
 * Inspector, Certifier) leaves a report, and the gates of its part green.
 */
export const OWED: Partial<Record<AgentId, Owed>> = {
	architect: {
		evidence: [
			'report',
		],
		rungs: [
			'structure',
		],
	},
	certifier: {
		evidence: [
			'report',
		],
		rungs: [
			'structure',
		],
	},
	commissioner: {
		evidence: [],
		rungs: [
			'e2e',
		],
	},
	finisher: {
		evidence: [
			'capture',
		],
		rungs: [
			'test',
		],
	},
	framer: {
		evidence: [],
		rungs: [
			'test',
		],
	},
	inspector: {
		evidence: [
			'report',
		],
		rungs: [
			'structure',
		],
	},
	mason: {
		evidence: [],
		rungs: [
			'test',
		],
	},
	plumber: {
		evidence: [],
		rungs: [
			'e2e',
			'typecheck',
		],
	},
	surveyor: {
		evidence: [],
		rungs: [
			'e2e',
		],
	},
}

/**
 * What an agent owes: its own part, and every part it covers. Who helps on an
 * item owes only the rungs that prove the item: no E2E closes a piece.
 */
function owedBy(agent: AgentRun): Owed {
	const parts = [
		agent.id,
		...(agent.covers ?? []),
	].map((id) => OWED[id])
	const isOwed = (rung: string) =>
		agent.part === undefined || PART_RULES[agent.part].rungs.includes(rung)

	return {
		evidence: [
			...new Set(parts.flatMap((part) => part?.evidence ?? [])),
		],
		rungs: [
			...new Set(parts.flatMap((part) => part?.rungs ?? []).filter(isOwed)),
		],
	}
}

/**
 * The latest record of each rung name, in first-run order.
 *
 * A rung re-run after a fix replaces its red, it does not add to it: the
 * question `finish` asks is whether the agent's work is green *now*, and an
 * old red the agent already fixed is history, kept in `rungs` and the timeline.
 */
export function latestRungs(agent: AgentRun): RungRecord[] {
	const latest = new Map<string, RungRecord>()

	for (const rung of agent.rungs) {
		latest.delete(rung.name)
		latest.set(rung.name, rung)
	}

	return [
		...latest.values(),
	]
}

/**
 * Why an agent may not be `passed`, or nothing when it may (`HRN-33`).
 *
 * The rule is what makes `passed` a fact instead of a claim: a rung is a
 * command the runner itself executed, and its exit code is what the process
 * returned — no agent can type it. Evidence is required on top, because a run
 * of green commands that proves nothing in particular (`true`, an empty test
 * file) is still green.
 */
export function passProblems(agent: AgentRun): string[] {
	const problems: string[] = []
	// Only this attempt counts: an agent a failure was routed back to cannot
	// pass on the greens of the work that failed.
	const attempt = currentAttempt(agent)
	const owed = owedBy(agent)

	if (attempt.rungs.length === 0) {
		problems.push(
			'no rung ran in this attempt — nothing was executed to prove the work',
		)
	}

	for (const name of owed.rungs) {
		const ranRung = attempt.rungs.some((rung) => rung.name === name)

		if (!ranRung) {
			problems.push(`${agentName(agent.id)} needs a ${name} rung`)
		}
	}

	for (const kind of owed.evidence) {
		const hasEvidence = attempt.evidence.some((item) => item.kind === kind)

		if (!hasEvidence) {
			problems.push(`${agentName(agent.id)} needs ${kind} evidence`)
		}
	}

	for (const rung of latestRungs({
		...agent,
		rungs: attempt.rungs,
	})) {
		if (rung.exit !== 0) {
			problems.push(
				`its last ${rung.name} rung exited ${rung.exit} (${rung.command})`,
			)
		}
	}

	if (attempt.evidence.length === 0) {
		problems.push(
			'no evidence in this attempt — nothing names what proves the work',
		)
	}

	return problems
}

/** What still holds a run open: the obstacle and the sentence that names it. */
export type CloseProblem = {
	kind: 'agents' | 'gap' | 'part' | 'pr' | 'question' | 'scope'
	message: string
}

/**
 * Why a run may not close, or nothing when it may.
 *
 * Each problem says which kind it is because two laws answer for them: an
 * undecided out-of-scope file and a missing pull request are `HRN-34`'s, the
 * rest are `HRN-33`'s, and the gate files each finding under its own law.
 */
export function closeProblems(run: Run, task?: Task): CloseProblem[] {
	const problems: CloseProblem[] = []

	if (run.delivery) {
		for (const item of task ? itemsOf(task) : []) {
			if (item.status !== 'done') {
				problems.push({
					kind: 'part',
					message: `the ${itemName(task ?? {}, item)} part is ${item.status ?? 'unset'}, not done`,
				})
			}
		}

		const reviewed = agentOf(run, 'certifier').status === 'passed'

		if (!reviewed) {
			problems.push({
				kind: 'agents',
				message: 'Certifier has not reviewed the delivery (HRN-51)',
			})
		}
	}

	// The Foreman hands the work out and is never proved; everyone else either
	// proved their part or said why it does not apply.
	for (const agent of run.agents) {
		const involved = isInvolved(run, agent)

		if (
			involved &&
			agent.id !== 'foreman' &&
			!(run.delivery && agent.id === 'certifier') &&
			agent.status !== 'passed' &&
			agent.status !== 'n/a'
		) {
			problems.push({
				kind: 'agents',
				message: `${agentTitle(agent)} is ${agent.status}, not passed or n/a`,
			})
		}
	}

	const boardless = isBoardless(run.task)

	// A discovery ends in a decision, not in a pull request.
	if (!run.pr && !boardless) {
		problems.push({
			kind: 'pr',
			message:
				'the run names no pull request — one delivery is one PR (HRN-34)',
		})
	}

	for (const question of run.questions) {
		if (question.status === 'open') {
			problems.push({
				kind: 'question',
				message: `${question.id} is still open — "${question.text}"`,
			})
		}
	}

	for (const gap of run.gaps) {
		if (gap.status === 'open') {
			problems.push({
				kind: 'gap',
				message: `the gap ${gap.symbol} (needed by ${agentName(gap.needed_by)}) is still open`,
			})
		}
	}

	for (const entry of run.out_of_scope) {
		if (entry.decision === null) {
			problems.push({
				kind: 'scope',
				message: `${entry.file}, written by ${agentTitle({
					id: entry.agent,
					item: entry.item,
				})} outside every slice, is undecided — accept or revert it`,
			})
		}
	}

	return problems
}

/**
 * Whether a repository-relative path falls inside a slice glob.
 *
 * `**` crosses folders, `*` and `?` do not. A glob with no wildcard names a
 * file or a folder, and a folder covers everything under it: a plan that says
 * `domains/sales` means the domain, not a file called `sales`. Hand-rolled
 * because `path.matchesGlob` is still experimental on the Node versions this
 * package supports.
 */
export function matchesGlob(file: string, glob: string): boolean {
	const pattern = glob.replace(/^\.\//, '').replace(/\/+$/, '')

	const wildcard = /[*?]/.test(pattern)

	if (!wildcard) {
		if (file === pattern) {
			return true
		}

		return file.startsWith(`${pattern}/`)
	}

	let source = ''

	for (let index = 0; index < pattern.length; index++) {
		const character = pattern[index]

		if (character === '*' && pattern[index + 1] === '*') {
			const slash = pattern[index + 2] === '/'

			source += slash ? '(?:.*/)?' : '.*'
			index += slash ? 2 : 1
		} else if (character === '*') {
			source += '[^/]*'
		} else if (character === '?') {
			source += '[^/]'
		} else {
			source += character.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		}
	}

	return new RegExp(`^${source}$`).test(file)
}

/** Every slice the plan has handed out so far, across the agents. */
export function sliceUnion(run: Run): string[] {
	return [
		...new Set(run.agents.flatMap((agent) => agent.files)),
	]
}

const BOARD_PATTERN = escapeRegExp(BOARD_DIRECTORY)
const RUNNER_FILE = new RegExp(
	[
		`^${BOARD_PATTERN}/runs/[^/]+/(?:run\\.json|run\\.json\\.[^/]+\\.tmp|\\.lock|\\.lock\\.[^/]+)$`,
		`^${BOARD_PATTERN}/reports/[^/]+/(?:gate-report\\.(?:html|json)|review\\.json|(?:${PARTS.join('|')}|\\d+)\\.json)$`,
		`^${BOARD_PATTERN}/(?:board|ledger)\\.json$`,
		`^${BOARD_PATTERN}/tasks/T-\\d+\\.json$`,
		`^${BOARD_PATTERN}/evidence/T-\\d+/[^/]+\\.(?:gif|jpg|mp4|png|webm|webp)$`,
	].join('|'),
)

/**
 * Whether this runner, or the harness's closing step, wrote this file — for
 * any task.
 *
 * Exactly those files: every run's `run.json`, its lock and temp files, every
 * task's reports and evidence, the board and the ledger. Every task, not
 * only this one: one worktree holds a batch, and a task stacked on another
 * sees the earlier task's run being written beside it. Anything else under
 * the board is a file an agent wrote, which is what detection is for.
 */
export function isHarnessWrite(file: string): boolean {
	return RUNNER_FILE.test(file)
}

/**
 * A glob up to its first wildcard: `domains/sales/**` → `domains/sales/`.
 * Two slices overlap when one's static prefix starts the other's — the
 * cheap, conservative reading: it may call two disjoint globs overlapping,
 * never the other way round.
 */
export function staticPrefix(glob: string): string {
	const pattern = glob.replace(/^\.\//, '')
	const wild = pattern.search(/[*?{[]/)

	return wild === -1 ? pattern : pattern.slice(0, wild)
}

export function slicesOverlap(left: string, right: string): boolean {
	const leftPrefix = staticPrefix(left)
	const rightPrefix = staticPrefix(right)

	if (left === right) {
		return true
	}

	const leftInsideRight = leftPrefix.startsWith(rightPrefix)

	if (leftInsideRight) {
		return true
	}

	return rightPrefix.startsWith(leftPrefix)
}

/**
 * The API's own files of the contract: the assembly (`contract.ts`,
 * `openapi.ts`, `design.ts`) and the documents it writes, `openapi/`.
 */
const CONTRACT_ASSEMBLY =
	/^apps\/api\/(?:src\/(?:contract|design|openapi)\.ts|openapi(?:\/.*)?)$/

/**
 * A file of the contract, frozen once a person validated the Design: a route
 * contract beside its controller, the API's assembly and documents, or an
 * entity schema of a domain.
 */
export function isContractPath(file: string): boolean {
	const assembly = CONTRACT_ASSEMBLY.test(file)

	if (assembly) {
		return true
	}

	const routeContract = isRouteContract(file)

	if (routeContract) {
		return true
	}

	return isEntitySchema(file)
}

/**
 * Whether a slice declares a write to the contract: the glob, its wildcards
 * filled in, still names a contract file — every `*.controller.contract.ts`
 * under `apps/api/src/controllers/`, the entity schemas of a domain, or
 * `apps/api/openapi/**`. A folder that holds the contract among other code
 * (`apps/api/**`, `domains/iam/**`) names nothing in particular, so it is not
 * refused at `start`; what it really writes there is still out of scope,
 * because {@link outsideSlices} covers no frozen file.
 */
export function sliceNamesContract(glob: string): boolean {
	const pattern = glob.replace(/^\.\//, '')
	const prefix = staticPrefix(pattern).replace(/\/+$/, '')

	if (prefix === '') {
		return false
	}

	const witness = pattern
		.replaceAll('**', 'x')
		.replaceAll('*', 'x.controller')
		.replaceAll('?', 'x')

	return isContractPath(witness)
}

/**
 * Whether this task's run may not write the contract (`HRN-39`). Only a Design a
 * person validated freezes it: a worker-only task that adds an entity schema has
 * no screen and no agreement to protect, so it writes it as ordinary work.
 */
export function contractFrozenFor(task: Task | undefined): boolean {
	const validated = designValidated(task)

	if (!validated) {
		return false
	}

	const approved = contractChangeApproved(task)

	return !approved
}

/**
 * Files outside every slice, not already waiting on a decision. When nobody was
 * given a slice, there is no plan to be outside of. While the contract is frozen
 * no slice covers it, however wide: a glob cannot approve a change a person has
 * not.
 */
export function outsideSlices(
	run: Run,
	changed: string[],
	contractFrozen: boolean,
): string[] {
	const slices = sliceUnion(run)
	const undecided = new Set(
		run.out_of_scope
			.filter((entry) => entry.decision === null)
			.map((entry) => entry.file),
	)

	return changed.filter((file) => {
		const harnessWrite = isHarnessWrite(file)

		if (harnessWrite) {
			return false
		}

		const waiting = undecided.has(file)

		if (waiting) {
			return false
		}

		if (contractFrozen) {
			const frozenFile = isContractPath(file)

			if (frozenFile) {
				return true
			}
		}

		const covered =
			slices.length === 0 || slices.some((glob) => matchesGlob(file, glob))

		return !covered
	})
}

/**
 * What the run's status follows from the agents', when it is not terminal.
 *
 * `done` and `pending-hitl` are set by `close` and by the cycle running out,
 * and only a person moves a run out of `pending-hitl`. Otherwise a run is
 * `blocked` when something is blocked and nothing is running — the moment the
 * work is waiting on a person rather than on an agent.
 */
export function settle(run: Run): void {
	if (run.status === 'done' || run.status === 'pending-hitl') {
		return
	}

	const blocked = run.agents.some((agent) => agent.status === 'blocked')
	const running = run.agents.some((agent) => agent.status === 'running')

	run.status = blocked && !running ? 'blocked' : 'running'
}

function isObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== 'object') {
		return false
	}

	const list = Array.isArray(value)

	return !list
}

function isText(value: unknown): value is string {
	if (typeof value !== 'string') {
		return false
	}

	return value.trim() !== ''
}

function oneOf<T extends string>(
	value: unknown,
	allowed: readonly T[],
): value is T {
	if (typeof value !== 'string') {
		return false
	}

	return allowed.includes(value as T)
}

/** A list whose every item passes `test` — and nothing that is not a list. */
function isListOf(value: unknown, test: (item: unknown) => boolean): boolean {
	const list = Array.isArray(value)

	if (!list) {
		return false
	}

	return (value as unknown[]).every(test)
}

function isRungShape(rung: unknown): boolean {
	const object = isObject(rung)

	if (!object) {
		return false
	}

	const named = isText(rung.name)

	if (!named) {
		return false
	}

	const commanded = isText(rung.command)

	if (!commanded) {
		return false
	}

	const integerExit = Number.isInteger(rung.exit)

	if (!integerExit) {
		return false
	}

	return isIsoDate(rung.at)
}

function isEvidenceShape(item: unknown): boolean {
	const object = isObject(item)

	if (!object) {
		return false
	}

	const knownKind = oneOf(item.kind, EVIDENCE_KINDS)

	if (!knownKind) {
		return false
	}

	const referenced = isText(item.ref)

	if (!referenced) {
		return false
	}

	return isIsoDate(item.at)
}

function isQuestionShape(question: unknown): boolean {
	const object = isObject(question)

	if (!object || typeof question.id !== 'string') {
		return false
	}

	const questionId = QUESTION_ID.test(question.id)

	if (!questionId) {
		return false
	}

	const worded = isText(question.text)

	if (!worded) {
		return false
	}

	const textOptions = isListOf(question.options, isText)

	if (!textOptions) {
		return false
	}

	const knownStatus = oneOf(question.status, [
		'open',
		'answered',
	] as const)

	if (!knownStatus) {
		return false
	}

	return isListOf(question.blocks, isBlockable)
}

function isGapShape(gap: unknown): boolean {
	const object = isObject(gap)

	if (!object) {
		return false
	}

	const named = isText(gap.symbol)

	if (!named) {
		return false
	}

	const neededByAgent = isAgentId(gap.needed_by)

	if (!neededByAgent) {
		return false
	}

	return oneOf(gap.status, [
		'open',
		'closed',
	] as const)
}

function isOutOfScopeShape(entry: unknown): boolean {
	const object = isObject(entry)

	if (!object) {
		return false
	}

	const named = isText(entry.file)

	if (!named) {
		return false
	}

	const byAgent = isAgentId(entry.agent)

	if (!byAgent) {
		return false
	}

	const dated = isIsoDate(entry.at)

	if (!dated) {
		return false
	}

	return (
		entry.decision === null ||
		entry.decision === 'accepted' ||
		entry.decision === 'reverted'
	)
}

function isEventShape(event: unknown): boolean {
	const object = isObject(event)

	if (!object) {
		return false
	}

	const byAgent = isAgentId(event.agent)

	if (!byAgent) {
		return false
	}

	const dated = isIsoDate(event.at)

	if (!dated) {
		return false
	}

	const knownKind = oneOf(event.kind, EVENT_KINDS)

	if (!knownKind) {
		return false
	}

	return typeof event.message === 'string'
}

/**
 * What is wrong with a run file's shape, as sentences.
 *
 * Read by the gate and by every command before it writes: a run.json edited by
 * hand (`HRN-33` forbids it, nothing prevents it) must stop the next command
 * rather than be carried forward as if it were the runner's own record.
 */
export function shapeProblems(value: unknown): string[] {
	const object = isObject(value)

	if (!object) {
		return [
			'is not a JSON object',
		]
	}

	const problems: string[] = []
	const need = (ok: boolean, message: string) => {
		if (!ok) {
			problems.push(message)
		}
	}

	need(
		value.schema === RUN_SCHEMA,
		`declares schema ${JSON.stringify(value.schema ?? null)}, not ${RUN_SCHEMA}`,
	)

	let taskId = false

	if (typeof value.task === 'string') {
		taskId = RUN_ID.test(value.task)
	}

	need(taskId, 'has no T-n or W-n id')
	need(
		value.title === undefined || isText(value.title),
		'has a title that is not text',
	)
	need(isText(value.branch), 'names no branch')
	need(isText(value.base), 'names no base ref')

	let baseSha = false

	if (typeof value.base_sha === 'string') {
		baseSha = /^[0-9a-f]{7,64}$/.test(value.base_sha)
	}

	need(baseSha, 'has no base_sha — the commit the branch left its base at')

	let pullRequest = value.pr === null

	if (!pullRequest) {
		pullRequest = isText(value.pr)
	}

	need(pullRequest, 'has a pr that is not text or null')

	const integerCycle = Number.isInteger(value.cycle)

	need(
		integerCycle && (value.cycle as number) >= 1,
		`has cycle ${JSON.stringify(value.cycle ?? null)}, not a whole number from 1`,
	)
	need(
		oneOf(value.status, RUN_STATUSES),
		`has status ${JSON.stringify(value.status ?? null)}, not one of ${RUN_STATUSES.join(', ')}`,
	)
	need(isIsoDate(value.started_at), 'has no ISO started_at')

	let endedAt = value.ended_at === undefined

	if (!endedAt) {
		endedAt = isIsoDate(value.ended_at)
	}

	need(endedAt, 'has an ended_at that is not ISO')

	for (const key of [
		'agents',
		'questions',
		'gaps',
		'out_of_scope',
		'events',
	] as const) {
		need(Array.isArray(value[key]), `has no ${key} list`)
	}

	if (problems.length > 0) {
		return problems
	}

	const agents = value.agents as unknown[]
	const strangers = agents.flatMap((agent) => {
		const named = isObject(agent) && isText(agent.id)

		if (!named) {
			return []
		}

		const known = isAgentId(agent.id)

		return known
			? []
			: [
					agent.id as string,
				]
	})

	// Said alone: everything else about such a file follows from it.
	if (strangers.length > 0) {
		return [
			`names ${strangers.join(', ')}, not an agent of the harness (${AGENT_IDS.join(', ')}); delete the file and start the run again`,
		]
	}

	const seen = new Set<string>()
	/** An agent has one record per item: twice on the same one is a merge gone wrong. */
	const records = new Set<string>()

	for (const [index, agent] of agents.entries()) {
		const agentObject = isObject(agent)
		let where = `agent ${index + 1}`

		if (agentObject) {
			const named = isText(agent.id)

			if (named) {
				where = agent.id as string
			}
		}

		if (!agentObject) {
			problems.push(`${where} is not an object`)
			continue
		}

		need(isAgentId(agent.id), `${where} has no id of an agent`)

		const place = `${agent.id} ${agent.part ?? ''} ${agent.item ?? ''}`

		need(
			!records.has(place),
			`${where} appears twice${agent.part ? ' on one item' : ''}`,
		)
		records.add(place)
		seen.add(String(agent.id))
		need(
			oneOf(agent.status, AGENT_STATUSES),
			`${where} has status ${JSON.stringify(agent.status ?? null)}`,
		)
		need(isText(agent.phase), `${where} has no phase`)
		need(
			agent.doing === undefined || isText(agent.doing),
			`${where} has a doing that is not text`,
		)
		need(
			agent.part === undefined || oneOf(agent.part, PARTS),
			`${where} is on ${JSON.stringify(agent.part)}, not a part of a delivery`,
		)
		need(
			agent.item === undefined ||
				(typeof agent.item === 'string' && ITEM_ID.test(agent.item)),
			`${where} is on ${JSON.stringify(agent.item)}, not an item of a delivery`,
		)
		need(
			agent.covers === undefined || isListOf(agent.covers, isAgentId),
			`${where} covers something that is not an agent`,
		)
		need(
			isListOf(agent.files, isText),
			`${where} has a files list that is not text globs`,
		)
		need(
			isListOf(agent.rungs, isRungShape),
			`${where} has a rung without a name, a command, an integer exit and an ISO time`,
		)
		need(
			isListOf(agent.evidence, isEvidenceShape),
			`${where} has evidence that is not {kind: ${EVIDENCE_KINDS.join('|')}, ref, at}`,
		)

		let returnedToAgent = agent.returned_to === undefined

		if (!returnedToAgent) {
			returnedToAgent = isAgentId(agent.returned_to)
		}

		need(
			returnedToAgent,
			`${where} returned to ${JSON.stringify(agent.returned_to)}, not an agent of the harness`,
		)
		need(
			agent.reason === undefined || typeof agent.reason === 'string',
			`${where} has a reason that is not text`,
		)
	}

	for (const id of AGENT_IDS) {
		need(seen.has(id), `has no ${id} in its agents`)
	}

	for (const question of value.questions as unknown[]) {
		need(
			isQuestionShape(question),
			`has a question that is not {id: Q-n, text, options, status, blocks}: ${JSON.stringify(question)}`,
		)
	}

	for (const gap of value.gaps as unknown[]) {
		need(
			isGapShape(gap),
			`has a gap that is not {symbol, needed_by, status}: ${JSON.stringify(gap)}`,
		)
	}

	for (const entry of value.out_of_scope as unknown[]) {
		need(
			isOutOfScopeShape(entry),
			`has an out_of_scope entry that is not {file, agent, at, decision}: ${JSON.stringify(entry)}`,
		)
	}

	for (const event of value.events as unknown[]) {
		need(
			isEventShape(event),
			`has an event that is not {at, agent, kind, message}: ${JSON.stringify(event)}`,
		)
	}

	return problems
}

/** A run file read from disk, or why it could not be. */
export async function readRun(file: string): Promise<
	| {
			run: Run
	  }
	| {
			problems: string[]
	  }
> {
	let parsed: unknown

	try {
		parsed = JSON.parse(await readFile(file, 'utf8'))
	} catch (error) {
		return {
			problems: [
				`cannot be read as JSON — ${error instanceof Error ? error.message : String(error)}`,
			],
		}
	}

	const problems = shapeProblems(parsed)

	return problems.length > 0
		? {
				problems,
			}
		: {
				run: parsed as Run,
			}
}

/**
 * Write a run, or a task, whole or not at all.
 *
 * `status` may read the file while an agent records a rung and another records
 * evidence. A plain write truncates first, and a
 * reader that lands in that window sees half a JSON document — so it is
 * written beside itself and renamed over, which is atomic on one file system.
 */
export async function writeWhole(file: string, value: unknown): Promise<void> {
	await mkdir(dirname(file), {
		recursive: true,
	})

	// A unique name per write: two writes from one process in one millisecond
	// shared a pid-and-time name and one rename found the other's file gone.
	const temporary = `${file}.${randomUUID()}.tmp`

	await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
	await rename(temporary, file)
}

/**
 * The board's tasks, read fresh from the disk.
 *
 * Through `readBoard`, so the run commands find the board by the same rule as
 * every gate.
 */
export async function boardTasks(
	workingDirectory: string,
): Promise<Task[] | undefined> {
	const boardExists = existsSync(resolve(workingDirectory, BOARD_FILE))
	const taskFiles = await readdir(
		resolve(workingDirectory, TASKS_DIRECTORY),
	).catch(() => [])
	const context: CheckContext = {
		changed: [],
		files: boardExists
			? [
					BOARD_FILE,
					...taskFiles.map((name) => `${TASKS_DIRECTORY}/${name}`),
				]
			: [],
		read: (file) =>
			readFile(resolve(workingDirectory, file), 'utf8').catch(() => ''),
		workingDirectory,
	}
	const found = await readBoard(context)

	return found
		? Promise.all(
				tasksOf(found.board).map(async (task) => ({
					...task,
					cases: await answeredCases(context, task),
				})),
			)
		: undefined
}

const LOCK_WAIT_MILLISECONDS = 10_000
const LOCK_STALE_MILLISECONDS = 60_000

/**
 * Remove a lock that was stale when it was looked at — and only that one.
 *
 * Two waiters can both see the same stale lock. Deleting by name lets the
 * slower one delete the fresh lock the faster one just took. Renaming moves
 * whatever is at the name to a unique place first; the renamed file is then
 * read: if it is stale it is deleted, and if it turned out fresh — someone
 * took the lock in between — it is put back with `link`, which fails rather
 * than overwrite. Returns whether a stale lock was removed.
 */
export async function breakStaleLock(lock: string): Promise<boolean> {
	const moved = `${lock}.${randomUUID()}`

	try {
		await rename(lock, moved)
	} catch {
		return false
	}

	const age = await stat(moved).then(
		(info) => Date.now() - info.mtimeMs,
		() => 0,
	)

	if (age <= LOCK_STALE_MILLISECONDS) {
		await link(moved, lock).catch(() => undefined)
		await unlink(moved).catch(() => undefined)
		return false
	}

	await unlink(moved).catch(() => undefined)
	return true
}

/**
 * Run `apply` holding the run's lock: `runs/T-n/.lock`, created exclusively.
 *
 * Every write is load → apply → write, and two of them interleaved lose one:
 * twenty evidence events landing beside a rung left one record behind. The
 * lock makes each write see the one before it. A lock older than a minute is
 * a process that died holding it, not a write in progress — no write takes
 * that long — so it is broken, and the caller is told.
 */
export async function withRunLock<T>(
	directory: string,
	apply: () => Promise<T>,
	warn: (text: string) => void,
): Promise<T> {
	const lock = `${directory}/.lock`
	const deadline = Date.now() + LOCK_WAIT_MILLISECONDS
	let delay = 10

	await mkdir(directory, {
		recursive: true,
	})

	for (;;) {
		try {
			const handle = await open(lock, 'wx')

			await handle.writeFile(`${new Date().toISOString()}\n`)
			await handle.close()
			break
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
				throw error
			}

			const age = await stat(lock).then(
				(info) => Date.now() - info.mtimeMs,
				() => 0,
			)

			if (age > LOCK_STALE_MILLISECONDS) {
				const broken = await breakStaleLock(lock)

				if (broken) {
					warn(
						`  broke a stale lock at ${lock} (${Math.round(age / 1000)}s old) — the process that held it is gone\n`,
					)
					continue
				}
			}

			const waitedTooLong = Date.now() > deadline

			if (waitedTooLong) {
				throw new Error(
					`${lock} has been held for over ${LOCK_WAIT_MILLISECONDS / 1000}s — another write is stuck; remove the lock only if no run-event is running`,
				)
			}

			await new Promise((resolve) => setTimeout(resolve, delay))
			delay = Math.min(delay * 2, 250)
		}
	}

	try {
		return await apply()
	} finally {
		await unlink(lock).catch(() => undefined)
	}
}
