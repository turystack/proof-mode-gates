import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { writeBoard } from '@/board-files.fixture.js'
import { quoted, runCommand } from '@/run-commands.js'
import { AGENT_IDS, type AgentId, type Run, upstreamOf } from '@/run-model.js'

const PARTS = AGENT_IDS.filter((id) => id !== 'foreman')

let root: string
let standardOutput: string
let errorOutput: string

const RUN = '.board/runs/T-1/run.json'
const NODE = process.execPath
const ok = [
	'--',
	NODE,
	'-e',
	'process.exit(0)',
]
const red = [
	'--',
	NODE,
	'-e',
	'process.exit(3)',
]

async function cli(...args: string[]): Promise<number | undefined> {
	return runCommand(args[0], args.slice(1), {
		errorOutput: (text) => {
			errorOutput += text
		},
		standardOutput: (text) => {
			standardOutput += text
		},
		workingDirectory: root,
	})
}

async function event(agent: string, kind: string, ...rest: string[]) {
	return cli(
		'run-event',
		'--task',
		'T-1',
		'--agent',
		agent,
		'--kind',
		kind,
		...(kind === 'start' && !rest.includes('--doing')
			? [
					'--doing',
					'the work of its part',
				]
			: []),
		...rest,
	)
}

async function readRunFile(): Promise<Run> {
	return JSON.parse(await readFile(join(root, RUN), 'utf8')) as Run
}

async function write(file: string, contents: string) {
	await mkdir(join(root, file, '..'), {
		recursive: true,
	})
	await writeFile(join(root, file), contents)
}

/**
 * Start an agent the way the Foreman would: whatever is upstream of it and
 * still pending is marked n/a first, so a test about one agent does not have
 * to walk the whole flow to reach it.
 */
async function begin(agent: string, ...rest: string[]) {
	const run = await readRunFile()

	for (const id of upstreamOf(agent as AgentId)) {
		const upstream = run.agents.find((candidate) => candidate.id === id)

		if (upstream?.status === 'pending') {
			await event(id, 'na', '--reason', 'not in the impact')
		}
	}

	return event(agent, 'start', ...rest)
}

/** What a running agent shows to pass, whichever part it is. */
async function prove(agent: string) {
	for (const rung of [
		'test',
		'typecheck',
		'e2e',
	]) {
		await event(agent, 'rung', '--rung', rung, ...ok)
	}

	await event(
		agent,
		'evidence',
		'--evidence-kind',
		'test',
		'--ref',
		'domains/sales/order.test.ts:3',
	)

	return event(agent, 'finish')
}

/** An agent that has done its work and proved it. */
async function pass(agent: string, ...files: string[]) {
	await begin(
		agent,
		...(files.length > 0
			? [
					'--files',
					...files,
				]
			: []),
	)
	return prove(agent)
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'proof-run-'))
	standardOutput = ''
	errorOutput = ''
	await writeBoard(root, '.board', {
		project: 'acme',
		schema: 'turystack.board/3',
		tasks: [
			{
				id: 'T-1',
				status: 'doing',
				title: 'Cancel <b>a</b> paid order',
			},
		],
	})
	await write('domains/sales/order.test.ts', 'it("x", () => {})\n')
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

	await cli(
		'run-start',
		'--task',
		'T-1',
		'--branch',
		'task/T-1-cancel',
		'--base',
		'main',
	)
})

afterEach(async () => {
	await rm(root, {
		force: true,
		recursive: true,
	})
})

describe('run-start', () => {
	it('writes a run with every agent, the Architect already n/a', async () => {
		const run = await readRunFile()

		expect(run.schema).toBe('turystack.run/1')
		expect(run.agents.map((agent) => agent.id)).toEqual(AGENT_IDS)
		expect(
			run.agents
				.filter((agent) => agent.status !== 'pending')
				.map((agent) => agent.id),
		).toEqual([
			'architect',
		])
		expect(run.cycle).toBe(1)
	})

	it('refuses a second run while the first is not done', async () => {
		expect(
			await cli(
				'run-start',
				'--task',
				'T-1',
				'--branch',
				'again',
				'--base',
				'main',
			),
		).toBe(1)
		expect(errorOutput).toMatch(/already exists/)
	})

	it('starts from what the person validated when no base is named', async () => {
		await writeBoard(root, '.board', {
			schema: 'turystack.board/3',
			tasks: [
				{
					designValidatedCommit: 'HEAD',
					id: 'T-2',
				},
			],
		})

		expect(
			await cli('run-start', '--task', 'T-2', '--branch', 'feature/cancel'),
		).toBe(0)
		expect(standardOutput).toContain('(base HEAD)')
	})

	it('refuses a task the board does not have', async () => {
		expect(
			await cli(
				'run-start',
				'--task',
				'T-9',
				'--branch',
				'b',
				'--base',
				'main',
			),
		).toBe(1)
		expect(errorOutput).toMatch(/T-9 is not on the board/)
	})
})

describe('HRN-33 · passed only with exit 0 and evidence', () => {
	it('refuses finish with no rung, and records the attempt', async () => {
		await event('mason', 'start', '--files', 'domains/sales/**')

		expect(await event('mason', 'finish')).toBe(1)

		const run = await readRunFile()

		expect(run.agents[2].status).toBe('running')
		expect(run.events.at(-1)?.message).toMatch(/^refused: no rung ran/)
	})

	it('records the real exit of the command, and refuses finish on red', async () => {
		await event('mason', 'start', '--files', 'domains/sales/**')

		expect(await event('mason', 'rung', '--rung', 'test', ...red)).toBe(1)
		await event(
			'mason',
			'evidence',
			'--evidence-kind',
			'test',
			'--ref',
			'domains/sales/order.test.ts:3',
		)

		expect(await event('mason', 'finish')).toBe(1)

		const run = await readRunFile()

		expect(run.agents[2].rungs).toEqual([
			expect.objectContaining({
				exit: 3,
				name: 'test',
			}),
		])
		expect(run.agents[2].status).toBe('running')
	})

	it('refuses finish with green rungs and no evidence', async () => {
		await event('mason', 'start', '--files', 'domains/sales/**')
		await event('mason', 'rung', '--rung', 'test', ...ok)

		expect(await event('mason', 'finish')).toBe(1)
		expect(errorOutput).toMatch(/no evidence/)
	})

	it('passes with a green rung and evidence', async () => {
		expect(await pass('mason', 'domains/sales/**')).toBe(0)

		const run = await readRunFile()

		expect(run.agents[2]).toEqual(
			expect.objectContaining({
				status: 'passed',
			}),
		)
	})

	it('refuses evidence that names no file', async () => {
		await event('mason', 'start')

		expect(
			await event(
				'mason',
				'evidence',
				'--evidence-kind',
				'test',
				'--ref',
				'nowhere.test.ts:1',
			),
		).toBe(1)
		expect(errorOutput).toMatch(/does not name a file/)
	})

	it('records a command that cannot start as 127', async () => {
		await event('mason', 'start', '--files', '**')
		await event(
			'mason',
			'rung',
			'--rung',
			'lint',
			'--',
			'definitely-not-a-command-xyz',
		)

		expect((await readRunFile()).agents[2].rungs[0].exit).toBe(127)
	})
})

describe('HRN-30 · three cycles, then a person', () => {
	it('routes a failure to its owner and raises the cycle', async () => {
		await pass('mason', 'domains/sales/**')
		await begin('commissioner')
		expect(
			await event(
				'commissioner',
				'fail',
				'--reason',
				'findById without organization_id',
				'--route-to',
				'mason',
			),
		).toBe(0)

		const run = await readRunFile()

		expect(run.cycle).toBe(2)
		expect(run.agents[8]).toEqual(
			expect.objectContaining({
				reason: 'findById without organization_id',
				returned_to: 'mason',
				status: 'failed',
			}),
		)
		expect(run.agents[2].status).toBe('pending')
		expect(run.events.at(-1)?.kind).toBe('route')
	})

	it('the third routed failure stops the run at pending-hitl, and no agent starts', async () => {
		for (let attempt = 0; attempt < 3; attempt++) {
			await begin('commissioner')
			await event(
				'commissioner',
				'fail',
				'--reason',
				`timeout ${attempt}`,
				'--route-to',
				'plumber',
			)
		}

		const run = await readRunFile()

		expect(run.cycle).toBe(4)
		expect(run.status).toBe('pending-hitl')
		// The third failure was not routed: the Plumber stays as it was.
		expect(run.agents[4].status).toBe('n/a')
		expect(await event('plumber', 'start')).toBe(1)
		expect(errorOutput).toMatch(/pending-hitl/)
	})
})

describe('HRN-34 · out of scope is recorded the moment it happens', () => {
	it('lists a file written outside every slice after a rung', async () => {
		await begin('plumber', '--files', 'domains/sales/**')
		await write('domains/sales/order.rules.ts', 'export {}\n')
		await write('packages/exceptions/src/catalog.ts', 'export {}\n')
		await event('plumber', 'rung', '--rung', 'test', ...ok)

		const run = await readRunFile()

		expect(run.out_of_scope).toEqual([
			expect.objectContaining({
				agent: 'plumber',
				decision: null,
				file: 'packages/exceptions/src/catalog.ts',
			}),
		])
		expect(errorOutput).toMatch(/out of scope: packages\/exceptions/)

		// Not listed twice while it waits for a decision.
		await event('plumber', 'rung', '--rung', 'lint', ...ok)
		expect((await readRunFile()).out_of_scope).toHaveLength(1)
	})

	it('refuses "reverted" while the file is still changed; accepting widens the slice', async () => {
		await begin('plumber', '--files', 'domains/sales/**')
		await write('packages/exceptions/src/catalog.ts', 'export {}\n')
		await event('plumber', 'rung', '--rung', 'test', ...ok)

		expect(
			await event(
				'foreman',
				'scope',
				'--file',
				'packages/exceptions/src/catalog.ts',
				'--decision',
				'reverted',
			),
		).toBe(1)
		expect(
			await event(
				'foreman',
				'scope',
				'--file',
				'packages/exceptions/src/catalog.ts',
				'--decision',
				'accepted',
			),
		).toBe(0)

		const run = await readRunFile()

		expect(run.agents[4].files).toContain('packages/exceptions/src/catalog.ts')
		await event('plumber', 'rung', '--rung', 'test', ...ok)
		expect((await readRunFile()).out_of_scope).toHaveLength(1)
	})
})

describe('the order of the agents', () => {
	it('marks the Finisher n/a, and a routed failure reopens it', async () => {
		await event('finisher', 'na', '--reason', 'validated in the Design')
		await begin('commissioner')
		await event(
			'commissioner',
			'fail',
			'--reason',
			'wrong label',
			'--route-to',
			'finisher',
		)

		const run = await readRunFile()

		expect(run.agents[7]).toEqual(
			expect.objectContaining({
				id: 'finisher',
				status: 'pending',
			}),
		)
		expect(run.agents[1].status).toBe('n/a')
		expect(await event('commissioner', 'start')).toBe(1)
		expect(errorOutput).toMatch(
			/Commissioner starts after Finisher \(pending\)/,
		)
		expect(await event('finisher', 'start')).toBe(0)
	})

	it('holds the Commissioner until the backend and the screens are settled', async () => {
		for (const agent of [
			'mason',
			'framer',
			'plumber',
			'inspector',
		]) {
			await event(agent, 'na', '--reason', 'not in the impact')
		}

		expect(await event('commissioner', 'start')).toBe(1)
		expect(errorOutput).toMatch(/Surveyor \(pending\), Finisher \(pending\)/)
	})

	it('the Plumber owes the e2e rung the contract is compared in', async () => {
		await begin('plumber', '--files', 'apps/api/src/contract.e2e.test.ts')
		await event('plumber', 'rung', '--rung', 'typecheck', ...ok)
		await event(
			'plumber',
			'evidence',
			'--evidence-kind',
			'gate',
			'--ref',
			'domains/sales/order.test.ts:3',
		)

		expect(await event('plumber', 'finish')).toBe(1)
		expect(errorOutput).toMatch(/needs a e2e rung/)
	})
})

describe('questions and gaps', () => {
	it('blocks only the named branch and frees it on the answer', async () => {
		await begin('plumber')
		await event('finisher', 'start')
		await event(
			'plumber',
			'question',
			'--id',
			'Q-1',
			'--text',
			'Cancel twice?',
			'--option',
			'409',
			'--option',
			'200',
			'--blocks',
			'plumber',
			'--blocks',
			'commissioner',
		)

		let run = await readRunFile()

		expect(run.agents[4]).toEqual(
			expect.objectContaining({
				reason: 'waiting on Q-1',
				status: 'blocked',
			}),
		)
		expect(run.agents[7].status).toBe('running')
		expect(await event('commissioner', 'start')).toBe(1)

		await event(
			'foreman',
			'answer',
			'--id',
			'Q-1',
			'--answer',
			'409',
			'--decided-as',
			'SALES-9',
		)
		run = await readRunFile()

		expect(run.questions[0]).toEqual(
			expect.objectContaining({
				decided_as: 'SALES-9',
				status: 'answered',
			}),
		)
		expect(run.agents[4].status).toBe('pending')
		expect(await event('plumber', 'start')).toBe(0)
	})
})

describe('close', () => {
	it('refuses while the Commissioner has not passed, a question or gap is open, or a file is undecided', async () => {
		await event('finisher', 'gap', '--symbol', 'useCancelOrder')
		await event(
			'plumber',
			'question',
			'--id',
			'Q-1',
			'--text',
			'x?',
			'--option',
			'a',
		)
		await begin('plumber', '--files', 'domains/sales/**')
		await write('stray.ts', 'export {}\n')
		await event('plumber', 'rung', '--rung', 'test', ...ok)

		expect(await event('foreman', 'close')).toBe(1)
		expect(errorOutput).toMatch(/Commissioner is pending/)
		expect(errorOutput).toMatch(/Q-1 is still open/)
		expect(errorOutput).toMatch(/useCancelOrder/)
		expect(errorOutput).toMatch(/stray\.ts/)
		expect((await readRunFile()).status).not.toBe('done')
	})

	it('closes when nothing holds it, and refuses every move after', async () => {
		for (const agent of PARTS) {
			await event(agent, 'na', '--reason', 'not in the impact')
		}

		await event('commissioner', 'start', '--pr', '#12')
		await prove('commissioner')

		expect(await event('foreman', 'close')).toBe(0)
		expect((await readRunFile()).status).toBe('done')
		expect(await event('mason', 'start')).toBe(1)
		expect(errorOutput).toMatch(/done is final/)
	})
})

describe('status', () => {
	it('prints the panel from the file', async () => {
		await pass('mason', 'domains/sales/**')
		await event('finisher', 'na', '--reason', 'no screen changes')
		await event('framer', 'start', '--doing', 'writing the cancel use-case')

		expect(await cli('status', '--task', 'T-1')).toBe(0)
		expect(standardOutput).toMatch(
			/🔨 Framer {2}domain {2}T-1 .* {2}writing the cancel use-case · for <1m/,
		)
		expect(standardOutput).toMatch(
			/✅ 🧱 Mason .* passed · checks 3 · evidence 1/,
		)
		expect(standardOutput).toMatch(/➖ 🎨 Finisher .* no screen changes/)
		expect(standardOutput).toMatch(/cycle 1\/3/)
	})

	it('refuses a run.json edited into something the runner never wrote', async () => {
		const run = await readRunFile()

		;(
			run.agents[2] as {
				status: string
			}
		).status = 'great'
		await writeFile(join(root, RUN), JSON.stringify(run))

		expect(await cli('status', '--task', 'T-1')).toBe(1)
		expect(errorOutput).toMatch(/not a run this runner wrote/)
	})
})

describe('a run.json that still has a Joiner', () => {
	beforeEach(async () => {
		const run = JSON.parse(await readFile(join(root, RUN), 'utf8'))

		run.agents[1].id = 'joiner'
		await write(RUN, JSON.stringify(run))
	})

	it('is refused by status and by every move, and says what to do', async () => {
		const before = await readFile(join(root, RUN), 'utf8')

		expect(await cli('status', '--task', 'T-1')).toBe(1)
		expect(errorOutput).toMatch(
			/names joiner, not an agent of the harness .*delete the file and start the run again/,
		)
		expect(await event('mason', 'start')).toBe(1)
		expect(await cli('status')).toBe(1)
		expect(await readFile(join(root, RUN), 'utf8')).toBe(before)
	})

	it('has no Joiner to start', async () => {
		errorOutput = ''

		expect(await event('joiner', 'start')).toBe(1)
		expect(errorOutput).toMatch(/joiner is not an agent of the harness/)
	})
})

describe('what an agent is doing', () => {
	it('is asked for when it starts, and kept', async () => {
		expect(
			await cli(
				'run-event',
				'--task',
				'T-1',
				'--agent',
				'mason',
				'--kind',
				'start',
			),
		).toBe(1)
		expect(errorOutput).toMatch(/--doing is required/)
		expect(
			await event('mason', 'start', '--doing', 'adding cancelled_at'),
		).toBe(0)

		const run = await readRunFile()

		expect(run.agents[2].doing).toBe('adding cancelled_at')
		expect(run.events.at(-1)?.message).toBe('adding cancelled_at')
	})

	it.each([
		[
			'x'.repeat(101),
			/over 100/,
		],
		[
			'one\ntwo',
			/one line of plain text/,
		],
		[
			'\u001B[2J',
			/one line of plain text/,
		],
	])('is refused when it does not fit a line: %j', async (doing, says) => {
		expect(await event('mason', 'start', '--doing', doing)).toBe(1)
		expect(errorOutput).toMatch(says)
	})

	it('is nothing for the Foreman, who hands the work out', async () => {
		expect(await event('foreman', 'start')).toBe(1)
		expect(errorOutput).toMatch(/hands the work out/)
	})
})

describe('the Framer alone on a small change', () => {
	const covers = [
		'--covers',
		'mason',
		'plumber',
		'surveyor',
	]

	it('covers the other parts, and owes their proof', async () => {
		expect(await event('framer', 'start', ...covers)).toBe(0)

		let run = await readRunFile()

		expect(run.agents[2]).toEqual(
			expect.objectContaining({
				reason: 'covered by Framer',
				status: 'n/a',
			}),
		)
		await event('framer', 'rung', '--rung', 'test', ...ok)
		expect(await event('framer', 'finish')).toBe(1)
		expect(errorOutput).toMatch(/Framer needs a e2e rung/)
		expect(await prove('framer')).toBe(0)
		await event('inspector', 'start')

		// The covered part has no agent: its failure is the Framer's.
		await event(
			'inspector',
			'fail',
			'--reason',
			'no tenant filter',
			'--route-to',
			'plumber',
		)
		run = await readRunFile()
		expect(run.agents[5].returned_to).toBe('framer')
		expect(run.agents[3].status).toBe('pending')
		expect(run.agents[4].status).toBe('n/a')
	})

	it('covers neither the security nor the screens, and nobody else covers', async () => {
		expect(await event('framer', 'start', '--covers', 'inspector')).toBe(1)
		expect(errorOutput).toMatch(/covers mason, plumber, surveyor and nothing/)
		expect(await event('mason', 'start', '--covers', 'framer')).toBe(1)
		expect(errorOutput).toMatch(/--covers is the Framer's/)
	})
})

describe('work that has no task', () => {
	const work = '.board/runs/W-1/run.json'
	const start = (...rest: string[]) =>
		cli('run-start', '--title', 'the button is blue', '--branch', 'b', ...rest)
	const move = (agent: string, kind: string, ...rest: string[]) =>
		cli('run-event', '--task', 'W-1', '--agent', agent, '--kind', kind, ...rest)

	it('is recorded with a number of its own, and only by who works in it', async () => {
		expect(await start()).toBe(0)
		expect(await start()).toBe(0)
		expect(standardOutput).toContain('started W-1')
		expect(standardOutput).toContain('started W-2')
		// Nobody upstream was given work, so nobody holds the Finisher.
		expect(await move('commissioner', 'start', '--doing', 'x')).toBe(0)

		const run = JSON.parse(await readFile(join(root, work), 'utf8')) as Run

		expect(run.title).toBe('the button is blue')
		expect(run.base).toMatch(/^[0-9a-f]{40}$/)
	})

	it('closes with who worked in it proved, and no pull request', async () => {
		await start()
		await move('architect', 'start', '--doing', 'asking about refunds')
		expect(await move('foreman', 'close')).toBe(1)
		expect(errorOutput).toMatch(/cannot close — Architect is running/)
		await move('architect', 'rung', '--rung', 'structure', ...ok)
		await move(
			'architect',
			'evidence',
			'--evidence-kind',
			'report',
			'--ref',
			'domains/sales/order.test.ts',
		)
		expect(await move('architect', 'finish')).toBe(0)
		expect(await move('foreman', 'close')).toBe(0)
	})

	it('has a title or a task, not both, and one of them', async () => {
		expect(await start('--task', 'T-1')).toBe(1)
		expect(errorOutput).toMatch(/--title is for work with no task/)
		expect(await cli('run-start', '--branch', 'b')).toBe(1)
		expect(errorOutput).toMatch(/--title <text> says what the work is/)
	})
})

describe('status with no task', () => {
	it('shows two agents at once, of two pieces of work', async () => {
		await event('mason', 'start', '--doing', 'adding cancelled_at')
		await cli('run-start', '--title', 'the button is blue', '--branch', 'b')
		await cli(
			'run-event',
			'--task',
			'W-1',
			'--agent',
			'finisher',
			'--kind',
			'start',
			'--doing',
			'painting the button',
		)
		standardOutput = ''

		expect(await cli('status')).toBe(0)
		expect(standardOutput).toMatch(/🧱 Mason .*T-1 .*adding cancelled_at/)
		expect(standardOutput).toMatch(
			/🎨 Finisher .*W-1 the button is blue .*painting the button/,
		)
		expect(standardOutput).not.toContain('\u001B')
	})

	it('answers a script with the runs, and leaves out what is done', async () => {
		const run = await readRunFile()

		standardOutput = ''
		await cli('status', '--json')
		expect(JSON.parse(standardOutput)).toHaveLength(1)

		run.status = 'done'
		await write(RUN, JSON.stringify(run))
		standardOutput = ''
		expect(await cli('status')).toBe(0)
		expect(standardOutput).toBe(
			'Nobody is working now: every recorded work is done.\n',
		)

		await write(RUN, '{ broken')
		standardOutput = ''
		expect(await cli('status')).toBe(1)
		expect(standardOutput).toBe('')
		expect(errorOutput).toContain('cannot be read as JSON')
	})
})

describe('quoted', () => {
	it('records a command as it would be typed back', () => {
		expect(
			quoted([
				'node',
				'-e',
				"console.log('x')",
			]),
		).toBe(`node -e 'console.log('\\''x'\\'')'`)
		expect(
			quoted([
				'pnpm',
				'vitest',
				'run',
				'src/a.test.ts',
			]),
		).toBe('pnpm vitest run src/a.test.ts')
	})
})

describe('resume · a person reopens a stopped run', () => {
	async function exhaust() {
		for (let attempt = 0; attempt < 3; attempt++) {
			await begin('commissioner')
			await event(
				'commissioner',
				'fail',
				'--reason',
				`timeout ${attempt}`,
				'--route-to',
				'plumber',
			)
		}
	}

	const decision = [
		'--reason',
		'raise the consumer timeout to 30s',
		'--route-to',
		'plumber',
	]

	it('is refused while the run is not pending-hitl', async () => {
		expect(
			await event('foreman', 'resume', '--by', 'christopher', ...decision),
		).toBe(1)
		expect(errorOutput).toMatch(/running, not pending-hitl/)
		expect((await readRunFile()).events.at(-1)?.kind).not.toBe('resume')
	})

	it('is refused without --by', async () => {
		await exhaust()

		expect(await event('foreman', 'resume', ...decision)).toBe(1)
		expect(errorOutput).toMatch(/--by names the person/)
		expect((await readRunFile()).status).toBe('pending-hitl')
	})

	it('is refused when --by names an agent', async () => {
		await exhaust()

		expect(
			await event('foreman', 'resume', '--by', 'foreman', ...decision),
		).toBe(1)
		expect(errorOutput).toMatch(/--by foreman is an agent/)
		expect((await readRunFile()).status).toBe('pending-hitl')
	})

	it("starts a new budget on the person's decision", async () => {
		await exhaust()

		expect(
			await event('foreman', 'resume', '--by', 'christopher', ...decision),
		).toBe(0)

		const run = await readRunFile()

		expect(run.status).toBe('running')
		expect(run.cycle).toBe(1)
		expect(run.agents[4]).toEqual(
			expect.objectContaining({
				reason: 'resumed by christopher: raise the consumer timeout to 30s',
				status: 'pending',
			}),
		)
		expect(run.events.at(-1)).toEqual(
			expect.objectContaining({
				agent: 'foreman',
				kind: 'resume',
			}),
		)
		expect(await event('plumber', 'start')).toBe(0)
	})
})

/**
 * The freeze used to be a sentence. A run now refuses the write, unless the task
 * records that a person said yes to it.
 */
describe('HRN-39 · the contract is frozen in a run', () => {
	const SCHEMA = 'domains/order/src/order.schema.ts'

	async function editTask(fields: Record<string, unknown>) {
		const file = '.board/tasks/T-1.json'
		const task = JSON.parse(await readFile(join(root, file), 'utf8')) as Record<
			string,
			unknown
		>

		await write(
			file,
			JSON.stringify({
				...task,
				...fields,
			}),
		)
	}

	const approve = () =>
		editTask({
			contractChangeApprovedAt: '2026-11-04',
			contractChangeApprovedBy: 'joao',
		})
	const validate = () =>
		editTask({
			designValidatedAt: '2026-11-03',
			designValidatedBy: 'ana',
		})
	const git = (...args: string[]) =>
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
				encoding: 'utf8',
				stdio: 'pipe',
			},
		).trim()
	const branch = () => git('checkout', '-q', '-b', 'task/T-1-cancel')
	const commitContract = async () => {
		await write(SCHEMA, 'export {}\n')
		git('add', '-A')
		git('commit', '-q', '-m', 'contract')
	}

	async function everyoneElseDone() {
		for (const agent of PARTS) {
			await event(agent, 'na', '--reason', 'not in the impact')
		}

		await event('commissioner', 'start', '--pr', '#12')
		await prove('commissioner')
	}

	beforeEach(async () => {
		await validate()
	})

	// A worker-only task that adds an entity: triage row 3, no Design.
	it('does not freeze a task whose Design nobody validated', async () => {
		await editTask({
			designValidatedAt: null,
			designValidatedBy: null,
		})

		expect(
			await event('mason', 'start', '--files', 'domains/order/src/*.schema.ts'),
		).toBe(0)
		await commitContract()
		await event('mason', 'rung', '--rung', 'test', ...ok)
		expect((await readRunFile()).out_of_scope).toEqual([])
	})

	it('still sees a commit after the run base was moved past it', async () => {
		branch()
		await event('mason', 'start', '--files', 'domains/**')
		await commitContract()
		await event('foreman', 'rebase', '--base', 'HEAD')
		await event('mason', 'rung', '--rung', 'test', ...ok)

		expect((await readRunFile()).out_of_scope).toEqual([
			expect.objectContaining({
				file: SCHEMA,
			}),
		])
		expect(
			await event(
				'foreman',
				'scope',
				'--file',
				SCHEMA,
				'--decision',
				'reverted',
			),
		).toBe(1)
		expect(errorOutput).toMatch(/still differs from what the person validated/)
	})

	it('accepts reverted once the file equals what was validated', async () => {
		branch()
		await event('mason', 'start', '--files', 'domains/**')
		await commitContract()
		await event('foreman', 'rebase', '--base', 'HEAD')
		await event('mason', 'rung', '--rung', 'test', ...ok)
		git('rm', '-q', '-f', SCHEMA)
		git('commit', '-q', '-m', 'revert')

		expect(
			await event(
				'foreman',
				'scope',
				'--file',
				SCHEMA,
				'--decision',
				'reverted',
			),
		).toBe(0)
	})

	it('refuses close on a write after the last rung', async () => {
		branch()
		await everyoneElseDone()
		await commitContract()

		expect(await event('foreman', 'close')).toBe(1)
		expect(errorOutput).toMatch(/differs from what the person validated/)
		expect((await readRunFile()).status).not.toBe('done')
	})

	it('closes once the task records the approval of that change', async () => {
		branch()
		await everyoneElseDone()
		await commitContract()
		await approve()

		expect(await event('foreman', 'close')).toBe(0)
	})

	it('measures from the validated commit, so the Design under the task is no change', async () => {
		branch()
		await commitContract()
		await editTask({
			designValidatedCommit: git('rev-parse', 'HEAD'),
		})
		await event('foreman', 'rebase', '--base', 'HEAD')
		await everyoneElseDone()

		expect(await event('foreman', 'close')).toBe(0)
	})

	it('refuses close when the baseline cannot be read', async () => {
		branch()
		await editTask({
			designValidatedCommit: 'deadbeef',
		})
		await everyoneElseDone()

		expect(await event('foreman', 'close')).toBe(1)
		expect(errorOutput).toMatch(/cannot be compared/)
	})

	it('refuses a slice that names the contract, and lets a wider folder start', async () => {
		for (const glob of [
			'apps/api/src/controllers/**/*.controller.contract.ts',
			'apps/api/src/controllers/console/order/order.controller.contract.ts',
			'apps/api/src/contract.ts',
			'apps/api/openapi/**',
			'domains/order/src/*.schema.ts',
			SCHEMA,
		]) {
			expect(await event('mason', 'start', '--files', glob)).toBe(1)
			expect(errorOutput).toMatch(/HRN-39/)
		}

		expect((await readRunFile()).agents[2].status).toBe('pending')
		// The domain holds the contract among other code: its frozen files stay
		// out of scope, the next test proves it.
		expect(await event('mason', 'start', '--files', 'domains/order/**')).toBe(0)
	})

	it('lets it through once the task records the approval', async () => {
		await approve()

		expect(
			await event('mason', 'start', '--files', 'domains/order/src/*.schema.ts'),
		).toBe(0)
	})

	it('records a write under a slice as wide as ** as out of scope', async () => {
		await event('mason', 'start', '--files', '**')
		await write(SCHEMA, 'export {}\n')
		await event('mason', 'rung', '--rung', 'test', ...ok)

		expect((await readRunFile()).out_of_scope).toEqual([
			expect.objectContaining({
				decision: null,
				file: SCHEMA,
			}),
		])
	})

	it('refuses to accept that write, and accepts it after the approval', async () => {
		await event('mason', 'start', '--files', 'domains/**')
		await write(SCHEMA, 'export {}\n')
		await event('mason', 'rung', '--rung', 'test', ...ok)

		const decide = () =>
			event('foreman', 'scope', '--file', SCHEMA, '--decision', 'accepted')

		expect(await decide()).toBe(1)
		expect(errorOutput).toMatch(/HRN-39/)
		await approve()
		expect(await decide()).toBe(0)
	})
})
