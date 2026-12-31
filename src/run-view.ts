import type { Task } from '@/board-model.js'
import { TITLE_WIDTH, titleOf } from '@/panel-delivery.js'
import { AGENT_MARK, agentLabel, MARK, runMark } from '@/panel-marks.js'
import { rows, section, sectionsOf } from '@/panel-sections.js'
import {
	deliveriesOf,
	type NextDelivery,
	nextDeliveries,
} from '@/panel-state.js'
import {
	BOLD,
	clock,
	coloured,
	oneLine,
	type Paint,
	padVisible,
	plain,
	printed,
	progressBar,
	ruledTitle,
	shorten,
	span,
	widest,
} from '@/panel-text.js'
import { CONTRACT_READY } from '@/parts.js'
import { agentName, MAX_CYCLES, type Run } from '@/run-model.js'

/** What a person sees of the work: the terminal panel of `status`. */

const BAR_WIDTH = 20
const NEXT_LINES = 8

function nextSays({ after, contract, held }: NextDelivery): string {
	if (after.length > 0) {
		return `after ${after.map(oneLine).join(' and ')}`
	}

	const ready = contract ? CONTRACT_READY : 'ready to start'

	return held ? `${ready} · ${oneLine(held)}` : ready
}

/** What comes after the work at hand, the first few and how many more. */
function nextLines(tasks: Task[], runs: Run[], paint: Paint): string[] {
	const next = nextDeliveries(tasks, runs)
	const shown = next.slice(0, NEXT_LINES).map((delivery) => ({
		id: oneLine(delivery.task.id ?? ''),
		says: nextSays(delivery),
		title: shorten(oneLine(delivery.task.title ?? ''), TITLE_WIDTH),
	}))
	const ids = widest(shown.map(({ id }) => id))
	const titles = widest(shown.map(({ title }) => title))
	const more = next.length - shown.length

	return [
		...shown.map(
			({ id, says, title }) =>
				`   ${MARK.open} ${paint(padVisible(id, ids), BOLD)}  ${padVisible(title, titles)}  ${says}`,
		),
		...(more > 0
			? [
					`   +${more} more`,
				]
			: []),
	]
}

/** The panel of `status`: everything at work now, whichever task it is for. */
export function renderOverview(
	runs: Run[],
	tasks: Task[],
	now: Date = new Date(),
	terminal = false,
	columns?: number,
	project = 'project',
): string {
	const paint = terminal ? coloured : plain
	const deliveries = deliveriesOf(tasks)

	if (runs.length === 0 && deliveries.length === 0) {
		return 'No work is recorded. `turystack-proof run-start` records it.\n'
	}

	const done = deliveries.filter(({ status }) => status === 'done').length
	const sections = sectionsOf(runs, tasks, now, paint)
	const waits = sections.people.length
	const counts = [
		`${MARK.working} ${sections.working} working`,
		`${MARK.waits} ${waits} ${waits === 1 ? 'waits' : 'wait'} for you`,
		`${MARK.failed} ${sections.failed} failed`,
		...(deliveries.length > 0
			? [
					`${MARK.done} ${done} done`,
				]
			: []),
	]

	return printed(
		[
			ruledTitle(`🏗  ${oneLine(project)}`, columns, paint),
			...(deliveries.length > 0
				? [
						`  ${paint('Deliveries', BOLD)}  ${progressBar(done, deliveries.length, BAR_WIDTH, paint)}  ${done} of ${deliveries.length}`,
					]
				: []),
			`  ${counts.join('   ')}`,
			...sections.deliveries,
			...sections.blocks,
			...section('📋 Next', nextLines(tasks, runs, paint), paint),
		],
		columns,
	)
}

/** The questions of a run: the open with its options, the answered with its answer. */
function questionLines(run: Run): string[] {
	return run.questions.flatMap((question) =>
		question.status === 'answered'
			? [
					`   ${MARK.done} ${question.id} → ${question.decided_as ?? question.answer ?? 'answered'}`,
				]
			: [
					`   ${MARK.waits} ${question.id} · blocks ${question.blocks.map(agentName).join(', ') || 'nobody'} · ${question.text}`,
					...question.options.map(
						(option, index) =>
							`      (${String.fromCharCode(97 + index)}) ${option}`,
					),
				],
	)
}

/** The panel of one run, with what is decided and open under it. */
export function renderStatus(
	run: Run,
	task: Task | undefined,
	now: Date = new Date(),
	terminal = false,
	columns?: number,
	/** The whole board: what the task depends on is read there. */
	board: Task[] = task
		? [
				task,
			]
		: [],
): string {
	const paint = terminal ? coloured : plain
	const title = titleOf(run, task)
	const sections = sectionsOf(
		[
			run,
		],
		board,
		now,
		paint,
		true,
	)
	const unused = run.agents.filter(({ status }) => status === 'n/a')
	const tried =
		run.status === 'pending-hitl'
			? run.events.filter(({ kind }) => kind === 'fail')
			: []
	const moves = run.events.filter(
		({ kind }) => kind === 'route' || kind === 'resume' || kind === 'rebase',
	)

	return printed(
		[
			ruledTitle(
				`${runMark(run)} ${run.task}${title ? ` · ${title}` : ''}`,
				columns,
				paint,
			),
			`  ${run.status} · cycle ${Math.min(run.cycle, MAX_CYCLES)}/${MAX_CYCLES} · ${span(run.started_at, run.ended_at, now)}`,
			`  branch ${run.branch} · base ${run.base} (${run.base_sha.slice(0, 7)}) · pr ${run.pr ?? '—'}`,
			...sections.deliveries,
			...sections.blocks,
			...section(
				'💤 Not needed',
				rows(
					unused.map((agent) => ({
						about: run.task,
						agent,
						mark: AGENT_MARK['n/a'],
						says: agent.reason ?? '',
					})),
					paint,
					true,
				),
				paint,
			),
			...section(
				'🔁 Tried',
				tried.map(
					({ agent, message }, index) =>
						`   ${index + 1}) ${agentLabel(agent)}: ${message}`,
				),
				paint,
			),
			...section('💬 Questions', questionLines(run), paint),
			...section(
				'🧩 Missing in the contract',
				run.gaps.map(
					(gap) =>
						`   ${gap.status === 'open' ? MARK.waits : MARK.done} ${gap.symbol} · needed by ${agentName(gap.needed_by)} · ${gap.status}`,
				),
				paint,
			),
			...section(
				'📂 Written outside the plan',
				run.out_of_scope.map(
					(entry) =>
						`   ${entry.decision === null ? MARK.waits : MARK.done} ${entry.file} · ${agentName(entry.agent)} · ${clock(entry.at)} · ${entry.decision ?? 'undecided'}`,
				),
				paint,
			),
			...section(
				'🔀 Sent back or moved',
				moves.map(({ at, message }) => `   ${clock(at)} ${message}`),
				paint,
			),
		],
		columns,
	)
}
