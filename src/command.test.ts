import { execFileSync } from 'node:child_process'
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { writeBoard } from '@/board-files.fixture.js'
import { command } from '@/command.js'

const BOARD = '.board/board.json'
const PAGE = 'blueprint/content/domains/sales/order.mdx'

let root: string
let standardOutput: string
let errorOutput: string

async function write(file: string, contents: string, mode?: number) {
	await mkdir(dirname(join(root, file)), {
		recursive: true,
	})
	await writeFile(join(root, file), contents)

	if (mode !== undefined) {
		await chmod(join(root, file), mode)
	}
}

/** Every file of the project and what it holds. */
async function tree(): Promise<Record<string, string>> {
	const entries = await readdir(root, {
		recursive: true,
		withFileTypes: true,
	})
	const files = entries
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.sort()

	return Object.fromEntries(
		await Promise.all(
			files.map(async (file) => [
				file,
				await readFile(file, 'utf8'),
			]),
		),
	)
}

/** Runs the command as the shell would, and answers its exit code. */
async function proof(...args: string[]): Promise<number> {
	standardOutput = ''
	errorOutput = ''
	process.exitCode = undefined
	await command(args, root)
	const code = process.exitCode ?? 0
	process.exitCode = undefined

	return Number(code)
}

/** A harness project: its docs declare two decisions, its board schedules one. */
async function harnessProject(status = 'todo') {
	await write(
		'.claude/skills/turystack-harness/SKILL.md',
		'---\nname: turystack-harness\n---\n',
	)
	await write(
		'blueprint/content/domains/sales/index.mdx',
		'---\ntitle: Sales\ndescription: x\n---\n\n**Prefixo:** `SALES`\n',
	)
	await write(
		PAGE,
		[
			'---',
			'title: Order',
			'description: x',
			'---',
			'',
			'| AC | Given / When / Then |',
			'|---|---|',
			'| SALES-AC-1 | a delivered order refuses cancellation |',
			'| SALES-AC-2 | a pending order cancels |',
			'',
		].join('\n'),
	)
	await writeBoard(root, '.board', {
		project: 'acme',
		schema: 'turystack.board/3',
		tasks: [
			{
				covers: [
					'SALES-AC-1',
				],
				id: 'T-1',
				status,
				title: 'Cancel an order',
			},
		],
	})
}

/** A branch that left main, with one module of the change not committed yet. */
async function change() {
	const git = (...args: string[]) =>
		execFileSync(
			'git',
			[
				'-c',
				'user.email=proof@example.com',
				'-c',
				'user.name=proof',
				...args,
			],
			{
				cwd: root,
			},
		)

	const exists = await stat(join(root, '.git')).catch(() => undefined)

	if (exists) {
		return
	}

	git('init', '-q', '-b', 'main')
	git('add', '-A')
	git('commit', '-q', '-m', 'first')
	await write('src/order.ts', 'export const order = 1\n')
	await write('src/order.test.ts', "import { order } from './order.js'\n")
}

/**
 * Stands for the package manager over a change: green, or red on the rung the
 * test names.
 */
async function packageManager(failing = '') {
	await write(
		'tools/pm',
		`#!/bin/sh\nname=$2\ncase "$1 $2" in "exec sh") name=test;; "exec biome") name=$3;; esac\necho "$name ran"\n[ "$name" != "${failing}" ]\n`,
		0o755,
	)
	await change()

	return join(root, 'tools/pm')
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'proof-command-'))
	vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
		standardOutput += String(text)

		return true
	})
	vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
		errorOutput += String(text)

		return true
	})
	await write(
		'package.json',
		JSON.stringify({
			name: 'acme',
			scripts: {
				check: 'biome check .',
				test: 'vitest run',
			},
		}),
	)
})

afterEach(async () => {
	vi.restoreAllMocks()
	process.exitCode = undefined
	await rm(root, {
		force: true,
		recursive: true,
	})
})

describe('turystack-proof', () => {
	it('prints the help with no argument and with --help', async () => {
		await expect(proof()).resolves.toBe(0)
		expect(standardOutput).toContain('Usage:')

		await expect(proof('structure', '--help')).resolves.toBe(0)
		expect(standardOutput).toContain('Usage:')
	})

	it('refuses a command it does not know', async () => {
		await expect(proof('strcture')).rejects.toThrow('Unknown command: strcture')
	})

	it("knows no page: the status is the terminal's", async () => {
		await expect(proof('watch')).rejects.toThrow(/Unknown command: watch/)
		await expect(proof('run-html')).rejects.toThrow(/Unknown command: run-html/)
	})

	it('hands a run command and a skill to their own readers', async () => {
		await harnessProject()

		await expect(proof('status', '--task', 'T-9')).resolves.not.toBe(0)
		await expect(proof('skill', 'no-such-skill')).rejects.toThrow('ENOENT')
	})
})

describe('structure', () => {
	const BARREL = 'domains/sales/src/index.ts'

	it('exits 0 when nothing is red, as text and as JSON', async () => {
		await expect(
			proof('structure', '--only', 'seed-data-placement'),
		).resolves.toBe(0)
		expect(standardOutput).toContain('gate:seed-data-placement')

		await expect(
			proof('structure', '--only', 'seed-data-placement', '--json'),
		).resolves.toBe(0)
		expect(JSON.parse(standardOutput)).toMatchObject([
			{
				id: 'seed-data-placement',
			},
		])
	})

	it('refuses to select a gate that does not exist, instead of passing on nothing', async () => {
		await expect(proof('structure', '--only', 'seed-dta')).rejects.toThrow(
			'--only names no gate of this runner: seed-dta',
		)
	})

	it('exits 1 on a violation, naming the rule, the file and the reason', async () => {
		await harnessProject()
		await rm(join(root, BOARD))

		await expect(
			proof('structure', '--only', 'bootstrap-complete'),
		).resolves.toBe(1)
		expect(standardOutput).toContain('✖ gate:bootstrap-complete')
		expect(standardOutput).toContain(`HRN-1  ${BOARD}`)
	})

	it('reads a file nobody committed yet, and not one deleted since', async () => {
		execFileSync(
			'git',
			[
				'init',
				'-q',
			],
			{
				cwd: root,
			},
		)
		await harnessProject()
		await write(BARREL, 'export {}\n')
		execFileSync(
			'git',
			[
				'add',
				BARREL,
				BOARD,
			],
			{
				cwd: root,
			},
		)
		// the pages were never added; the board is in the index and gone from disk
		await rm(join(root, BOARD))

		await expect(
			proof('structure', '--only', 'bootstrap-complete'),
		).resolves.toBe(1)
		expect(standardOutput).toContain('the project has no board')
		expect(standardOutput).not.toContain('the project has no docs')
	})
})

describe('next', () => {
	it('has nothing to select from outside a harness project', async () => {
		await expect(proof('next')).resolves.toBe(0)
		expect(standardOutput).toContain('not a harness project')
	})

	it('fails out loud on a project whose board it cannot read', async () => {
		await harnessProject()
		await write(BOARD, '{ not json')

		await expect(proof('next')).resolves.toBe(1)
		expect(errorOutput).toContain('no readable board')
	})

	it('fails while the docs were never written', async () => {
		await harnessProject()
		await write(PAGE, '---\ntitle: Order\ndescription: x\n---\n')
		await writeBoard(root, '.board', {
			project: 'acme',
			tasks: [],
		})

		await expect(proof('next')).resolves.toBe(1)
		expect(errorOutput).toContain('not written yet')
	})

	it('lists what is open, in the three forms', async () => {
		await harnessProject()

		await expect(proof('next')).resolves.toBe(0)
		expect(standardOutput).toMatch(/SALES-AC-2\s+uncovered/)
		expect(standardOutput).toContain('actionable')

		await proof('next', '--markdown')
		expect(standardOutput).toContain('| uncovered | `SALES-AC-2` |')

		await proof('next', '--json')
		expect(
			(
				JSON.parse(standardOutput) as {
					key: string
				}[]
			).map((row) => row.key),
		).toContain('SALES-AC-2')
	})

	it('says how many rows a limit hid', async () => {
		await harnessProject()

		await proof('next', '--limit', '1')

		expect(standardOutput).toContain('1 more row(s) not shown')
	})

	it('says nothing is open when nothing is', async () => {
		await harnessProject()
		await writeBoard(root, '.board', {
			project: 'acme',
			tasks: [
				{
					covers: [
						'SALES-AC-1',
						'SALES-AC-2',
					],
					id: 'T-1',
					status: 'superseded',
				},
			],
		})
		await write(PAGE, 'nothing declared here\n')
		await writeBoard(root, '.board', {
			project: 'acme',
			tasks: [
				{
					id: 'T-1',
					status: 'superseded',
				},
			],
		})

		await expect(proof('next')).resolves.toBe(0)
		expect(standardOutput).toContain('nothing open')

		await proof('next', '--markdown')
		expect(standardOutput).toContain('**Nothing open.**')
	})
})

describe('run', () => {
	it('refuses to read everything when nothing says what changed, or nothing did', async () => {
		await expect(proof('run')).rejects.toThrow(/nothing says what changed/)

		await change()
		await rm(join(root, 'src'), {
			recursive: true,
		})
		await expect(proof('run', '--dry-run')).rejects.toThrow(
			/nothing changed since main/,
		)
	})

	it('--dry-run says what it would do and does none of it', async () => {
		await harnessProject()
		await change()

		await expect(
			proof('run', '--dry-run', '--task', 'T-1', '--declared', 'no-such-gate'),
		).resolves.toBe(0)

		expect(standardOutput).toContain('since main (')
		expect(standardOutput).toContain('src/order.ts')
		expect(standardOutput).toContain('1 declared and not implemented')
		expect(standardOutput).toContain('would record T-1')
		expect(standardOutput).toContain('nothing ran')
		await expect(
			readFile(join(root, 'gate-report.json'), 'utf8'),
		).rejects.toThrow('ENOENT')
	})

	it('exits 0, writes the report and records the task as proved', async () => {
		await harnessProject()

		await expect(
			proof(
				'run',
				'--pm',
				await packageManager(),
				'--only',
				'seed-data-placement',
				'--task',
				'T-1',
				'--covers',
				'SALES-AC-1',
			),
		).resolves.toBe(0)

		const report = JSON.parse(
			await readFile(join(root, '.board/reports/T-1/gate-report.json'), 'utf8'),
		) as Record<string, unknown>
		expect(report).toMatchObject({
			raw: {
				test: 'test ran',
			},
			scope: {
				base: {
					from: expect.stringContaining('main ('),
				},
				changed: expect.arrayContaining([
					'src/order.ts',
				]),
			},
			task: {
				covers: [
					'SALES-AC-1',
				],
				id: 'T-1',
				specHash: {
					'SALES-AC-1': expect.any(String),
				},
			},
		})
		expect(standardOutput).toContain('recorded T-1 → pass')
		await expect(
			readFile(join(root, '.board/ledger.json'), 'utf8'),
		).resolves.toContain('proved')
	})

	it('runs the ladder once for tasks delivered together, a report for each', async () => {
		await harnessProject()

		await writeBoard(root, '.board', {
			project: 'acme',
			schema: 'turystack.board/3',
			tasks: [
				{
					covers: [
						'SALES-AC-1',
					],
					id: 'T-1',
					status: 'doing',
					title: 'Cancel an order',
				},
				{
					covers: [],
					id: 'T-2',
					status: 'doing',
					title: 'Cancel an order',
				},
			],
		})

		await expect(
			proof(
				'run',
				'--pm',
				await packageManager(),
				'--only',
				'seed-data-placement',
				'--task',
				'T-1,T-2',
			),
		).resolves.toBe(0)

		for (const [id, covers] of [
			[
				'T-1',
				[
					'SALES-AC-1',
				],
			],
			[
				'T-2',
				undefined,
			],
		] as const) {
			const { task } = JSON.parse(
				await readFile(
					join(root, `.board/reports/${id}/gate-report.json`),
					'utf8',
				),
			) as {
				task: Record<string, unknown>
			}

			// What a task claims is read from the board, never typed.
			expect([
				task.id,
				task.covers,
			]).toEqual([
				id,
				covers,
			])
		}

		expect(standardOutput.match(/Unit Tests/g)).toHaveLength(1)
		expect(standardOutput).toContain('recorded T-2 → pass')
	})

	it('exits 1 on a red rung, and records which one', async () => {
		await harnessProject()

		await expect(
			proof(
				'run',
				'--pm',
				await packageManager('test'),
				'--only',
				'seed-data-placement',
				'--task',
				'T-1',
			),
		).resolves.toBe(1)

		expect(standardOutput).toContain('recorded T-1 → fail')
		await expect(
			readFile(join(root, '.board/ledger.json'), 'utf8'),
		).resolves.toContain('"failedOn": "test"')
	})

	it('says so when there is no board to record on', async () => {
		await proof(
			'run',
			'--pm',
			await packageManager(),
			'--only',
			'seed-data-placement',
			'--task',
			'T-1',
		)

		expect(errorOutput).toContain('no board to record against')
	})

	it('warns about a claimed id the docs do not declare', async () => {
		await harnessProject()

		await proof(
			'run',
			'--pm',
			await packageManager(),
			'--only',
			'seed-data-placement',
			'--covers',
			'SALES-AC-9',
		)

		expect(errorOutput).toContain('no digest for SALES-AC-9')
	})

	it('keeps the evidence already in the report, unless told not to', async () => {
		const run = async (...rest: string[]) =>
			proof(
				'run',
				'--pm',
				await packageManager(),
				'--only',
				'seed-data-placement',
				...rest,
			)
		await run()
		const file = join(root, 'gate-report.json')
		await writeFile(
			file,
			JSON.stringify({
				...(JSON.parse(await readFile(file, 'utf8')) as object),
				frontend: {
					screens: [
						{
							captures: [],
							required: [
								'empty',
							],
						},
					],
				},
			}),
		)

		// a screen without its capture is a red report, whatever the rungs say
		await expect(run()).resolves.toBe(1)
		expect(standardOutput).toContain('kept from the report already there')

		await expect(run('--no-merge')).resolves.toBe(0)
	})
})

describe('run --part', () => {
	it('runs the rungs of the part alone and writes its own report', async () => {
		await harnessProject()
		await writeBoard(root, '.board', {
			project: 'acme',
			schema: 'turystack.board/3',
			tasks: [
				{
					approvedAt: '2026-10-01',
					approvedBy: 'Ana',
					cases: [
						{
							id: 'TC-1',
						},
					],
					id: 'T-1',
					mode: 'talk',
					status: 'open',
					subtasks: [
						{
							part: 'backend',
							status: 'open',
						},
					],
				},
			],
		})
		await write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n')
		await write(
			'apps/api/package.json',
			JSON.stringify({
				name: '@acme/api',
				scripts: {
					test: 'vitest run',
					'test:e2e': 'vitest run --config vitest.e2e.config.ts',
					typecheck: 'tsc --noEmit',
				},
			}),
		)
		await write('docker-compose.yml', 'services: {}\n')

		const pm = await packageManager()

		await write('apps/api/e2e/order.e2e.test.ts', '')
		await write('apps/api/src/order.test.ts', '')

		const code = await proof(
			'run',
			'--task',
			'T-1',
			'--part',
			'backend',
			'--pm',
			pm,
		)
		const report = JSON.parse(
			await readFile(join(root, '.board/reports/T-1/backend.json'), 'utf8'),
		)

		expect(code).toBe(0)
		expect(
			report.ladder.map(({ command: ran }: { command: string }) => ran),
		).toEqual([
			`${pm} · run typecheck <1 package(s)>`,
			'turystack-proof structure',
			`${pm} · apps/api: vitest run <1 test file(s)>`,
		])
		// neither the board nor the root is this part's
		expect(report.scope.changed).toEqual([
			'apps/api/e2e/order.e2e.test.ts',
			'apps/api/src/order.test.ts',
		])

		const before = await tree()

		expect(
			await proof(
				'run',
				'--task',
				'T-1',
				'--part',
				'backend',
				'--dry-run',
				'--pm',
				'npm',
			),
		).toBe(0)
		expect(standardOutput).toContain('run typecheck <1 package(s)>')
		expect(standardOutput).toContain('gate:config-at-root')
		expect(standardOutput).toContain('nothing ran')
		// no script ran (it would leave ran.txt) and no file was written
		expect(await tree()).toEqual(before)

		expect(
			await proof(
				'run',
				'--task',
				'T-1,T-9,T-1',
				'--part',
				'backend',
				'--pm',
				pm,
			),
		).toBe(1)
		expect(errorOutput).toContain('T-9 is not a task of the board')
		expect(standardOutput.match(/T-1 · backend/g)).toHaveLength(1)

		expect(await proof('run', '--task', 'T-9', '--part', 'backend')).toBe(1)
		await expect(
			proof(
				'run',
				'--task',
				'T-1',
				'--part',
				'backend',
				'--only',
				'route-order',
			),
		).rejects.toThrow(/--part runs every gate of the part/)
	})
})

describe('report', () => {
	it('carries the skills it was produced under and the gates nobody implements', async () => {
		await harnessProject()

		await proof(
			'report',
			'--only',
			'bootstrap-complete',
			'--declared',
			'no-such-gate',
			'--out',
			root,
		)

		const report = JSON.parse(
			await readFile(join(root, 'gate-report.json'), 'utf8'),
		) as {
			provenance: unknown
			structure: unknown[]
		}
		expect(report.provenance).toMatchObject({
			skills: [
				{
					name: 'turystack-harness',
					version: 'installed',
				},
			],
		})
		expect(report.structure).toContainEqual(
			expect.objectContaining({
				id: 'no-such-gate',
				state: 'pending',
			}),
		)
	})

	it('is not green when every check was skipped', async () => {
		await expect(proof('report', '--only', 'bootstrap-complete')).resolves.toBe(
			1,
		)
		expect(standardOutput).toContain('nothing ran')
	})
})

describe('board-cover', () => {
	const TASK = '.board/tasks/T-1.json'
	const gate = () => proof('structure', '--only', 'board-covers-spec', '--json')
	const declare = async (...ids: string[]) =>
		write(
			PAGE,
			[
				'| AC | Given / When / Then |',
				'|---|---|',
				...ids.map((id) => `| ${id} | something decided |`),
			].join('\n'),
		)

	it('puts every id nobody covers on one task, and a later id is still missing', async () => {
		await harnessProject()
		await declare('SALES-AC-1', 'SALES-AC-2', 'SALES-AC-3', 'SALES-AC-5')
		expect(await gate()).toBe(1)

		expect(await proof('board-cover', '--task', 'T-1', '--write')).toBe(0)
		const task = JSON.parse(await readFile(join(root, TASK), 'utf8'))

		expect(task.covers).toEqual([
			'SALES-AC-1..SALES-AC-3',
			'SALES-AC-5',
		])
		expect(task.title).toBe('Cancel an order')
		expect(await gate()).toBe(0)

		await declare(
			'SALES-AC-1',
			'SALES-AC-2',
			'SALES-AC-3',
			'SALES-AC-5',
			'SALES-AC-6',
		)
		expect(await gate()).toBe(1)
		expect(standardOutput).toContain('SALES-AC-6 is declared')
		expect(standardOutput).not.toContain('SALES-AC-2 is declared')
	})

	it('only shows the list without --write', async () => {
		await harnessProject()
		const before = await readFile(join(root, TASK), 'utf8')

		expect(await proof('board-cover', '--task', 'T-1')).toBe(0)
		expect(JSON.parse(standardOutput)).toEqual([
			'SALES-AC-1..SALES-AC-2',
		])
		expect(await readFile(join(root, TASK), 'utf8')).toBe(before)
	})

	it.each([
		[
			'T-9',
			'todo',
			'names no task',
		],
		[
			'T-1',
			'done',
			'final',
		],
	])('refuses %s when it is %s', async (id, status, why) => {
		await harnessProject(status)

		expect(await proof('board-cover', '--task', id, '--write')).toBe(1)
		expect(errorOutput).toContain(why)
	})
})
