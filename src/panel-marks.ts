import type { Part, Subtask, Task } from '@/board-model.js'
import { owedByPerson, PART_RULES, waitingOn } from '@/parts.js'
import {
	type AgentId,
	type AgentStatus,
	agentName,
	agentOf,
	isInvolved,
	type Run,
} from '@/run-model.js'

/**
 * The icons of the panel. They carry the colour: the same text is pasted in a
 * chat, where the terminal's colours do not go.
 */

const AGENT_ICON: Record<AgentId, string> = {
	architect: '📐',
	certifier: '🔍',
	commissioner: '🧪',
	finisher: '🎨',
	foreman: '👷',
	framer: '🔨',
	inspector: '👮',
	mason: '🧱',
	plumber: '🔧',
	surveyor: '📏',
}

/** `🔨 Framer`. */
export function agentLabel(id: AgentId): string {
	return `${AGENT_ICON[id]} ${agentName(id)}`
}

export const MARK = {
	done: '✅',
	failed: '🔴',
	open: '⚪',
	waits: '🟡',
	working: '🔵',
} as const

export const AGENT_MARK: Record<AgentStatus, string> = {
	blocked: MARK.waits,
	failed: MARK.failed,
	'n/a': '➖',
	passed: MARK.done,
	pending: MARK.open,
	running: MARK.working,
}

/** What the person owes a part that nothing else holds. */
export function owedNow(task: Task, part: Part, { status }: Subtask): string[] {
	return status === 'open' && waitingOn(task, part).length === 0
		? owedByPerson(task, part)
		: []
}

/** Where one part of a delivery stands. */
export function partMark(
	run: Run,
	task: Task,
	part: Part,
	subtask: Subtask,
): string {
	if (subtask.status === 'done') {
		return MARK.done
	}

	if (subtask.status === 'open') {
		return owedNow(task, part, subtask).length > 0 ? MARK.waits : MARK.open
	}

	if (subtask.status !== 'doing') {
		return '❓'
	}

	const lead = agentOf(run, PART_RULES[part].lead)
	const asked = run.questions.some(
		({ blocks, status }) => status === 'open' && blocks.includes(lead.id),
	)

	if (run.status === 'pending-hitl' || lead.status === 'failed') {
		return MARK.failed
	}

	return !asked && lead.status === 'running' && lead.part === part
		? MARK.working
		: MARK.waits
}

/** Where a whole run stands: what stopped it, else what moves, else what holds it. */
export function runMark(run: Run): string {
	const has = (status: AgentStatus) =>
		run.agents.some(
			(agent) =>
				agent.id !== 'foreman' &&
				agent.status === status &&
				isInvolved(run, agent),
		)

	if (run.status === 'done') {
		return MARK.done
	}

	if (run.status === 'pending-hitl') {
		return MARK.failed
	}

	if (has('running')) {
		return MARK.working
	}

	if (has('failed')) {
		return MARK.failed
	}

	const asked = run.questions.some(({ status }) => status === 'open')

	return asked || run.status === 'blocked' || has('blocked')
		? MARK.waits
		: MARK.open
}
