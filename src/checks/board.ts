import { existsSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

import {
	approvalProblems,
	BOARD_SCHEMA,
	CASE_ID,
	CASE_LEVELS,
	CASE_REF,
	CASE_STATES,
	contractChangeApproved,
	designValidated,
	EVIDENCE_EXTENSIONS,
	type Evidence,
	type EvidenceKind,
	type HistoryEntry,
	IMPACT_FIELDS,
	impactOf,
	isIsoDate,
	lastDelivery,
	STATUSES,
	type Status,
	TASK_ID,
	type Task,
	TOUCH_FIELDS,
	TRANSITIONS,
} from '@/board-model.js'
import { contractChanges } from '@/contract-freeze.js'
import { parseId } from '@/docs-ids.js'
import {
	buildStarted,
	buildStartOf,
	designOwed,
	heldBy,
	isDelivery,
	isPart,
	waitsForContract,
} from '@/parts.js'
import { passedGatesOf, phaseProblems, specTestsOf } from '@/phases.js'
import { runPath } from '@/run-model.js'
import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'
import {
	assembleBoard,
	boardDirectory,
	type DeliveryPayload,
	declaredIds,
	deliveryPayload,
	findBoardFile,
	isGateReport,
	labelOf,
	readBoard,
	retiredIds,
	STARTED,
	tasksOf,
} from '@/checks/harness.js'
import {
	blueprintOf,
	docsDomains,
	projectName,
	TASKS_DIRECTORY,
} from '@/checks/project-root.js'

/**
 * The board as a record that only grows.
 *
 * `.board` is the one place a project says what was done, a
 * file per task, and the value of that record is that it cannot be tidied. A task deleted because it
 * became obsolete takes with it the only trace that the work was planned,
 * approved and abandoned; a history rewritten to look linear hides the week a
 * task sat blocked. These checks hold the board to the shape that makes it
 * trustworthy, and say what they cannot see.
 */

function skippedBoard(id: string) {
	return conclude(id, [], 0, 'board')
}

const STATUS_SET = new Set<string>(STATUSES)

function sameEntry(left: HistoryEntry, right: HistoryEntry): boolean {
	return (
		left.status === right.status && left.at === right.at && left.by === right.by
	)
}

/**
 * `BRD-9` — the board is continuous.
 *
 * Nothing is deleted, an obsolete task is `superseded` and names its successor,
 * and `history` only grows: its last entry is the task's status and its dates
 * never go backwards. An id is never given to a second task.
 *
 * Deletion is the one property the files of today cannot show — a removed
 * task leaves nothing behind. When the context can read the last commit, the board
 * there is compared with the board now: a task that was there and is not is a
 * deletion, and a history that is no longer an extension of the committed one
 * was rewritten. Without that (no git, or a context built in a test), the
 * check says so in its summary rather than implying it looked.
 */
export const boardContinuous: Check = {
	id: 'board-continuous',
	rules: [
		'BRD-9',
	],
	async run(context: CheckContext) {
		const found = await readBoard(context)

		if (!found) {
			return skippedBoard('board-continuous')
		}

		const violations: Violation[] = []
		const tasks = tasksOf(found.board)
		const flag = (message: string) =>
			violations.push({
				file: found.file,
				message,
				rule: 'BRD-9',
			})

		if (found.board.schema !== BOARD_SCHEMA) {
			flag(
				`the board declares schema ${JSON.stringify(found.board.schema ?? null)}, not ${BOARD_SCHEMA} — every reader of the board, the docs' Board page among them, reads that schema and no other`,
			)
		}

		const ids = new Set(
			tasks.map((task) => task.id).filter((id): id is string => Boolean(id)),
		)
		const seen = new Map<string, number>()

		for (const [index, task] of tasks.entries()) {
			const where = labelOf(task, index)

			let hasTaskId = false

			if (task.id) {
				hasTaskId = TASK_ID.test(task.id)
			}

			if (!hasTaskId) {
				flag(
					`${where} has no T-n id (n a positive number, no leading zero) — a task nobody can cite cannot be superseded, depended on or delivered`,
				)
			} else if (task.id) {
				seen.set(task.id, (seen.get(task.id) ?? 0) + 1)
			}

			const knownStatus = STATUS_SET.has(task.status ?? '')

			if (!knownStatus) {
				flag(
					`${where} has status ${JSON.stringify(task.status ?? null)} — a board knows ${STATUSES.join(', ')}`,
				)
			}

			const taskHistory = task.history
			const hasHistory = Array.isArray(taskHistory)
			const history = hasHistory ? taskHistory : []

			if (history.length === 0) {
				flag(
					`${where} has no history — its status is a value nobody can trace to when it was set, or by whom`,
				)
			} else {
				const last = history[history.length - 1]

				if (last?.status !== task.status) {
					flag(
						`${where} is ${task.status ?? 'unset'} and its history ends in ${last?.status ?? 'nothing'} — the status changed without an entry, or an entry was removed`,
					)
				}

				if (history[0]?.status !== 'open') {
					flag(
						`${where} · history starts in ${history[0]?.status ?? 'nothing'} — every task is born open`,
					)
				}

				for (const [step, entry] of history.entries()) {
					const previous = history[step - 1]

					const entryStatusKnown = STATUS_SET.has(entry?.status ?? '')

					if (!entryStatusKnown) {
						flag(
							`${where} · history entry ${step + 1} has status ${JSON.stringify(entry?.status ?? null)} — a board knows ${STATUSES.join(', ')}`,
						)
						continue
					}

					const entryAt = entry.at
					const entryDated = isIsoDate(entryAt)

					if (!entryDated) {
						flag(
							`${where} · history entry ${step + 1} is dated ${JSON.stringify(entry.at ?? null)} — an entry carries an ISO date, or its order is a guess`,
						)
					} else if (previous) {
						const previousAt = previous.at
						const previousDated = isIsoDate(previousAt)

						if (previousDated) {
							const goesBackInTime = entryAt < previousAt

							if (goesBackInTime) {
								flag(
									`${where} · history goes back in time at entry ${step + 1} (${previous.at} → ${entry.at}) — history is appended, never reordered`,
								)
							}
						}
					}

					let namesMover = false

					if (typeof entry.by === 'string') {
						const mover = entry.by.trim()

						namesMover = mover !== ''
					}

					if (!namesMover) {
						flag(
							`${where} · history entry ${step + 1} says nobody moved it — every entry names who did`,
						)
					}

					let illegalMove = false

					if (previous) {
						const previousStatusKnown = STATUS_SET.has(previous.status ?? '')

						if (previousStatusKnown) {
							const legalMove = TRANSITIONS[previous.status as Status].includes(
								entry.status as Status,
							)

							illegalMove = !legalMove
						}
					}

					if (illegalMove) {
						flag(
							`${where} · history moves ${previous.status} → ${entry.status} at entry ${step + 1}, which is not a legal move — ${
								TRANSITIONS[previous.status as Status].length === 0
									? `${previous.status} is final; a change to it is a new task`
									: `from ${previous.status} a task goes to ${TRANSITIONS[previous.status as Status].join(', ')}`
							}`,
						)
					}
				}
			}

			if (task.status === 'done') {
				const unclaimed = await coversNotDelivered(context, found.file, task)

				if (unclaimed.length > 0) {
					flag(
						`${where} covers ${unclaimed.join(', ')}, which its last delivery's report did not claim — done is final; an id added after the delivery was never delivered, so it belongs to a new task`,
					)
				}
			}

			if (task.status === 'superseded') {
				if (!task.supersededBy) {
					flag(
						`${where} is superseded and names no successor — whoever reads it cannot find where its work went`,
					)
				} else if (task.supersededBy === task.id) {
					flag(`${where} is superseded by itself`)
				} else {
					const successorOnBoard = ids.has(task.supersededBy)

					if (!successorOnBoard) {
						flag(
							`${where} is superseded by ${task.supersededBy}, which is not on the board`,
						)
					} else {
						const successor = tasks.find(
							(candidate) => candidate.id === task.supersededBy,
						)

						if (successor?.status === 'superseded') {
							const comesBack = supersessionCycle(tasks, task)

							flag(
								`${where} is superseded by ${task.supersededBy}, which is itself superseded — name the task that carries the work now${
									comesBack
										? '; and the chain comes back to it, so nobody carries it'
										: ''
								}`,
							)
						}
					}
				}
			} else if (task.supersededBy) {
				flag(
					`${where} names a successor (${task.supersededBy}) while ${task.status ?? 'unset'} — only a superseded task has one`,
				)
			}
		}

		for (const [id, count] of seen) {
			if (count > 1) {
				flag(
					`${id} is used by ${count} tasks — an id is never reused, or a report that cites it proves one of them at random`,
				)
			}
		}

		let aside =
			' — HEAD not readable here, so a deleted task or a rewritten history cannot be detected'

		if (context.atHead && context.filesAtHead) {
			aside = ''

			for (const old of await tasksAtHead(context)) {
				if (!old.id) {
					continue
				}

				const now = tasks.find((task) => task.id === old.id)

				if (!now) {
					flag(
						`${old.id} is on the board at HEAD and gone now — a task is never deleted; mark it superseded and name its successor`,
					)
					continue
				}

				const oldHistory = old.history
				const nowHistory = now.history
				const oldHasHistory = Array.isArray(oldHistory)
				const nowHasHistory = Array.isArray(nowHistory)
				const kept = oldHasHistory ? oldHistory : []
				const current = nowHasHistory ? nowHistory : []
				let historyRewritten = kept.length > current.length

				if (!historyRewritten) {
					historyRewritten = kept.some((entry, step) => {
						const same = sameEntry(entry, current[step] ?? {})

						return !same
					})
				}

				if (historyRewritten) {
					flag(
						`${old.id} · history at HEAD is not where its history now starts — entries were edited or removed, and history is append-only`,
					)
				}

				const oldDeliveries = old.deliveries
				const nowDeliveries = now.deliveries
				const oldHasDeliveries = Array.isArray(oldDeliveries)
				const nowHasDeliveries = Array.isArray(nowDeliveries)
				const delivered = oldHasDeliveries ? oldDeliveries : []
				const deliveries = nowHasDeliveries ? nowDeliveries : []
				let deliveryRewritten = delivered.length > deliveries.length

				if (!deliveryRewritten) {
					deliveryRewritten = delivered.some(
						(entry, step) =>
							entry.report !== deliveries[step]?.report ||
							(entry.review ?? deliveries[step]?.review) !==
								deliveries[step]?.review ||
							entry.at !== deliveries[step]?.at ||
							entry.specHash !== deliveries[step]?.specHash,
					)
				}

				if (deliveryRewritten) {
					flag(
						`${old.id} · a delivery recorded at HEAD was changed or removed — deliveries are evidence, and evidence is appended`,
					)
				}

				// `done` is final (D2): what a delivered task promised, planned
				// and proved is the record of what was delivered, and editing it
				// rewrites that record. A change to delivered work is a new task.
				if (old.status === 'done') {
					const changed = DELIVERED_FIELDS.filter(
						(field) => canonical(old[field]) !== canonical(now[field]),
					)

					if (changed.length > 0) {
						flag(
							`${old.id} was done at HEAD and its ${changed.join(', ')} changed since — done is final; a change to delivered work is a new task`,
						)
					}
				}
			}
		}

		return conclude(
			'board-continuous',
			violations,
			tasks.length,
			'task(s)',
			aside,
		)
	},
}

/** What a delivered task keeps as it was delivered. */
const DELIVERED_FIELDS = [
	'title',
	'intent',
	'owner',
	'touches',
	'covers',
	'mode',
	'size',
	'discovery',
	'milestone',
	'subtasks',
	'impact',
	'cases',
	'evidence',
	'approvedBy',
	'approvedAt',
	'contractChangeApprovedBy',
	'contractChangeApprovedAt',
	'designValidatedBy',
	'designValidatedAt',
	'designValidatedCommit',
] as const

/** A value as text with its keys sorted, so two equal values read equal. */
function canonical(value: unknown): string {
	return (
		JSON.stringify(value, (_key, item: unknown) => {
			if (item === null || typeof item !== 'object') {
				return item
			}

			const isList = Array.isArray(item)

			if (isList) {
				return item
			}

			return Object.fromEntries(
				Object.entries(item as Record<string, unknown>).sort(
					([left], [right]) => (left < right ? -1 : left > right ? 1 : 0),
				),
			)
		}) ?? 'undefined'
	)
}

/**
 * The ids a done task covers that its last delivery did not claim.
 *
 * The delivery's report names what it proved (`task.covers`); an id the task
 * covers now and the report never claimed was added after the work was done.
 * Nothing when the report cannot be read or claims no list — that is
 * `board-report-linked`'s finding, not a second one here.
 */
async function coversNotDelivered(
	context: CheckContext,
	boardFile: string,
	task: Task,
): Promise<string[]> {
	const report = lastDelivery(task)?.report
	const file =
		typeof report === 'string' && report !== ''
			? findBoardFile(context, boardFile, report)
			: undefined
	const read = file ? await deliveryPayload(context, file) : undefined
	const claimed = read?.payload.task?.covers

	if (!read) {
		return []
	}

	const isReport = isGateReport(read.payload)

	if (!isReport) {
		return []
	}

	const claimsList = Array.isArray(claimed)

	if (!claimsList) {
		return []
	}

	const covers = task.covers
	const hasCovers = Array.isArray(covers)

	return (hasCovers ? covers : []).filter((id) => {
		if (typeof id !== 'string') {
			return false
		}

		const wasClaimed = claimed.includes(id)

		return !wasClaimed
	})
}

/** Whether following `supersededBy` from a task comes back to it. */
function supersessionCycle(tasks: Task[], from: Task): boolean {
	const seen = new Set<string>()
	let cursor: Task | undefined = from

	while (cursor?.supersededBy) {
		if (cursor.supersededBy === from.id) {
			return true
		}

		const visited = seen.has(cursor.supersededBy)

		if (visited) {
			return false
		}

		seen.add(cursor.supersededBy)
		cursor = tasks.find((task) => task.id === cursor?.supersededBy)
	}

	return false
}

/** The tasks as the last commit has them. */
async function tasksAtHead(context: CheckContext): Promise<Task[]> {
	const files = (await context.filesAtHead?.(TASKS_DIRECTORY)) ?? []
	const sources = await Promise.all(
		files.map(async (file) => ({
			file,
			text: (await context.atHead?.(file)) ?? '',
		})),
	)

	return tasksOf(assembleBoard({}, sources).board)
}

/**
 * `BRD-8`, `HRN-35` — a person approved the list before a task on it starts.
 *
 * One approval, for the whole list, signed on each task it carries: "yes, this
 * is the change, in this order". It is only worth anything before the change
 * exists, so a started task needs the signature, dated no later than the
 * start. A task that changes a screen or an operation also needs the Design a
 * person validated (`HRN-35`): that is what the contract is frozen at. On a
 * delivery the mode says when each is owed (`@/parts.js`).
 *
 * The impact's shape is read here too, for every task that still counts. An
 * empty list says "nothing changes there"; a missing one says nobody asked,
 * and the phases a delivery has to show (`BRD-10`) are derived from it. Its
 * `rules` may be left out: they are the rule ids the task covers.
 */
export const planApproved: Check = {
	id: 'plan-approved',
	rules: [
		'BRD-8',
		'HRN-35',
	],
	async run(context: CheckContext) {
		const found = await readBoard(context)

		if (!found) {
			return skippedBoard('plan-approved')
		}

		const violations: Violation[] = []
		const tasks = tasksOf(found.board).filter(
			(task) => task.status !== 'superseded',
		)
		const flag = (message: string, rule = 'BRD-8') =>
			violations.push({
				file: found.file,
				message,
				rule,
			})

		for (const [index, task] of tasks.entries()) {
			const where = labelOf(task, index)
			const impact = task.impact

			const impactIsObject = impact !== null && typeof impact === 'object'
			let impactIsList = false

			if (impactIsObject) {
				impactIsList = Array.isArray(impact)
			}

			if (!impactIsObject || impactIsList) {
				flag(`${where} has no impact — there is no plan for anyone to approve`)
			} else {
				for (const field of IMPACT_FIELDS) {
					const value = impact[field]

					if (field === 'rules' && value === undefined) {
						continue
					}

					const valueIsList = Array.isArray(value)
					let listOfLines = valueIsList

					if (valueIsList) {
						const holdsNonText = value.some((line) => typeof line !== 'string')

						listOfLines = !holdsNonText
					}

					if (!listOfLines) {
						flag(
							`${where} · impact.${field} is not a list of lines — an empty list says nothing changes there, a missing one says nobody asked`,
						)
					}
				}

				for (const key of Object.keys(impact)) {
					const isImpactField = (IMPACT_FIELDS as readonly string[]).includes(
						key,
					)

					if (!isImpactField) {
						flag(
							`${where} · impact.${key} is not part of a plan — a task states ${IMPACT_FIELDS.join(', ')}, and the code that implements them is decided later`,
						)
					}
				}
			}

			const started = buildStarted(task)

			if (!started) {
				continue
			}

			const designMissing = designOwed(task)

			if (designMissing) {
				flag(
					task.mode === 'talk'
						? `${where} is done and no person validated its screen — in talk that is the last step, recorded in designValidatedBy and designValidatedAt`
						: `${where} is ${task.status} with a screen or an operation, and no person validated its Design — designValidatedBy and designValidatedAt come before ${isDelivery(task) ? 'the backend and the complete frontend' : 'doing'}`,
					'HRN-35',
				)
			}

			for (const problem of approvalProblems(task, buildStartOf(task))) {
				flag(`${where} · ${problem}`)
			}
		}

		return conclude('plan-approved', violations, tasks.length, 'task(s)')
	},
}

/**
 * Whether a repository-relative path names something in this repository: a
 * tracked file, a folder of tracked files, or a file on disk inside the
 * project. A path that leaves the project is not evidence of anything in it.
 */
export function existsInRepository(
	context: CheckContext,
	file: string,
): boolean {
	const clean = file.replace(/^\.\//, '').replace(/\/$/, '')

	if (clean === '') {
		return false
	}

	const absolute = isAbsolute(clean)

	if (absolute) {
		return false
	}

	const climbsOut = clean.split('/').some((part) => part === '..')

	if (climbsOut) {
		return false
	}

	const tracked = context.files.includes(clean)

	if (tracked) {
		return true
	}

	const holdsTracked = context.files.some((candidate) =>
		candidate.startsWith(`${clean}/`),
	)

	if (holdsTracked) {
		return true
	}

	const target = resolve(context.workingDirectory, clean)
	const inside = relative(resolve(context.workingDirectory), target)
	const leavesProject = inside.startsWith('..')

	if (leavesProject) {
		return false
	}

	const insideIsAbsolute = isAbsolute(inside)

	if (insideIsAbsolute) {
		return false
	}

	const onDisk = existsSync(target)

	return onDisk
}

/**
 * Whether a path, as evidence, covers so much that it shows nothing: a folder
 * that holds the board itself is the agent's bookkeeping, or the whole
 * repository, never the thing a phase produced.
 */
export function coversTooMuch(boardFile: string, file: string): boolean {
	const clean = file
		.replace(/\/+/g, '/')
		.replace(/^(?:\.\/)+/, '')
		.replace(/\/$/, '')

	const isRepositoryRoot = clean === '' || clean === '.'

	if (isRepositoryRoot) {
		return true
	}

	const holdsBoard = boardFile.startsWith(`${clean}/`)

	return holdsBoard
}

/**
 * Whether a test a phase cites is a file in the repository: tracked, on disk
 * inside the project, or — written relative to an application — the tail of
 * a tracked path.
 */
export function testInRepository(context: CheckContext, test: string): boolean {
	const clean = test.replace(/^\.\//, '')

	const isFolder = context.files.some((candidate) =>
		candidate.startsWith(`${clean}/`),
	)

	const exists = existsInRepository(context, clean)

	if (exists && !isFolder) {
		return true
	}

	const tailOfTracked = context.files.some((candidate) =>
		candidate.endsWith(`/${clean}`),
	)

	return tailOfTracked
}

/**
 * `BRD-10` — every phase the impact implies shows evidence, or says why not.
 *
 * The phases are fixed — data, domain, routes, async, contract, e2e — and
 * which ones a task needs is derived from its impact, never chosen afterwards:
 * a task that touches data needs the data phase, one with operations needs
 * domain, routes and contract. The delivery report of a done task lists each
 * phase with the files, tests or gates that show it, or `n/a` with a reason.
 * A phase the impact implies and the report is silent about is the step that
 * was skipped.
 *
 * Read from the task's last delivery (see `deliveryPayload`). A delivery whose
 * report is missing is `board-report-linked`'s finding and is not repeated.
 */
export const phaseEvidence: Check = {
	id: 'phase-evidence',
	rules: [
		'BRD-10',
	],
	async run(context: CheckContext) {
		const found = await readBoard(context)

		if (!found) {
			return skippedBoard('phase-evidence')
		}

		const violations: Violation[] = []
		let inspected = 0

		for (const [index, task] of tasksOf(found.board).entries()) {
			if (task.status !== 'done') {
				continue
			}

			const where = labelOf(task, index)
			const delivery = lastDelivery(task)
			const report =
				typeof delivery?.report === 'string' && delivery.report !== ''
					? findBoardFile(context, found.file, delivery.report)
					: undefined

			if (!report) {
				continue
			}

			inspected += 1

			const read = await deliveryPayload(context, report)

			if (!read) {
				violations.push({
					file: report,
					message: `${where} · the delivery report carries no readable gate-report payload — no phase can show evidence`,
					rule: 'BRD-10',
				})
				continue
			}

			// Not a gate report at all, or another task's: `board-report-linked`
			// says so, and its phases are not this task's to judge.
			const isReport = isGateReport(read.payload)

			if (!isReport) {
				continue
			}

			if (read.payload.task?.id !== task.id) {
				continue
			}

			const committed = await context.atHead?.(read.file)

			violations.push(
				...phaseFindings(task, where, read.file, read.payload, {
					coversTooMuch: (file) => coversTooMuch(found.file, file),
					fileExists: (file) =>
						existsInRepository(context, file) ||
						wasLeftOnDisk(context, file, committed),
					passedGates: passedGatesOf(read.payload),
					specTests: specTestsOf(read.payload),
					testExists: (test) => testInRepository(context, test),
				}),
			)
		}

		return conclude(
			'phase-evidence',
			violations,
			inspected,
			'delivered task(s)',
		)
	},
}

/** What one delivery's phases owe its task's impact. */
export function phaseFindings(
	task: Task,
	where: string,
	file: string,
	payload: DeliveryPayload,
	world: Parameters<typeof phaseProblems>[2] = {},
): Violation[] {
	return phaseProblems(payload.phases, impactOf(task), world).map(
		(problem) => ({
			file,
			message: `${where} · ${problem}`,
			rule: 'BRD-10',
		}),
	)
}

/**
 * Every dependency cycle on the board, each once, as the ids around it with
 * the first repeated at the end: `T-4 → T-5 → T-4`.
 */
export function dependencyCycles(tasks: Task[]): string[][] {
	const edges = new Map<string, string[]>()

	for (const task of tasks) {
		if (typeof task?.id === 'string') {
			const dependsOn = task.dependsOn
			const hasDependencies = Array.isArray(dependsOn)

			edges.set(
				task.id,
				(hasDependencies ? dependsOn : []).filter(
					(other): other is string =>
						typeof other === 'string' && other !== task.id,
				),
			)
		}
	}

	const cycles: string[][] = []
	const reported = new Set<string>()
	const done = new Set<string>()

	const visit = (id: string, path: string[]) => {
		const at = path.indexOf(id)

		if (at !== -1) {
			const cycle = path.slice(at)
			const key = [
				...cycle,
			]
				.sort()
				.join(',')

			const alreadyReported = reported.has(key)

			if (!alreadyReported) {
				reported.add(key)
				cycles.push([
					...cycle,
					id,
				])
			}

			return
		}

		const visited = done.has(id)

		if (visited) {
			return
		}

		const hasEdges = edges.has(id)

		if (!hasEdges) {
			return
		}

		for (const next of edges.get(id) ?? []) {
			visit(next, [
				...path,
				id,
			])
		}

		done.add(id)
	}

	for (const id of [
		...edges.keys(),
	].sort()) {
		visit(id, [])
	}

	return cycles
}

/**
 * The fields a task carries as text, or null — what the Board page prints.
 */
const TEXT_FIELDS = [
	'approvedAt',
	'approvedBy',
	'blockedBy',
	'contractChangeApprovedAt',
	'contractChangeApprovedBy',
	'designValidatedAt',
	'designValidatedBy',
	'designValidatedCommit',
	'intent',
	'owner',
	'status',
	'supersededBy',
	'title',
] as const

/** What is wrong with what a task says it touches, by name. */
function touchProblems(
	touches: unknown,
	domains: Set<string>,
	domainsFolder: string,
): string[] {
	const lists =
		touches !== null && typeof touches === 'object'
			? (touches as Record<string, unknown>)
			: {}
	const problems = TOUCH_FIELDS.filter((field) => {
		const names = lists[field]
		const isList = Array.isArray(names)

		return !isList || !names.every(nonEmpty)
	}).map(
		(field) =>
			`touches.${field} is not a list of names — an empty list says it touches none`,
	)

	if (problems.length > 0) {
		return problems
	}

	const named = TOUCH_FIELDS.flatMap((field) => lists[field] as string[])

	if (named.length === 0) {
		return [
			'touches nothing — the board shows where the work lands and filters by it',
		]
	}

	return (lists.domains as string[])
		.filter((name) => !domains.has(name))
		.map(
			(name) =>
				`touches.domains names ${JSON.stringify(name)}, which has no folder under ${domainsFolder}/`,
		)
}

/**
 * Whether a proof file that is not here was left on the disk of who took it.
 *
 * Captures are not versioned (`HRN-60`), so a clone has the record and not the
 * picture. That is told from a file nobody has by two signs together: its whole
 * folder is missing, and the record already named it in the last commit. On the
 * machine that takes them, a capture that is missing is missing.
 */
function wasLeftOnDisk(
	context: CheckContext,
	file: string,
	committed: string | undefined,
): boolean {
	const clean = file.replace(/^\.\//, '')
	const isCapture = /^(?:\.board\/)?evidence\/./.test(clean)

	if (!isCapture || !committed) {
		return false
	}

	const folder = clean.slice(0, clean.lastIndexOf('/'))
	const hasFolder = existsInRepository(context, folder)

	return (
		!hasFolder &&
		[
			clean,
			clean.replace(/^\.board\//, ''),
		].some((path) => committed.includes(`"${path}"`))
	)
}

/** What is wrong with one piece of a task's evidence. */
function evidenceProblem(
	context: CheckContext,
	boardFile: string,
	task: Task,
	entry: Evidence | null,
	committed: string | undefined,
): string | undefined {
	const file = entry?.file

	if (!entry || typeof file !== 'string' || file === '') {
		return 'has evidence with no file'
	}

	const isKind = Object.hasOwn(EVIDENCE_EXTENSIONS, entry.kind ?? '')

	if (!isKind) {
		return `${file} is of kind ${JSON.stringify(entry.kind ?? null)} — evidence is ${Object.keys(EVIDENCE_EXTENSIONS).join(', ')}`
	}

	const extensions: readonly string[] =
		EVIDENCE_EXTENSIONS[entry.kind as EvidenceKind]
	const rightExtension = extensions.includes(file.split('.').at(-1) ?? '')

	if (!rightExtension) {
		return `${file} is no ${entry.kind} — one is kept as ${extensions.join(', ')}`
	}

	const captioned = nonEmpty(entry.caption)

	if (!captioned) {
		return `${file} has no caption — nobody can tell what it shows`
	}

	const moves = entry.kind !== 'image'
	const hasPoster = nonEmpty(entry.poster)

	if (moves && !hasPoster) {
		return `${file} has no poster — whoever asks for less motion has nothing to look at`
	}

	for (const path of [
		file,
		...(entry.poster
			? [
					entry.poster,
				]
			: []),
	]) {
		const ownFolder = path.startsWith(`evidence/${task.id}/`)
		const inBoard = `${boardDirectory(boardFile)}/${path}`
		const found =
			existsInRepository(context, inBoard) ||
			wasLeftOnDisk(context, inBoard, committed)

		if (!ownFolder || !found) {
			return `${path} is not a file of evidence/${task.id}/ beside the board`
		}
	}

	return undefined
}

function nonEmpty(value: unknown): boolean {
	if (typeof value !== 'string') {
		return false
	}

	const trimmed = value.trim()

	return trimmed !== ''
}

/**
 * How a task ran ahead of one it depends on, or nothing when it did not. A
 * delivery is held part by part (`HRN-59`); `done`, or with no part begun, whole.
 */
function startedTooEarly(
	tasks: Task[],
	task: Task,
	dependency: Task,
): string | undefined {
	const waits = STARTED.has(task.status ?? '') && dependency.status !== 'done'

	if (!waits) {
		return undefined
	}

	const stands = `which is ${dependency.status ?? 'unset'}`
	const isList = Array.isArray(task.subtasks)
	const begun = (isList ? (task.subtasks ?? []) : []).flatMap((subtask) =>
		isPart(subtask?.part) && subtask.status !== 'open'
			? [
					subtask.part,
				]
			: [],
	)
	const conversing = task.mode === 'together' && !buildStarted(task)

	if (
		!isList ||
		task.status === 'done' ||
		(begun.length === 0 && !conversing)
	) {
		return stands
	}

	const early = begun.filter((part) =>
		heldBy(tasks, task, part).includes(dependency.id ?? ''),
	)

	if (early.length === 0) {
		return undefined
	}

	const contractOnly = early.every((part) =>
		waitsForContract(tasks, part, dependency.id ?? ''),
	)

	return `${contractOnly ? 'whose contract is not done' : stands}, and its ${early.join(' and ')} started`
}

/**
 * `BRD-1`, `BRD-2`, `BRD-5`, `BRD-7` — every field of a task means what it
 * says.
 *
 * The other board gates each read one property and trust the rest of the
 * record. This one reads the record: an id a task covers that the docs never
 * declared, a case that proves something the task does not cover, a
 * dependency on a task that does not exist, a blocked task that does not say
 * why. Each is a value a person reading the board would believe, and each is
 * wrong in a way only a cross-reference shows.
 *
 * The finding names the law the field answers to:
 * - `BRD-1` — the board is this project's: `project` is the root
 *   `package.json`'s `name`, and each file of `tasks/` holds the task it is
 *   named after.
 * - `BRD-2` — `covers` names rule and criterion ids the docs declares
 *   (`<P>-n`, `<P>-AC-n`).
 * - `BRD-5` — a case has a `TC-n` id unique on the board, proves a declared id
 *   the task covers (or nothing), a known level and state, and a `from` that names a file
 *   and a case.
 * - `BRD-7` — the task's own shape: a title, an intent, an owner that is no
 *   e-mail, what it touches by name, evidence kept in `evidence/T-n/`, `impact.rules` naming rule ids
 *   the docs declares, `dependsOn` naming tasks on the board — done before
 *   the task starts, and never in a cycle — and a blocked task saying what
 *   blocks it.
 * - `HRN-59` — on a delivery, `dependsOn` holds the parts one by one: never the
 *   contract or the draft, and the frontend only until the contract is done,
 *   when the dependency has one.
 *
 * A delivered or superseded task may name an id retired since: the record of
 * what was built does not change when the docs moves on.
 */
export const taskShape: Check = {
	id: 'task-shape',
	rules: [
		'BRD-1',
		'BRD-2',
		'BRD-5',
		'BRD-7',
		'HRN-59',
	],
	async run(context: CheckContext) {
		const found = await readBoard(context)

		if (!found) {
			return skippedBoard('task-shape')
		}

		const violations: Violation[] = []
		const tasks = tasksOf(found.board)
		const flag = (rule: string, message: string) =>
			violations.push({
				file: found.file,
				message,
				rule,
			})
		const declared = new Set((await declaredIds(context)).keys())
		const retired = await retiredIds(context)
		const domains = new Set(
			(await docsDomains(context)).map((domain) => domain.folder),
		)
		const project = await projectName(context)
		const byId = new Map(
			tasks
				.filter((task) => typeof task?.id === 'string')
				.map((task) => [
					task.id as string,
					task,
				]),
		)
		const caseOwners = new Map<string, string>()

		if (project !== undefined && found.board.project !== project) {
			flag(
				'BRD-1',
				`the board says project ${JSON.stringify(found.board.project ?? null)} and this repository is ${project} (package.json) — a board copied from another project schedules that project's work`,
			)
		}

		for (const { file, message } of found.problems) {
			violations.push({
				file,
				message: `${file.slice(file.lastIndexOf('/') + 1)} ${message}`,
				rule: 'BRD-1',
			})
		}

		for (const [index, task] of tasks.entries()) {
			const where = labelOf(task, index)

			const designValidator = nonEmpty(task.designValidatedBy)
			const designValidationDate = isIsoDate(task.designValidatedAt)

			if (designValidator !== designValidationDate) {
				flag(
					'BRD-7',
					`${where} · a Design is validated by a name and an ISO date, together`,
				)
			}

			let commitMalformed = false

			if (task.designValidatedCommit) {
				const commitText = String(task.designValidatedCommit)
				const isCommit = /^[0-9a-f]{7,64}$/.test(commitText)

				commitMalformed = !isCommit
			}

			if (commitMalformed) {
				flag(
					'BRD-7',
					`${where} · designValidatedCommit is ${JSON.stringify(task.designValidatedCommit)}, not a commit`,
				)
			}

			const contractChangeApprover = nonEmpty(task.contractChangeApprovedBy)
			const contractChangeDate = isIsoDate(task.contractChangeApprovedAt)

			if (contractChangeApprover !== contractChangeDate) {
				flag(
					'BRD-7',
					`${where} · a contract change is approved by a name and an ISO date, together`,
				)
			}

			for (const field of TEXT_FIELDS) {
				const value: unknown = task[field]

				if (
					value !== null &&
					value !== undefined &&
					typeof value !== 'string'
				) {
					flag(
						'BRD-7',
						`${where} · ${field} is ${JSON.stringify(value) ?? String(value)}, not text — the Board page prints it as text`,
					)
				}
			}
			const history = task.status === 'done' || task.status === 'superseded'
			const known = (id: string) => {
				const isDeclared = declared.has(id)

				if (isDeclared) {
					return true
				}

				if (!history) {
					return false
				}

				const isRetired = retired.has(id)

				return isRetired
			}
			const taskCovers = task.covers
			const coversAreList = Array.isArray(taskCovers)
			const covers = coversAreList ? taskCovers : []
			const hasTitle = nonEmpty(task.title)

			if (!hasTitle) {
				flag('BRD-7', `${where} has no title — the board lists it as nothing`)
			}

			const hasIntent = nonEmpty(task.intent)

			if (!hasIntent) {
				flag(
					'BRD-7',
					`${where} states no intent — a plan nobody can read in one sentence is not approvable`,
				)
			}

			const hasOwner = nonEmpty(task.owner)

			if (!hasOwner) {
				flag(
					'BRD-7',
					`${where} has no owner — the git user.name of who answers for it, which the board filters by`,
				)
			} else if (String(task.owner).includes('@')) {
				flag(
					'BRD-7',
					`${where} is owned by an e-mail — the owner is a git user.name; the board is published`,
				)
			}

			for (const problem of touchProblems(
				task.touches,
				domains,
				blueprintOf(context).domains,
			)) {
				flag('BRD-7', `${where} · ${problem}`)
			}

			const evidence = task.evidence
			const evidenceIsList = Array.isArray(evidence)
			const committed = [
				await context.atHead?.(`${TASKS_DIRECTORY}/${task.id}.json`),
				await context.atHead?.(found.file),
			].join('\n')

			if (!evidenceIsList) {
				flag('BRD-7', `${where} · evidence is not a list`)
			}

			for (const entry of evidenceIsList ? evidence : []) {
				const problem = evidenceProblem(
					context,
					found.file,
					task,
					entry,
					committed,
				)

				if (problem) {
					flag('BRD-7', `${where} · ${problem}`)
				}
			}

			if (taskCovers !== undefined && !coversAreList) {
				flag('BRD-2', `${where} · covers is not a list of ids`)
			}

			for (const id of covers) {
				let declaredId = false

				if (typeof id === 'string') {
					declaredId = known(id)
				}

				if (!declaredId) {
					flag(
						'BRD-2',
						`${where} covers ${JSON.stringify(id)}, which the docs does not declare — a task covers rule and criterion ids (<P>-n, <P>-AC-n) that exist`,
					)
				}
			}

			const rules = task.impact?.rules

			const rulesAreList = Array.isArray(rules)

			for (const line of rulesAreList ? rules : []) {
				const parsed = typeof line === 'string' ? parseId(line) : undefined
				let declaredRule = false

				if (parsed?.kind === 'rule') {
					declaredRule = known(line)
				}

				if (!declaredRule) {
					flag(
						'BRD-7',
						`${where} · impact.rules lists ${JSON.stringify(line)} — that list names rule ids the docs declares (<P>-n); what the rule means is on its page`,
					)
				}
			}

			const taskCases = task.cases
			const casesAreList = Array.isArray(taskCases)

			for (const [position, entry] of (casesAreList
				? taskCases
				: []
			).entries()) {
				if (entry === null || typeof entry !== 'object') {
					flag(
						'BRD-5',
						`${where} · case ${position + 1} is ${JSON.stringify(entry)}, not a case — a report lists cases by id`,
					)
					continue
				}

				const id = entry?.id
				const label = typeof id === 'string' && id !== '' ? id : 'a case'

				if (typeof id === 'string' && id !== '') {
					const isCaseId = CASE_ID.test(id)

					if (!isCaseId) {
						flag(
							'BRD-5',
							`${where} · case ${JSON.stringify(id)} is not a TC-n id — a report lists a case under its id`,
						)
					}

					const owner = caseOwners.get(id)

					if (owner) {
						flag(
							'BRD-5',
							`${where} · ${id} is already ${owner}'s — a case id is global to the board, or a test proves two cases at random`,
						)
					} else {
						caseOwners.set(id, task.id ?? where)
					}
				}

				if (entry?.proves !== null && entry?.proves !== undefined) {
					const proves = entry.proves
					let provesDeclared = false

					if (typeof proves === 'string') {
						provesDeclared = known(proves)
					}

					if (!provesDeclared) {
						flag(
							'BRD-5',
							`${where} · ${label} proves ${JSON.stringify(entry.proves)}, which the docs does not declare`,
						)
					} else if (typeof proves === 'string') {
						const covered = covers.includes(proves)

						if (!covered) {
							flag(
								'BRD-5',
								`${where} · ${label} proves ${entry.proves}, which the task does not cover — a case proves something its task promised`,
							)
						}
					}
				}

				let unknownLevel = false

				if (entry?.level !== undefined) {
					const knownLevel = (CASE_LEVELS as readonly string[]).includes(
						entry.level,
					)

					unknownLevel = !knownLevel
				}

				if (unknownLevel) {
					flag(
						'BRD-5',
						`${where} · ${label} is at level ${JSON.stringify(entry.level)} — a case is proven at ${CASE_LEVELS.join(', ')}`,
					)
				}

				const knownState = (CASE_STATES as readonly string[]).includes(
					entry.state ?? '',
				)

				if (!knownState) {
					flag(
						'BRD-5',
						`${where} · ${label} is in state ${JSON.stringify(entry.state ?? null)} — a case is ${CASE_STATES.join(', ')}`,
					)
				} else if (task.status === 'done' && entry.state !== 'passed') {
					flag(
						'BRD-5',
						`${where} is done and ${label} is ${entry.state} — a task is delivered with every case passed`,
					)
				}

				if (entry.test !== undefined) {
					const inRepository =
						typeof entry.test === 'string' &&
						testInRepository(context, entry.test)

					if (!inRepository) {
						flag(
							'BRD-5',
							`${where} · ${label} is proved by ${JSON.stringify(entry.test)}, which is not a file in the repository`,
						)
					}
				}

				if (entry?.from !== undefined) {
					const named = CASE_REF.test(String(entry.from))

					if (!named) {
						flag(
							'BRD-5',
							`${where} · ${label} comes from ${JSON.stringify(entry.from)} — a case of the bar is named by its file and its id, .review/cases/orders.json#refund-partial`,
						)
					}
				}
			}

			const dependsOn = task.dependsOn
			const dependsOnIsList = Array.isArray(dependsOn)

			if (dependsOn !== undefined && !dependsOnIsList) {
				flag('BRD-7', `${where} · dependsOn is not a list of task ids`)
			}

			for (const other of dependsOnIsList ? dependsOn : []) {
				const dependency =
					typeof other === 'string' ? byId.get(other) : undefined

				if (!dependency) {
					flag(
						'BRD-7',
						`${where} depends on ${JSON.stringify(other)}, which is not on the board`,
					)
				} else if (other === task.id) {
					flag('BRD-7', `${where} depends on itself`)
				} else if (
					dependency.status === 'superseded' &&
					task.status !== 'done' &&
					task.status !== 'superseded'
				) {
					flag(
						'BRD-7',
						`${where} depends on ${other}, which is superseded and will never be done — depend on ${
							typeof dependency.supersededBy === 'string'
								? dependency.supersededBy
								: 'its successor'
						}, the task that carries its work now`,
					)
				} else {
					const problem = startedTooEarly(tasks, task, dependency)

					if (problem) {
						flag(
							isDelivery(task) ? 'HRN-59' : 'BRD-7',
							`${where} is ${task.status} and depends on ${other}, ${problem} — work started on a base that is not there`,
						)
					}
				}
			}

			const saysWhatBlocks = nonEmpty(task.blockedBy)

			if (task.status === 'blocked' && !saysWhatBlocks) {
				flag(
					'BRD-7',
					`${where} is blocked and does not say by what — nobody can unblock a reason nobody wrote`,
				)
			} else if (task.status !== 'blocked' && saysWhatBlocks) {
				flag(
					'BRD-7',
					`${where} is ${task.status ?? 'unset'} and still carries blockedBy — clear it when the task moves on`,
				)
			}
		}

		for (const cycle of dependencyCycles(tasks)) {
			flag(
				'BRD-7',
				`${cycle.join(' → ')} — a dependency cycle: each waits for the other to be done, so none of them can start`,
			)
		}

		return conclude('task-shape', violations, tasks.length, 'task(s)')
	},
}

const VERDICT = 'clean'

/**
 * `HRN-51` — a delivery was read by somebody who did not write it.
 *
 * The review is the step nobody misses when it is skipped, so the delivery
 * names what `turystack-code-review` answered and this reads it: complete, at
 * a commit, with nothing critical or high left open. One review covers every
 * task delivered together, and each of them names it. Whether the reader was
 * really somebody else is not something a file can say.
 */
export const deliveryReviewed: Check = {
	id: 'delivery-reviewed',
	rules: [
		'HRN-51',
	],
	async run(context: CheckContext) {
		const found = await readBoard(context)

		if (!found) {
			return skippedBoard('delivery-reviewed')
		}

		const violations: Violation[] = []
		const done = tasksOf(found.board).filter((task) => task.status === 'done')

		for (const [index, task] of done.entries()) {
			const where = labelOf(task, index)
			const review = lastDelivery(task)?.review
			const flag = (message: string) =>
				violations.push({
					file: found.file,
					message: `${where} ${message}`,
					rule: 'HRN-51',
				})

			if (!review) {
				flag(
					'was delivered and names no review — turystack-code-review reads every delivery once, and its answer is the review of the delivery',
				)
				continue
			}

			const file = findBoardFile(context, found.file, review)
			const answer = file ? await reviewAnswer(context, file) : undefined

			if (!answer) {
				flag(
					`names ${JSON.stringify(review)} as its review, which is no review in the repository — the JSON of turystack-code-review (04-report.md)`,
				)
				continue
			}

			if (typeof answer.reviewed_commit !== 'string') {
				flag(`has a review of no commit (${review})`)
			}

			if (answer.complete !== true || answer.verdict !== VERDICT) {
				flag(
					`has a review that ends in ${JSON.stringify(answer.verdict ?? null)}${answer.complete === true ? '' : ', incomplete'} — what it found goes back to who owns it, and the fix is read again`,
				)
			}
		}

		return conclude(
			'delivery-reviewed',
			violations,
			done.length,
			'delivered task(s)',
		)
	},
}

async function reviewAnswer(
	context: CheckContext,
	file: string,
): Promise<Record<string, unknown> | undefined> {
	try {
		const parsed: unknown = JSON.parse(await context.read(file))

		return parsed !== null && typeof parsed === 'object'
			? (parsed as Record<string, unknown>)
			: undefined
	} catch {
		return undefined
	}
}

/**
 * `HRN-39` — the contract a person validated is the one being built.
 *
 * Read from git for every task being built, from the commit they validated. A
 * task with a recorded run is `run-consistent`'s, which reads the same thing
 * and what the run decided about it.
 */
export const contractFrozen: Check = {
	id: 'contract-frozen',
	rules: [
		'HRN-39',
	],
	async run(context: CheckContext) {
		const found = await readBoard(context)

		if (!found) {
			return skippedBoard('contract-frozen')
		}

		const violations: Violation[] = []
		const frozen = tasksOf(found.board).filter((task) => {
			const recorded = context.files.includes(runPath(task.id ?? ''))

			return (
				task.status === 'doing' &&
				!recorded &&
				designValidated(task) &&
				!contractChangeApproved(task)
			)
		})

		for (const [index, task] of frozen.entries()) {
			const where = labelOf(task, index)
			const changes = await contractChanges(context.workingDirectory, task)

			if (changes.kind === 'no-baseline') {
				violations.push({
					file: found.file,
					message: `${where} froze the contract and git has nothing to compare it with — record the commit the person validated in designValidatedCommit`,
					rule: 'HRN-39',
				})
			}

			for (const file of changes.kind === 'read' ? changes.files : []) {
				violations.push({
					file,
					message: `${where} is being built and the contract differs from what the person validated${task.designValidatedCommit ? '' : ' (no designValidatedCommit, so it is compared with the default branch)'} — a change is theirs to decide: the screen moves with it, and contractChangeApprovedBy and contractChangeApprovedAt record the yes`,
					rule: 'HRN-39',
					task: task.id,
				})
			}
		}

		return conclude(
			'contract-frozen',
			violations,
			frozen.length,
			'task(s) being built on a validated contract',
		)
	},
}

export const BOARD_CHECKS: Check[] = [
	boardContinuous,
	contractFrozen,
	deliveryReviewed,
	phaseEvidence,
	planApproved,
	taskShape,
]
