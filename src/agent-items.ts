import type { Task } from '@/board-model.js'
import { type Item, isOnly, itemNamed } from '@/items.js'
import type { AgentId, AgentRun, Run } from '@/run-model.js'

/**
 * Who is on which item. On a delivery an agent has one record per item it takes,
 * so two Finishers work at once and each is told apart by its item. Off a
 * delivery, and before it takes an item, an agent has one record and no item.
 */

export function recordsOf(run: Run, id: AgentId): AgentRun[] {
	return run.agents.filter((agent) => agent.id === id)
}

/** What a record carries to say its item: the id only when the part has several. */
export function placeOnItem(
	task: Task,
	item: Item,
): Pick<AgentRun, 'item' | 'part'> {
	const isAlone = isOnly(task, item)

	return {
		part: item.part,
		...(isAlone
			? {}
			: {
					item: item.id,
				}),
	}
}

export function isOnItem(agent: AgentRun, task: Task, item: Item): boolean {
	const place = placeOnItem(task, item)

	return agent.part === place.part && agent.item === place.item
}

/** The record of this agent on this item, when it has taken it. */
export function recordOn(
	run: Run,
	id: AgentId,
	task: Task,
	item: Item,
): AgentRun | undefined {
	return recordsOf(run, id).find((agent) => isOnItem(agent, task, item))
}

/** The item a record is on, as the board has it now. */
export function itemOfAgent(
	task: Task,
	{ item, part }: AgentRun,
): Item | undefined {
	const name = item ?? part

	return name === undefined ? undefined : itemNamed(task, name)
}

/** The record this agent starts the item with: its own, a blank one, or one more. */
export function recordToStart(
	run: Run,
	id: AgentId,
	task: Task,
	item: Item,
): AgentRun {
	const own = recordOn(run, id, task, item)

	if (own) {
		return own
	}

	const records = recordsOf(run, id)
	const blank = records.find(({ part }) => part === undefined)

	if (blank) {
		return Object.assign(blank, placeOnItem(task, item))
	}

	const last = records[records.length - 1]
	const added: AgentRun = {
		evidence: [],
		files: [],
		id,
		phase: last.phase,
		rungs: [],
		status: 'pending',
		...placeOnItem(task, item),
	}

	run.agents.splice(run.agents.indexOf(last) + 1, 0, added)

	return added
}

const isAtWork = ({ status }: AgentRun) => status === 'running'
const isWaiting = ({ status }: AgentRun) =>
	status === 'pending' || status === 'blocked'

/**
 * The records an agent's move may be about when it names no item: the ones at
 * work, else the ones that wait, else the last. More than one is for the caller
 * to refuse.
 */
export function recordsInHand(run: Run, id: AgentId): AgentRun[] {
	const records = recordsOf(run, id)
	const atWork = records.filter(isAtWork)
	const waiting = records.filter(isWaiting)

	return [
		atWork,
		waiting,
		records.slice(-1),
	].find((group) => group.length > 0) as AgentRun[]
}

/**
 * The records a failure may go back to when it names no item: the part the agent
 * was last on, with every item of it.
 */
export function recordsToReturnTo(run: Run, id: AgentId): AgentRun[] {
	const records = recordsOf(run, id)
	const last = [
		...records,
	].sort((left, right) =>
		(left.started_at ?? '') < (right.started_at ?? '') ? 1 : -1,
	)[0]

	return records.filter(({ part }) => part === last?.part)
}

/** Whoever works on this item besides its lead. */
export function helpersOn(
	run: Run,
	lead: AgentId,
	task: Task,
	item: Item,
): AgentRun[] {
	return run.agents.filter(
		(agent) =>
			agent.id !== lead && isAtWork(agent) && isOnItem(agent, task, item),
	)
}
