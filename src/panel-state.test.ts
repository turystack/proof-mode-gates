import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { writeBoard } from '@/board-files.fixture.js'
import type { Task } from '@/board-model.js'
import { loadPanelState, nextDeliveries } from '@/panel-state.js'
import { newRun } from '@/run-model.js'

const NOW = new Date('2026-10-30T10:00:00Z')

let root: string

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'proof-panel-'))
})

afterEach(async () => {
	await rm(root, {
		force: true,
		recursive: true,
	})
})

const run = async (id: string, contents: string) => {
	await mkdir(join(root, '.board/runs', id), {
		recursive: true,
	})
	await writeFile(join(root, '.board/runs', id, 'run.json'), contents)
}

describe('what the panel reads', () => {
	it('takes the project from the board, and the folder when it has none', async () => {
		expect((await loadPanelState(root)).project).toBe(basename(root))

		await writeBoard(root, '.board', {
			project: 'acme',
			schema: 'turystack.board/3',
			tasks: [],
		})
		expect((await loadPanelState(root)).project).toBe('acme')
	})

	it('reads the runs in order, and keeps why one could not be read', async () => {
		await run('T-10', JSON.stringify(newRun('T-10', 'b', NOW)))
		await run('T-2', '{ broken')
		await mkdir(join(root, '.board/runs/T-1'))

		const { runs } = await loadPanelState(root)

		expect(runs.map(({ task }) => task)).toEqual([
			'T-2',
			'T-10',
		])
		expect(runs[0]?.problems?.join()).toMatch(/JSON/)
		expect(runs[1]?.run?.task).toBe('T-10')
	})

	it('offers next only an approved open delivery that nobody started', () => {
		const delivery = (id: string, change: Partial<Task> = {}): Task => ({
			approvedAt: '2026-10-20',
			approvedBy: 'Ana',
			id,
			status: 'open',
			subtasks: [],
			...change,
		})
		const next = nextDeliveries(
			[
				delivery('T-1'),
				delivery('T-2', {
					approvedBy: null,
				}),
				delivery('T-3', {
					subtasks: undefined,
				}),
				delivery('T-4', {
					status: 'done',
				}),
				delivery('T-5', {
					dependsOn: [
						'T-1',
						'T-4',
					],
				}),
			],
			[
				newRun('T-1', 'b', NOW),
			],
		)

		expect(next.every(({ contract }) => !contract)).toBe(true)
		expect(
			next.map(({ after, task }) => [
				task.id,
				after,
			]),
		).toEqual([
			[
				'T-5',
				[
					'T-1',
				],
			],
		])
	})
})
