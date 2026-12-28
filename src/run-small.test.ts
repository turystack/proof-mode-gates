import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { writeBoard } from '@/board-files.fixture.js'
import { runCommand } from '@/run-commands.js'
import type { Run } from '@/run-model.js'

const ok = [
	'--',
	process.execPath,
	'-e',
	'process.exit(0)',
]
const NOTHING = {
	data: [],
	effects: [],
	operations: [],
	scheduled: [],
	screens: [],
}

let root: string
let output: string

async function cli(...args: string[]) {
	const write = (text: string) => {
		output += text
	}

	return runCommand(args[0], args.slice(1), {
		errorOutput: write,
		standardOutput: write,
		workingDirectory: root,
	})
}

function event(agents: string | string[], kind: string, ...rest: string[]) {
	return cli(
		'run-event',
		'--task',
		'T-1',
		'--agent',
		...[
			agents,
		].flat(),
		'--kind',
		kind,
		...rest,
	)
}

async function readRun(): Promise<Run> {
	return JSON.parse(
		await readFile(join(root, '.board/runs/T-1/run.json'), 'utf8'),
	) as Run
}

async function statuses() {
	return Object.fromEntries(
		(await readRun()).agents.map(({ id, status }) => [
			id,
			status,
		]),
	)
}

function put(task: object) {
	return writeBoard(root, '.board', {
		project: 'acme',
		schema: 'turystack.board/3',
		tasks: [
			{
				id: 'T-1',
				status: 'doing',
				title: 'A paid order shows its total',
				...task,
			},
		],
	})
}

async function start(task: object) {
	await put(task)

	return cli(
		'run-start',
		'--task',
		'T-1',
		'--branch',
		'task/T-1',
		'--base',
		'main',
	)
}

beforeEach(async () => {
	output = ''
	root = await mkdtemp(join(tmpdir(), 'run-small-'))
	await writeFile(join(root, 'proof.txt'), 'proof\n')

	for (const args of [
		[
			'init',
			'-q',
			'-b',
			'main',
		],
		[
			'add',
			'-A',
		],
		[
			'commit',
			'-q',
			'-m',
			'base',
		],
	]) {
		execFileSync(
			'git',
			[
				'-c',
				'user.name=t',
				'-c',
				'user.email=t@t',
				...args,
			],
			{
				cwd: root,
				stdio: 'ignore',
			},
		)
	}
})

afterEach(async () => {
	await rm(root, {
		force: true,
		recursive: true,
	})
})

describe('who the impact of a flat task calls for', () => {
	it.each([
		[
			'data',
			[
				'mason',
			],
		],
		[
			'operations',
			[
				'framer',
				'plumber',
				'inspector',
				'surveyor',
			],
		],
		[
			'effects',
			[
				'framer',
				'plumber',
				'inspector',
			],
		],
		[
			'scheduled',
			[
				'plumber',
				'inspector',
			],
		],
		[
			'screens',
			[
				'surveyor',
				'finisher',
				'commissioner',
			],
		],
	])('%s leaves waiting only who it calls for', async (field, called) => {
		expect(
			await start({
				impact: {
					...NOTHING,
					[field]: [
						'something changes',
					],
				},
			}),
		).toBe(0)

		const run = await readRun()

		expect(
			run.agents
				.filter(({ status }) => status === 'pending')
				.map(({ id }) => id),
		).toEqual([
			'foreman',
			...called,
			'certifier',
		])
	})

	it('reads a covered rule as work of the Framer, and says why the others are out', async () => {
		await start({
			covers: [
				'SALES-4',
			],
			impact: NOTHING,
		})

		const run = await readRun()

		expect(run.agents[3].status).toBe('pending')
		expect(run.agents[2]).toMatchObject({
			reason: "the task's impact has no data",
			status: 'n/a',
		})
		expect(run.agents[4].reason).toBe(
			"the task's impact has no operations, effects or scheduled",
		)
		expect(output).toMatch(/not needed: Mason, Plumber, Inspector/)
	})

	it.each([
		{},
		{
			impact: NOTHING,
		},
	])('decides nothing from an impact that says nothing: %j', async (task) => {
		await start(task)

		expect(
			Object.values(await statuses()).filter((status) => status === 'n/a'),
		).toHaveLength(1)
	})

	it('decides nothing on a delivery with parts', async () => {
		await start({
			impact: {
				...NOTHING,
				data: [
					'a column',
				],
			},
			subtasks: [
				{
					part: 'backend',
					status: 'open',
				},
			],
		})

		expect((await statuses()).finisher).toBe('pending')
	})

	it('calls an agent back when the impact grows during the work', async () => {
		const impact = {
			...NOTHING,
			data: [
				'a column',
			],
		}

		await start({
			impact,
		})
		await put({
			impact: {
				...impact,
				screens: [
					'the detail',
				],
			},
		})

		expect(await event('foreman', 'close', '--pr', '#1')).toBe(1)
		expect(output).toMatch(/Finisher is pending/)
		expect(output).toMatch(/Commissioner is pending/)
		expect(await statuses()).toMatchObject({
			finisher: 'pending',
			plumber: 'n/a',
		})
	})

	it('keeps a reason a person gave when the impact calls for the agent', async () => {
		await start({
			impact: {
				...NOTHING,
				operations: [
					'cancel',
				],
			},
		})
		await event('surveyor', 'na', '--reason', 'the contract is the same')
		await event(
			'framer',
			'question',
			'--id',
			'Q-1',
			'--text',
			'x',
			'--option',
			'a',
		)

		expect((await readRun()).agents[6]).toMatchObject({
			reason: 'the contract is the same',
			status: 'n/a',
		})
	})
})

describe('na for several agents', () => {
	beforeEach(async () => {
		await start({
			impact: {
				...NOTHING,
				operations: [
					'cancel',
				],
			},
		})
	})

	it('takes one reason for all of them', async () => {
		expect(
			await event(
				[
					'plumber',
					'surveyor',
				],
				'na',
				'--reason',
				'the route is the same',
			),
		).toBe(0)

		const run = await readRun()

		for (const index of [
			4,
			6,
		]) {
			expect(run.agents[index]).toMatchObject({
				reason: 'the route is the same',
				status: 'n/a',
			})
		}

		expect(
			run.events.filter(({ kind }) => kind === 'na').map(({ agent }) => agent),
		).toEqual([
			'plumber',
			'surveyor',
		])
	})

	it.each([
		[
			'na',
			[
				'plumber',
				'mason',
			],
			/Mason is n\/a — only pending or running/,
		],
		[
			'na',
			[
				'plumber',
				'joiner',
			],
			/joiner is not an agent of the harness/,
		],
		[
			'block',
			[
				'plumber',
				'surveyor',
			],
			/--kind block is for one agent/,
		],
	])('%s %j is refused whole', async (kind, agents, says) => {
		const before = await readRun()

		expect(await event(agents, kind, '--reason', 'r')).toBe(1)
		expect(output).toMatch(says)
		expect(await readRun()).toEqual(before)
	})

	it('still asks for the reason', async () => {
		expect(
			await event(
				[
					'plumber',
					'surveyor',
				],
				'na',
			),
		).toBe(1)
		expect(output).toMatch(/--reason is required/)
	})
})

describe('a small change, from start to close', () => {
	it('needs no event of who has nothing to do, and still needs the review', async () => {
		await start({
			covers: [
				'SALES-4',
			],
			impact: NOTHING,
		})
		await event('framer', 'start', '--doing', 'the total of a paid order')
		expect(await event('framer', 'finish')).toBe(1)
		await event('framer', 'rung', '--rung', 'test', ...ok)
		await event(
			'framer',
			'evidence',
			'--evidence-kind',
			'test',
			'--ref',
			'proof.txt',
		)
		expect(await event('framer', 'finish')).toBe(0)

		expect(await event('foreman', 'close', '--pr', '#1')).toBe(1)
		expect(output).toMatch(/Certifier is pending/)

		await event('certifier', 'start', '--doing', 'the closing review')
		await event('certifier', 'rung', '--rung', 'structure', ...ok)
		await event(
			'certifier',
			'evidence',
			'--evidence-kind',
			'report',
			'--ref',
			'proof.txt',
		)
		expect(await event('certifier', 'finish')).toBe(0)
		expect(await event('foreman', 'close', '--pr', '#1')).toBe(0)
	})
})
