import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import type { Task } from '@/board-model.js'
import { compactCovers, expandCovers } from '@/covers.js'
import { writeWhole } from '@/run-model.js'
import type { CheckContext } from '@/types.js'

import { declaredIds, readBoard, tasksOf } from '@/checks/harness.js'
import { TASKS_DIRECTORY } from '@/checks/project-root.js'

type Output = {
	errorOutput: (text: string) => void
	standardOutput: (text: string) => void
}

/**
 * `board-cover --task T-n` — one task for every id the docs declare and no
 * other live task names: a system built before its board, or a module delivered
 * whole. It writes the ids as ranges and nothing else of the task.
 */
export async function boardCover(
	context: CheckContext,
	id: string,
	write: boolean,
	{ errorOutput, standardOutput }: Output,
): Promise<number> {
	const found = await readBoard(context)
	const tasks = found ? tasksOf(found.board) : []
	const task = tasks.find((candidate) => candidate.id === id)

	if (!task) {
		errorOutput(`${id || '--task'} names no task on the board\n`)
		return 1
	}

	if (task.status === 'done' || task.status === 'superseded') {
		errorOutput(
			`${id} is ${task.status}, which is final — new ids need a new task\n`,
		)
		return 1
	}

	const others = new Set(
		tasks
			.filter(
				(candidate) => candidate !== task && candidate.status !== 'superseded',
			)
			.flatMap((candidate) => candidate.covers ?? []),
	)
	const declared = [
		...(await declaredIds(context)).keys(),
	]
	const ids = declared.filter((declaredId) => !others.has(declaredId))
	const covers = compactCovers(ids)

	if (!write) {
		standardOutput(`${JSON.stringify(covers, null, 2)}\n`)
		errorOutput(
			`${ids.length} id(s) in ${covers.length} entries — --write puts them on ${id}\n`,
		)
		return 0
	}

	const file = resolve(context.workingDirectory, TASKS_DIRECTORY, `${id}.json`)
	const written = JSON.parse(await readFile(file, 'utf8')) as Task
	const before = new Set(expandCovers(written.covers ?? []))
	const added = ids.filter((declaredId) => !before.has(declaredId)).length

	await writeWhole(file, {
		...written,
		covers,
	})
	standardOutput(
		`${id} covers ${ids.length} id(s) in ${covers.length} entries, ${added} of them new\n`,
	)
	return 0
}
