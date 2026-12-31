import type { Task } from '@/board-model.js'
import { itemsOf } from '@/items.js'
import { deliveryLines, TITLE_WIDTH, titleOf } from '@/panel-delivery.js'
import { AGENT_MARK, agentLabel, MARK, owedNow } from '@/panel-marks.js'
import {
	BOLD,
	DIM,
	type Paint,
	padVisible,
	shorten,
	span,
	widest,
} from '@/panel-text.js'
import {
	AGENTS,
	type AgentRun,
	agentName,
	currentAttempt,
	isHeldBy,
	isInvolved,
	latestRungs,
	type Run,
	upstreamOf,
	waitsFor,
} from '@/run-model.js'

/** The sections both panels share: the deliveries, and who works, waits and finished. */

/** The parts an agent answers for, in the order of the work. */
function phasesOf(agent: AgentRun, own: boolean): string {
	return AGENTS.filter(
		({ id }) => (own && id === agent.id) || agent.covers?.includes(id),
	)
		.map(({ phase }) => phase)
		.join(', ')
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

	const question = run.questions.find((entry) => isHeldBy(entry, agent))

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

/** What only the person can move, one line each. */
function personLines(run: Run, task: Task | undefined): string[] {
	const owed = new Set(
		run.delivery && task
			? itemsOf(task).flatMap((item) => owedNow(task, item))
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
	/** Everyone at work, on an item or not. */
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
			// Its item already says it, with who helps on it.
			const shownInItem =
				run.delivery === true &&
				task?.subtasks !== undefined &&
				agent.part !== undefined

			if (shownInItem) {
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
