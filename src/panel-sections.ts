import type { Part, Subtask, Task } from '@/board-model.js'
import {
	AGENT_MARK,
	agentLabel,
	MARK,
	owedNow,
	partMark,
	runMark,
} from '@/panel-marks.js'
import {
	BOLD,
	DIM,
	oneLine,
	type Paint,
	padVisible,
	progressBar,
	shorten,
	span,
	widest,
} from '@/panel-text.js'
import {
	heldBy,
	heldText,
	isPart,
	PART_RULES,
	partNumber,
	waitingOn,
} from '@/parts.js'
import {
	AGENTS,
	type AgentRun,
	agentName,
	agentOf,
	currentAttempt,
	isInvolved,
	latestRungs,
	type Run,
	upstreamOf,
	waitsFor,
} from '@/run-model.js'

/** The sections both panels share: the deliveries, and who works, waits and finished. */

export const TITLE_WIDTH = 40
const BAR_WIDTH = 10

/** The parts an agent answers for, in the order of the work. */
function phasesOf(agent: AgentRun, own: boolean): string {
	return AGENTS.filter(
		({ id }) => (own && id === agent.id) || agent.covers?.includes(id),
	)
		.map(({ phase }) => phase)
		.join(', ')
}

export function titleOf(run: Run, task: Task | undefined): string {
	return oneLine(run.title ?? task?.title ?? '')
}

export type Row = {
	about: string
	agent: AgentRun
	/** The state, where the section does not say it. */
	mark?: string
	says: string
}

/** Aligned lines: who, on what, and what the person asks next. */
export function rows(list: Row[], paint: Paint, detailed: boolean): string[] {
	const names = widest(list.map(({ agent }) => agentLabel(agent.id)))
	const phases = widest(list.map(({ agent }) => phasesOf(agent, true)))
	const abouts = widest(list.map(({ about }) => about))

	return list.map(({ about, agent, mark, says }) => {
		const covered = phasesOf(agent, false)

		return `   ${[
			`${mark ? `${mark} ` : ''}${paint(padVisible(agentLabel(agent.id), names), BOLD)}`,
			...(detailed
				? [
						paint(padVisible(phasesOf(agent, true), phases), DIM),
					]
				: []),
			padVisible(about, abouts),
			covered && !detailed ? `${says} · covers ${covered}` : says,
		].join('  ')}`.trimEnd()
	})
}

/** A titled block, or nothing when it has no line. */
export function section(
	title: string,
	lines: string[],
	paint: Paint,
): string[] {
	return lines.length > 0
		? [
				'',
				paint(title, BOLD),
				...lines,
			]
		: []
}

function doingOf(agent: AgentRun, now: Date): string {
	const time = `for ${span(agent.started_at, undefined, now)}`

	return agent.doing ? `${agent.doing} · ${time}` : time
}

function resultOf(agent: AgentRun): string {
	const took = agent.ended_at
		? ` · took ${span(agent.started_at, agent.ended_at, new Date(agent.ended_at))}`
		: ''

	if (agent.status === 'failed') {
		const owner = agent.returned_to
			? ` · sent to ${agentName(agent.returned_to)}`
			: ''

		return `failed: ${agent.reason ?? 'no reason given'}${owner}${took}`
	}

	const { evidence, rungs } = currentAttempt(agent)
	const checks = latestRungs({
		...agent,
		rungs,
	}).length

	return `passed · checks ${checks} · evidence ${evidence.length}${took}`
}

/** What an agent that is not working waits for. */
function waitOf(run: Run, task: Task | undefined, agent: AgentRun): string {
	const open = (task?.subtasks ?? []).filter(
		({ status }) => status !== 'done',
	).length

	const question = run.questions.find(
		({ blocks, status }) => status === 'open' && blocks.includes(agent.id),
	)

	if (question) {
		return `for the answer to ${question.id}`
	}

	if (agent.status === 'blocked') {
		return agent.reason ?? 'blocked, no reason given'
	}

	const upstream = waitsFor(run, agent.id)
	// Only the nearest: after the Plumber already says after the Framer.
	const nearest = upstream.filter(
		({ id }) => !upstream.some((other) => upstreamOf(other.id).includes(id)),
	)
	const after = nearest.map(({ id }) => agentName(id)).join(' and ')
	const reviewsLater =
		run.delivery === true && agent.id === 'certifier' && open > 0
	const place = after
		? `after ${after}`
		: reviewsLater
			? 'after every part'
			: 'ready to start'

	return agent.reason ? `${place} · ${agent.reason}` : place
}

/** What one part says: how long it took, who is on it, or what it waits for. */
function partSays(
	run: Run,
	tasks: Task[],
	task: Task,
	part: Part,
	subtask: Subtask,
	now: Date,
): string {
	const { doneAt, startedAt, status } = subtask

	if (status === 'done') {
		return `done · took ${span(startedAt, doneAt, now)}`
	}

	const lead = agentOf(run, PART_RULES[part].lead)
	const question = run.questions.find(
		(entry) => entry.status === 'open' && entry.blocks.includes(lead.id),
	)

	if (status === 'doing') {
		if (question) {
			return `waits for the answer to ${question.id}`
		}

		return lead.status === 'running' && lead.part === part
			? doingOf(lead, now)
			: `stopped · ${lead.reason ?? 'nobody is on it'}`
	}

	const waiting = waitingOn(task, part)
	// What a part before this one already waits for is said there.
	const held = heldBy(tasks, task, part).filter(
		(id) => !waiting.some((before) => heldBy(tasks, task, before).includes(id)),
	)
	const after = [
		...waiting.map(partNumber),
		...(held.length > 0
			? [
					oneLine(heldText(tasks, part, held)),
				]
			: []),
	]
	const owed = owedNow(task, part, subtask)
	const holds = [
		...(after.length > 0
			? [
					`after ${after.join(' and ')}`,
				]
			: []),
		...(owed.length > 0
			? [
					`waits for you: ${owed.join(', ')}`,
				]
			: []),
	]

	return holds.join(' · ') || 'ready to start'
}

type NamedPart = {
	part: Part
	subtask: Subtask
}

function namedParts(task: Task): NamedPart[] {
	return (task.subtasks ?? []).flatMap((subtask) =>
		isPart(subtask.part)
			? [
					{
						part: subtask.part,
						subtask,
					},
				]
			: [],
	)
}

/** The lead of a part, and whoever helps on it now. */
function peopleOn(run: Run, part: Part): string {
	const { lead } = PART_RULES[part]
	const helpers = run.agents.filter(
		({ id, part: on, status }) =>
			on === part && status === 'running' && id !== lead,
	)

	return [
		lead,
		...helpers.map(({ id }) => id),
	]
		.map(agentLabel)
		.join(', ')
}

/** A delivery with its parts: who has each one, and what waits for what. */
function deliveryLines(
	run: Run,
	tasks: Task[],
	task: Task,
	now: Date,
	paint: Paint,
): string[] {
	const subtasks = task.subtasks ?? []
	const done = subtasks.filter(({ status }) => status === 'done').length
	const named = namedParts(task).map(({ part, subtask }) => ({
		part,
		subtask,
		title: `${partNumber(part)} ${PART_RULES[part].title}`,
		who: peopleOn(run, part),
	}))
	const titles = widest(named.map(({ title }) => title))
	const people = widest(named.map(({ who }) => who))
	const title = padVisible(
		shorten(titleOf(run, task), TITLE_WIDTH),
		TITLE_WIDTH,
	)
	const facts = [
		`${done}/${subtasks.length}`,
		task.mode,
		task.milestone,
	]
		.flatMap((fact) => (fact ? oneLine(fact) : []))
		.join(' · ')

	return [
		`${runMark(run)} ${paint(`${run.task}  ${title}`, BOLD)}  ${progressBar(done, subtasks.length, BAR_WIDTH, paint)}  ${facts}`,
		...named.map(({ part, subtask, title: name, who }, index) => {
			const rail = index === named.length - 1 ? '└─' : '├─'

			return `   ${paint(rail, DIM)} ${partMark(run, task, part, subtask)} ${padVisible(name, titles)}  ${paint(padVisible(who, people), BOLD)}  ${partSays(run, tasks, task, part, subtask, now)}`
		}),
	]
}

/** What only the person can move, one line each. */
function personLines(run: Run, task: Task | undefined): string[] {
	const owed = new Set(
		run.delivery && task
			? namedParts(task).flatMap(({ part, subtask }) =>
					owedNow(task, part, subtask),
				)
			: [],
	)

	return [
		...(run.status === 'pending-hitl'
			? [
					`   ${MARK.failed} ${run.task} stopped at the third failure; decide what to do`,
				]
			: []),
		...run.questions
			.filter(({ status }) => status === 'open')
			.map(({ id, text }) => `   ❓ ${run.task} ${id}: ${text}`),
		...[
			...owed,
		].map((what) => `   ${MARK.waits} ${run.task} ${what}`),
	]
}

export type Sections = {
	deliveries: string[]
	/** How many failed, by run: one stopped for the person counts even alone. */
	failed: number
	people: string[]
	/** Everyone at work, on a part or not. */
	working: number
	/** The titled blocks under the deliveries, each after a blank line. */
	blocks: string[]
}

/** Who works, who waits and who finished, across the runs given. */
export function sectionsOf(
	runs: Run[],
	tasks: Task[],
	now: Date,
	paint: Paint,
	detailed = false,
): Sections {
	const working: Row[] = []
	const finished: Row[] = []
	const waiting: Row[] = []
	const people: string[] = []
	const deliveries: string[] = []
	let failed = 0
	let atWork = 0

	for (const run of runs) {
		const task = tasks.find(({ id }) => id === run.task)
		const title = shorten(titleOf(run, task), TITLE_WIDTH)

		if (run.delivery && task?.subtasks) {
			deliveries.push('', ...deliveryLines(run, tasks, task, now, paint))
		}

		people.push(...personLines(run, task))

		const involved = run.agents.filter(
			(agent) => agent.id !== 'foreman' && isInvolved(run, agent),
		)
		const count = (status: AgentRun['status']) =>
			involved.filter((agent) => agent.status === status).length

		atWork += count('running')
		failed += Math.max(count('failed'), run.status === 'pending-hitl' ? 1 : 0)

		for (const agent of involved) {
			// Its part already says it, with who helps on it.
			const shownInPart =
				run.delivery === true &&
				task?.subtasks !== undefined &&
				agent.part !== undefined

			if (shownInPart) {
				continue
			}

			if (agent.status === 'running') {
				working.push({
					about: `${run.task} ${title}`.trim(),
					agent,
					says: doingOf(agent, now),
				})
			}

			if (agent.status === 'passed' || agent.status === 'failed') {
				finished.push({
					about: run.task,
					agent,
					mark: AGENT_MARK[agent.status],
					says: resultOf(agent),
				})
			}

			if (agent.status === 'pending' || agent.status === 'blocked') {
				const blocked = agent.status === 'blocked' ? `${MARK.waits} ` : ''

				waiting.push({
					about: run.task,
					agent,
					says: `${blocked}${waitOf(run, task, agent)}`,
				})
			}
		}
	}

	return {
		blocks: [
			...section('👷 Working now', rows(working, paint, detailed), paint),
			...section('🙋 Waiting for you', people, paint),
			...section('⏳ Waiting', rows(waiting, paint, detailed), paint),
			...section('🏁 Finished', rows(finished, paint, detailed), paint),
		],
		deliveries,
		failed,
		people,
		working: atWork,
	}
}
