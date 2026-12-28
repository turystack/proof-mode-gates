import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * A board as the files a project keeps it in, for the tests: `board.json` and
 * one `tasks/T-n.json` per task. A task with no id of its own, or with one
 * already taken, goes to a file nobody else has.
 */
export function boardFiles(
	directory: string,
	{
		tasks,
		...board
	}: {
		project?: string
		schema?: string
		tasks: unknown[]
	},
): Record<string, string> {
	const files: Record<string, string> = {
		[`${directory}/board.json`]: JSON.stringify(board),
	}

	for (const [index, task] of tasks.entries()) {
		const id = (
			task as {
				id?: unknown
			} | null
		)?.id
		const own = `${directory}/tasks/${id}.json`
		const isTaskId = /^T-[1-9]\d*$/.test(String(id))
		const file =
			isTaskId && !(own in files)
				? own
				: `${directory}/tasks/T-${9001 + index}.json`

		files[file] = JSON.stringify(task)
	}

	return files
}

/** Writes a board into a project on disk, in the place of the one it had. */
export async function writeBoard(
	root: string,
	directory: string,
	board: Parameters<typeof boardFiles>[1],
): Promise<void> {
	const tasks = join(root, directory, 'tasks')

	await rm(tasks, {
		force: true,
		recursive: true,
	})
	await mkdir(tasks, {
		recursive: true,
	})

	for (const [file, text] of Object.entries(boardFiles(directory, board))) {
		await writeFile(join(root, file), text)
	}
}
