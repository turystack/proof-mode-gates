import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	utimes,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { boardFiles, writeBoard } from '@/board-files.fixture.js'
import { runCommand } from '@/run-commands.js'
import {
	AGENT_IDS,
	type AgentId,
	breakStaleLock,
	newRun,
	type Run,
	upstreamOf,
} from '@/run-model.js'
import type { CheckContext } from '@/types.js'

import { runConsistent } from '@/checks/run-consistent.js'

/**
 * One regression per finding of the independent review of the run commands.
 * Each `describe` names the finding it pins; every test here was run red
 * against the code the review read before the fix that turns it green.
 */

let base: string
let root: string
let errorOutput: string

const RUN = '.board/runs/T-1/run.json'
const PARTS = AGENT_IDS.filter((id) => id !== 'foreman')
const NODE = process.execPath
const ok = [
	'--',
	NODE,
	'-e',
	'process.exit(0)',
]
const EVIDENCE = 'domains/sales/order.test.ts:1'

function git(workingDirectory: string, ...args: string[]) {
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
			cwd: workingDirectory,
			stdio: 'ignore',
		},
	)
}

async function cli(...args: string[]): Promise<number | undefined> {
	return runCommand(args[0], args.slice(1), {
		errorOutput: (text) => {
			errorOutput += text
		},
		// Only what a command refuses is asserted here; its stdout is not.
		standardOutput: () => undefined,
		workingDirectory: root,
	})
}

function event(agent: string, kind: string, ...rest: string[]) {
	return cli(
		'run-event',
		'--task',
		'T-1',
		'--agent',
		agent,
		'--kind',
		kind,
		...doing(kind),
		...rest,
	)
}

const doing = (kind: string) =>
	kind === 'start'
		? [
				'--doing',
				'the work of its part',
			]
		: []

async function readRunFile(): Promise<Run> {
	return JSON.parse(await readFile(join(root, RUN), 'utf8')) as Run
}

async function write(file: string, contents: string, at = root) {
	await mkdir(join(at, file, '..'), {
		recursive: true,
	})
	await writeFile(join(at, file), contents)
}

/** What each agent's `finish` asks for, so a helper can satisfy it. */
const PROOF: Record<
	string,
	{
		evidence: string
		rungs: string[]
	}
> = {
	commissioner: {
		evidence: 'test',
		rungs: [
			'e2e',
		],
	},
	finisher: {
		evidence: 'capture',
		rungs: [
			'test',
		],
	},
	plumber: {
		evidence: 'test',
		rungs: [
			'e2e',
			'typecheck',
		],
	},
}

async function pass(agent: string, ...files: string[]) {
	const { evidence, rungs } = PROOF[agent] ?? {
		evidence: 'test',
		rungs: [
			'test',
		],
	}

	await begin(
		agent,
		...(files.length > 0
			? [
					'--files',
					...files,
				]
			: []),
	)

	for (const rung of rungs) {
		await event(agent, 'rung', '--rung', rung, ...ok)
	}

	await event(agent, 'evidence', '--evidence-kind', evidence, '--ref', EVIDENCE)

	return event(agent, 'finish')
}

async function project(at: string) {
	await writeBoard(at, '.board', {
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
	await write('domains/sales/order.test.ts', 'it("x", () => {})\n', at)
}

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), 'proof-hardening-'))
	root = join(base, 'repo')
	errorOutput = ''
	await project(root)
	git(root, 'init', '-q', '-b', 'main')
	git(root, 'add', '-A')
	git(root, 'commit', '-q', '-m', 'base')
})

afterEach(async () => {
	await rm(base, {
		force: true,
		recursive: true,
	})
})

/** A run on `main`, unless the test names another base. */
async function started(...extra: string[]) {
	const namesBase = extra.includes('--base')

	expect(
		await cli(
			'run-start',
			'--task',
			'T-1',
			'--branch',
			'task/T-1',
			...(namesBase
				? []
				: [
						'--base',
						'main',
					]),
			...extra,
		),
	).toBe(0)
}

/** Start an agent after marking what is upstream of it and pending n/a. */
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

/** Rewrite run.json directly — only for states the commands cannot reach. */
async function edit(change: (run: Run) => void) {
	const run = await readRunFile()

	change(run)
	await writeFile(join(root, RUN), JSON.stringify(run))
}

describe('1 · proof is per cycle', () => {
	it("a routed-back agent cannot pass on last cycle's greens", async () => {
		await started()
		expect(await pass('mason', 'domains/sales/**')).toBe(0)
		await begin('commissioner')
		await event(
			'commissioner',
			'fail',
			'--reason',
			'no tenant filter',
			'--route-to',
			'mason',
		)
		await event('mason', 'start', '--files', 'domains/sales/**')

		expect(await event('mason', 'finish')).toBe(1)
		expect((await readRunFile()).agents[2].status).toBe('running')
	})
})

describe('2 · close and invalidation', () => {
	async function everyoneElseNa() {
		for (const agent of PARTS) {
			await event(agent, 'na', '--reason', 'not in the impact')
		}
	}

	it('refuses close while an agent is still pending', async () => {
		// The start order makes this unreachable through the commands; the
		// close check is the backstop for a run that got there anyway.
		await started('--pr', '#12')
		await pass('commissioner', 'domains/**')
		await edit((run) => {
			run.agents[2].status = 'pending'
			delete run.agents[2].reason
		})

		expect(await event('foreman', 'close')).toBe(1)
		expect(errorOutput).toMatch(/Mason is pending/)
	})

	it('refuses close with no pull request', async () => {
		await started()
		await everyoneElseNa()
		await pass('commissioner', 'domains/**')

		expect(await event('foreman', 'close')).toBe(1)
		expect(errorOutput).toMatch(/no pull request/)
	})

	it('refuses close in pending-hitl', async () => {
		await started('--pr', '#12')
		await everyoneElseNa()
		await pass('commissioner', 'domains/**')

		const run = await readRunFile()

		run.status = 'pending-hitl'
		run.cycle = 4
		await writeFile(join(root, RUN), JSON.stringify(run))

		expect(await event('foreman', 'close')).toBe(1)
		expect((await readRunFile()).status).toBe('pending-hitl')
	})

	it('closes with everyone passed or n/a and a PR', async () => {
		await started('--pr', '#12')
		await everyoneElseNa()
		await pass('commissioner', 'domains/**')

		expect(await event('foreman', 'close')).toBe(0)
	})

	it('a failure routed to X reopens every passed agent downstream of X', async () => {
		await started()
		await pass('mason', 'domains/sales/data/**')
		await pass('plumber', 'domains/sales/domain/**')
		await pass('finisher', 'apps/web/src/ui/**')
		await begin('commissioner')
		await event(
			'commissioner',
			'fail',
			'--reason',
			'no tenant filter',
			'--route-to',
			'mason',
		)

		const run = await readRunFile()

		expect(run.agents[4]).toEqual(
			expect.objectContaining({
				reason: 'invalidated: Mason reopened by Commissioner',
				status: 'pending',
			}),
		)
		// The screens do not stand on the data.
		expect(run.agents[7].status).toBe('passed')
	})

	it('the gate wants every agent passed or n/a and a PR on a done run', async () => {
		const run = newRun('T-1', 'task/T-1', new Date('2026-10-30T10:00:00Z'))

		run.status = 'done'

		const result = await runConsistent.run(
			contextOf({
				...boardFiles('.board', {
					schema: 'turystack.board/3',
					tasks: [
						{
							id: 'T-1',
							status: 'doing',
						},
					],
				}),
				[RUN]: JSON.stringify(run),
			}),
		)
		const messages = result.violations.map((violation) => violation.message)

		expect(messages.some((message) => /Mason is pending/.test(message))).toBe(
			true,
		)
		expect(messages.some((message) => /no pull request/.test(message))).toBe(
			true,
		)
	})
})

function contextOf(files: Record<string, string>): CheckContext {
	return {
		changed: [],
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

describe('3 · concurrent writes', () => {
	it('keeps every write while a rung is in flight and 20 evidence events land', async () => {
		await started()
		await event('mason', 'start', '--files', '**')

		const rung = event(
			'mason',
			'rung',
			'--rung',
			'test',
			'--',
			NODE,
			'-e',
			'setTimeout(() => {}, 400)',
		)
		const evidence = Array.from(
			{
				length: 20,
			},
			() =>
				event(
					'mason',
					'evidence',
					'--evidence-kind',
					'test',
					'--ref',
					EVIDENCE,
				),
		)

		await Promise.all([
			rung,
			...evidence,
		])

		const run = await readRunFile()

		expect(run.agents[2].evidence).toHaveLength(20)
		expect(run.agents[2].rungs).toHaveLength(1)
		expect(
			run.events.filter((entry) => entry.kind === 'evidence'),
		).toHaveLength(20)
	})

	it('does not record a rung for an agent that stopped running meanwhile', async () => {
		await started()
		await event('mason', 'start', '--files', '**')

		const rung = event(
			'mason',
			'rung',
			'--rung',
			'test',
			'--',
			NODE,
			'-e',
			'setTimeout(() => {}, 400)',
		)

		await new Promise((resolve) => setTimeout(resolve, 100))
		await event('mason', 'block', '--reason', 'waiting on a person')

		expect(await rung).toBe(1)
		expect(errorOutput).toMatch(/not recorded/)
		expect((await readRunFile()).agents[2].rungs).toEqual([])
	})

	it('breaks a stale lock with a warning', async () => {
		await started()

		const lock = join(root, '.board/runs/T-1/.lock')
		const old = new Date(Date.now() - 120_000)

		await writeFile(lock, 'stale')
		await utimes(lock, old, old)

		expect(await event('mason', 'start')).toBe(0)
		expect(errorOutput).toMatch(/stale lock/)
	})
})

describe('4 · out of scope', () => {
	it('a: catches committed work, against the merge-base with --base', async () => {
		git(root, 'checkout', '-q', '-b', 'task/T-1')
		await started('--base', 'main')
		expect((await readRunFile()).base).toBe('main')
		await event('mason', 'start', '--files', 'domains/sales/**')
		await write('packages/exceptions/src/catalog.ts', 'export {}\n')
		git(root, 'add', '-A')
		git(root, 'commit', '-q', '-m', 'outside')
		await event('mason', 'rung', '--rung', 'test', ...ok)

		expect(
			(await readRunFile()).out_of_scope.map((entry) => entry.file),
		).toEqual([
			'packages/exceptions/src/catalog.ts',
		])
	})

	it('b: a project below the git root matches its own slices', async () => {
		const top = join(base, 'mono')

		root = join(top, 'project')
		await project(root)
		git(top, 'init', '-q', '-b', 'main')
		git(top, 'add', '-A')
		git(top, 'commit', '-q', '-m', 'base')
		await started()
		await event(
			'mason',
			'start',
			'--files',
			'domains/sales/**',
			'apps/blueprint/**',
		)
		await event('mason', 'rung', '--rung', 'test', ...ok)

		expect((await readRunFile()).out_of_scope).toEqual([])
	})

	it("c: only the runner's own files are exempt under the board", async () => {
		await started()
		await event('mason', 'start', '--files', 'domains/sales/**')
		await write('.board/notes.md', 'hand-written\n')
		await event('mason', 'rung', '--rung', 'test', ...ok)

		expect(
			(await readRunFile()).out_of_scope.map((entry) => entry.file),
		).toEqual([
			'.board/notes.md',
		])
	})

	it('d: refuses a slice that overlaps a running agent', async () => {
		await started()
		await event('mason', 'start', '--files', 'domains/sales/**')

		// The Finisher runs beside the backend.
		expect(
			await event('finisher', 'start', '--files', 'domains/sales/src/**'),
		).toBe(1)
		expect(errorOutput).toMatch(/overlaps/)
		expect(
			await event('finisher', 'start', '--files', 'apps/web/src/ui/**'),
		).toBe(0)
	})
})

describe('5 · the cycle rule is said the way it works', () => {
	it('the gate names the third routed failure', async () => {
		const run = newRun('T-1', 'task/T-1', new Date('2026-10-30T10:00:00Z'))

		run.cycle = 4

		const result = await runConsistent.run(
			contextOf({
				...boardFiles('.board', {
					schema: 'turystack.board/3',
					tasks: [
						{
							id: 'T-1',
							status: 'doing',
						},
					],
				}),
				[RUN]: JSON.stringify(run),
			}),
		)

		expect(result.violations[0].message).toContain(
			'the third routed failure stops the run at pending-hitl',
		)
	})
})

describe('6 · run-start', () => {
	it('refuses when a run exists, even a done one', async () => {
		await started()

		const run = await readRunFile()

		run.status = 'done'
		await writeFile(join(root, RUN), JSON.stringify(run))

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
	})
})

describe('7 · resume --by names a person', () => {
	it.each([
		'Foreman',
		'FOREMAN',
		'Commissioner',
	])('refuses --by %s', async (by) => {
		await started()

		const run = await readRunFile()

		run.status = 'pending-hitl'
		run.cycle = 4
		await writeFile(join(root, RUN), JSON.stringify(run))

		expect(
			await event(
				'foreman',
				'resume',
				'--by',
				by,
				'--reason',
				'x',
				'--route-to',
				'mason',
			),
		).toBe(1)
		expect((await readRunFile()).status).toBe('pending-hitl')
	})
})

describe('8 · what each agent owes on finish', () => {
	it('the Mason needs a test rung', async () => {
		await started()
		await event('mason', 'start', '--files', '**')
		await event('mason', 'rung', '--rung', 'lint', ...ok)
		await event(
			'mason',
			'evidence',
			'--evidence-kind',
			'test',
			'--ref',
			EVIDENCE,
		)

		expect(await event('mason', 'finish')).toBe(1)
		expect(errorOutput).toMatch(/needs a test rung/)
	})

	it('the Finisher needs a capture', async () => {
		await started()
		await begin('finisher', '--files', '**')
		await event('finisher', 'rung', '--rung', 'test', ...ok)
		await event(
			'finisher',
			'evidence',
			'--evidence-kind',
			'test',
			'--ref',
			EVIDENCE,
		)

		expect(await event('finisher', 'finish')).toBe(1)
		expect(errorOutput).toMatch(/needs capture evidence/)
	})

	it('refuses evidence outside the project', async () => {
		await started()
		await write('outside.txt', 'x', base)
		await event('mason', 'start')

		expect(
			await event(
				'mason',
				'evidence',
				'--evidence-kind',
				'test',
				'--ref',
				'../outside.txt',
			),
		).toBe(1)
		expect(
			await event(
				'mason',
				'evidence',
				'--evidence-kind',
				'test',
				'--ref',
				join(base, 'outside.txt'),
			),
		).toBe(1)
		expect((await readRunFile()).agents[2].evidence).toEqual([])
	})
})

describe('9 · the gate claims what it checks', () => {
	it('does not claim to mirror every refusal', async () => {
		const source = await readFile(
			join(import.meta.dirname, 'checks/run-consistent.ts'),
			'utf8',
		)

		expect(source).not.toContain('cannot pass a state the command')
	})
})

describe('11 · the small ones', () => {
	it('frees an agent when the last of its questions is answered', async () => {
		await started()
		await begin('plumber')

		for (const id of [
			'Q-1',
			'Q-2',
		]) {
			await event(
				'plumber',
				'question',
				'--id',
				id,
				'--text',
				`${id}?`,
				'--option',
				'a',
				'--blocks',
				'plumber',
			)
		}

		await event('foreman', 'answer', '--id', 'Q-1', '--answer', 'a')
		expect((await readRunFile()).agents[4].status).toBe('blocked')
		await event('foreman', 'answer', '--id', 'Q-2', '--answer', 'a')
		expect((await readRunFile()).agents[4].status).toBe('pending')
	})

	it('fail needs a running agent and a route to a builder', async () => {
		await started()

		expect(
			await event(
				'commissioner',
				'fail',
				'--reason',
				'x',
				'--route-to',
				'mason',
			),
		).toBe(1)
		expect(await begin('commissioner')).toBe(0)
		expect(
			await event(
				'commissioner',
				'fail',
				'--reason',
				'x',
				'--route-to',
				'foreman',
			),
		).toBe(1)
		expect(
			await event(
				'commissioner',
				'fail',
				'--reason',
				'x',
				'--route-to',
				'joiner',
			),
		).toBe(1)
		expect((await readRunFile()).cycle).toBe(1)
	})

	it('records 128 + the signal for a command killed by one', async () => {
		await started()
		await event('mason', 'start', '--files', '**')
		await event(
			'mason',
			'rung',
			'--rung',
			'test',
			'--',
			NODE,
			'-e',
			"process.kill(process.pid, 'SIGTERM')",
		)

		expect((await readRunFile()).agents[2].rungs[0].exit).toBe(143)
	})
})

/**
 * Round two of the review. Each `describe` names its finding; each test was
 * shown to fail with its fix reverted.
 */
describe('R1 · the flow is an order', () => {
	it('the Commissioner does not start before everyone else', async () => {
		await started()

		expect(await event('commissioner', 'start')).toBe(1)
		expect(errorOutput).toMatch(
			/Commissioner starts after .*Finisher \(pending\)/,
		)
		expect(errorOutput).toMatch(/Mason \(pending\), Framer \(pending\)/)
		expect(await event('plumber', 'start')).toBe(1)
		expect(await event('finisher', 'start')).toBe(0)
	})
})

describe('R2 · the cascade reaches running agents', () => {
	it('a running downstream agent goes back to pending and its rung is refused', async () => {
		await started()
		await pass('mason', 'domains/sales/data/**')
		await edit((run) => {
			for (const index of [
				4,
				8,
			]) {
				run.agents[index].status = 'running'
				run.agents[index].started_at = new Date().toISOString()
			}
		})

		const rung = event(
			'plumber',
			'rung',
			'--rung',
			'test',
			'--',
			NODE,
			'-e',
			'setTimeout(() => {}, 400)',
		)

		await new Promise((resolve) => setTimeout(resolve, 100))
		await event(
			'commissioner',
			'fail',
			'--reason',
			'no tenant filter',
			'--route-to',
			'mason',
		)

		expect(await rung).toBe(1)

		const run = await readRunFile()

		expect(run.agents[4]).toEqual(
			expect.objectContaining({
				reason: 'invalidated: Mason reopened by Commissioner',
				rungs: [],
				status: 'pending',
			}),
		)
	})
})

describe('R3 · the base is named, real, and every runner file is exempt', () => {
	it('run-start requires --base', async () => {
		expect(
			await cli('run-start', '--task', 'T-1', '--branch', 'task/T-1'),
		).toBe(1)
		expect(errorOutput).toMatch(/--base is required/)
	})

	it('NOMAIN: a base that is not a commit refuses run-start', async () => {
		root = join(base, 'master-repo')
		await project(root)
		git(root, 'init', '-q', '-b', 'master')
		git(root, 'add', '-A')
		git(root, 'commit', '-q', '-m', 'base')

		expect(
			await cli(
				'run-start',
				'--task',
				'T-1',
				'--branch',
				'task/T-1',
				'--base',
				'main',
			),
		).toBe(1)
		expect(errorOutput).toMatch(/--base main does not name a commit/)
	})

	it('a rung whose merge-base cannot be found does not run', async () => {
		git(root, 'checkout', '-q', '-b', 'task/T-1')
		await started()
		git(root, 'branch', '-q', '-D', 'main')
		// Neither the ref nor the recorded fork point resolves any more.
		await edit((run) => {
			run.base_sha = 'f'.repeat(40)
		})
		await event('mason', 'start', '--files', '**')

		expect(
			await event(
				'mason',
				'rung',
				'--rung',
				'test',
				'--',
				NODE,
				'-e',
				"require('fs').writeFileSync('ran', 'x')",
			),
		).toBe(1)
		expect(errorOutput).toMatch(/cannot find where HEAD left main/)
		expect(existsSync(join(root, 'ran'))).toBe(false)
	})

	it('STACK: a task stacked on another records nothing of the first', async () => {
		await writeBoard(root, '.board', {
			project: 'acme',
			schema: 'turystack.board/3',
			tasks: [
				{
					id: 'T-1',
					status: 'doing',
					title: 'Cancel a paid order',
				},
				{
					dependsOn: [
						'T-1',
					],
					id: 'T-2',
					status: 'open',
					title: 'Refund window',
				},
			],
		})
		git(root, 'add', '-A')
		git(root, 'commit', '-q', '-m', 'board')
		git(root, 'checkout', '-q', '-b', 'task/T-1')
		await started()
		await event('mason', 'start', '--files', 'domains/sales/**')
		await write('domains/sales/order.rules.ts', 'export {}\n')
		await event('mason', 'rung', '--rung', 'test', ...ok)
		git(root, 'add', '-A')
		git(root, 'commit', '-q', '-m', 'T-1')
		git(root, 'checkout', '-q', '-b', 'task/T-2')
		// The batch shares one worktree: T-1's run keeps being written.
		await event(
			'mason',
			'evidence',
			'--evidence-kind',
			'test',
			'--ref',
			EVIDENCE,
		)

		const t2 = (agent: string, kind: string, ...rest: string[]) =>
			cli(
				'run-event',
				'--task',
				'T-2',
				'--agent',
				agent,
				'--kind',
				kind,
				...doing(kind),
				...rest,
			)

		expect(
			await cli(
				'run-start',
				'--task',
				'T-2',
				'--branch',
				'task/T-2',
				'--base',
				'task/T-1',
			),
		).toBe(0)
		await t2('mason', 'start', '--files', 'domains/billing/**')
		await t2('mason', 'rung', '--rung', 'test', ...ok)

		const run = JSON.parse(
			await readFile(join(root, '.board/runs/T-2/run.json'), 'utf8'),
		) as Run

		expect(run.out_of_scope).toEqual([])
	})
})

describe('R4 · a refused rung still records what it found', () => {
	it('records the out-of-scope file, then exits 1', async () => {
		await started()
		await event('mason', 'start', '--files', 'domains/sales/**')

		const rung = event(
			'mason',
			'rung',
			'--rung',
			'test',
			'--',
			NODE,
			'-e',
			'setTimeout(() => {}, 400)',
		)

		await write('packages/exceptions/src/catalog.ts', 'export {}\n')
		await new Promise((resolve) => setTimeout(resolve, 100))
		await event('mason', 'block', '--reason', 'waiting on a person')

		expect(await rung).toBe(1)

		const run = await readRunFile()

		expect(run.agents[2].rungs).toEqual([])
		expect(run.out_of_scope).toEqual([
			expect.objectContaining({
				agent: 'mason',
				decision: null,
				file: 'packages/exceptions/src/catalog.ts',
			}),
		])
	})
})

describe('R5 · no PR is filed under HRN-34', () => {
	it('names HRN-34 for a done run without a pull request', async () => {
		const run = newRun('T-1', 'task/T-1', new Date('2026-10-30T10:00:00Z'))

		for (const agent of run.agents.slice(1)) {
			agent.status = 'n/a'
			agent.reason = 'not in the impact'
		}

		run.status = 'done'

		const result = await runConsistent.run(
			contextOf({
				...boardFiles('.board', {
					schema: 'turystack.board/3',
					tasks: [
						{
							id: 'T-1',
							status: 'doing',
						},
					],
				}),
				[RUN]: JSON.stringify(run),
			}),
		)

		expect(
			result.violations.map((violation) => [
				violation.rule,
				/HRN-34/.test(violation.message),
			]),
		).toEqual([
			[
				'HRN-34',
				true,
			],
		])
	})
})

describe('R6 · breaking a stale lock never removes a fresh one', () => {
	it('leaves a lock that is fresh by the time it is looked at', async () => {
		const lock = join(base, 'fresh.lock')

		await writeFile(lock, 'fresh holder')

		expect(await breakStaleLock(lock)).toBe(false)
		expect(await readFile(lock, 'utf8')).toBe('fresh holder')
	})

	it('removes one that is stale', async () => {
		const lock = join(base, 'stale.lock')
		const old = new Date(Date.now() - 120_000)

		await writeFile(lock, 'gone')
		await utimes(lock, old, old)

		expect(await breakStaleLock(lock)).toBe(true)
		expect(existsSync(lock)).toBe(false)
	})
})

describe('R7 · a deleted base branch does not stop the run', () => {
	function head(ref: string): string {
		return execFileSync(
			'git',
			[
				'rev-parse',
				ref,
			],
			{
				cwd: root,
				encoding: 'utf8',
			},
		).trim()
	}

	/** main → task/T-1 (one committed file) → task/T-2, the run on T-2. */
	async function stacked() {
		git(root, 'checkout', '-q', '-b', 'task/T-1')
		await write('domains/sales/refund.ts', 'export {}\n')
		git(root, 'add', '-A')
		git(root, 'commit', '-q', '-m', 'T-1')
		git(root, 'checkout', '-q', '-b', 'task/T-2')
		await started('--base', 'task/T-1')
	}

	it('run-start records where HEAD left the base', async () => {
		await stacked()

		const run = await readRunFile()

		expect(run.base).toBe('task/T-1')
		expect(run.base_sha).toBe(head('task/T-1'))
	})

	it('a rung still runs after the base branch is deleted, measured from base_sha', async () => {
		await stacked()
		git(root, 'branch', '-q', '-D', 'task/T-1')
		await event('mason', 'start', '--files', 'domains/billing/**')
		await write('packages/exceptions/src/catalog.ts', 'export {}\n')

		expect(await event('mason', 'rung', '--rung', 'test', ...ok)).toBe(0)
		expect(errorOutput).toMatch(
			/measured from base_sha [0-9a-f]{7} — task\/T-1 no longer resolves/,
		)

		// T-1's committed file is below the fork point; only T-2's stray is.
		expect(
			(await readRunFile()).out_of_scope.map((entry) => entry.file),
		).toEqual([
			'packages/exceptions/src/catalog.ts',
		])
	})

	it('rebase re-points the run at a new base', async () => {
		await stacked()
		git(root, 'branch', '-q', '-D', 'task/T-1')

		expect(await event('mason', 'rebase', '--base', 'main')).toBe(1)
		expect(await event('foreman', 'rebase', '--base', 'no-such-branch')).toBe(1)
		expect(await event('foreman', 'rebase', '--base', 'main')).toBe(0)

		let run = await readRunFile()

		expect(run.base).toBe('main')
		expect(run.base_sha).toBe(head('main'))
		expect(run.events.at(-1)).toEqual(
			expect.objectContaining({
				agent: 'foreman',
				kind: 'rebase',
			}),
		)

		// From main, T-1's committed file now counts as this branch's work.
		await event('mason', 'start', '--files', 'domains/billing/**')
		await event('mason', 'rung', '--rung', 'test', ...ok)
		run = await readRunFile()
		expect(run.out_of_scope.map((entry) => entry.file)).toEqual([
			'domains/sales/refund.ts',
		])
		expect(await cli('status', '--task', 'T-1')).toBe(0)
	})

	it('rebase is refused on a done run', async () => {
		await stacked()
		await edit((run) => {
			run.status = 'done'
		})

		expect(await event('foreman', 'rebase', '--base', 'main')).toBe(1)
		expect(errorOutput).toMatch(/done is final/)
	})
})
