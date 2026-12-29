import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { boardFiles } from '@/board-files.fixture.js'
import { type GateReport, reportPhaseProblems, verdictOf } from '@/report.js'
import type { CheckContext } from '@/types.js'

import {
	boardContinuous,
	phaseEvidence,
	planApproved,
	taskShape,
} from '@/checks/board.js'
import { contractDelta } from '@/checks/contracts.js'
import { contextRecorded } from '@/checks/delivery.js'
import {
	casesApproved,
	caseTestLink,
	currentReport,
	ruleIdCoverage,
	taskCases,
} from '@/checks/harness.js'
import { unfilled } from '@/checks/unfilled.js'

type Files = Record<string, string>

function contextOf(files: Files, changed?: string[]): CheckContext {
	return {
		changed: changed ?? Object.keys(files),
		files: Object.keys(files),
		read: async (file) => files[file] ?? '',
		workingDirectory: '/virtual',
	}
}

const DOCS = 'apps/blueprint/content'
const BOARD_DIR = '.board'

/** An entity page: two criteria; the third was retired and left the page. */
const ORDER_PAGE = [
	'---',
	'title: Order',
	'description: Um pedido e o seu cancelamento',
	'---',
	'',
	'## Critérios de aceite',
	'',
	'- `SALES-AC-1` — dado um pedido pago, quando cancela, então fica cancelado.',
	'- `SALES-AC-2` — dado um pedido, quando cancela duas vezes, então uma recusa.',
	'',
].join('\n')
/** A flow page: one rule. */
const RULES = [
	'---',
	'title: Cancelamento',
	'description: O cancelamento de um pedido',
	'---',
	'',
	'| Id | Regra |',
	'|---|---|',
	'| `SALES-1` | um pedido enviado nunca é cancelado |',
	'',
].join('\n')
const IMPACT = {
	data: [],
	effects: [],
	operations: [],
	rules: [
		'SALES-1',
	],
	scheduled: [],
	screens: [],
}

function entries(...statuses: string[]) {
	return statuses.map((status, index) => ({
		at: `2026-10-0${index + 1}`,
		by: 'harness',
		status,
	}))
}

function task(overrides: Record<string, unknown> = {}) {
	return {
		approvedAt: null,
		approvedBy: null,
		blockedBy: null,
		cases: [
			{
				id: 'TC-1',
				level: 'unit',
				proves: 'SALES-AC-1',
				state: 'passed',
				text: 'a paid order becomes cancelled',
			},
		],
		covers: [
			'SALES-AC-1',
		],
		deliveries: [],
		dependsOn: [],
		evidence: [],
		history: entries('open'),
		id: 'T-1',
		impact: IMPACT,
		intent: 'cancel a paid order',
		owner: 'Ana Lopes',
		status: 'open',
		supersededBy: null,
		title: 'Cancel',
		touches: {
			apis: [],
			apps: [],
			consumers: [],
			domains: [
				'sales',
			],
			events: [],
			schedules: [],
		},
		...overrides,
	}
}

function board(...tasks: Record<string, unknown>[]) {
	return boardFiles(BOARD_DIR, {
		project: 'acme',
		schema: 'turystack.board/3',
		tasks,
	})
}

const SITE: Files = {
	'apps/blueprint/ids-retired.json': JSON.stringify({
		ids: [
			{
				id: 'SALES-AC-3',
				reason: 'Absorvido pelo cancelamento do pedido pago.',
				replacedBy: [
					'SALES-AC-1',
				],
			},
		],
	}),
	[`${DOCS}/domains/sales/cancellation.mdx`]: RULES,
	[`${DOCS}/domains/sales/index.mdx`]:
		'---\ntitle: Sales\ndescription: Vendas\n---\n\nVendas.\n\n**Prefixo:** `SALES`.\n',
	[`${DOCS}/domains/sales/order.mdx`]: ORDER_PAGE,
	'package.json': '{"name":"acme"}',
}

async function messages(
	check: {
		run(context: CheckContext): unknown
	},
	files: Files,
	changed?: string[],
): Promise<string[]> {
	const result = (await check.run(contextOf(files, changed))) as {
		violations: {
			message: string
		}[]
	}

	return result.violations.map((violation) => violation.message)
}

describe('task-shape · every field means what it says', () => {
	it('together: the conversation goes through a delivery before the one it depends on', async () => {
		const parted = (status: string) => ({
			dependsOn: [
				'T-1',
			],
			id: 'T-2',
			impact: {
				...IMPACT,
				operations: [
					'cancel',
				],
			},
			mode: 'together',
			size: 'small',
			status: 'doing',
			subtasks: [
				{
					part: 'contract',
					startedAt: '2026-10-02T10:00:00.000Z',
					status: 'doing',
				},
				{
					part: 'backend',
					status,
					...(status === 'open'
						? {}
						: {
								startedAt: '2026-10-02T11:00:00.000Z',
							}),
				},
			],
		})
		const early = async (status: string) =>
			(
				await taskShape.run(
					contextOf({
						...SITE,
						...board(task(), task(parted(status))),
					}),
				)
			).violations.filter(({ message }) =>
				message.includes('work started on a base'),
			).length

		expect(await early('open')).toBe(0)
		expect(await early('doing')).toBe(1)
	})

	it('a dependency holds a delivery part by part: never the contract or the draft', async () => {
		const parts = (...statuses: string[]) =>
			[
				'contract',
				'frontend-draft',
				'backend',
				'frontend',
				'e2e',
			].map((part, index) => ({
				part,
				status: statuses[index] ?? 'open',
			}))
		const early = async (
			mine: Record<string, unknown>,
			other: Record<string, unknown> = {},
		) =>
			(
				await taskShape.run(
					contextOf({
						...SITE,
						...board(
							task({
								mode: 'talk',
								status: 'doing',
								subtasks: parts('doing'),
								...other,
							}),
							task({
								dependsOn: [
									'T-1',
								],
								id: 'T-2',
								mode: 'talk',
								status: 'doing',
								...mine,
							}),
						),
					}),
				)
			).violations.flatMap(({ message, rule }) =>
				message.includes('work started on a base')
					? [
							`${rule} ${message}`,
						]
					: [],
			)
		const contractDone = {
			subtasks: parts('done'),
		}

		expect(
			await early({
				subtasks: parts('doing', 'done'),
			}),
		).toEqual([])
		expect(
			await early(
				{
					subtasks: parts('done', 'done', 'open', 'doing'),
				},
				contractDone,
			),
		).toEqual([])
		expect(
			await early(
				{
					subtasks: parts('done', 'done', 'open', 'doing'),
				},
				{
					mode: undefined,
					status: 'open',
					subtasks: undefined,
				},
			),
		).toEqual([
			expect.stringMatching(/which is open, and its frontend started/),
		])

		expect(
			await early({
				subtasks: parts('done', 'done', 'open', 'doing'),
			}),
		).toEqual([
			expect.stringMatching(
				/^HRN-59 T-2 is doing and depends on T-1, whose contract is not done, and its frontend started/,
			),
		])
		expect(
			await early(
				{
					subtasks: parts('done', 'done', 'doing', 'doing'),
				},
				contractDone,
			),
		).toEqual([
			expect.stringMatching(/which is doing, and its backend started/),
		])
		expect(
			await early(
				{
					status: 'done',
					subtasks: parts('done', 'done', 'done', 'done', 'done'),
				},
				contractDone,
			),
		).toHaveLength(1)
		expect(
			await early({
				subtasks: parts(),
			}),
		).toHaveLength(1)
		expect(
			await early({
				mode: undefined,
				subtasks: undefined,
			}),
		).toEqual([
			expect.stringMatching(/^BRD-7 T-2 is doing and depends on T-1/),
		])
	})

	it('passes a task whose every reference resolves', async () => {
		expect(
			await messages(taskShape, {
				...SITE,
				...board(task()),
			}),
		).toEqual([])
	})

	it('holds a validation to a name and a date, and its commit to a commit', async () => {
		const shape = (fields: Record<string, unknown>) =>
			messages(taskShape, {
				...SITE,
				...board(task(fields)),
			})

		expect(
			await shape({
				designValidatedAt: '2026-11-04',
				designValidatedBy: 'ana',
				designValidatedCommit: 'cbbcd8a',
			}),
		).toEqual([])
		expect(
			await shape({
				designValidatedBy: 'ana',
			}),
		).toEqual([
			expect.stringContaining('a name and an ISO date, together'),
		])
		expect(
			await shape({
				designValidatedAt: '2026-11-04',
				designValidatedBy: 'ana',
				designValidatedCommit: 'HEAD',
			}),
		).toEqual([
			expect.stringContaining('not a commit'),
		])
	})

	it('holds a contract change to a name and a date, together', async () => {
		const shape = (
			contractChangeApprovedAt: unknown,
			contractChangeApprovedBy: unknown,
		) =>
			messages(taskShape, {
				...SITE,
				...board(
					task({
						contractChangeApprovedAt,
						contractChangeApprovedBy,
					}),
				),
			})

		expect(await shape('2026-11-04', 'joao')).toEqual([])
		expect(await shape(null, null)).toEqual([])
		expect(await shape(null, 'joao')).toEqual([
			expect.stringContaining('a name and an ISO date, together'),
		])
		expect(await shape('yesterday', 'joao')).toEqual([
			expect.stringContaining('a name and an ISO date, together'),
		])
	})

	it('finds each broken reference, under the law it answers to', async () => {
		const result = await taskShape.run(
			contextOf({
				...SITE,
				...boardFiles(BOARD_DIR, {
					project: 'zzz',
					schema: 'turystack.board/3',
					tasks: [
						task({
							cases: [
								{
									from: 'orders.json',
									id: 'TC-1',
									level: 'banana',
									proves: 'SALES-AC-99',
									state: 'passed',
									text: 'x',
								},
								{
									id: 'TC-2',
									level: 'unit',
									proves: 'SALES-AC-2',
									state: 'passed',
									text: 'x',
								},
								{
									id: 'case one',
									level: 'unit',
									proves: null,
									state: 'passed',
									text: 'x',
								},
							],
							covers: [
								'SALES-AC-1',
								'SALES-99',
							],
							dependsOn: [
								'T-99',
							],
							impact: {
								...IMPACT,
								rules: [
									'SALES-99',
									'make it fast',
									'SALES-AC-1',
								],
							},
							intent: '',
							title: '   ',
							touches: {
								apis: [],
								apps: [],
								consumers: [],
								domains: [
									'nonexistent',
								],
								events: [],
								schedules: [],
							},
						}),
						task({
							cases: [
								{
									id: 'TC-1',
									level: 'unit',
									proves: null,
									state: 'passed',
									text: 'x',
								},
							],
							id: 'T-2',
							status: 'blocked',
						}),
						task({
							approvedAt: '2026-10-01',
							approvedBy: 'joao',
							cases: [],
							dependsOn: [
								'T-2',
							],
							history: entries('open', 'doing'),
							id: 'T-3',
							status: 'doing',
						}),
					],
				}),
			}),
		)
		const found = result.violations.map(
			(violation) => `${violation.rule} ${violation.message}`,
		)

		expect(found).toEqual([
			expect.stringMatching(/^BRD-1 the board says project "zzz"/),
			expect.stringMatching(/^BRD-7 T-1 has no title/),
			expect.stringMatching(/^BRD-7 T-1 states no intent/),
			expect.stringMatching(
				/^BRD-7 T-1 · touches\.domains names "nonexistent"/,
			),
			expect.stringMatching(/^BRD-2 T-1 covers "SALES-99"/),
			expect.stringMatching(/^BRD-7 T-1 · impact.rules lists "SALES-99"/),
			expect.stringMatching(/^BRD-7 T-1 · impact.rules lists "make it fast"/),
			expect.stringMatching(/^BRD-7 T-1 · impact.rules lists "SALES-AC-1"/),
			expect.stringMatching(/^BRD-5 T-1 · TC-1 proves "SALES-AC-99"/),
			expect.stringMatching(/^BRD-5 T-1 · TC-1 is at level "banana"/),
			expect.stringMatching(/^BRD-5 T-1 · TC-1 comes from "orders\.json"/),
			expect.stringMatching(
				/^BRD-5 T-1 · TC-2 proves SALES-AC-2, which the task does not cover/,
			),
			expect.stringMatching(/^BRD-5 T-1 · case "case one" is not a TC-n id/),
			expect.stringMatching(/^BRD-7 T-1 depends on "T-99"/),
			expect.stringMatching(/^BRD-5 T-2 · TC-1 is already T-1's/),
			expect.stringMatching(/^BRD-7 T-2 is blocked and does not say by what/),
			expect.stringMatching(
				/^BRD-7 T-3 is doing and depends on T-2, which is blocked/,
			),
		])
	})

	it('lets a delivered or superseded task keep an id retired since', async () => {
		const retired = task({
			cases: [],
			covers: [
				'SALES-AC-3',
			],
			history: entries('open', 'superseded'),
			id: 'T-2',
			status: 'superseded',
			supersededBy: 'T-1',
		})

		expect(
			await messages(taskShape, {
				...SITE,
				...board(task(), retired),
			}),
		).toEqual([])
		expect(
			await messages(taskShape, {
				...SITE,
				...board(
					task({
						covers: [
							'SALES-AC-1',
							'SALES-AC-3',
						],
					}),
				),
			}),
		).toEqual([
			expect.stringMatching(
				/covers "SALES-AC-3", which the docs does not declare/,
			),
		])
	})
})

describe('board-continuous · D2 transitions', () => {
	const run = (history: unknown[], status: string, extra = {}) =>
		messages(boardContinuous, {
			...board(
				task({
					history,
					status,
					...extra,
				}),
				task({
					history: entries('open'),
					id: 'T-2',
				}),
			),
		})

	it('accepts every legal path', async () => {
		expect(
			await run(entries('open', 'blocked', 'open', 'doing', 'done'), 'done'),
		).toEqual([])
		expect(
			await run(
				entries('open', 'doing', 'blocked', 'doing', 'superseded'),
				'superseded',
				{
					supersededBy: 'T-2',
				},
			),
		).toEqual([])
	})

	it('refuses a reopened, a resumed or a skipped task', async () => {
		expect(await run(entries('open', 'doing', 'done', 'open'), 'open')).toEqual(
			[
				expect.stringMatching(
					/done → open at entry 4, which is not a legal move — done is final/,
				),
			],
		)
		expect(
			await run(entries('open', 'doing', 'done', 'doing'), 'doing'),
		).toEqual([
			expect.stringMatching(/done → doing/),
		])
		expect(await run(entries('open', 'superseded', 'doing'), 'doing')).toEqual([
			expect.stringMatching(/superseded → doing/),
		])
		expect(await run(entries('open', 'done'), 'done')).toEqual([
			expect.stringMatching(
				/open → done at entry 2, which is not a legal move — from open a task goes to doing, blocked, superseded/,
			),
		])
	})

	it('wants a history born open, dated in ISO, signed by someone', async () => {
		expect(await run(entries('doing'), 'doing')).toEqual([
			expect.stringMatching(
				/history starts in doing — every task is born open/,
			),
		])
		expect(
			await run(
				[
					{
						at: 'yesterday',
						by: 'harness',
						status: 'open',
					},
					{
						at: '2026-02-30',
						status: 'doing',
					},
				],
				'doing',
			),
		).toEqual([
			expect.stringMatching(/entry 1 is dated "yesterday"/),
			expect.stringMatching(/entry 2 is dated "2026-02-30"/),
			expect.stringMatching(/entry 2 says nobody moved it/),
		])
	})

	it('refuses a successor that is itself superseded, and names a cycle', async () => {
		const result = await messages(boardContinuous, {
			...board(
				task({
					history: entries('open', 'superseded'),
					status: 'superseded',
					supersededBy: 'T-2',
				}),
				task({
					history: entries('open', 'superseded'),
					id: 'T-2',
					status: 'superseded',
					supersededBy: 'T-1',
				}),
			),
		})

		expect(result).toEqual([
			expect.stringMatching(
				/T-1 is superseded by T-2, which is itself superseded .*comes back to it/,
			),
			expect.stringMatching(
				/T-2 is superseded by T-1, which is itself superseded .*comes back to it/,
			),
		])
	})
})

describe('plan-approved · a person validated the Design first', () => {
	const IMPACT = {
		data: [],
		effects: [],
		operations: [],
		rules: [],
		scheduled: [],
		screens: [],
	}
	const started = (impact: Record<string, string[]>, fields = {}) =>
		messages(planApproved, {
			...SITE,
			...board(
				task({
					approvedAt: '2026-10-02',
					approvedBy: 'joao',
					history: [
						{
							at: '2026-10-02',
							by: 'harness',
							status: 'open',
						},
						{
							at: '2026-10-03',
							by: 'harness',
							status: 'doing',
						},
					],
					impact: {
						...IMPACT,
						...impact,
					},
					status: 'doing',
					...fields,
				}),
			),
		})
	const refused = expect.stringContaining('no person validated its Design')

	it('refuses a task with a screen or an operation before doing', async () => {
		expect(
			await started({
				screens: [
					'order detail',
				],
			}),
		).toEqual([
			refused,
		])
		expect(
			await started({
				operations: [
					'cancel an order',
				],
			}),
		).toEqual([
			refused,
		])
	})

	it('accepts it once validated, and a worker with a new table without it', async () => {
		expect(
			await started(
				{
					screens: [
						'order detail',
					],
				},
				{
					designValidatedAt: '2026-10-01',
					designValidatedBy: 'ana',
				},
			),
		).toEqual([])
		expect(
			await started({
				data: [
					'the export job records its progress',
				],
				scheduled: [
					'nightly export',
				],
			}),
		).toEqual([])
	})
})

describe('plan-approved · the signature comes before the start', () => {
	const started = (extra: Record<string, unknown> = {}) =>
		messages(planApproved, {
			...board(
				task({
					approvedAt: '2026-10-01',
					approvedBy: 'joao',
					history: entries('open', 'doing'),
					status: 'doing',
					...extra,
				}),
			),
		})

	it('passes one approval dated on or before the first doing', async () => {
		expect(await started()).toEqual([])
	})

	it('reads the rules of a task off what it covers', async () => {
		const { rules: _, ...impact } = IMPACT

		expect(
			await started({
				impact,
			}),
		).toEqual([])
	})

	it('refuses an approval dated after the start, or on no date', async () => {
		expect(
			await started({
				approvedAt: '2026-12-31',
			}),
		).toEqual([
			expect.stringMatching(
				/approved on 2026-12-31, after work started on 2026-10-02/,
			),
		])
		expect(
			await started({
				approvedAt: null,
			}),
		).toEqual([
			expect.stringMatching(/its approval has no date/),
		])
		expect(
			await started({
				approvedAt: 'yesterday',
			}),
		).toEqual([
			expect.stringMatching(/"yesterday", which is not an ISO date/),
		])
	})

	it('dates the start at done when a task never passed through doing', async () => {
		expect(
			await started({
				approvedAt: '2026-09-30',
				history: [
					{
						at: '2026-09-01',
						by: 'h',
						status: 'open',
					},
					{
						at: '2026-09-02',
						by: 'h',
						status: 'done',
					},
				],
				status: 'done',
			}),
		).toEqual([
			expect.stringMatching(
				/approved on 2026-09-30, after work started on 2026-09-02/,
			),
		])
	})
})

describe('cases-approved · the answer is read from the bar', () => {
	const FILE = '.review/cases/orders.json'
	const answered = (id: string, extra: Record<string, unknown> = {}) => {
		const text = {
			given: `${id} happens`,
			['then' as string]: 'the seats come back',
		}

		return {
			...text,
			covers: [
				'SALES-AC-1',
			],
			group: 'Cancel',
			id,
			kind: 'decision',
			last_answer: {
				...text,
				answered_at: '2026-10-01',
				status: 'right',
			},
			path: '/orders/:id',
			status: 'right',
			...extra,
		}
	}
	const found = (
		cases: unknown[],
		extra: Record<string, unknown> = {},
		check = casesApproved,
	) =>
		messages(check, {
			...SITE,
			...board(
				task({
					approvedAt: '2026-10-01',
					approvedBy: 'joao',
					cases: [
						{
							from: `${FILE}#paid`,
							id: 'TC-1',
							level: 'unit',
							state: 'passed',
						},
					],
					designValidatedAt: '2026-10-01',
					designValidatedBy: 'joao',
					history: entries('open', 'doing'),
					impact: {
						...IMPACT,
						screens: [
							'order detail',
						],
					},
					status: 'doing',
					...extra,
				}),
			),
			[FILE]: JSON.stringify({
				cases,
				feature: 'Orders',
				version: 1,
			}),
		})

	it('passes a case answered right, and one nobody is asked about', async () => {
		expect(
			await found([
				answered('paid'),
				answered('loading', {
					kind: 'default',
					status: 'pending',
				}),
				answered('elsewhere', {
					path: '/orders',
					status: 'pending',
				}),
			]),
		).toEqual([])
	})

	it("writes nothing of the case on the board: its text and ids are the file's", async () => {
		expect(
			await found(
				[
					answered('paid'),
				],
				{},
				taskCases,
			),
		).toEqual([])
	})

	it.each([
		[
			'pending',
			answered('paid', {
				status: 'pending',
			}),
			/has no answer yet/,
		],
		[
			'answered wrong',
			answered('paid', {
				status: 'wrong',
			}),
			/was answered wrong/,
		],
		[
			'reworded after the answer',
			answered('paid', {
				given: 'half of it is paid',
			}),
			/its text changed after the answer/,
		],
		[
			'in no file',
			answered('shipped', {
				path: '/orders',
			}),
			/is in no file of the bar/,
		],
	])('refuses a case %s, on an open task too', async (_, entry, says) => {
		for (const status of [
			'open',
			'doing',
		]) {
			expect(
				await found(
					[
						entry,
					],
					{
						status,
					},
				),
			).toEqual([
				expect.stringMatching(says),
			])
		}
	})

	it('holds the backend of a screen while another case of it is open', async () => {
		expect(
			await found([
				answered('paid'),
				answered('shipped', {
					status: 'wrong',
				}),
			]),
		).toEqual([
			expect.stringMatching(
				/^T-1 is doing and "shipped happens → the seats come back" is wrong on its screen/,
			),
		])
	})

	it('holds a screen none of whose cases a person answered, and no worker', async () => {
		const cases = [
			{
				id: 'TC-1',
				level: 'unit',
				proves: 'SALES-AC-1',
				state: 'passed',
				text: 'a paid order becomes cancelled',
			},
		]

		expect(
			await found([], {
				cases,
			}),
		).toEqual([
			expect.stringMatching(/^T-1 is doing with a screen and none/),
		])
		expect(
			await found([], {
				cases,
				impact: IMPACT,
			}),
		).toEqual([])
	})

	it('leaves a delivered task alone: the screen moved on', async () => {
		expect(
			await found([], {
				status: 'done',
			}),
		).toEqual([])
	})
})

describe('case-test-link · an id is a token, not a substring', () => {
	it('does not let TC-19 prove TC-1', async () => {
		const files = (spec: string) => ({
			...board(
				task({
					status: 'done',
				}),
			),
			'gate-report.json': JSON.stringify({
				backend: {
					specs: [
						{
							spec,
							test: 'cancel.test.ts',
						},
					],
				},
				task: {
					id: 'T-1',
				},
			}),
		})

		expect(
			await messages(caseTestLink, files('TC-19 · something else')),
		).toEqual([
			expect.stringMatching(
				/TC-1 was approved and this report proves nothing under it/,
			),
		])
		expect(
			await messages(caseTestLink, files('XTC-1 · prefixed')),
		).toHaveLength(1)
		expect(await messages(caseTestLink, files('TC-1 · SALES-AC-1'))).toEqual([])
		expect(await messages(caseTestLink, files('(TC-1) cancelled'))).toEqual([])
	})
})

describe('phase-evidence · evidence is something a reader can open', () => {
	const done = task({
		approvedAt: '2026-10-01',
		approvedBy: 'joao',
		deliveries: [
			{
				at: '2026-10-04',
				report: 'reports/T-1/report.html',
			},
		],
		history: entries('open', 'doing', 'done'),
		impact: {
			...IMPACT,
			data: [
				'order: + cancelled_at',
			],
			rules: [],
		},
		status: 'done',
	})
	const files = (evidence: unknown[]) => ({
		[`${BOARD_DIR}/reports/T-1/gate-report.json`]: JSON.stringify({
			backend: {
				specs: [
					{
						spec: 'TC-1',
						test: 'src/orders/cancel.test.ts',
					},
				],
			},
			ladder: [
				{
					id: 'typecheck',
					state: 'pass',
				},
				{
					id: 'lint',
					state: 'fail',
				},
			],
			phases: [
				{
					evidence,
					phase: 'data',
					state: 'done',
				},
			],
			schema: 'turystack.gate-report/1',
			structure: [
				{
					id: 'model-field-order',
					state: 'pass',
				},
				{
					id: 'secret-scan',
					state: 'skipped',
				},
			],
			task: {
				id: 'T-1',
			},
		}),
		[`${BOARD_DIR}/reports/T-1/report.html`]: '<html></html>',
		...board(done),
		'migrations/0001.sql': 'create table',
		'src/orders/cancel.test.ts': 'it()',
	})

	it('accepts a tracked file, a folder of them, a listed test and a known gate', async () => {
		expect(
			await messages(
				phaseEvidence,
				files([
					{
						file: 'migrations/0001.sql',
					},
					{
						file: 'migrations',
					},
					{
						test: 'cancel.test.ts',
					},
					{
						gate: 'gate:model-field-order',
					},
					{
						gate: 'typecheck',
					},
				]),
			),
		).toEqual([])
	})

	it('accepts, in a clone, the capture the committed report names, and nothing else missing', async () => {
		const project = files([
			{
				file: `${BOARD_DIR}/evidence/T-1/list.webp`,
			},
			{
				file: 'migrations/0002.sql',
			},
		])
		const result = await phaseEvidence.run({
			...contextOf(project),
			atHead: async (file) => project[file as keyof typeof project],
		})

		expect(result.violations.map(({ message }) => message)).toEqual([
			expect.stringContaining('migrations/0002.sql'),
		])
	})

	it('refuses a file that is not there, a gate nobody runs and a test no spec lists', async () => {
		expect(
			await messages(
				phaseEvidence,
				files([
					{
						file: 'does/not/exist.ts',
					},
					{
						file: '../../../etc/passwd',
					},
					{
						gate: 'not-a-gate',
					},
					{
						test: 'src/orders/other.test.ts',
					},
				]),
			),
		).toEqual([
			expect.stringMatching(
				/cites file does\/not\/exist\.ts, which is not in the repository/,
			),
			expect.stringMatching(/cites file \.\.\/\.\.\/\.\.\/etc\/passwd/),
			expect.stringMatching(
				/cites gate not-a-gate, which this report does not show as passed/,
			),
			expect.stringMatching(
				/cites test src\/orders\/other\.test\.ts, which no spec in the report lists/,
			),
			expect.stringMatching(/the data phase is done with no evidence/),
		])
	})
})

describe('the report verdict folds in its own phases (BRD-10)', () => {
	const base: GateReport = {
		ladder: [
			{
				command: 'tsc',
				id: 'typecheck',
				name: 'Typecheck',
				proves: 'types',
				result: 'ok',
				state: 'pass',
			},
		],
		provenance: {},
		schema: 'turystack.gate-report/1',
		task: {
			id: 'T-1',
		},
	}
	const impact = {
		...IMPACT,
		data: [
			'order: + cancelled_at',
		],
		rules: [],
	}

	it('keeps an old report as it was only while its impact is unknown', () => {
		expect(verdictOf(base)).toBe('pass')
		// With the impact known, a report with no phases block is short of
		// the phases it implies — the verdict and `phase-evidence` agree.
		expect(
			verdictOf(base, {
				impact,
			}),
		).toBe('fail')
		expect(
			reportPhaseProblems(base, {
				impact,
			}),
		).toEqual([
			'the report has no phases block, and the impact implies data',
		])
	})

	it('fails a report whose phases leave out what the impact implies', () => {
		const report = {
			...base,
			phases: [],
		}

		expect(verdictOf(report)).toBe('pass')
		expect(
			verdictOf(report, {
				impact,
			}),
		).toBe('fail')
		expect(
			verdictOf({
				...report,
				task: {
					id: 'T-1',
					impact,
				},
			}),
		).toBe('fail')
	})

	it('fails evidence that is not real, passes evidence that is', () => {
		const report = (evidence: unknown[]) => ({
			...base,
			phases: [
				{
					evidence,
					phase: 'data',
					state: 'done',
				},
			],
		})
		const fileExists = (file: string) => file === 'migrations/0001.sql'

		expect(
			verdictOf(
				report([
					{
						file: 'migrations/0001.sql',
					},
				]),
				{
					fileExists,
					impact,
				},
			),
		).toBe('pass')
		expect(
			verdictOf(
				report([
					{
						file: 'does/not/exist.ts',
					},
				]),
				{
					fileExists,
					impact,
				},
			),
		).toBe('fail')
		expect(
			verdictOf(
				report([
					{
						gate: 'not-a-gate',
					},
				]),
				{
					impact,
				},
			),
		).toBe('fail')
		expect(
			verdictOf(
				report([
					{
						gate: 'typecheck',
					},
				]),
				{
					impact,
				},
			),
		).toBe('pass')
	})
})

describe('context-resolved · the HTML marker cannot live in the docs', () => {
	it('is a finding there, and only there', async () => {
		const found = await messages(unfilled, {
			[`${DOCS}/overview/glossary.mdx`]:
				'<!-- turystack:unfilled -->\n> ⛔ Not filled in.\n',
			'.claude/skills/turystack-backend-pattern/01-project-structure.md':
				'<!-- turystack:unfilled -->\n',
		})

		expect(
			found.filter((message) => /HTML comment/.test(message)),
		).toHaveLength(1)
	})
})

describe('the current report is the one outside the board archive', () => {
	const report = JSON.stringify({
		backend: {
			specs: [
				{
					spec: 'no id here',
				},
			],
		},
		task: {
			covers: [
				'SALES-AC-1',
			],
			id: 'T-1',
		},
	})

	it('prefers the report being produced over the archived ones', async () => {
		expect(
			currentReport([
				`${BOARD_DIR}/reports/T-2/gate-report.json`,
				'gate-report.json',
			]),
		).toBe('gate-report.json')
		expect(
			currentReport([
				`${BOARD_DIR}/reports/T-2/gate-report.json`,
			]),
		).toBe(`${BOARD_DIR}/reports/T-2/gate-report.json`)
		expect(
			(
				await ruleIdCoverage.run(
					contextOf({
						'gate-report.json': report,
					}),
				)
			).state,
		).toBe('fail')
		expect(
			(
				await contextRecorded.run(
					contextOf({
						'gate-report.json': report,
					}),
				)
			).state,
		).toBe('fail')
	})
})

describe('contract-delta · DLV-15, the change reaches the report', () => {
	const changed = [
		'src/orders/orders.schema.ts',
		'src/sdk/orders.ts',
	]

	it('fails a schema change the report does not list', async () => {
		expect(
			await messages(
				contractDelta,
				{
					'gate-report.json': '{"contractDelta":[]}',
					'src/orders/orders.schema.ts': '',
					'src/sdk/orders.ts': '',
				},
				changed,
			),
		).toEqual([
			expect.stringMatching(/the report's contractDelta is empty/),
		])
	})

	it('wants each entry marked breaking or not, and reads a migration too', async () => {
		expect(
			await messages(
				contractDelta,
				{
					'gate-report.json':
						'{"contractDelta":[{"kind":"field","name":"order.cancelled_at"}]}',
					'src/migrations/0002.ts': '',
				},
				[
					'src/migrations/0002.ts',
				],
			),
		).toEqual([
			expect.stringMatching(/entry 1 needs a kind, a name and `breaking`/),
		])
		expect(
			await messages(
				contractDelta,
				{
					'gate-report.json':
						'{"contractDelta":[{"kind":"field","name":"order.cancelled_at","breaking":false}]}',
					'src/migrations/0002.ts': '',
				},
				[
					'src/migrations/0002.ts',
				],
			),
		).toEqual([])
	})
})

describe('task-shape · owner, touches, evidence and one file per task', () => {
	const FOLDER = `${BOARD_DIR}/evidence/T-1`
	const image = {
		caption: 'a lista',
		file: 'evidence/T-1/list.webp',
		kind: 'image',
	}
	const found = async (files: Files) =>
		(
			await taskShape.run(
				contextOf({
					...SITE,
					...files,
				}),
			)
		).violations.map(({ message, rule }) => `${rule} ${message}`)

	it('passes a task that shows its result', async () => {
		expect(
			await found({
				...board(
					task({
						evidence: [
							image,
							{
								caption: 'criar',
								file: 'evidence/T-1/create.mp4',
								kind: 'video',
								poster: 'evidence/T-1/list.webp',
							},
						],
					}),
				),
				[`${FOLDER}/create.mp4`]: 'x',
				[`${FOLDER}/list.webp`]: 'x',
			}),
		).toEqual([])
	})

	it.each([
		[
			{
				owner: undefined,
			},
			/^BRD-7 T-1 has no owner/,
		],
		[
			{
				owner: 'ana@acme.com',
			},
			/^BRD-7 T-1 is owned by an e-mail/,
		],
		[
			{
				touches: undefined,
			},
			/^BRD-7 T-1 · touches\.apps is not a list/,
		],
		[
			{
				touches: {
					apis: [],
					apps: [],
					consumers: [],
					domains: [],
					events: [],
					schedules: [],
				},
			},
			/^BRD-7 T-1 · touches nothing/,
		],
		[
			{
				evidence: undefined,
			},
			/^BRD-7 T-1 · evidence is not a list/,
		],
		[
			{
				evidence: [
					null,
				],
			},
			/^BRD-7 T-1 · has evidence with no file/,
		],
		[
			{
				evidence: [
					{
						...image,
						kind: 'audio',
					},
				],
			},
			/is of kind "audio"/,
		],
		[
			{
				evidence: [
					{
						...image,
						kind: 'video',
					},
				],
			},
			/is no video/,
		],
		[
			{
				evidence: [
					{
						...image,
						caption: '',
					},
				],
			},
			/has no caption/,
		],
		[
			{
				evidence: [
					{
						...image,
						kind: 'gif',
					},
				],
			},
			/has no poster/,
		],
		[
			{
				evidence: [
					image,
				],
			},
			/is not a file of evidence\/T-1\//,
		],
		[
			{
				cases: [
					{
						id: 'TC-1',
						level: 'unit',
						state: 'maybe',
						test: 'src/none.test.ts',
						text: 'x',
					},
				],
			},
			/^BRD-5 T-1 · TC-1 is in state "maybe"/,
		],
	])('refuses %j', async (fields, message) => {
		expect((await found(board(task(fields))))[0]).toMatch(message)
	})

	it('refuses a test that is not there, and a delivery with a case not passed', async () => {
		const messages = await found(
			board(
				task({
					cases: [
						{
							id: 'TC-1',
							level: 'unit',
							state: 'failed',
							test: 'src/none.test.ts',
							text: 'x',
						},
					],
					status: 'done',
				}),
			),
		)

		expect(messages).toContainEqual(
			expect.stringMatching(/^BRD-5 T-1 is done and TC-1 is failed/),
		)
		expect(messages).toContainEqual(
			expect.stringMatching(/^BRD-5 T-1 · TC-1 is proved by "src\/none/),
		)
	})

	describe('a capture git does not version (HRN-60)', () => {
		const taker = mkdtempSync(join(tmpdir(), 'captures-taker-'))
		const clone = mkdtempSync(join(tmpdir(), 'captures-clone-'))

		mkdirSync(join(taker, FOLDER), {
			recursive: true,
		})
		writeFileSync(join(taker, FOLDER, 'list.webp'), 'x')

		afterAll(() => {
			for (const root of [
				taker,
				clone,
			]) {
				rmSync(root, {
					force: true,
					recursive: true,
				})
			}
		})

		const shows = (file: string) =>
			board(
				task({
					evidence: [
						{
							...image,
							file,
						},
					],
				}),
			)
		const foundIn = async (
			workingDirectory: string,
			files: Files,
			committed: Files,
		) =>
			(
				await taskShape.run({
					...contextOf({
						...SITE,
						...files,
					}),
					atHead: async (file) => committed[file],
					workingDirectory,
				})
			).violations.map(({ message }) => message)

		it('is found on the disk of who took it', async () => {
			expect(await foundIn(taker, shows(image.file), {})).toEqual([])
		})

		it('is missing there when the record names another file', async () => {
			const files = shows('evidence/T-1/other.webp')

			expect(await foundIn(taker, files, files)).toEqual([
				expect.stringMatching(/other\.webp is not a file of evidence\/T-1\//),
			])
		})

		it('is taken from the committed record in a clone, which has no captures', async () => {
			const files = shows(image.file)

			expect(await foundIn(clone, files, files)).toEqual([])
		})

		it('is missing in a clone when no commit names it', async () => {
			expect(await foundIn(clone, shows(image.file), shows('x'))).toEqual([
				expect.stringMatching(/is not a file of evidence\/T-1\//),
			])
		})
	})

	it('names the file nobody can read, and keeps reading the others', async () => {
		expect(
			await found({
				...board(task()),
				[`${BOARD_DIR}/tasks/T-2.json`]: '<<<<<<< ours',
				[`${BOARD_DIR}/tasks/T-3.json`]: JSON.stringify(
					task({
						cases: [],
						id: 'T-4',
					}),
				),
				[`${BOARD_DIR}/tasks/notes.json`]: '{}',
			}),
		).toEqual([
			expect.stringMatching(/^BRD-1 T-2\.json is not valid JSON/),
			expect.stringMatching(/^BRD-1 T-3\.json holds "T-4"/),
			expect.stringMatching(/^BRD-1 notes\.json is not named T-<n>\.json/),
		])
	})
})
