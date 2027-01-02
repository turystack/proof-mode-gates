import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { writeBoard } from '@/board-files.fixture.js'
import type { Part, Task } from '@/board-model.js'
import { writePackageManager } from '@/package-manager.fixture.js'
import {
	PART_REPORT_SCHEMA,
	partReportProblems,
	runPart,
} from '@/part-report.js'
import { PART_RULES, startItem } from '@/parts.js'
import { runCommand } from '@/run-commands.js'
import { withRunLock } from '@/run-model.js'
import type { CheckContext } from '@/types.js'

import { deliveryParts } from '@/checks/delivery-parts.js'

let root: string
let standardOutput: string
let errorOutput: string
let clock: Date

const TASK_FILE = '.board/tasks/T-1.json'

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
	cli('run-event', '--task', 'T-1', '--agent', agent, '--kind', kind, ...rest)

const start = (agent: string, part?: Part, ...rest: string[]) =>
	event(
		agent,
		'start',
		'--doing',
		`the work of ${part ?? 'the whole'}`,
		...(part
			? [
					'--part',
					part,
				]
			: []),
		...rest,
	)

const reportPath = (id: string, name: string) =>
	`.board/reports/${id}/${name}.json`

const writtenReport = async (id: string, name: string): Promise<unknown> =>
	readFile(join(root, reportPath(id, name)), 'utf8').then(
		JSON.parse,
		() => undefined,
	)

/** A task whose contract is the only item of its part. */
const ALONE: Task = {
	id: 'T-1',
	subtasks: [
		{
			part: 'contract',
		},
	],
}

async function write(file: string, contents: string) {
	await mkdir(join(root, file, '..'), {
		recursive: true,
	})
	await writeFile(join(root, file), contents)
}

const task = async () =>
	JSON.parse(await readFile(join(root, TASK_FILE), 'utf8')) as Task

const statuses = async () =>
	(await task()).subtasks?.map(({ part, status }) => `${part} ${status}`)

const later = (minutes: number) => {
	clock = new Date(clock.getTime() + minutes * 60_000)
}

/** The report the runner would have written, green, now. */
async function green(part: Part) {
	later(5)
	await write(
		reportPath('T-1', part),
		JSON.stringify({
			at: clock.toISOString(),
			ladder: PART_RULES[part].rungs.map((id) => ({
				id,
				state: 'pass',
			})),
			part,
			schema: PART_REPORT_SCHEMA,
			task: 'T-1',
		}),
	)
	later(1)
}

async function through(agent: string, part: Part) {
	expect(await start(agent, part)).toBe(0)
	await green(part)
	expect(await event(agent, 'finish')).toBe(0)
}

async function review() {
	await write('review.json', '{}')
	expect(await start('certifier')).toBe(0)
	await event(
		'certifier',
		'evidence',
		'--evidence-kind',
		'report',
		'--ref',
		'review.json',
	)
	await event(
		'certifier',
		'rung',
		'--rung',
		'structure',
		'--',
		process.execPath,
		'-e',
		'0',
	)
	expect(await event('certifier', 'finish')).toBe(0)
}

const DELIVERY = {
	approvedAt: '2026-10-20',
	approvedBy: 'Ana',
	cases: [
		{
			id: 'TC-1',
			level: 'unit',
			state: 'planned',
			text: 'um pedido pago é cancelado',
		},
	],
	history: [
		{
			at: '2026-10-20',
			by: 'harness',
			status: 'open',
		},
	],
	id: 'T-1',
	impact: {
		data: [],
		effects: [],
		operations: [
			'cancelar um pedido',
		],
		scheduled: [],
		screens: [
			'detalhe do pedido',
		],
	},
	milestone: 'Pedidos',
	mode: 'talk',
	size: 'small',
	status: 'open',
	subtasks: [
		'contract',
		'frontend-draft',
		'backend',
		'frontend',
		'e2e',
	].map((part) => ({
		part,
		status: 'open',
	})),
	title: 'Cancelar um pedido pago',
}

const board = (change: Record<string, unknown> = {}) =>
	writeBoard(root, '.board', {
		project: 'acme',
		schema: 'turystack.board/3',
		tasks: [
			{
				...DELIVERY,
				...change,
			},
		],
	})

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'proof-delivery-'))
	clock = new Date('2026-10-20T10:00:00.000Z')
	await board()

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
			'-c',
			'user.name=test',
			'-c',
			'user.email=test@example.com',
			'commit',
			'-q',
			'-m',
			'base',
		],
	]) {
		execFileSync('git', args, {
			cwd: root,
		})
	}

	expect(await cli('run-start', '--task', 'T-1', '--branch', 'cancel')).toBe(0)
})

afterEach(async () => {
	await rm(root, {
		force: true,
		recursive: true,
	})
})

describe('a delivery, from the first part to the review', () => {
	it('opens each part on the ones before, moves the board and closes reviewed', async () => {
		await board({
			designValidatedAt: '2026-10-20',
			designValidatedBy: 'Ana',
			mode: 'together',
		})
		expect(await start('framer', 'backend')).toBe(1)
		expect(errorOutput).toMatch(/starts after contract/)

		expect(await start('framer', 'contract')).toBe(0)
		expect(await start('finisher', 'frontend-draft')).toBe(0)
		expect((await task()).status).toBe('doing')
		expect((await task()).history?.at(-1)).toEqual({
			at: '2026-10-20',
			by: 'harness',
			status: 'doing',
		})
		expect(await event('framer', 'finish')).toBe(1)
		expect(errorOutput).toMatch(/no report of this part/)

		await green('contract')
		expect(await event('framer', 'finish')).toBe(0)
		expect(await start('framer', 'backend')).toBe(0)
		later(12)

		await cli('status')
		expect(standardOutput).toBe(`━━━ 🏗  acme ${'━'.repeat(54)}
  Deliveries  ░░░░░░░░░░░░░░░░░░░░  0 of 1
  🔵 2 working   🟡 0 wait for you   🔴 0 failed   ✅ 0 done

🔵 T-1  Cancelar um pedido pago                   ██░░░░░░░░  1/5 · together · Pedidos
   ✅ contract                   🔨 Framer        done · took 5m
   🔵 frontend without contract  🎨 Finisher      the work of frontend-draft · for 17m
   API  0/1
      🔵 backend                 🔨 Framer        the work of backend · for 11m
   Screens  0/1
      ⚪ frontend                🎨 Finisher      after frontend-draft
   🔒 E2E and proofs             🧪 Commissioner  2 pieces left
`)

		await green('frontend-draft')
		expect(await event('finisher', 'finish')).toBe(0)
		await through('finisher', 'frontend')
		await green('backend')
		expect(await event('framer', 'finish')).toBe(0)

		expect(await start('certifier')).toBe(1)
		expect(errorOutput).toMatch(/reviews the whole delivery, once, and e2e/)
		await through('commissioner', 'e2e')
		expect(await event('foreman', 'close', '--pr', 'pull/1')).toBe(1)
		expect(errorOutput).toMatch(/Certifier has not reviewed/)

		await review()
		expect(await event('foreman', 'close', '--pr', 'pull/1')).toBe(0)

		const files = [
			'.board/board.json',
			TASK_FILE,
			...((await task()).subtasks ?? []).map(({ part }) =>
				reportPath('T-1', part as Part),
			),
		]
		const context: CheckContext = {
			changed: [],
			files,
			read: (file) => readFile(join(root, file), 'utf8'),
			workingDirectory: root,
		}

		expect((await deliveryParts.run(context)).violations).toEqual([])
	})

	it('a contract that changes reopens what was built on it', async () => {
		await through('framer', 'contract')
		await through('finisher', 'frontend-draft')
		await start('framer', 'backend')
		await start('finisher', 'frontend')
		await event(
			'framer',
			'fail',
			'--reason',
			'the reason is missing in the contract',
			'--route-to',
			'framer',
		)
		later(1)
		expect(await start('framer', 'contract')).toBe(0)

		expect(await statuses()).toEqual([
			'contract doing',
			'frontend-draft done',
			'backend open',
			'frontend open',
			'e2e open',
		])
		// The green of the first time does not close the second.
		expect(await event('framer', 'finish')).toBe(1)
		expect(errorOutput).toMatch(/older than the last time the part started/)

		await cli('status', '--task', 'T-1')
		expect(standardOutput).toMatch(/⚪ frontend .* after contract\n/)
	})

	it('a helper joins a part its lead started, and holds it while it works', async () => {
		await through('framer', 'contract')
		expect(await start('mason', 'backend')).toBe(1)
		expect(errorOutput).toMatch(/Framer leads it and starts it first/)
		expect(await start('framer', 'backend', '--files', 'domains/**')).toBe(0)
		expect(await start('mason', 'backend', '--files', 'packages/**')).toBe(0)
		await cli('status')
		expect(standardOutput).toMatch(/🔵 backend +🔨 Framer, 🧱 Mason/)
		await green('backend')
		expect(await event('framer', 'finish')).toBe(1)
		expect(errorOutput).toMatch(/Mason is still on this part/)
	})

	it('names the part, one the delivery has, and only on a delivery', async () => {
		expect(await start('framer')).toBe(1)
		expect(errorOutput).toMatch(/--part is one of contract, frontend-draft/)
		expect(await start('certifier', 'backend')).toBe(1)
		expect(errorOutput).toMatch(/--part is not for it/)

		await board({
			mode: undefined,
			subtasks: undefined,
		})
		expect(await start('mason', 'backend')).toBe(1)
		expect(errorOutput).toMatch(/is not a delivery/)
	})

	it('together: the backend waits for the person, and the panel says for what', async () => {
		await board({
			approvedAt: null,
			approvedBy: null,
			mode: 'together',
		})
		await through('framer', 'contract')
		await through('finisher', 'frontend-draft')
		expect(await start('framer', 'backend')).toBe(1)
		expect(errorOutput).toMatch(/the approval of the list comes first/)
		await cli('status')
		expect(standardOutput).toMatch(
			/🟡 backend .*waits for you: the approval of the list/,
		)
		expect(standardOutput).toMatch(/🟡 2 wait for you/)
		expect(standardOutput).toMatch(
			/🙋 Waiting for you\n {3}🟡 T-1 the approval of the list\n/,
		)

		await board({
			designValidatedAt: '2026-10-20',
			designValidatedBy: 'Ana',
			mode: 'together',
			status: 'doing',
			subtasks: (await task()).subtasks,
		})
		expect(await start('framer', 'backend')).toBe(0)
	})
})

const REFUSED = {
	contract: 'refused: Framer cannot start: ',
}

describe('a delivery in the hands of who is in a hurry', () => {
	it('a mark of the person starts a closed part again, and the review with it', async () => {
		for (const [agent, part] of [
			[
				'framer',
				'contract',
			],
			[
				'finisher',
				'frontend-draft',
			],
			[
				'framer',
				'backend',
			],
			[
				'finisher',
				'frontend',
			],
			[
				'commissioner',
				'e2e',
			],
		] as const) {
			await through(agent, part)
		}

		await review()
		expect(await start('finisher', 'frontend')).toBe(0)
		expect(await statuses()).toEqual([
			'contract done',
			'frontend-draft done',
			'backend done',
			'frontend doing',
			'e2e open',
		])
		expect(await start('certifier')).toBe(1)
		await cli('status')
		expect(standardOutput).toMatch(/Certifier .*after every part/)
		expect(await event('finisher', 'finish')).toBe(1)
		expect(errorOutput).toMatch(/older than the last time/)
	})

	it('together: the conversation goes back to the contract until it is validated', async () => {
		await board({
			mode: 'together',
		})
		await through('framer', 'contract')
		await through('framer', 'contract')
		await board({
			designValidatedAt: '2026-10-20',
			designValidatedBy: 'Ana',
			mode: 'together',
			status: 'doing',
			subtasks: (await task()).subtasks,
		})

		expect(await start('framer', 'contract')).toBe(1)
		expect(errorOutput).toMatch(
			/froze when a person validated it .*contractChangeApprovedBy/,
		)
	})

	it('together: a screen with no contract is the conversation, and its E2E waits', async () => {
		await board({
			approvedAt: null,
			approvedBy: null,
			impact: {
				...DELIVERY.impact,
				operations: [],
			},
			mode: 'together',
			subtasks: [
				'frontend',
				'e2e',
			].map((part) => ({
				part,
				status: 'open',
			})),
		})
		await through('finisher', 'frontend')
		expect(await start('commissioner', 'e2e')).toBe(1)
		expect(errorOutput).toMatch(/the approval of the list comes first/)
		expect(errorOutput).toMatch(/the validation of the screen/)
	})

	it('nothing starts on a task that ended, waits for another or has no case', async () => {
		const refused = async (change: Record<string, unknown>) => {
			await board(change)
			expect(await start('framer', 'contract')).toBe(1)

			return errorOutput.trim().replace(REFUSED.contract, '')
		}

		expect(
			await refused({
				status: 'done',
			}),
		).toBe(
			'T-1 is done, which is final — a change to delivered work is a new task',
		)
		expect(
			await refused({
				status: 'superseded',
			}),
		).toMatch(/T-1 is superseded, which is final/)
		// Another task never holds the contract: it holds what is built on it.
		expect(
			await refused({
				cases: [],
				dependsOn: [
					'T-7',
				],
			}),
		).toBe('the test cases, and it has none comes first')
		expect(
			await refused({
				cases: [],
			}),
		).toBe('the test cases, and it has none comes first')
	})

	it('a dependency holds the backend whole, the frontend until its contract, and no contract', async () => {
		const other = (status: string, contract?: string) => ({
			...DELIVERY,
			cases: [],
			id: 'T-7',
			status,
			subtasks: DELIVERY.subtasks.map((subtask) =>
				subtask.part === 'contract' && contract
					? {
							...subtask,
							status: contract,
						}
					: subtask,
			),
		})
		const depending = async (seven: Record<string, unknown>) =>
			writeBoard(root, '.board', {
				project: 'acme',
				schema: 'turystack.board/3',
				tasks: [
					{
						...((await task()) as unknown as Record<string, unknown>),
						dependsOn: [
							'T-7',
						],
					},
					seven,
				],
			})

		await depending(other('open'))
		await through('framer', 'contract')
		await through('finisher', 'frontend-draft')

		await cli('status', '--task', 'T-1')
		expect(standardOutput).toMatch(/⚪ backend .* after T-7 code\n/)
		expect(standardOutput).toMatch(/⚪ frontend .* after T-7 contract\n/)
		expect(standardOutput).toMatch(/🔒 E2E and proofs .* 2 pieces left\n/)
		expect(standardOutput).not.toContain('ready to start')

		expect(await start('framer', 'backend')).toBe(1)
		expect(errorOutput).toMatch(
			/T-1 depends on T-7, whose code is not done yet/,
		)
		expect(await start('finisher', 'frontend')).toBe(1)
		expect(errorOutput).toMatch(
			/T-1 depends on T-7, whose contract is not done yet/,
		)

		await depending(other('doing', 'done'))
		expect(await start('framer', 'backend')).toBe(1)
		await cli('status', '--task', 'T-1')
		expect(standardOutput).toMatch(/⚪ frontend .* ready to start\n/)
		await through('finisher', 'frontend')
		expect(await start('commissioner', 'e2e')).toBe(1)

		await depending({
			...other('doing'),
			subtasks: DELIVERY.subtasks.filter(
				({ part }) => part === 'frontend' || part === 'e2e',
			),
		})
		expect(await start('finisher', 'frontend')).toBe(1)
		expect(errorOutput).toMatch(
			/T-1 depends on T-7, whose code is not done yet/,
		)

		// Only its proof is left: its code holds nobody, and the proof still waits.
		await depending({
			...other('doing'),
			subtasks: DELIVERY.subtasks.map(({ part }) => ({
				part,
				status: part === 'e2e' ? 'open' : 'done',
			})),
		})
		await cli('status', '--task', 'T-1')
		expect(standardOutput).toMatch(/⚪ backend .* ready to start\n/)
		expect(await start('commissioner', 'e2e')).toBe(1)
		expect(errorOutput).toMatch(/T-1 depends on T-7, not done yet/)

		await depending(other('superseded', 'done'))
		expect(await start('finisher', 'frontend')).toBe(1)

		await depending(other('done', 'done'))
		await cli('status', '--task', 'T-1')
		expect(standardOutput).toMatch(/⚪ backend .* ready to start\n/)
		expect(await start('framer', 'backend')).toBe(0)
	})

	it('a start is for one part: the contract is handed out alone', async () => {
		expect(await start('framer', 'contract', '--part', 'backend')).toBe(1)
		expect(errorOutput).toMatch(/names contract and backend .*HRN-59/)
		expect(await start('framer', 'contract', 'backend')).toBe(1)
		expect(errorOutput).toMatch(/one part/)
		expect((await statuses())?.[0]).toBe('contract open')
		expect(await start('framer', 'contract')).toBe(0)
	})

	it('together: a case the person did not answer holds the backend', async () => {
		await write(
			'.review/cases/orders.json',
			JSON.stringify({
				cases: [
					{
						id: 'cancel',
						kind: 'decision',
						status: 'pending',
					},
				],
			}),
		)
		await board({
			cases: [
				{
					from: '.review/cases/orders.json#cancel',
					id: 'TC-1',
					level: 'unit',
					state: 'planned',
				},
			],
			designValidatedAt: '2026-10-20',
			designValidatedBy: 'Ana',
			mode: 'together',
		})
		await through('framer', 'contract')
		expect(await start('framer', 'backend')).toBe(1)
		expect(errorOutput).toMatch(/the answer to TC-1, on the bar comes first/)
	})

	it('a run whose task lost its file or its parts moves no part and does not close', async () => {
		await start('framer', 'contract')
		await write(TASK_FILE, '<<<<<<< HEAD')
		expect(await start('commissioner')).toBe(1)
		expect(errorOutput).toMatch(/no readable .board\/tasks\/T-1.json/)
		expect(await event('foreman', 'close', '--pr', 'pull/1')).toBe(1)
		await cli('status')
		expect(standardOutput).toMatch(/🔨 Framer .* the work of contract/)

		await board({
			mode: undefined,
			subtasks: undefined,
		})
		expect(await start('commissioner')).toBe(1)
		expect(errorOutput).toMatch(/lost its parts after its run started/)
	})

	it('a start that waited for another move reads the parts as that move left them', async () => {
		await through('framer', 'contract')
		await through('finisher', 'frontend-draft')

		let waiting: ReturnType<typeof start> | undefined

		await withRunLock(
			join(root, '.board/runs/T-1'),
			async () => {
				waiting = start('finisher', 'frontend')
				await new Promise((resolve) => setTimeout(resolve, 150))

				const written = await task()

				startItem(written, 'contract', clock.toISOString())
				await write(TASK_FILE, JSON.stringify(written))
			},
			() => {},
		)

		expect(await waiting).toBe(1)
		expect((await statuses())?.[3]).toBe('frontend open')
	})

	it('asks nobody to accept the review, nor files no slice was given for', async () => {
		await write('apps/console/src/app.tsx', 'export {}')
		await write('.board/reports/T-1/review.json', '{}')
		await start('framer', 'contract')
		await event(
			'framer',
			'rung',
			'--rung',
			'typecheck',
			'--',
			process.execPath,
			'-e',
			'0',
		)
		expect(errorOutput).not.toMatch(/out of scope: /)
	})

	it('at night, the task starts on the day of who reads it, not the next one in UTC', async () => {
		vi.stubEnv('TZ', 'America/Sao_Paulo')
		clock = new Date('2026-10-22T02:30:00.000Z')
		await start('framer', 'contract')
		vi.unstubAllEnvs()

		expect((await task()).history?.at(-1)?.at).toBe('2026-10-21')
	})

	it('a move on a task with no run leaves no broken run behind', async () => {
		expect(
			await cli(
				'run-event',
				'--task',
				'T-9',
				'--agent',
				'framer',
				'--kind',
				'block',
				'--reason',
				'x',
			),
		).toBe(1)
		expect(await cli('status')).toBe(0)
	})
})

describe('run --part', () => {
	const CONTRACT = 'apps/api/src/controllers/order/order.controller.contract.ts'
	const SCREEN = 'apps/console/src/features/order/order.tsx'
	const BASE = {
		from: 'main',
		sha: '1234567',
	}
	/** The API and the console, a file changed on each side. */
	const context = (): CheckContext => ({
		changed: [
			CONTRACT,
			SCREEN,
		],
		files: [
			'pnpm-workspace.yaml',
			'apps/api/package.json',
			'apps/console/package.json',
			CONTRACT,
			SCREEN,
			SCREEN.replace('.tsx', '.test.tsx'),
		],
		read: async (file) =>
			file === 'pnpm-workspace.yaml'
				? 'packages:\n  - apps/*\n'
				: file === SCREEN
					? 'export const Order = () => null\n'
					: readFile(join(root, file), 'utf8').catch(() => ''),
		workingDirectory: root,
	})
	const packageManager = () => join(root, 'tools/pm')
	const run = async (part: string, checks: CheckContext['files'] = []) =>
		runPart(
			context(),
			[
				{
					id: 'T-1',
					task: await task(),
				},
			],
			part,
			{
				base: BASE,
				checkIds: [],
				checks: async () =>
					checks.map((file) => ({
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
				packageManager: packageManager(),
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
	/** The scripts of the API, and the console's when they differ. */
	const scripts = async (
		api: Record<string, string>,
		console: Record<string, string> = api,
	) => {
		await writePackageManager(packageManager())

		for (const [name, own] of Object.entries({
			api,
			console,
		})) {
			await write(
				`apps/${name}/package.json`,
				JSON.stringify({
					name: `@acme/${name}`,
					scripts: own,
				}),
			)
		}
	}

	it('leaves the lint to the run that closes the delivery', () => {
		const rungs = Object.values(PART_RULES).flatMap((rule) => rule.rungs)

		expect(rungs).not.toContain('lint')
		expect(rungs).toContain('typecheck')
	})

	it('is green on its own rungs, whatever is red on the other side', async () => {
		await scripts(
			{
				typecheck: 'exit 0',
			},
			{
				typecheck: 'exit 1',
			},
		)

		expect(
			await run('contract', [
				'apps/console/src/app.tsx',
			]),
		).toBe(0)
		expect(await writtenReport('T-1', 'contract')).toMatchObject({
			ladder: [
				{
					id: 'typecheck',
					state: 'pass',
				},
				{
					id: 'structure',
					state: 'pass',
				},
			],
			part: 'contract',
			scope: {
				base: BASE,
				changed: [
					CONTRACT,
				],
			},
			task: 'T-1',
		})
	})

	it('counts a rung with nothing to prove, and never one that did not run', () => {
		const problems = (state: string) =>
			partReportProblems(
				{
					at: clock.toISOString(),
					ladder: PART_RULES.contract.rungs.map((id) => ({
						id,
						state,
					})),
					part: 'contract',
					schema: PART_REPORT_SCHEMA,
					task: 'T-1',
				},
				ALONE,
				{
					part: 'contract',
				},
			)

		expect(problems('n/a')).toEqual([])
		expect(problems('skipped')).toHaveLength(1)
	})

	it('is dated by when the gates began, and a date that is none is an old report', async () => {
		await scripts({
			typecheck: 'exit 0',
		})
		await run('contract')
		expect(await writtenReport('T-1', 'contract')).toMatchObject({
			at: clock.toISOString(),
		})
		expect(
			partReportProblems(
				{
					...((await writtenReport('T-1', 'contract')) as object),
					at: 'yesterday',
				},
				ALONE,
				{
					part: 'contract',
					startedAt: '2026-10-20T10:00:00.000Z',
				},
			),
		).toEqual([
			expect.stringMatching(/older than the last time/),
		])
	})

	it('is red on a finding in its own files, and prints it', async () => {
		await scripts({
			typecheck: 'exit 0',
		})

		expect(
			await run('contract', [
				'apps/api/src/controllers/order/order.controller.contract.ts',
			]),
		).toBe(1)
		expect(standardOutput).toContain('gate:some-gate X-1')
		expect(standardOutput).toContain('structure fail')
	})

	it('is red when a rung is not configured, and refuses a part that is not open', async () => {
		await scripts({})

		expect(await run('contract')).toBe(1)
		expect(standardOutput).toContain('typecheck skipped')
		expect(await run('backend')).toBe(1)
		expect(errorOutput).toMatch(/starts after contract/)
		expect(await run('docs')).toBe(1)
		expect(errorOutput).toMatch(/has no part docs/)
	})

	describe('of several tasks', () => {
		let checked: number

		const runMany = async (
			ids: string[],
			redFor: (string | undefined)[],
			options: {
				dryRun?: boolean
				part?: string
			} = {},
		) => {
			const template = await task()

			checked = 0

			return runPart(
				context(),
				ids.map((id) => ({
					id,
					task:
						id === 'T-9'
							? undefined
							: {
									...template,
									id,
								},
				})),
				options.part ?? 'contract',
				{
					base: BASE,
					checkIds: [
						'contract-frozen',
					],
					checks: async () => {
						checked += 1

						return [
							{
								id: 'contract-frozen',
								state: redFor.length > 0 ? 'fail' : 'pass',
								summary: 'read',
								violations: redFor.map((about) => ({
									file: CONTRACT,
									message: `about ${about}`,
									rule: 'HRN-39',
									task: about,
								})),
							},
						]
					},
					dryRun: options.dryRun ?? false,
					now: clock,
					packageManager: packageManager(),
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
		const states = async (id: string, part: Part = 'contract') =>
			(
				(await writtenReport(id, part)) as {
					ladder: {
						state: string
					}[]
				}
			).ladder.map(({ state }) => state)

		beforeEach(async () => {
			standardOutput = ''
			errorOutput = ''
			const ran = `printf x >> ${join(root, 'ran.txt')}; true`

			await scripts({
				test: `${ran} vitest run`,
				typecheck: ran,
			})
		})

		it('runs the rungs once and writes a report for each, naming the others', async () => {
			expect(
				await runMany(
					[
						'T-1',
						'T-2',
						'T-3',
					],
					[],
				),
			).toBe(0)
			expect(await readFile(join(root, 'ran.txt'), 'utf8')).toBe('x')
			expect(checked).toBe(1)
			expect(await writtenReport('T-2', 'contract')).toMatchObject({
				sharedWith: [
					'T-1',
					'T-3',
				],
				task: 'T-2',
			})
			expect(await states('T-3')).toEqual([
				'pass',
				'pass',
			])
		})

		it('gives a red about one task to that task alone, and exits 1', async () => {
			expect(
				await runMany(
					[
						'T-1',
						'T-2',
					],
					[
						'T-1',
					],
				),
			).toBe(1)
			expect(await states('T-1')).toEqual([
				'pass',
				'fail',
			])
			expect(await states('T-2')).toEqual([
				'pass',
				'pass',
			])
			expect(standardOutput).toContain('✖ T-1 · contract')
			expect(standardOutput).toContain('✓ T-2 · contract')
		})

		it('keeps a red about the code, or about a task outside the run, on every one', async () => {
			for (const about of [
				undefined,
				'T-8',
			]) {
				expect(
					await runMany(
						[
							'T-1',
							'T-2',
						],
						[
							about,
						],
					),
				).toBe(1)
				expect(await states('T-1')).toEqual([
					'pass',
					'fail',
				])
				expect(await states('T-2')).toEqual([
					'pass',
					'fail',
				])
			}
		})

		it('refuses by name the task that has no such part, and still runs the others', async () => {
			expect(
				await runMany(
					[
						'T-9',
						'T-1',
					],
					[],
				),
			).toBe(1)
			expect(errorOutput).toContain('T-9 is not a task of the board')

			const report = await writtenReport('T-1', 'contract')

			expect(report).toMatchObject({
				task: 'T-1',
			})
			expect(report).not.toHaveProperty('sharedWith')
			expect(await writtenReport('T-9', 'contract')).toBeUndefined()
		})

		it('runs the rungs below the structure for the green one, and not for the red', async () => {
			const board = await task()

			for (const subtask of board.subtasks ?? []) {
				if (subtask.part !== 'frontend') {
					subtask.status = 'done'
				}
			}

			await write(TASK_FILE, JSON.stringify(board))

			const many = await runPart(
				context(),
				[
					'T-1',
					'T-2',
				].map((id) => ({
					id,
					task: {
						...board,
						approvedAt: '2026-10-01',
						approvedBy: 'Ana',
						cases: [
							{
								id: 'TC-1',
							},
						],
						id,
						mode: 'talk',
					},
				})),
				'frontend',
				{
					base: BASE,
					checkIds: [],
					checks: async () => [
						{
							id: 'some-gate',
							state: 'fail',
							summary: 'red',
							violations: [
								{
									file: '.',
									message: 'wrong',
									rule: 'X-1',
									task: 'T-1',
								},
							],
						},
					],
					dryRun: false,
					now: clock,
					packageManager: packageManager(),
				},
				{
					errorOutput: (text) => {
						errorOutput += text
					},
					standardOutput: () => undefined,
				},
			)

			expect(errorOutput).toBe('')
			expect(many).toBe(1)
			expect(await readFile(join(root, 'ran.txt'), 'utf8')).toBe('xx')
			expect(await states('T-1', 'frontend')).toEqual([
				'pass',
				'fail',
				'skipped',
			])
			expect(await states('T-2', 'frontend')).toEqual([
				'pass',
				'pass',
				'pass',
			])
		})

		it('a dry run lists the rungs, the gates and the reports, and runs none', async () => {
			expect(
				await runMany(
					[
						'T-1',
						'T-2',
					],
					[
						'T-1',
					],
					{
						dryRun: true,
					},
				),
			).toBe(0)
			expect(checked).toBe(0)
			expect(standardOutput).toContain('run typecheck <1 package(s)>')
			expect(standardOutput).toContain('gate:contract-frozen')
			expect(standardOutput).toContain(reportPath('T-2', 'contract'))
			expect(standardOutput).toContain('nothing ran')
			await expect(readFile(join(root, 'ran.txt'))).rejects.toThrow('ENOENT')
			expect(await writtenReport('T-1', 'contract')).toBeUndefined()
		})
	})
})
