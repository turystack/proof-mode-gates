import { describe, expect, it } from 'vitest'

import { boardFiles } from '@/board-files.fixture.js'
import type { Part, Task } from '@/board-model.js'
import { ownsFile, PART_REPORT_SCHEMA, partReportPath } from '@/part-report.js'
import { PART_RULES, partsFor } from '@/parts.js'
import type { CheckContext } from '@/types.js'

import { planApproved } from '@/checks/board.js'
import { deliveryParts } from '@/checks/delivery-parts.js'
import { casesApproved } from '@/checks/harness.js'

type Files = Record<string, string>

const PAGE = 'blueprint/content/domains/sales/index.mdx'
const WHY = [
	'# Vendas',
	'',
	'## Por que existe',
	'',
	'| O quê | Problema | Causa | Como saber que funcionou |',
	'|---|---|---|---|',
	'| Cancelar um pedido | O estoque fica preso | Ninguém devolve | Menos ajustes |',
	'| Sem causa | O estoque fica preso |  | Menos ajustes |',
	'',
	'## Regras',
	'',
	'| Outra tabela | a | b | c |',
].join('\n')

const at = (hour: number) =>
	`2026-10-20T${String(hour).padStart(2, '0')}:00:00.000Z`

const IMPACT = {
	data: [],
	effects: [],
	operations: [
		'cancelar',
	],
	scheduled: [],
	screens: [
		'pedido',
	],
}

function delivery(overrides: Partial<Task> = {}): Task {
	return {
		approvedAt: '2026-10-20',
		approvedBy: 'Ana',
		designValidatedAt: '2026-10-20',
		designValidatedBy: 'Ana',
		discovery: `${PAGE}#Cancelar um pedido`,
		history: [
			{
				at: '2026-10-20',
				by: 'harness',
				status: 'open',
			},
			{
				at: '2026-10-20',
				by: 'harness',
				status: 'doing',
			},
		],
		id: 'T-1',
		impact: IMPACT,
		mode: 'talk',
		size: 'large',
		status: 'doing',
		subtasks: [
			{
				doneAt: at(2),
				part: 'contract',
				startedAt: at(1),
				status: 'done',
			},
			{
				doneAt: at(2),
				part: 'frontend-draft',
				startedAt: at(1),
				status: 'done',
			},
			{
				part: 'backend',
				startedAt: at(3),
				status: 'doing',
			},
			{
				part: 'frontend',
				startedAt: at(3),
				status: 'doing',
			},
			{
				part: 'e2e',
				status: 'open',
			},
		],
		...overrides,
	}
}

/** The delivery with one part standing somewhere else. */
function withPart(part: Part, change: Record<string, unknown>): Task {
	const base = delivery()

	return {
		...base,
		subtasks: base.subtasks?.map((subtask) =>
			subtask.part === part
				? {
						part,
						...change,
					}
				: subtask,
		),
	}
}

function report(
	part: Part,
	change: Record<string, unknown> = {},
	red?: string,
): Files {
	return {
		[partReportPath('T-1', part)]: JSON.stringify({
			at: at(2),
			ladder: PART_RULES[part].rungs.map((id) => ({
				id,
				state: id === red ? 'skipped' : 'pass',
			})),
			part,
			schema: PART_REPORT_SCHEMA,
			task: 'T-1',
			...change,
		}),
	}
}

const GREEN: Files = {
	...report('contract'),
	...report('frontend-draft'),
}

function contextOf(task: Task, files: Files = GREEN): CheckContext {
	const all: Files = {
		[PAGE]: WHY,
		...boardFiles('.board', {
			project: 'acme',
			schema: 'turystack.board/3',
			tasks: [
				task,
			],
		}),
		...files,
	}

	return {
		blueprint: 'blueprint',
		changed: [],
		files: Object.keys(all),
		read: async (file) => all[file] ?? '',
		workingDirectory: '/virtual',
	}
}

const messages = async (task: Task, files?: Files) =>
	(await deliveryParts.run(contextOf(task, files))).violations.map(
		({ message, rule }) => `${rule} ${message}`,
	)

describe('gate:delivery-parts', () => {
	it('passes a delivery whose parts opened in order, on green gates', async () => {
		expect(await messages(delivery())).toEqual([])
	})

	it('reads nothing on a board of flat tasks', async () => {
		const flat = delivery()

		delete flat.subtasks
		delete flat.mode
		delete flat.size

		expect((await deliveryParts.run(contextOf(flat))).state).toBe('skipped')
	})

	it.each([
		[
			'a part done with no report',
			delivery(),
			report('frontend-draft'),
			/BRD-11 .*contract is done, and .*contract\.json is no report/,
		],
		[
			'a rung that did not run',
			delivery(),
			{
				...GREEN,
				...report('contract', {}, 'typecheck'),
			},
			/contract is done, and its gates are not green: typecheck skipped/,
		],
		[
			'a report from before the part started',
			delivery(),
			{
				...GREEN,
				...report('contract', {
					at: at(0),
				}),
			},
			/older than the last time the part started/,
		],
		[
			"another part's report",
			delivery(),
			{
				...GREEN,
				...report('contract', {
					part: 'backend',
				}),
			},
			/no report of this part/,
		],
		[
			'the backend before the contract is done',
			withPart('contract', {
				startedAt: at(1),
				status: 'doing',
			}),
			GREEN,
			/backend started before contract — /,
		],
		[
			'the backend started before the contract ended',
			withPart('backend', {
				startedAt: at(1),
				status: 'doing',
			}),
			GREEN,
			/backend started before contract was done/,
		],
		[
			'the frontend started before the contract ended',
			withPart('frontend', {
				startedAt: at(1),
				status: 'doing',
			}),
			GREEN,
			/frontend started before contract was done/,
		],
		[
			'the frontend before the contract is done',
			withPart('contract', {
				startedAt: at(1),
				status: 'doing',
			}),
			GREEN,
			/frontend started before contract — /,
		],
		[
			'a part the impact asks for and the task leaves out',
			delivery({
				subtasks: delivery().subtasks?.slice(0, 4),
			}),
			GREEN,
			/its impact asks for contract, frontend-draft, backend, frontend, e2e/,
		],
		[
			'a part nobody knows',
			delivery({
				subtasks: [
					{
						part: 'docs',
						status: 'open',
					},
				],
			}),
			GREEN,
			/not a list of \{ part, status \}/,
		],
		[
			'a status with no date',
			withPart('backend', {
				status: 'doing',
			}),
			GREEN,
			/backend is doing and its startedAt and doneAt do not say so/,
		],
		[
			'a status nobody knows',
			withPart('e2e', {
				status: 'blocked',
			}),
			GREEN,
			/e2e is "blocked" — a part is open, doing, done/,
		],
		[
			'done with parts still going',
			delivery({
				status: 'done',
			}),
			GREEN,
			/is done and its e2e part is open/,
		],
		[
			'open with parts already going',
			delivery({
				status: 'open',
			}),
			GREEN,
			/is open and its contract part has started/,
		],
		[
			'no mode',
			delivery({
				mode: undefined,
			}),
			GREEN,
			/BRD-12 .*made in together or talk/,
		],
		[
			'no size',
			delivery({
				size: undefined,
			}),
			GREEN,
			/BRD-12 .*has size null/,
		],
		[
			'a large task with no discovery',
			delivery({
				discovery: undefined,
			}),
			GREEN,
			/BRD-12 .*is large and names no discovery/,
		],
		[
			'a row the page does not have',
			delivery({
				discovery: `${PAGE}#Outra tabela`,
			}),
			GREEN,
			/has no such row/,
		],
		[
			'a row with a cell nobody answered',
			delivery({
				discovery: `${PAGE}#Sem causa`,
			}),
			GREEN,
			/has no such row with its four cells answered/,
		],
	])('refuses %s', async (_name, task, files, expected) => {
		expect((await messages(task, files)).join('\n')).toMatch(expected)
	})

	it('asks a flat medium task for its discovery, and a small one for nothing', async () => {
		const flat = delivery({
			discovery: undefined,
			size: 'medium',
		})

		delete flat.subtasks
		delete flat.mode

		expect((await messages(flat)).join()).toMatch(/names no discovery/)
		expect(
			await messages({
				...flat,
				size: 'small',
			}),
		).toEqual([])
		expect(
			(
				await messages({
					...flat,
					mode: 'talk',
					size: 'small',
				})
			).join(),
		).toMatch(/a mode and no parts/)
	})
})

describe('the parts a delivery has', () => {
	const parts = (impact: Task['impact']) =>
		partsFor({
			impact,
		})

	it('come from what it changes', () => {
		expect(parts(IMPACT)).toEqual([
			'contract',
			'frontend-draft',
			'backend',
			'frontend',
			'e2e',
		])
		expect(
			parts({
				operations: [
					'cancelar',
				],
			}),
		).toEqual([
			'contract',
			'backend',
		])
		expect(
			parts({
				screens: [
					'pedido',
				],
			}),
		).toEqual([
			'frontend',
			'e2e',
		])
		expect(
			parts({
				scheduled: [
					'expirar',
				],
			}),
		).toEqual([
			'backend',
		])
	})
})

describe('what a person owes in each mode', () => {
	const owed = async (task: Task) =>
		(await planApproved.run(contextOf(task))).violations.map(
			({ message }) => message,
		)
	const UNSIGNED = {
		approvedAt: null,
		approvedBy: null,
		designValidatedAt: null,
		designValidatedBy: null,
	}
	const conversing = delivery({
		...UNSIGNED,
		mode: 'together',
		subtasks: delivery().subtasks?.map((subtask, index) =>
			index < 2
				? subtask
				: {
						part: subtask.part,
						status: 'open',
					},
		),
	})

	it('together: nothing during the conversation, both before the backend', async () => {
		expect(await owed(conversing)).toEqual([])

		const building = await owed(
			delivery({
				...UNSIGNED,
				mode: 'together',
			}),
		)

		expect(building.join('\n')).toMatch(/no person validated its Design/)
		expect(building.join('\n')).toMatch(/nobody approved the list/)
	})

	it('together: a yes dated ahead of UTC is not late, and one of the next day is', async () => {
		const on = async (approvedAt: string) =>
			owed(
				delivery({
					approvedAt,
					mode: 'together',
					subtasks: delivery().subtasks?.map((subtask) => ({
						...subtask,
						...(subtask.status === 'doing'
							? {
									startedAt: '2026-10-20T15:30:00.000Z',
								}
							: {}),
					})),
				}),
			)

		expect(await on('2026-10-21')).toEqual([])
		expect(await on('2026-10-22')).toEqual([
			expect.stringMatching(/after work started/),
		])
	})

	it('talk: the yes before anything, the screen at the end', async () => {
		const waiting = {
			designValidatedAt: null,
			designValidatedBy: null,
		}

		expect(await owed(delivery(waiting))).toEqual([])
		expect(await owed(delivery(UNSIGNED))).toEqual([
			expect.stringMatching(/nobody approved the list/),
		])
		expect(
			await owed(
				delivery({
					...waiting,
					status: 'done',
				}),
			),
		).toEqual([
			expect.stringMatching(/no person validated its screen/),
		])
	})

	it('a flat task still owes both before doing', async () => {
		const flat = delivery(UNSIGNED)

		delete flat.subtasks
		delete flat.mode

		expect(await owed(flat)).toHaveLength(2)
	})

	it('the cases of the bar hold the backend, not the conversation nor talk', async () => {
		const cases = [
			{
				from: '.review/cases/orders.json#cancel',
				id: 'TC-1',
				level: 'unit',
				state: 'planned',
			},
		]
		const bar = {
			...GREEN,
			'.review/cases/orders.json': JSON.stringify({
				cases: [
					{
						id: 'cancel',
						kind: 'decision',
						status: 'pending',
					},
				],
			}),
		}
		const open = async (task: Task) =>
			(
				await casesApproved.run(
					contextOf(
						{
							...task,
							cases,
						},
						bar,
					),
				)
			).violations.length

		expect(await open(conversing)).toBe(0)
		expect(await open(delivery())).toBe(0)
		expect(
			await open(
				delivery({
					mode: 'together',
				}),
			),
		).toBeGreaterThan(0)
	})
})

describe('whose finding it is', () => {
	const context = {
		...contextOf(delivery()),
		files: [
			'apps/console/package.json',
			'apps/console/src/app.tsx',
			'apps/workers/package.json',
			'apps/workers/src/mail.tsx',
			'packages/database/package.json',
			'packages/database/src/client.ts',
		],
	}
	const CONTRACT = 'apps/api/src/controllers/order/order.controller.contract.ts'

	it('each part answers for its own side of the tree', () => {
		expect(ownsFile(context, 'frontend', 'apps/console/src/app.tsx')).toBe(true)
		expect(ownsFile(context, 'backend', 'apps/console/src/app.tsx')).toBe(false)
		expect(ownsFile(context, 'backend', 'apps/workers/src/mail.tsx')).toBe(true)
		expect(ownsFile(context, 'frontend', 'apps/workers/src/mail.tsx')).toBe(
			false,
		)
		expect(
			ownsFile(context, 'backend', 'packages/database/src/client.ts'),
		).toBe(true)
		expect(ownsFile(context, 'contract', CONTRACT)).toBe(true)
		expect(ownsFile(context, 'contract', 'domains/sales/src/a.ts')).toBe(false)
		expect(ownsFile(context, 'backend', '.board/board.json')).toBe(false)
	})
})
