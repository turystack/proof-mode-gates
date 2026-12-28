import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { boardCover } from '@/board-cover.js'
import { boardFiles, writeBoard } from '@/board-files.fixture.js'

const DOCS = {
	'blueprint/content/domains/sales/index.mdx':
		'---\ntitle: Sales\n---\n\n**Prefixo:** `SALES`\n',
	'blueprint/content/domains/sales/order.mdx': [
		'| Rule | What |',
		'|---|---|',
		'| `SALES-1` | an order has a buyer |',
		'| `SALES-2` | an order has a price |',
		'| `SALES-3` | a delivered order refuses cancellation |',
		'| `SALES-4` | a pending order cancels |',
	].join('\n'),
}

let root: string

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'proof-board-cover-'))
})

afterEach(async () => {
	await rm(root, {
		force: true,
		recursive: true,
	})
})

async function cover(tasks: unknown[] | undefined, id: string, write = false) {
	const board = {
		project: 'acme',
		schema: 'turystack.board/3',
		tasks: tasks ?? [],
	}
	const files: Record<string, string> = {
		...DOCS,
		...(tasks ? boardFiles('.board', board) : {}),
	}
	let errorOutput = ''
	let standardOutput = ''

	if (tasks) {
		await writeBoard(root, '.board', board)
	}

	const code = await boardCover(
		{
			changed: [],
			files: Object.keys(files),
			async read(file) {
				return files[file] ?? ''
			},
			workingDirectory: root,
		},
		id,
		write,
		{
			errorOutput: (text) => {
				errorOutput += text
			},
			standardOutput: (text) => {
				standardOutput += text
			},
		},
	)

	return {
		code,
		errorOutput,
		standardOutput,
	}
}

async function taskFile(id: string) {
	return JSON.parse(
		await readFile(join(root, `.board/tasks/${id}.json`), 'utf8'),
	)
}

describe('board-cover', () => {
	it('refuses a project with no board, and a task the board does not have', async () => {
		expect(await cover(undefined, 'T-1')).toEqual({
			code: 1,
			errorOutput: 'T-1 names no task on the board\n',
			standardOutput: '',
		})
		expect(
			await cover(
				[
					{
						id: 'T-1',
						status: 'open',
					},
				],
				'',
			),
		).toEqual({
			code: 1,
			errorOutput: '--task names no task on the board\n',
			standardOutput: '',
		})
	})

	it.each([
		'done',
		'superseded',
	])('refuses a task that is %s', async (status) => {
		const result = await cover(
			[
				{
					id: 'T-1',
					status,
				},
			],
			'T-1',
			true,
		)

		expect(result.code).toBe(1)
		expect(result.errorOutput).toContain(`T-1 is ${status}, which is final`)
		expect(await taskFile('T-1')).toEqual({
			id: 'T-1',
			status,
		})
	})

	it('prints the ids no other live task names, and writes nothing without --write', async () => {
		const result = await cover(
			[
				{
					id: 'T-1',
					status: 'open',
				},
				{
					covers: [
						'SALES-3',
					],
					id: 'T-2',
					status: 'done',
				},
				{
					covers: [
						'SALES-4',
					],
					id: 'T-3',
					status: 'superseded',
				},
				{
					id: 'T-4',
					status: 'open',
				},
			],
			'T-1',
		)

		expect(result.code).toBe(0)
		expect(JSON.parse(result.standardOutput)).toEqual([
			'SALES-1..SALES-2',
			'SALES-4',
		])
		expect(result.errorOutput).toBe(
			'3 id(s) in 2 entries — --write puts them on T-1\n',
		)
		expect(await taskFile('T-1')).toEqual({
			id: 'T-1',
			status: 'open',
		})
	})

	it('writes the ranges on the task, keeps the rest of it and counts the new ids', async () => {
		const task = {
			covers: [
				'SALES-1',
			],
			id: 'T-1',
			status: 'open',
			title: 'Order',
		}
		const result = await cover(
			[
				task,
			],
			'T-1',
			true,
		)

		expect(result).toEqual({
			code: 0,
			errorOutput: '',
			standardOutput: 'T-1 covers 4 id(s) in 1 entries, 3 of them new\n',
		})
		expect(await taskFile('T-1')).toEqual({
			...task,
			covers: [
				'SALES-1..SALES-4',
			],
		})
	})

	it('counts every id as new on a task that covered nothing', async () => {
		const result = await cover(
			[
				{
					id: 'T-1',
					status: 'open',
				},
			],
			'T-1',
			true,
		)

		expect(result.standardOutput).toContain('4 of them new')
	})
})
