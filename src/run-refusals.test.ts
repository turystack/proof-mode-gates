import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { writeBoard } from '@/board-files.fixture.js'
import { runCommand } from '@/run-commands.js'

const RUN = '.board/runs/T-1/run.json'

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

/** `kind` first, then its options — as they are typed. */
async function event(agent: string, ...kindAndOptions: string[]) {
	return cli(
		'run-event',
		'--task',
		'T-1',
		'--agent',
		agent,
		'--kind',
		...kindAndOptions,
		...(kindAndOptions[0] === 'start'
			? [
					'--doing',
					'the work of its part',
				]
			: []),
	)
}

const question = (id: string, ...rest: string[]) => [
	'question',
	'--id',
	id,
	'--text',
	'Cancel twice?',
	...rest,
]

/** A git project whose board has T-1, with a run of it open. */
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'proof-refusals-'))
	output = ''
	await writeBoard(root, '.board', {
		project: 'acme',
		schema: 'turystack.board/3',
		tasks: [
			{
				id: 'T-1',
				status: 'doing',
				title: 'Cancel a paid order',
			},
		],
	})
	for (const args of [
		'init -q -b main',
		'add -A',
		'-c user.name=t -c user.email=t@t commit -q -m base',
	]) {
		execFileSync('git', args.split(' '), {
			cwd: root,
			stdio: 'ignore',
		})
	}
	await cli(
		'run-start',
		'--task',
		'T-1',
		'--branch',
		'task/T-1',
		'--base',
		'main',
	)
	await event('finisher', 'start')
	await event('finisher', ...question('Q-1', '--option', '409'))
	await event('finisher', 'gap', '--symbol', 'cancelOrder')
	output = ''
})

afterEach(async () => {
	await rm(root, {
		force: true,
		recursive: true,
	})
})

describe('an event the run cannot take', () => {
	it.each([
		{
			agent: 'plasterer',
			args: [
				'start',
			],
			says: 'plasterer',
		},
		{
			agent: 'finisher',
			args: [
				'celebrate',
			],
			says: 'celebrate',
		},
		{
			agent: 'finisher',
			args: [
				'start',
			],
			says: 'Finisher is running — it finishes what it has before it starts',
		},
		{
			agent: 'commissioner',
			args: [
				'finish',
			],
			says: 'Commissioner is pending, not running',
		},
		{
			agent: 'finisher',
			args: [
				'evidence',
				'--evidence-kind',
				'opinion',
				'--ref',
				'package.json',
			],
			says: '--evidence-kind is opinion, not one of',
		},
		{
			agent: 'commissioner',
			args: [
				'evidence',
				'--evidence-kind',
				'report',
				'--ref',
				'.board/board.json',
			],
			says: 'evidence belongs to work in progress',
		},
		{
			agent: 'finisher',
			args: [
				'fail',
				'--reason',
				'broken',
				'--route-to',
				'plasterer',
			],
			says: '--route-to plasterer is not an agent of the harness',
		},
		{
			agent: 'finisher',
			args: question('1', '--option', '409'),
			says: '1 is not a Q-n question id',
		},
		{
			agent: 'finisher',
			args: question('Q-1', '--option', '409'),
			says: 'Q-1 was already asked in this run',
		},
		{
			agent: 'finisher',
			args: question('Q-2'),
			says: 'a question carries its options',
		},
		{
			agent: 'finisher',
			args: question('Q-2', '--option', '409', '--blocks', 'plasterer'),
			says: '--blocks names plasterer, not an agent of the harness',
		},
		{
			agent: 'foreman',
			args: [
				'answer',
				'--id',
				'Q-7',
				'--answer',
				'409',
			],
			says: 'Q-7 is not an open question in this run',
		},
		{
			agent: 'finisher',
			args: [
				'gap',
				'--symbol',
				'cancelOrder',
			],
			says: 'cancelOrder is already an open gap',
		},
		{
			agent: 'finisher',
			args: [
				'gap',
				'--symbol',
				'refundOrder',
				'--close',
			],
			says: 'no open gap for refundOrder',
		},
		{
			agent: 'foreman',
			args: [
				'scope',
				'--file',
				'package.json',
				'--decision',
				'ignored',
			],
			says: '--decision is ignored, not accepted or reverted',
		},
		{
			agent: 'foreman',
			args: [
				'scope',
				'--file',
				'package.json',
				'--decision',
				'accepted',
			],
			says: 'package.json is not an undecided out-of-scope file',
		},
	])('$agent $args.0 · $says', async ({ agent, args, says }) => {
		const before = await readFile(join(root, RUN), 'utf8')

		expect(await event(agent, ...args)).toBe(1)

		expect(output).toContain(says)
		// Refused means nothing was written, not even half of it.
		expect(await readFile(join(root, RUN), 'utf8')).toBe(before)
	})

	it('is refused for a command that names no task, or a task with no run', async () => {
		expect(await cli('status', '--task', 'one')).toBe(1)
		expect(output).toContain('one')

		output = ''

		expect(await cli('status', '--task', 'T-2')).toBe(1)
		expect(output).toContain('T-2')
	})

	it('cannot be marked n/a once it is n/a', async () => {
		await event('commissioner', 'na', '--reason', 'no screen')

		expect(await event('commissioner', 'block', '--reason', 'late')).toBe(1)
		expect(output).toContain('only pending or running work can be blocked')
	})
})

describe('an agent blocked for a reason of its own', () => {
	it('stays blocked when a question that names it is answered', async () => {
		await event('commissioner', 'block', '--reason', 'waiting for the palette')
		await event(
			'finisher',
			...question('Q-2', '--option', 'red', '--blocks', 'commissioner'),
		)

		expect(
			await event('foreman', 'answer', '--id', 'Q-2', '--answer', 'red'),
		).toBe(0)

		const run = JSON.parse(await readFile(join(root, RUN), 'utf8'))

		expect(
			run.agents.find((agent: { id: string }) => agent.id === 'commissioner'),
		).toMatchObject({
			reason: 'waiting for the palette',
			status: 'blocked',
		})
	})
})
