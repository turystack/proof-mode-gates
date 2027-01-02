import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { writeBoard } from '@/board-files.fixture.js'
import type { Task } from '@/board-model.js'
import { writePackageManager } from '@/package-manager.fixture.js'
import { visibleWidth } from '@/panel-text.js'
import { runPart } from '@/part-report.js'
import { runCommand } from '@/run-commands.js'
import type { Run } from '@/run-model.js'

let root: string
let standardOutput: string
let errorOutput: string
let clock: Date

async function cli(...args: string[]) {
	standardOutput = ''
	errorOutput = ''

	return runCommand(args[0], args.slice(1), {
		errorOutput: (text) => {
			errorOutput += text
		},
		now: () => clock,
		standardOutput: (text) => {
			standardOutput += text
		},
		workingDirectory: root,
	})
}

const event = (agent: string, kind: string, ...rest: string[]) =>
	cli('run-event', '--task', 'T-48', '--agent', agent, '--kind', kind, ...rest)

const start = (agent: string, name: string, ...rest: string[]) =>
	event(agent, 'start', '--doing', `work of ${name}`, '--part', name, ...rest)

const rung = (agent: string, ...rest: string[]) =>
	event(
		agent,
		'rung',
		'--rung',
		'test',
		...rest,
		'--',
		process.execPath,
		'-e',
		'0',
	)

async function write(file: string, contents: string) {
	await mkdir(join(root, file, '..'), {
		recursive: true,
	})
	await writeFile(join(root, file), contents)
}

const readJson = async (file: string) =>
	JSON.parse(await readFile(join(root, file), 'utf8'))
const readTask = (): Promise<Task> => readJson('.board/tasks/T-48.json')
const readRun = (): Promise<Run> => readJson('.board/runs/T-48/run.json')

const later = (minutes: number) => {
	clock = new Date(clock.getTime() + minutes * 60_000)
}

const PIECES = [
	{
		part: 'backend',
		places: [
			'domains/sales',
			'apps/api/src/controllers/order',
		],
		title: 'Cancel a paid order',
	},
	{
		part: 'frontend',
		places: [
			'apps/console',
		],
		title: 'The order on the console',
	},
	{
		part: 'frontend',
		places: [
			'apps/store/ios',
		],
		title: 'The order on the phone',
	},
	{
		part: 'backend',
		places: [
			'domains/mail',
		],
		title: 'Tell who bought it',
	},
]

const TASK: Task = {
	approvedAt: '2026-10-20',
	approvedBy: 'Ana',
	cases: [
		{
			id: 'TC-1',
			level: 'unit',
			state: 'planned',
			text: 'a paid order is cancelled',
		},
	],
	id: 'T-48',
	impact: {
		operations: [
			'cancel an order',
		],
	},
	mode: 'talk',
	size: 'small',
	status: 'open',
	subtasks: [
		{
			part: 'contract',
			title: 'The contract',
		},
		...PIECES,
		{
			part: 'e2e',
			title: 'E2E and proofs',
		},
	].map((item, index) => ({
		...item,
		id: `T-48.${index + 1}`,
		status: 'open',
	})),
	title: 'Cancel a paid order',
}

const board = (change: Partial<Task> = {}) =>
	writeBoard(root, '.board', {
		project: 'acme',
		schema: 'turystack.board/3',
		tasks: [
			{
				...TASK,
				...change,
			},
		],
	})

/** The gates of one item, run for real over a tree that others write too. */
async function prove(name: string, red: string[] = []) {
	standardOutput = ''
	errorOutput = ''
	later(1)

	const files = [
		'pnpm-workspace.yaml',
		'apps/api/package.json',
		'apps/console/package.json',
		'domains/sales/package.json',
		'domains/mail/package.json',
		'domains/sales/src/order.ts',
		'domains/mail/src/mail.ts',
		'apps/console/src/order.tsx',
		'apps/api/e2e/order.e2e.test.ts',
		'apps/console/e2e/order.e2e.test.ts',
	]
	const tests = [
		'domains/sales/src/order.test.ts',
		'domains/mail/src/mail.test.ts',
		'apps/console/src/order.test.tsx',
	]

	return runPart(
		{
			changed: files.filter(
				(file) => file.includes('/src/') || file.includes('/e2e/'),
			),
			files: [
				...files,
				...tests,
			],
			read: (file) =>
				readFile(join(root, file), 'utf8').catch(() =>
					file.includes('/src/') ? 'export const order = 1\n' : '',
				),
			workingDirectory: root,
		},
		[
			{
				id: 'T-48',
				task: await readTask(),
			},
		],
		name,
		{
			base: {
				from: 'main',
				sha: '1234567',
			},
			checkIds: [],
			checks: async () =>
				red.map((file) => ({
					id: 'some-gate',
					state: 'fail' as const,
					summary: 'red',
					violations: [
						{
							file,
							message: 'wrong',
							rule: 'X-1',
						},
					],
				})),
			dryRun: false,
			now: clock,
			packageManager: join(root, 'tools/pm'),
		},
		{
			errorOutput: (text) => {
				errorOutput += text
			},
			standardOutput: (text) => {
				standardOutput += text
			},
		},
	)
}

async function finished(agent: string, name: string) {
	expect(await start(agent, name)).toBe(0)
	expect(await prove(name)).toBe(0)
	later(1)
	expect(await event(agent, 'finish', '--part', name)).toBe(0)
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'proof-items-'))
	clock = new Date('2026-10-20T10:00:00.000Z')
	await board()
	await writePackageManager(join(root, 'tools/pm'))
	await write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n  - domains/*\n')

	for (const name of [
		'apps/api',
		'apps/console',
		'domains/mail',
		'domains/sales',
	]) {
		await write(
			`${name}/package.json`,
			JSON.stringify({
				name: `@acme/${name.split('/')[1]}`,
				scripts: {
					test: 'true vitest run',
					'test:e2e': 'true',
					typecheck: 'true',
				},
			}),
		)
	}

	for (const args of [
		'init -q -b main',
		'add -A',
		'-c user.name=test -c user.email=test@example.com commit -q -m base',
	]) {
		execFileSync('git', args.split(' '), {
			cwd: root,
		})
	}

	expect(await cli('run-start', '--task', 'T-48', '--branch', 'cancel')).toBe(0)
})

afterEach(async () => {
	await rm(root, {
		force: true,
		recursive: true,
	})
})

describe('one contract, several pieces, one proof', () => {
	it('two agents of a kind work at once, each closed on its own item', async () => {
		expect(await start('framer', 'T-48.2')).toBe(1)
		expect(errorOutput).toMatch(/starts after contract/)

		await finished('framer', 'contract')
		expect(await start('finisher', 'T-48.3')).toBe(0)
		expect(await start('finisher', 'T-48.4')).toBe(0)
		expect(await start('finisher', 'T-48.3')).toBe(1)
		expect(errorOutput).toMatch(/Finisher \(T-48\.3\) is running/)

		expect(await rung('finisher')).toBe(1)
		expect(errorOutput).toMatch(
			/Finisher is on 2 items — --part names one: T-48\.3, T-48\.4/,
		)
		expect(await rung('finisher', '--part', 'T-48.4')).toBe(0)
		expect(standardOutput).toContain('Finisher (T-48.4) · test exit 0')

		const { agents, events } = await readRun()

		expect(
			agents
				.filter(({ id }) => id === 'finisher')
				.map(({ item, rungs, status }) => [
					item,
					rungs.length,
					status,
				]),
		).toEqual([
			[
				'T-48.3',
				0,
				'running',
			],
			[
				'T-48.4',
				1,
				'running',
			],
		])
		expect(events.at(-1)?.item).toBe('T-48.4')

		expect(await event('finisher', 'finish', '--part', 'T-48.3')).toBe(1)
		expect(errorOutput).toMatch(/reports\/T-48\/3\.json is no report/)
		expect(await prove('T-48.3')).toBe(0)
		later(1)
		expect(await event('finisher', 'finish', '--part', 'T-48.3')).toBe(0)
		expect((await readTask()).subtasks?.map(({ status }) => status)).toEqual([
			'done',
			'open',
			'done',
			'doing',
			'open',
			'open',
		])
		// One is left at work, so its item goes without saying.
		expect(await rung('finisher')).toBe(0)
	})

	it('names the ids when the part has several, and refuses what is no item', async () => {
		await finished('framer', 'contract')
		expect(await start('framer', 'backend')).toBe(1)
		expect(errorOutput).toMatch(
			/T-48 has 2 backend items — name one by its id: T-48\.2, T-48\.5/,
		)
		expect(await prove('backend')).toBe(1)
		expect(errorOutput).toMatch(/name one by its id: T-48\.2, T-48\.5/)
		expect(await start('framer', 'T-48.9')).toBe(1)
		expect(errorOutput).toMatch(
			/has no part T-48\.9 — --part is one of contract/,
		)
		expect(await start('finisher', 'T-48.2')).toBe(1)
		expect(errorOutput).toMatch(/Framer leads it and starts it first/)
		expect(await event('framer', 'finish', '--part', 'T-48.2')).toBe(1)
		expect(errorOutput).toMatch(/Framer is not on T-48\.2/)
	})

	it('holds a piece whose place another is writing', async () => {
		await board({
			subtasks: TASK.subtasks?.map((item) =>
				item.id === 'T-48.5'
					? {
							...item,
							places: [
								'domains/sales/src/mail',
							],
						}
					: item,
			),
		})
		await finished('framer', 'contract')
		expect(await start('framer', 'T-48.2')).toBe(0)
		expect(await start('framer', 'T-48.5')).toBe(1)
		expect(errorOutput).toMatch(
			/T-48\.2 is doing and writes in the same place, domains\/sales\/src\/mail/,
		)
	})

	it('proves a piece on its own files, whatever is red in the others', async () => {
		await finished('framer', 'contract')
		await start('framer', 'T-48.2')
		await start('framer', 'T-48.5')
		await write(
			'domains/mail/package.json',
			JSON.stringify({
				name: '@acme/mail',
				scripts: {
					test: 'false vitest run',
					typecheck: 'false',
				},
			}),
		)

		expect(
			await prove('T-48.2', [
				'domains/mail/src/mail.ts',
			]),
		).toBe(0)

		const report = await readJson('.board/reports/T-48/2.json')

		expect(report).toMatchObject({
			item: 'T-48.2',
			part: 'backend',
			places: PIECES[0]?.places,
			scope: {
				changed: [
					'domains/sales/src/order.ts',
				],
			},
		})
		expect(report.ladder.map(({ id }: { id: string }) => id)).toEqual([
			'typecheck',
			'structure',
			'test',
		])
		expect(await prove('T-48.5')).toBe(1)
		expect(
			await prove('T-48.2', [
				'domains/sales/src/order.ts',
			]),
		).toBe(1)
	})

	it('proves several items in one run, with a report for each on its own files', async () => {
		await finished('framer', 'contract')

		expect(
			await prove('T-48.2,T-48.3,T-48.5', [
				'domains/mail/src/mail.ts',
			]),
		).toBe(1)

		const sales = await readJson('.board/reports/T-48/2.json')
		const console = await readJson('.board/reports/T-48/3.json')
		const mail = await readJson('.board/reports/T-48/5.json')
		const states = (report: {
			ladder: {
				id: string
				state: string
			}[]
		}) =>
			report.ladder.map(({ id, state }) => [
				id,
				state,
			])

		expect(states(sales)).toEqual([
			[
				'typecheck',
				'pass',
			],
			[
				'structure',
				'pass',
			],
			[
				'test',
				'pass',
			],
		])
		expect(states(console)).toEqual(states(sales))
		expect(states(mail)).toEqual([
			[
				'typecheck',
				'pass',
			],
			[
				'structure',
				'fail',
			],
			[
				'test',
				'skipped',
			],
		])
		expect(sales).toMatchObject({
			at: mail.at,
			item: 'T-48.2',
			part: 'backend',
			places: PIECES[0]?.places,
			sharedWith: [
				'T-48.3',
				'T-48.5',
			],
			task: 'T-48',
		})
		expect(standardOutput.match(/since main/g)).toHaveLength(1)
		expect(standardOutput).toContain('✓ T-48 · T-48.2\n')
		expect(standardOutput).toContain('✖ T-48 · T-48.5 — ')
	})

	it('refuses items with other gates, and runs the others when one is no item', async () => {
		await finished('framer', 'contract')

		expect(await prove('T-48.2,contract')).toBe(1)
		expect(errorOutput).toContain(
			'contract: not the gates of T-48.2 — run them apart',
		)
		await expect(readJson('.board/reports/T-48/2.json')).rejects.toThrow()

		expect(await prove('T-48.2,T-48.9')).toBe(1)
		expect(errorOutput).toContain('T-48 has no part T-48.9')
		expect(await readJson('.board/reports/T-48/2.json')).toMatchObject({
			item: 'T-48.2',
		})
	})

	it('proves with the E2E of the API and of the screens, once every piece is done', async () => {
		await finished('framer', 'contract')
		await finished('framer', 'T-48.2')
		await finished('finisher', 'T-48.3')
		await finished('finisher', 'T-48.4')
		expect(await start('commissioner', 'e2e')).toBe(1)
		expect(errorOutput).toMatch(/starts after T-48\.5,/)
		expect(await prove('e2e')).toBe(1)

		await finished('framer', 'T-48.5')
		await board({
			...(await readTask()),
			cases: [
				'api',
				'console',
			].map((app, index) => ({
				id: `TC-${index + 1}`,
				test: `apps/${app}/e2e/order.e2e.test.ts`,
			})),
		})
		await finished('commissioner', 'e2e')
		expect(
			(await readJson('.board/reports/T-48/e2e.json')).scope.rungs.e2e,
		).toEqual([
			'apps/api/e2e/order.e2e.test.ts',
			'apps/console/e2e/order.e2e.test.ts',
		])
	})

	it('sends a failure back to one item, and a changed contract to all of them', async () => {
		await finished('framer', 'contract')
		await finished('finisher', 'T-48.3')
		await start('finisher', 'T-48.4')
		await start('framer', 'T-48.2')

		const fail = (target: string) =>
			event(
				'framer',
				'fail',
				'--reason',
				'no date',
				'--route-to',
				target,
				'--part',
				'T-48.2',
			)

		expect(await fail('finisher')).toBe(1)
		expect(errorOutput).toMatch(/--route-to names one: T-48\.3, T-48\.4/)
		expect(await fail('T-48.5')).toBe(1)
		expect(errorOutput).toMatch(/Framer has not worked on it/)
		expect(await fail('T-48.3')).toBe(0)
		expect(standardOutput).toContain('→ Finisher (T-48.3)')

		expect(await start('framer', 'contract')).toBe(0)
		expect(
			(await readRun()).agents
				.filter(({ item }) => item)
				.map(({ item, status }) => `${item} ${status}`),
		).toEqual([
			'T-48.2 failed',
			'T-48.3 pending',
			'T-48.4 pending',
		])
		expect((await readTask()).subtasks?.map(({ status }) => status)).toEqual([
			'doing',
			'open',
			'open',
			'open',
			'open',
			'open',
		])
	})

	it('a question holds the item it names and leaves the other at work', async () => {
		await finished('framer', 'contract')
		await start('finisher', 'T-48.3')
		await start('finisher', 'T-48.4')
		expect(
			await event(
				'finisher',
				'question',
				'--part',
				'T-48.3',
				'--id',
				'Q-1',
				'--text',
				'which date?',
				'--option',
				'paid',
				'--blocks',
				'T-48.3',
			),
		).toBe(0)

		const statuses = async () =>
			(await readRun()).agents
				.filter(({ id }) => id === 'finisher')
				.map(({ status }) => status)

		expect(await statuses()).toEqual([
			'blocked',
			'running',
		])
		await cli('status')
		expect(standardOutput).toMatch(
			/🟡 T-48\.3 .* waits for the answer to Q-1\n/,
		)
		expect(standardOutput).toMatch(/🔵 T-48\.4 /)
		await event('foreman', 'answer', '--id', 'Q-1', '--answer', 'paid')
		expect(await statuses()).toEqual([
			'pending',
			'running',
		])
	})

	it('a helper on a piece owes no E2E', async () => {
		await finished('framer', 'contract')
		await start('framer', 'T-48.2')
		await start('plumber', 'T-48.2')
		await event(
			'plumber',
			'rung',
			'--rung',
			'typecheck',
			'--',
			process.execPath,
			'-e',
			'0',
		)
		await write('review.json', '{}')
		await event(
			'plumber',
			'evidence',
			'--evidence-kind',
			'gate',
			'--ref',
			'review.json',
		)
		expect(await event('plumber', 'finish')).toBe(0)
	})

	it('shows the pieces by place, the proof locked, and no line past 100 columns', async () => {
		await finished('framer', 'contract')
		await finished('framer', 'T-48.2')
		await start('finisher', 'T-48.3')
		await event(
			'finisher',
			'start',
			'--part',
			'T-48.4',
			'--doing',
			'the sheet that asks why the order is cancelled, with the reasons of the shop',
		)
		later(12)
		await cli('status')

		expect(standardOutput).toContain(`
🔵 T-48  Cancel a paid order                       ████░░░░░░  2/6 · talk
   ✅ T-48.1  The contract                 🔨 Framer        done · took 1m
   API  1/2
      ✅ T-48.2  Cancel a paid order       🔨 Framer        done · took 1m
      ⚪ T-48.5  Tell who bought it        🔨 Framer        ready to start
   console  0/1
      🔵 T-48.3  The order on the console  🎨 Finisher      work of T-48.3 · for 11m
   iPhone  0/1
      🔵 T-48.4  The order on the phone    🎨 Finisher      the sheet that asks why the o… · for 11m
   🔒 T-48.6  E2E and proofs               🧪 Commissioner  3 pieces left
`)

		for (const line of standardOutput.split('\n')) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(100)
		}
	})
})
