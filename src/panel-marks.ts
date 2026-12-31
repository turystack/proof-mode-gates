import { recordOn } from '@/agent-items.js'
import type { Task } from '@/board-model.js'
import type { Item } from '@/items.js'
import { owedByPerson, PART_RULES, waitingOn } from '@/parts.js'
import {
	type AgentId,
	type AgentStatus,
	agentName,
	isHeldBy,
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
	locked: '🔒',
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

/** What the person owes an item that nothing else holds. */
export function owedNow(task: Task, { part, status }: Item): string[] {
	return status === 'open' && waitingOn(task, part).length === 0
		? owedByPerson(task, part)
		: []
}

/** Where one item of a delivery stands. The proof is locked while a piece is left. */
export function itemMark(run: Run, task: Task, item: Item): string {
	const { part, status } = item

	if (status === 'done') {
		return MARK.done
	}

	if (status === 'open') {
		const isLocked = part === 'e2e' && waitingOn(task, part).length > 0

		return isLocked
			? MARK.locked
			: owedNow(task, item).length > 0
				? MARK.waits
				: MARK.open
	}

	if (status !== 'doing') {
		return '❓'
	}

	const lead = recordOn(run, PART_RULES[part].lead, task, item)

	if (run.status === 'pending-hitl' || lead?.status === 'failed') {
		return MARK.failed
	}

	const isAsked =
		lead !== undefined &&
		run.questions.some((question) => isHeldBy(question, lead))

	return !isAsked && lead?.status === 'running' ? MARK.working : MARK.waits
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
