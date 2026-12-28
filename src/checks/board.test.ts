import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { boardFiles } from '@/board-files.fixture.js'
import type { Check } from '@/types.js'

import {
	boardContinuous,
	coversTooMuch,
	deliveryReviewed,
	existsInRepository,
	planApproved,
} from '@/checks/board.js'

function contextOf(
	files: Record<string, string>,
	workingDirectory = '/virtual',
) {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory,
	}
}

async function messages(
	check: Check,
	tasks: unknown[],
	files: Record<string, string> = {},
	schema: string | undefined = 'turystack.board/3',
) {
	const result = await check.run(
		contextOf({
			...boardFiles('.board', {
				project: 'acme',
				schema,
				tasks,
			}),
			...files,
		}),
	)

	return result.violations.map(({ message }) => message)
}

const OPEN = {
	at: '2026-10-01',
	by: 'Ana',
	status: 'open',
}

describe('board-continuous (BRD-9) · a history a reader can trust', () => {
	it('refuses a board of another schema, and one that declares none', async () => {
		const task = {
			history: [
				OPEN,
			],
			id: 'T-1',
			status: 'open',
		}
		const files = {
			'.board/board.json': '{ "project": "acme" }',
		}

		expect(
			await messages(boardContinuous, [
				task,
			]),
		).toEqual([])
		expect(
			await messages(
				boardContinuous,
				[
					task,
				],
				{},
				'turystack.board/2',
			),
		).toEqual([
			expect.stringContaining('declares schema "turystack.board/2"'),
		])
		expect(
			await messages(
				boardContinuous,
				[
					task,
				],
				files,
			),
		).toEqual([
			expect.stringContaining('declares schema null'),
		])
	})

	it('refuses a task with no status and no history', async () => {
		expect(
			await messages(boardContinuous, [
				{
					id: 'T-1',
				},
			]),
		).toEqual([
			'T-1 has status null — a board knows open, doing, blocked, done, superseded',
			expect.stringContaining('T-1 has no history'),
		])
	})

	it('refuses an entry whose status, date or author nobody can read', async () => {
		const found = await messages(boardContinuous, [
			{
				history: [
					null,
					{
						by: ' ',
						status: 'open',
					},
					{
						at: '2026-10-02',
						by: 'Ana',
						status: 'paused',
					},
					{
						at: '2026-10-03',
						by: 'Ana',
						status: 'doing',
					},
				],
				id: 'T-1',
				status: 'doing',
			},
		])

		expect(found).toEqual([
			expect.stringContaining('history starts in nothing'),
			expect.stringContaining('history entry 1 has status null'),
			expect.stringContaining('history entry 2 is dated null'),
			expect.stringContaining('history entry 2 says nobody moved it'),
			expect.stringContaining('history entry 3 has status "paused"'),
		])
	})

	it('refuses a history that goes back in time', async () => {
		expect(
			await messages(boardContinuous, [
				{
					history: [
						OPEN,
						{
							at: '2026-09-30',
							by: 'Ana',
							status: 'doing',
						},
					],
					id: 'T-1',
					status: 'doing',
				},
			]),
		).toEqual([
			expect.stringContaining(
				'history goes back in time at entry 2 (2026-10-01 → 2026-09-30)',
			),
		])
	})

	it('refuses a superseded task with no successor or with itself, and a successor on a live one', async () => {
		const history = [
			OPEN,
			{
				at: '2026-10-02',
				by: 'Ana',
				status: 'superseded',
			},
		]

		expect(
			await messages(boardContinuous, [
				{
					history,
					id: 'T-1',
					status: 'superseded',
				},
				{
					history,
					id: 'T-2',
					status: 'superseded',
					supersededBy: 'T-2',
				},
				{
					history: [
						OPEN,
					],
					id: 'T-3',
					status: 'open',
					supersededBy: 'T-1',
				},
			]),
		).toEqual([
			expect.stringContaining('T-1 is superseded and names no successor'),
			'T-2 is superseded by itself',
			'T-3 names a successor (T-1) while open — only a superseded task has one',
		])
	})
})

describe('plan-approved · the impact is lists of lines', () => {
	it('refuses a field that is no list, or a list of something else', async () => {
		const impact = {
			data: 'order',
			effects: [
				7,
			],
			operations: [],
			scheduled: [],
			screens: [],
		}

		expect(
			await messages(planApproved, [
				{
					id: 'T-1',
					impact,
					status: 'open',
				},
			]),
		).toEqual([
			expect.stringContaining('impact.data is not a list of lines'),
			expect.stringContaining('impact.effects is not a list of lines'),
		])
	})
})

describe('delivery-reviewed (HRN-51)', () => {
	const REVIEW = '.board/reviews/T-1.json'
	const reviewed = (review: string) =>
		messages(
			deliveryReviewed,
			[
				{
					deliveries: [
						{
							review: 'reviews/T-1.json',
						},
					],
					id: 'T-1',
					status: 'done',
				},
			],
			{
				[REVIEW]: review,
			},
		)

	it('accepts a complete and clean review of a commit', async () => {
		expect(
			await reviewed(
				'{ "complete": true, "reviewed_commit": "a1b2c3d", "verdict": "clean" }',
			),
		).toEqual([])
	})

	it('refuses a delivery with no review, and one whose review is not in the repository', async () => {
		expect(
			await messages(deliveryReviewed, [
				{
					deliveries: [
						{},
					],
					id: 'T-1',
					status: 'done',
				},
				{
					deliveries: [
						{
							review: 'reviews/gone.json',
						},
					],
					id: 'T-2',
					status: 'done',
				},
				{
					id: 'T-3',
					status: 'doing',
				},
			]),
		).toEqual([
			expect.stringContaining('T-1 was delivered and names no review'),
			expect.stringContaining('T-2 names "reviews/gone.json" as its review'),
		])
	})

	it.each([
		'not JSON',
		'null',
		'"clean"',
	])('refuses a review that holds no answer: %s', async (review) => {
		expect(await reviewed(review)).toEqual([
			expect.stringContaining('which is no review in the repository'),
		])
	})

	it('refuses a review of no commit, incomplete, or that found something', async () => {
		expect(await reviewed('{}')).toEqual([
			expect.stringContaining('has a review of no commit (reviews/T-1.json)'),
			expect.stringContaining('ends in null, incomplete — '),
		])
		expect(
			await reviewed(
				'{ "complete": true, "reviewed_commit": "a1b2c3d", "verdict": "findings" }',
			),
		).toEqual([
			expect.stringContaining('ends in "findings" — '),
		])
	})
})

describe('what a path of evidence names', () => {
	let root: string

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), 'board-evidence-'))
		mkdirSync(join(root, 'coverage'))
		writeFileSync(join(root, 'coverage/index.html'), '')
	})

	afterAll(() => {
		rmSync(root, {
			force: true,
			recursive: true,
		})
	})

	it('is a tracked file, a folder of them or a file on disk, inside the project', () => {
		const context = contextOf(
			{
				'src/order/order.ts': '',
			},
			root,
		)
		const exists = (file: string) => existsInRepository(context, file)

		expect(exists('./src/order/order.ts')).toBe(true)
		expect(exists('src/order/')).toBe(true)
		expect(exists('coverage/index.html')).toBe(true)
		expect(exists('src/gone.ts')).toBe(false)
		expect(exists('./')).toBe(false)
		expect(exists(join(root, 'coverage/index.html'))).toBe(false)
		expect(exists('../outside.ts')).toBe(false)
	})

	it('covers too much when it is the repository or holds the board', () => {
		const tooMuch = (file: string) => coversTooMuch('.board/board.json', file)

		expect(
			[
				'.',
				'./',
				'.//',
				'.board/',
			].map(tooMuch),
		).toEqual([
			true,
			true,
			true,
			true,
		])
		expect(tooMuch('src/order')).toBe(false)
	})
})
