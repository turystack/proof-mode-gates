import {
	designValidated,
	isApproved,
	lastDelivery,
	needsDesign,
} from '@/board-model.js'
import { itemName } from '@/items.js'
import type { Ledger, LedgerEntry } from '@/ledger.js'
import { inBackoff, retriesAt } from '@/ledger.js'
import {
	buildStarted,
	CONTRACT_READY,
	heldNote,
	isDelivery,
	startableItems,
} from '@/parts.js'
import { hashOf, hashOfAll } from '@/spec-hash.js'
import type { CheckContext } from '@/types.js'

import {
	declaredIds,
	findBoardFile,
	readBoard,
	type Task,
	tasksOf,
} from '@/checks/harness.js'
import { docsPages } from '@/checks/project-root.js'
import { isUnfilled, stripFences } from '@/checks/unfilled.js'

/**
 * Why a row is on the list.
 *
 * Five kinds, and the split that matters is not "urgent / not urgent" — it is
 * **what the reader has to do to make it go away**. `uncovered` needs a board
 * entry, `ready` needs code, `stale` needs an audit, `unproven` needs a report
 * that records what it proved, and `waiting` needs somebody else first.
 */
export type NextKind = 'uncovered' | 'stale' | 'ready' | 'unproven' | 'waiting'

/**
 * One line of the selector's output.
 *
 * Deliberately the shape a loop's gate emits: a key, a digest of what it is
 * about, whether it can be picked up now, and the evidence for saying so. The
 * caller — a person, a script, or an agent — decides what to do with it. This
 * decides only what is open.
 */
export type NextRow = {
	actionable: boolean
	/** The digest this row was computed from, so a repeat run can skip it. */
	contentHash: string
	/** Why this row says what it says, in one line a person can check. */
	evidence: string
	key: string
	kind: NextKind
}

/** Statuses that mean the task is not waiting to be picked up. */
const IN_FLIGHT = new Set([
	'blocked',
	'doing',
])

const ORDER: NextKind[] = [
	'uncovered',
	'stale',
	'ready',
	'unproven',
	'waiting',
]

function labelOf(task: Task, index: number): string {
	return task.id ?? task.title ?? `task ${index + 1}`
}

type ReportPayload = {
	task?: {
		specHash?: Record<string, string>
	}
}

/** The ledger travels with the board it is about. */
export const LEDGER_FILE = 'ledger.json'

/**
 * What earlier runs left about these tasks, when there is a ledger to read.
 *
 * Absent is not broken. A project that has never recorded a run has no history,
 * and the selector says the same things it said before there was a ledger.
 */
async function readLedger(
	context: CheckContext,
	directory: string,
): Promise<Ledger> {
	const file = `${directory}/${LEDGER_FILE}`

	const hasLedger = context.files.includes(file)

	if (!hasLedger) {
		return {}
	}

	try {
		const parsed: unknown = JSON.parse(await context.read(file))

		return parsed !== null && typeof parsed === 'object'
			? (parsed as Ledger)
			: {}
	} catch {
		return {}
	}
}

/** Which parts of a delivery may start now, the contract first, and what holds the next. */
function openParts(tasks: Task[], task: Task): string {
	const ready = startableItems(tasks, task)
	const contract = ready.some(({ part }) => part === 'contract')
	const others = ready
		.filter(({ part }) => part !== 'contract')
		.map((item) => itemName(task, item))
	const held = heldNote(tasks, task)

	return [
		contract ? CONTRACT_READY : '',
		held ?? '',
		others.length > 0
			? `may start${contract ? ' too' : ''}: ${others.join(', ')}`
			: '',
	]
		.filter(Boolean)
		.map((note) => ` · ${note}`)
		.join('')
}

/** How a run of red shows up in a row that is otherwise ready. */
function failureNote(entry: LedgerEntry | undefined): string {
	const count = entry?.failCount ?? 0

	return count === 0
		? ''
		: ` · ${count} failed run(s)${entry?.failedOn ? `, last on ${entry.failedOn}` : ''}`
}

const PAYLOAD =
	/<script type="application\/json" id="gate-report">([\s\S]*?)<\/script>/

function parsePayload(text: string): ReportPayload | undefined {
	try {
		const parsed: unknown = JSON.parse(text)

		return parsed !== null && typeof parsed === 'object'
			? (parsed as ReportPayload)
			: undefined
	} catch {
		return undefined
	}
}

/**
 * What a done task's last delivery recorded, when it can be read.
 *
 * The delivery points at the report page (`reports/T-n/gate-report.html`); the
 * payload is `gate-report.json` beside it, or the report itself when it is the
 * JSON, or the `#gate-report` block the page embeds. `board-report-linked`
 * already fails a delivery that points at nothing, so this does not repeat the
 * finding — it reports what it can read, and says so when it cannot.
 */
async function readReport(
	context: CheckContext,
	boardFile: string,
	task: Task,
): Promise<ReportPayload | undefined> {
	const report = lastDelivery(task)?.report ?? ''

	if (report === '') {
		return undefined
	}

	const file = findBoardFile(context, boardFile, report)

	if (!file) {
		return undefined
	}

	const sibling = `${file.slice(0, file.lastIndexOf('/') + 1)}gate-report.json`

	if (sibling !== file) {
		const hasSibling = context.files.includes(sibling)

		if (hasSibling) {
			return parsePayload(await context.read(sibling))
		}
	}

	const source = await context.read(file)
	const isJson = file.endsWith('.json')

	return isJson
		? parsePayload(source)
		: parsePayload(PAYLOAD.exec(source)?.[1] ?? '')
}

/**
 * Why the board cannot answer "what is open" yet, or nothing when it can.
 *
 * A day-one docs — pages still carrying their unfilled marker, or declaring
 * no id at all — with an empty board has nothing open for the
 * wrong reason: nothing was decided, so nothing could be scheduled. Saying
 * "nothing open" there reads as "all done", which is the opposite of true.
 */
export async function notBootstrapped(
	context: CheckContext,
): Promise<string | undefined> {
	const found = await readBoard(context)

	if (!found) {
		return undefined
	}

	const taskCount = tasksOf(found.board).length

	if (taskCount > 0) {
		return undefined
	}

	const unfilledPages: string[] = []

	for (const page of docsPages(context)) {
		const pageSource = await context.read(page)
		const unfilled = isUnfilled(stripFences(pageSource))

		if (unfilled) {
			unfilledPages.push(page)
		}
	}

	const declared = (await declaredIds(context)).size

	if (unfilledPages.length === 0 && declared > 0) {
		return undefined
	}

	return `the docs is not written yet — ${
		unfilledPages.length > 0
			? `${unfilledPages.length} page(s) still unfilled (${unfilledPages.slice(0, 5).join(', ')}${unfilledPages.length > 5 ? ', …' : ''})`
			: 'it declares no id'
	} and the board has no task, so there is nothing to select from. \`turystack-harness\` › \`02-docs.md\` fills it, then \`04-board.md\` derives the board`
}

/**
 * What is open, derived rather than remembered.
 *
 * The board, the docs and the reports already say what is waiting, and all
 * three are files. Asking a model to read them and summarise is the expensive
 * way to compute something that has one right answer.
 *
 * A row is emitted only when there is something to say. A task whose claimed
 * decisions have not moved since its report produces no line at all, which is
 * what makes the list short enough to read.
 */
export async function next(
	context: CheckContext,
	{
		now = new Date(),
	}: {
		now?: Date
	} = {},
): Promise<NextRow[]> {
	const found = await readBoard(context)

	if (!found) {
		return []
	}

	const directory = found.file.slice(0, found.file.lastIndexOf('/'))
	const ledger = await readLedger(context, directory)
	const declared = await declaredIds(context)
	const hashes = new Map(
		[
			...declared.entries(),
		].map(([id, declaration]) => [
			id,
			hashOf(declaration),
		]),
	)

	// A superseded task is history: it schedules nothing and is never offered.
	const tasks = tasksOf(found.board).filter(
		(task) => task.status !== 'superseded',
	)
	const covered = new Set(tasks.flatMap((task) => task.covers ?? []))
	const done = new Set(
		tasks
			.filter((task) => task.status === 'done')
			.map((task) => task.id)
			.filter((id): id is string => id !== undefined),
	)
	const rows: NextRow[] = []
	/** The deliveries whose contract may start: first among their kind (`HRN-59`). */
	const contractFirst = new Set(
		tasks.flatMap((task, index) =>
			startableItems(tasks, task).some(({ part }) => part === 'contract')
				? [
						labelOf(task, index),
					]
				: [],
		),
	)

	for (const [id, hash] of hashes) {
		const isCovered = covered.has(id)

		if (!isCovered) {
			rows.push({
				actionable: true,
				contentHash: hash,
				evidence: `declared in ${declared.get(id)?.file ?? 'the docs'} and no task names it`,
				key: id,
				kind: 'uncovered',
			})
		}
	}

	for (const [index, task] of tasks.entries()) {
		const key = labelOf(task, index)
		const covers = (task.covers ?? []).filter((id) => hashes.has(id))
		const contentHash = hashOfAll(covers.map((id) => hashes.get(id) ?? ''))

		if (task.status === 'done') {
			const report = await readReport(context, found.file, task)
			const recordedHash = lastDelivery(task)?.specHash

			// A delivery records one combined digest of what it covered. When the
			// report cannot be read, that digest still answers "moved or not",
			// only without saying which id moved.
			if (!report && recordedHash) {
				if (recordedHash !== contentHash) {
					rows.push({
						actionable: true,
						contentHash,
						evidence: `one of ${covers.join(', ')} moved in the docs since the delivery — its report is unreadable, so which one is not known`,
						key,
						kind: 'stale',
					})
				}

				continue
			}

			if (!report) {
				rows.push({
					actionable: false,
					contentHash,
					evidence:
						'done, and its report could not be read — nothing records what was proved',
					key,
					kind: 'unproven',
				})
				continue
			}

			const recorded = report.task?.specHash ?? {}
			const unrecorded = covers.filter((id) => recorded[id] === undefined)
			const moved = covers.filter((id) => {
				if (recorded[id] === undefined) {
					return false
				}

				const currentHash = hashes.get(id)

				return recorded[id] !== currentHash
			})

			if (unrecorded.length > 0) {
				rows.push({
					actionable: false,
					contentHash,
					evidence: `the report records no digest for ${unrecorded.join(', ')} — whether the decision moved cannot be established`,
					key,
					kind: 'unproven',
				})
				continue
			}

			if (moved.length > 0) {
				rows.push({
					actionable: true,
					contentHash,
					evidence: `${moved.join(', ')} moved in the docs since the report proved it`,
					key,
					kind: 'stale',
				})
			}

			continue
		}

		const inFlight = IN_FLIGHT.has(task.status ?? '')

		if (inFlight) {
			rows.push({
				actionable: false,
				contentHash,
				evidence: `${task.status} — somebody is on it, or something is in the way${openParts(tasks, task)}`,
				key,
				kind: 'waiting',
			})
			continue
		}

		const delivery = isDelivery(task)
		// `together` is approved after the conversation, `talk` validated after the build.
		const conversing =
			delivery && task.mode === 'together' && !buildStarted(task)
		const designPending =
			!delivery && needsDesign(task) && !designValidated(task)
		const approved = conversing || isApproved(task)
		const unapproved = [
			designPending ? 'Design has not been validated' : '',
			approved ? '' : 'list has not been approved',
		].filter(Boolean)

		if (unapproved.length > 0) {
			rows.push({
				actionable: false,
				contentHash,
				evidence: `its ${unapproved.join(' and its ')} by a person`,
				key,
				kind: 'waiting',
			})
			continue
		}

		const pending = (task.dependsOn ?? []).filter((id) => !done.has(id))

		// A delivery held by another still opens the parts that one does not hold.
		if (pending.length > 0 && startableItems(tasks, task).length === 0) {
			rows.push({
				actionable: false,
				contentHash,
				evidence: `waits on ${pending.join(', ')}, not done yet`,
				key,
				kind: 'waiting',
			})
			continue
		}

		const entry = ledger[key]

		const backingOff = inBackoff(entry, now)

		if (backingOff) {
			rows.push({
				actionable: false,
				contentHash,
				evidence: `${entry?.failCount} failed run(s)${entry?.failedOn ? `, last on ${entry.failedOn}` : ''} — backing off until ${retriesAt(entry)}`,
				key,
				kind: 'waiting',
			})
			continue
		}

		rows.push({
			actionable: true,
			contentHash,
			evidence: `${isApproved(task) ? `approved by ${task.approvedBy}` : 'made together with the person'}${openParts(tasks, task)}${covers.length > 0 ? ` · covers ${covers.join(', ')}` : ''}${failureNote(entry)}`,
			key,
			kind: 'ready',
		})
	}

	return rows.sort((left, right) => {
		const kindOrder = ORDER.indexOf(left.kind) - ORDER.indexOf(right.kind)

		if (kindOrder) {
			return kindOrder
		}

		const contractOrder =
			Number(contractFirst.has(right.key)) - Number(contractFirst.has(left.key))

		if (contractOrder) {
			return contractOrder
		}

		return left.key.localeCompare(right.key)
	})
}
