import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'

import { byTaskId, isApproved, type Task } from '@/board-model.js'
import { heldNote, isDelivery, startableItems } from '@/parts.js'
import { boardTasks, type Run, readRun, runPath } from '@/run-model.js'

import { BOARD_FILE, RUNS_DIRECTORY } from '@/checks/project-root.js'

/** What the panel reads: the runs, the board and the project's name. */

/** One run on the panel, or the reason its file could not be read. */
export type PanelRun = {
	problems?: string[]
	run?: Run
	task: string
}

export type PanelState = {
	project: string
	runs: PanelRun[]
	tasks: Task[]
}

/** The name on the board, or the folder's when the board does not say it. */
async function projectName(workingDirectory: string): Promise<string> {
	const source = await readFile(
		resolve(workingDirectory, BOARD_FILE),
		'utf8',
	).catch(() => '')

	try {
		const { project } = JSON.parse(source)

		if (typeof project === 'string' && project.trim() !== '') {
			return project
		}
	} catch {
		// A board that cannot be read is the gates' finding, not the panel's.
	}

	return basename(resolve(workingDirectory))
}

/** Every run file under the board, read fresh, plus the board's tasks. */
export async function loadPanelState(
	workingDirectory: string,
): Promise<PanelState> {
	const entries = await readdir(resolve(workingDirectory, RUNS_DIRECTORY), {
		withFileTypes: true,
	}).catch(() => [])
	const runs: PanelRun[] = []

	for (const entry of entries) {
		const directory = entry.isDirectory()

		if (!directory) {
			continue
		}

		const file = resolve(workingDirectory, runPath(entry.name))
		const started = existsSync(file)

		// A folder left by a start that was refused is nobody's work.
		if (!started) {
			continue
		}

		const read = await readRun(file)

		runs.push(
			'run' in read
				? {
						run: read.run,
						task: entry.name,
					}
				: {
						problems: read.problems,
						task: entry.name,
					},
		)
	}

	runs.sort((left, right) => taskOrder(left.task) - taskOrder(right.task))

	return {
		project: await projectName(workingDirectory),
		runs,
		tasks: (await boardTasks(workingDirectory)) ?? [],
	}
}

function taskOrder(id: string): number {
	const match = /^[TW]-(\d+)$/.exec(id)

	return match ? Number(match[1]) : Number.POSITIVE_INFINITY
}

/** The deliveries of the board: tasks with parts, replaced ones left out. */
export function deliveriesOf(tasks: Task[]): Task[] {
	return tasks.filter(
		(task) => isDelivery(task) && task.status !== 'superseded',
	)
}

export type NextDelivery = {
	/** The deliveries it still waits for, when none of its parts may start. */
	after: string[]
	/** Its contract may start now, whatever it depends on. */
	contract: boolean
	/** The first part another delivery holds, `backend after T-3 code`. */
	held?: string
	task: Task
}

/**
 * The approved deliveries nobody has started, and what each waits for: the
 * contracts that may start come first (`HRN-59`).
 */
export function nextDeliveries(tasks: Task[], live: Run[]): NextDelivery[] {
	return deliveriesOf(tasks)
		.filter(
			(task) =>
				task.status === 'open' &&
				isApproved(task) &&
				!live.some((run) => run.task === task.id),
		)
		.sort(byTaskId)
		.map((task) => {
			const startable = startableItems(tasks, task)

			return {
				after:
					startable.length > 0
						? []
						: (task.dependsOn ?? []).filter(
								(id) =>
									tasks.find((other) => other.id === id)?.status !== 'done',
							),
				contract: startable.some(({ part }) => part === 'contract'),
				held: startable.length > 0 ? heldNote(tasks, task) : undefined,
				task,
			}
		})
		.sort((left, right) => Number(right.contract) - Number(left.contract))
}
