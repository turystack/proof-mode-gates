import { helpersOn, recordOn } from '@/agent-items.js'
import type { Task } from '@/board-model.js'
import { type Item, isPiece, itemName, itemsOf } from '@/items.js'
import { agentLabel, itemMark, owedNow, runMark } from '@/panel-marks.js'
import {
	BOLD,
	DIM,
	fitted,
	LINE_WIDTH,
	oneLine,
	type Paint,
	padVisible,
	progressBar,
	shorten,
	span,
	visibleWidth,
	widest,
} from '@/panel-text.js'
import { heldBy, heldText, itemTitle, PART_RULES, waitingOn } from '@/parts.js'
import { placeLabel } from '@/places.js'
import { isHeldBy, type Run } from '@/run-model.js'

/**
 * One delivery on the panel: the task with its bar, the contract, the pieces by
 * place and the proof. Each line fits {@link LINE_WIDTH} columns.
 */

export const TITLE_WIDTH = 40
const ITEM_TITLE_WIDTH = 32
const PEOPLE_WIDTH = 30
const BAR_WIDTH = 10
const INDENT = '   '
const GAP = '  '

export function titleOf(run: Run, task: Task | undefined): string {
	return oneLine(run.title ?? task?.title ?? '')
}

function countDone(items: Item[]): string {
	const done = items.filter(({ status }) => status === 'done').length

	return `${done}/${items.length}`
}

/** Who leads an item, and whoever helps on it now. */
function peopleOn(run: Run, task: Task, item: Item): string {
	const { lead } = PART_RULES[item.part]

	return [
		lead,
		...helpersOn(run, lead, task, item).map(({ id }) => id),
	]
		.map(agentLabel)
		.join(', ')
}

/** `after T-48.1`; the proof counts what is left instead of naming each piece. */
function waitText(task: Task, item: Item): string[] {
	const waiting = waitingOn(task, item.part)

	if (waiting.length === 0) {
		return []
	}

	return item.part === 'e2e'
		? [
				`${waiting.length} ${waiting.length === 1 ? 'piece' : 'pieces'} left`,
			]
		: [
				`after ${waiting.map((before) => before.id ?? itemName(task, before)).join(' and ')}`,
			]
}

/** What holds an item nobody started: another item, another task, or the person. */
function openSays(tasks: Task[], task: Task, item: Item): string {
	const waiting = waitingOn(task, item.part)
	// What an item before this one already waits for is said there.
	const held = heldBy(tasks, task, item.part).filter(
		(id) => !waiting.some(({ part }) => heldBy(tasks, task, part).includes(id)),
	)
	const owed = owedNow(task, item)

	return (
		[
			...waitText(task, item),
			...(held.length > 0
				? [
						`after ${oneLine(heldText(tasks, item.part, held))}`,
					]
				: []),
			...(owed.length > 0
				? [
						`waits for you: ${owed.join(', ')}`,
					]
				: []),
		].join(' · ') || 'ready to start'
	)
}

/** What one item says: how long it took, what is being done, or what holds it. */
function itemSays(
	run: Run,
	tasks: Task[],
	task: Task,
	item: Item,
	now: Date,
	width: number,
): string {
	if (item.status === 'done') {
		return `done · took ${span(item.startedAt, item.doneAt, now)}`
	}

	if (item.status !== 'doing') {
		return shorten(openSays(tasks, task, item), width)
	}

	const lead = recordOn(run, PART_RULES[item.part].lead, task, item)
	const question = lead
		? run.questions.find((entry) => isHeldBy(entry, lead))
		: undefined

	if (question) {
		return `waits for the answer to ${question.id}`
	}

	if (lead?.status !== 'running') {
		return shorten(
			`stopped · ${oneLine(lead?.reason ?? 'nobody is on it')}`,
			width,
		)
	}

	const time = `for ${span(lead.started_at, undefined, now)}`

	return lead.doing ? fitted(lead.doing, ` · ${time}`, width) : time
}

/** The pieces by what a person calls their place, in the order of the list. */
function groupsOf(pieces: Item[]): Map<string, Item[]> {
	const groups = new Map<string, Item[]>()

	for (const piece of pieces) {
		const label = piece.places
			? placeLabel(piece.places)
			: piece.part === 'backend'
				? 'API'
				: 'Screens'

		groups.set(label, [
			...(groups.get(label) ?? []),
			piece,
		])
	}

	return groups
}

function nameOnLine({ id, ...item }: Item): string {
	const title = shorten(oneLine(itemTitle(item)), ITEM_TITLE_WIDTH)

	return id ? `${id}${GAP}${title}` : title
}

/** The task's own line: its bar, how much is done, and what groups it. */
function headLine(run: Run, task: Task, paint: Paint): string {
	const items = itemsOf(task)
	const done = items.filter(({ status }) => status === 'done').length
	const title = `${run.task}${GAP}${padVisible(shorten(titleOf(run, task), TITLE_WIDTH), TITLE_WIDTH)}`
	const facts = [
		countDone(items),
		task.mode,
		task.milestone,
	]
		.flatMap((fact) => (fact ? oneLine(fact) : []))
		.join(' · ')
	const used = visibleWidth(`${runMark(run)} ${title}${GAP}${GAP}`) + BAR_WIDTH

	return `${runMark(run)} ${paint(title, BOLD)}${GAP}${progressBar(done, items.length, BAR_WIDTH, paint)}${GAP}${shorten(facts, LINE_WIDTH - used)}`
}

/** A delivery with its items: who has each one, and what waits for what. */
export function deliveryLines(
	run: Run,
	tasks: Task[],
	task: Task,
	now: Date,
	paint: Paint,
): string[] {
	const items = itemsOf(task)
	const names = widest(
		items.map((item) => (isPiece(item.part) ? INDENT : '') + nameOnLine(item)),
	)
	const people = Math.min(
		PEOPLE_WIDTH,
		widest(items.map((item) => peopleOn(run, task, item))),
	)
	const lineOf = (item: Item, indent: string): string => {
		const name = padVisible(
			nameOnLine(item),
			names - (indent.length - INDENT.length),
		)
		const who = padVisible(shorten(peopleOn(run, task, item), people), people)
		const before = `${indent}${itemMark(run, task, item)} ${name}${GAP}`
		const room = LINE_WIDTH - visibleWidth(before + who + GAP)

		return `${before}${paint(who, BOLD)}${GAP}${itemSays(run, tasks, task, item, now, room)}`
	}
	const linesOf = (isShown: (item: Item) => boolean) =>
		items.filter(isShown).map((item) => lineOf(item, INDENT))

	return [
		headLine(run, task, paint),
		...linesOf(({ part }) => !isPiece(part) && part !== 'e2e'),
		...[
			...groupsOf(items.filter(({ part }) => isPiece(part))),
		].flatMap(([label, pieces]) => [
			`${INDENT}${paint(shorten(label, TITLE_WIDTH), BOLD)}${GAP}${paint(countDone(pieces), DIM)}`,
			...pieces.map((item) => lineOf(item, INDENT + INDENT)),
		]),
		...linesOf(({ part }) => part === 'e2e'),
	]
}
