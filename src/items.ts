import { PARTS, type Part, type Subtask, type Task } from '@/board-model.js'

/**
 * The items of a delivery: its contract, its pieces and its proof. A part with
 * one item is known by its name, `backend`; one with several, by the id of each,
 * `T-48.2`. Commands, reports, runs and the panel take the name from here.
 */

/** An entry of `subtasks` whose part exists. */
export type Item = Subtask & {
	part: Part
}

/** `T-48.2`: the task, and the item's place in its list. */
export const ITEM_ID = /^T-[1-9]\d*\.[1-9]\d*$/

/** The parts a delivery may have several items of, side by side. */
const PIECES: readonly Part[] = [
	'backend',
	'frontend',
]

export function isPart(value: unknown): value is Part {
	return (PARTS as readonly unknown[]).includes(value)
}

export function isPiece(part: Part): boolean {
	return PIECES.includes(part)
}

export function itemsOf(task: Task): Item[] {
	const isList = Array.isArray(task.subtasks)

	return (isList ? (task.subtasks ?? []) : []).filter(
		(subtask): subtask is Item => isPart(subtask?.part),
	)
}

/** Whether the part has this item and no other: its name says which it is. */
export function isOnly(task: Task, { part }: Item): boolean {
	return itemsOf(task).filter((item) => item.part === part).length === 1
}

export function itemName(task: Task, item: Item): string {
	const isAlone = isOnly(task, item)

	return isAlone ? item.part : (item.id ?? item.part)
}

/** The item a name or an id says, when it says one alone. */
export function itemNamed(task: Task, name: string): Item | undefined {
	return itemsOf(task).find(
		(item) => item.id === name || itemName(task, item) === name,
	)
}

/** Why a name says no item, with the names that do. */
export function unknownItem(task: Task, name: string | undefined): string {
	const items = itemsOf(task)
	const several = items.filter(({ part }) => part === name)

	if (several.length > 1) {
		return `${task.id} has ${several.length} ${name} items — name one by its id: ${several.map(({ id }) => id).join(', ')}`
	}

	return `${task.id} has no part ${name || '(none named)'} — ${
		items.length > 0
			? `--part is one of ${items.map((item) => itemName(task, item)).join(', ')}`
			: 'it is a flat task'
	}`
}
