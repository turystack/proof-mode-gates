import { describe, expect, it } from 'vitest'

import { boardFiles } from '@/board-files.fixture.js'
import { notBootstrapped } from '@/next.js'
import type { CheckContext, CheckResult } from '@/types.js'

import {
	boardContinuous,
	phaseEvidence,
	planApproved,
	taskShape,
} from '@/checks/board.js'
import {
	boardCoversSpec,
	boardReportLinked,
	casesApproved,
	caseTestLink,
	citesToken,
	ruleIdCoverage,
	taskCases,
} from '@/checks/harness.js'
import { runChecks } from '@/checks/registry.js'
import { testBindings } from '@/checks/test-bindings.js'

/**
 * Round three of the board gates: each `describe` is one finding of the
 * independent review, its repro written as a fixture that has to fail, and
 * the clean neighbour that has to keep passing.
 */

type Files = Record<string, string>

function contextOf(
	files: Files,
	atHead?: Record<string, string>,
): CheckContext {
	return {
		...(atHead
			? {
					atHead: async (file: string) => atHead[file],
					filesAtHead: async (folder: string) =>
						Object.keys(atHead).filter((file) => file.startsWith(`${folder}/`)),
				}
			: {}),
		changed: Object.keys(files),
		files: Object.keys(files),
		read: async (file) => files[file] ?? '',
		workingDirectory: '/virtual',
	}
}

const DOCS = 'apps/blueprint/content'
const BOARD_DIR = '.board'

/** An entity page: two criteria. */
const ORDER_PAGE = [
	'---',
	'title: Order',
	'description: Um pedido e o seu cancelamento',
	'---',
	'',
	'- `SALES-AC-1` — dado um pedido pago, quando cancela, então fica cancelado.',
	'- `SALES-AC-2` — dado um pedido, quando cancela duas vezes, então uma recusa.',
	'',
].join('\n')
/** A flow page: one rule; the retired one left the page. */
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

function history(
	...steps: [
		string,
		string,
	][]
) {
	return steps.map(([status, at]) => ({
		at,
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
			'SALES-1',
		],
		deliveries: [],
		dependsOn: [],
		evidence: [],
		history: history([
			'open',
			'2026-10-01',
		]),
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

/** A task delivered on 2026-10-04 by `reports/<id>/report.html`. */
function done(id = 'T-1', overrides: Record<string, unknown> = {}) {
	return task({
		approvedAt: '2026-10-02',
		approvedBy: 'joao',
		deliveries: [
			{
				at: '2026-10-04',
				report: `reports/${id}/report.html`,
				specHash: 'abc',
			},
		],
		history: history(
			[
				'open',
				'2026-10-01',
			],
			[
				'doing',
				'2026-10-03',
			],
			[
				'done',
				'2026-10-04',
			],
		),
		id,
		status: 'done',
		...overrides,
	})
}

function board(...tasks: unknown[]) {
	return boardFiles(BOARD_DIR, {
		project: 'acme',
		schema: 'turystack.board/3',
		tasks,
	})
}

/** A gate report the runner would write for a task. */
function report(id: string, extra: Record<string, unknown> = {}) {
	return JSON.stringify({
		backend: {
			specs: [
				{
					spec: 'TC-1 · SALES-AC-1 · SALES-1 · a paid order becomes cancelled',
					test: 'src/orders/cancel.test.ts',
				},
			],
		},
		ladder: [
			{
				id: 'typecheck',
				state: 'pass',
			},
		],
		phases: [
			{
				evidence: [
					{
						file: 'src/orders/cancel.ts',
					},
				],
				phase: 'domain',
				state: 'done',
			},
		],
		schema: 'turystack.gate-report/1',
		task: {
			covers: [
				'SALES-AC-1',
				'SALES-1',
			],
			id,
		},
		...extra,
	})
}

const SITE: Files = {
	'apps/blueprint/ids-retired.json': JSON.stringify({
		ids: [
			{
				id: 'SALES-2',
				reason: 'Absorvida pela regra do pedido enviado.',
				replacedBy: [
					'SALES-1',
				],
			},
		],
	}),
	[`${DOCS}/domains/sales/cancellation.mdx`]: RULES,
	[`${DOCS}/domains/sales/index.mdx`]:
		'---\ntitle: Sales\ndescription: Vendas\n---\n\nVendas.\n\n**Prefixo:** `SALES`.\n',
	[`${DOCS}/domains/sales/order.mdx`]: ORDER_PAGE,
	'package.json': '{"name":"acme"}',
	'src/orders/cancel.test.ts': "it('TC-1', () => {})",
	'src/orders/cancel.ts': 'export {}',
}

async function messages(
	check: {
		run(context: CheckContext): Promise<CheckResult> | CheckResult
	},
	files: Files,
	atHead?: Record<string, string>,
): Promise<string[]> {
	const result = await check.run(contextOf(files, atHead))

	return result.violations.map(
		(violation) => `${violation.rule} ${violation.message}`,
	)
}

describe('P1-2 · a done task is closed by its own task’s report', () => {
	const linked = (reportFiles: Files, tasks: unknown[]) => ({
		...SITE,
		...reportFiles,
		...board(...tasks),
	})

	it('passes a delivery whose report names its task', async () => {
		expect(
			await messages(
				boardReportLinked,
				linked(
					{
						[`${BOARD_DIR}/reports/T-1/gate-report.json`]: report('T-1'),
						[`${BOARD_DIR}/reports/T-1/report.html`]: '<html></html>',
					},
					[
						done(),
					],
				),
			),
		).toEqual([])
	})

	it('refuses another task’s report, and a file that is no gate report', async () => {
		expect(
			await messages(
				boardReportLinked,
				linked(
					{
						[`${BOARD_DIR}/reports/T-1/gate-report.json`]: report('T-1'),
						[`${BOARD_DIR}/reports/T-1/report.html`]: '<html></html>',
						'package.json': '{"name":"acme"}',
					},
					[
						done(),
						done('T-2', {
							deliveries: [
								{
									at: '2026-10-04',
									report: 'reports/T-1/report.html',
								},
							],
						}),
						done('T-3', {
							deliveries: [
								{
									at: '2026-10-04',
									report: 'package.json',
								},
							],
						}),
					],
				),
			),
		).toEqual([
			expect.stringMatching(
				/^BRD-3 T-2 points at reports\/T-1\/report\.html, whose report is for T-1/,
			),
			expect.stringMatching(
				/^BRD-3 T-3 points at package\.json, which is not a gate report/,
			),
		])
	})

	it('reads every done task’s delivery for case-test-link and rule-id-coverage, each against its own task', async () => {
		const files = linked(
			{
				[`${BOARD_DIR}/reports/T-1/gate-report.json`]: report('T-1'),
				[`${BOARD_DIR}/reports/T-1/report.html`]: '<html></html>',
				// T-2's report proves nothing it promised.
				[`${BOARD_DIR}/reports/T-2/gate-report.json`]: report('T-2', {
					backend: {
						specs: [
							{
								spec: 'TC-1 · something else',
								test: 'src/orders/cancel.test.ts',
							},
						],
					},
				}),
				[`${BOARD_DIR}/reports/T-2/report.html`]: '<html></html>',
			},
			[
				done(),
				done('T-2', {
					cases: [
						{
							id: 'TC-2',
							level: 'unit',
							proves: 'SALES-AC-2',
							state: 'passed',
							text: 'twice is refused',
						},
					],
					covers: [
						'SALES-AC-2',
					],
				}),
			],
		)

		expect(await messages(caseTestLink, files)).toEqual([
			expect.stringMatching(
				/^DLV-17 T-2 · TC-2 was approved and this report proves nothing under it/,
			),
		])
		expect(await messages(ruleIdCoverage, files)).toEqual([
			'DLV-16 T-2 · the task claims SALES-AC-2 and no spec in this report cites it — claimed is not proved',
		])
	})

	it.each([
		{
			case: 'a proof with no test',
			says: /^DLV-17 T-1 · TC-1 is listed with no test/,
			spec: {
				spec: 'TC-1 · cancels',
			},
		},
		{
			case: 'a proof with no name',
			says: /^DLV-17 T-1 · TC-1 was approved and this report proves nothing under it/,
			spec: {
				test: 'src/orders/cancel.test.ts',
			},
		},
	])('refuses, in case-test-link, $case', async ({ says, spec }) => {
		const files = linked(
			{
				[`${BOARD_DIR}/reports/T-1/gate-report.json`]: report('T-1', {
					backend: {
						specs: [
							spec,
						],
					},
				}),
				[`${BOARD_DIR}/reports/T-1/report.html`]: '<html></html>',
			},
			[
				done(),
			],
		)

		expect(await messages(caseTestLink, files)).toEqual([
			expect.stringMatching(says),
		])
	})
})

describe('P1-6 · delivered work is not edited', () => {
	const files = (now: unknown) => ({
		...SITE,
		[`${BOARD_DIR}/reports/T-1/gate-report.json`]: report('T-1'),
		[`${BOARD_DIR}/reports/T-1/report.html`]: '<html></html>',
		...board(now),
	})

	it('refuses covers, impact or cases changed on a task done at HEAD', async () => {
		const head = {
			...board(done()),
		}

		expect(
			await messages(
				boardContinuous,
				files(
					done('T-1', {
						cases: [],
						impact: {
							...IMPACT,
							data: [
								'order: + note',
							],
						},
					}),
				),
				head,
			),
		).toEqual([
			'BRD-9 T-1 was done at HEAD and its impact, cases changed since — done is final; a change to delivered work is a new task',
		])
		expect(await messages(boardContinuous, files(done()), head)).toEqual([])
	})

	it('refuses an id covered now that the last delivery never claimed', async () => {
		expect(
			await messages(
				boardContinuous,
				files(
					done('T-1', {
						covers: [
							'SALES-AC-1',
							'SALES-1',
							'SALES-AC-2',
						],
					}),
				),
			),
		).toEqual([
			expect.stringMatching(
				/^BRD-9 T-1 covers SALES-AC-2, which its last delivery's report did not claim/,
			),
		])
	})
})

describe('P2-1 · one bad value never stops the structure run', () => {
	it('names a value the Board page cannot print, as a task-shape finding', async () => {
		expect(
			await messages(taskShape, {
				...SITE,
				...board(
					task({
						approvedBy: true,
					}),
				),
			}),
		).toEqual([
			'BRD-7 T-1 · approvedBy is true, not text — the Board page prints it as text',
		])
	})

	it('keeps every check running over null tasks and null cases', async () => {
		const results = await runChecks(
			contextOf({
				...SITE,
				...board(
					task({
						cases: [
							null,
						],
					}),
					null,
				),
			}),
			[
				'board-continuous',
				'board-covers-spec',
				'board-report-linked',
				'case-test-link',
				'cases-approved',
				'phase-evidence',
				'plan-approved',
				'rule-id-coverage',
				'task-cases',
				'task-shape',
			],
		)

		expect(results).toHaveLength(10)
		expect(
			results.filter((result) => /stopped on an error/.test(result.summary)),
		).toEqual([])
		expect(
			results.find((result) => result.id === 'task-shape')?.violations,
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					message:
						'T-1 · case 1 is null, not a case — a report lists cases by id',
				}),
				expect.objectContaining({
					message: expect.stringContaining('is not a task object'),
				}),
			]),
		)
	})

	it('reports a check that throws as failed, and runs the rest', async () => {
		const context = contextOf({
			...SITE,
			...board(task()),
		})
		const broken: CheckContext = {
			...context,
			read: async (file) => {
				const salesIndex = file.endsWith('/sales/index.mdx')

				if (salesIndex) {
					throw new Error('disk on fire')
				}

				return context.read(file)
			},
		}
		const results = await runChecks(broken, [
			'docs-ids',
			'board-continuous',
		])

		expect(
			results.map((result) => [
				result.id,
				result.state,
			]),
		).toEqual([
			[
				'board-continuous',
				'pass',
			],
			[
				'docs-ids',
				'fail',
			],
		])
		expect(results[1].summary).toMatch(/stopped on an error .*disk on fire/)
	})
})

describe('P2-2 · evidence has to be relevant to the phase', () => {
	const delivered = (
		evidence: unknown[],
		extra: Record<string, unknown> = {},
	) => ({
		...SITE,
		[`${BOARD_DIR}/reports/T-1/gate-report.json`]: report('T-1', {
			phases: [
				{
					evidence,
					phase: 'domain',
					state: 'done',
				},
			],
			structure: [
				{
					id: 'route-shape',
					state: 'pass',
				},
				{
					id: 'secret-scan',
					state: 'fail',
				},
			],
			...extra,
		}),
		[`${BOARD_DIR}/reports/T-1/report.html`]: '<html></html>',
		...board(done()),
	})

	it('refuses the repository, a folder holding the board, a gate not passed and a test not on disk', async () => {
		const found = await messages(
			phaseEvidence,
			delivered([
				{
					file: '.',
				},
				{
					file: './.board',
				},
				{
					gate: 'secret-scan',
				},
				{
					gate: 'gate:acl-coverage',
				},
				{
					test: 'src/orders/ghost.test.ts',
				},
			]),
		)

		expect(found).toEqual([
			expect.stringMatching(/cites file \., which is the repository/),
			expect.stringMatching(
				/cites file \.\/\.board, which is the repository \(or a folder holding the board\)/,
			),
			expect.stringMatching(
				/cites gate secret-scan, which this report does not show as passed/,
			),
			expect.stringMatching(
				/cites gate gate:acl-coverage, which this report does not show as passed/,
			),
			expect.stringMatching(
				/cites test src\/orders\/ghost\.test\.ts, which no spec in the report lists/,
			),
			expect.stringMatching(/the domain phase is done with no evidence/),
		])
	})

	it('refuses a listed test that is not in the repository', async () => {
		expect(
			await messages(
				phaseEvidence,
				delivered(
					[
						{
							test: 'src/orders/listed-only.test.ts',
						},
					],
					{
						backend: {
							specs: [
								{
									spec: 'TC-1 · SALES-AC-1 · SALES-1',
									test: 'src/orders/listed-only.test.ts',
								},
							],
						},
					},
				),
			),
		).toEqual([
			expect.stringMatching(
				/cites test src\/orders\/listed-only\.test\.ts, which is not in the repository/,
			),
			expect.stringMatching(/the domain phase is done with no evidence/),
		])
	})

	it('accepts a passed gate, a real test and a file the phase produced', async () => {
		expect(
			await messages(
				phaseEvidence,
				delivered([
					{
						gate: 'gate:route-shape',
					},
					{
						gate: 'typecheck',
					},
					{
						test: 'src/orders/cancel.test.ts',
					},
					{
						file: 'src/orders',
					},
				]),
			),
		).toEqual([])
	})
})

describe('P2-9 · manual harness laws are never reported as gated', () => {
	it('lists none of HRN-15, HRN-16, HRN-20, HRN-22, HRN-23 in a rules array', () => {
		const rules = [
			boardCoversSpec,
			casesApproved,
			ruleIdCoverage,
			taskCases,
		].flatMap((check) => check.rules)

		for (const manual of [
			'HRN-15',
			'HRN-16',
			'HRN-20',
			'HRN-22',
			'HRN-23',
		]) {
			expect(rules).not.toContain(manual)
		}
	})
})

describe('P2-13 · signatures, cycles, deliveries and case tokens', () => {
	it('refuses a blank signature', async () => {
		expect(
			await messages(planApproved, {
				...SITE,
				...board(
					done('T-1', {
						approvedBy: '  ',
					}),
				),
			}),
		).toEqual([
			'BRD-8 T-1 · is done and nobody approved the list it is on — the change started before anyone said it was the right one',
		])
	})

	it('refuses a dependency cycle, and a dependency on a superseded task', async () => {
		expect(
			await messages(taskShape, {
				...SITE,
				...board(
					task({
						dependsOn: [
							'T-2',
						],
					}),
					task({
						cases: [],
						dependsOn: [
							'T-1',
						],
						id: 'T-2',
					}),
					task({
						cases: [],
						dependsOn: [
							'T-4',
						],
						id: 'T-3',
					}),
					task({
						cases: [],
						history: history(
							[
								'open',
								'2026-10-01',
							],
							[
								'superseded',
								'2026-10-02',
							],
						),
						id: 'T-4',
						status: 'superseded',
						supersededBy: 'T-3',
					}),
				),
			}),
		).toEqual([
			'BRD-7 T-3 depends on T-4, which is superseded and will never be done — depend on T-3, the task that carries its work now',
			'BRD-7 T-1 → T-2 → T-1 — a dependency cycle: each waits for the other to be done, so none of them can start',
		])
	})

	it('refuses a delivery on a task that is not done, and one dated before the work started', async () => {
		const files = {
			...SITE,
			[`${BOARD_DIR}/reports/T-1/gate-report.json`]: report('T-1'),
			[`${BOARD_DIR}/reports/T-1/report.html`]: '<html></html>',
		}

		expect(
			await messages(boardReportLinked, {
				...files,
				...board(
					task({
						deliveries: [
							{
								at: '2026-10-04',
								report: 'reports/T-1/report.html',
							},
						],
					}),
				),
			}),
		).toEqual([
			'BRD-3 T-1 is open and carries a delivery — a delivery closes a task, so only a done task has one',
		])
		expect(
			await messages(boardReportLinked, {
				...files,
				...board(
					done('T-1', {
						deliveries: [
							{
								at: '2026-09-01',
								report: 'reports/T-1/report.html',
							},
						],
					}),
				),
			}),
		).toEqual([
			'BRD-3 T-1 has a delivery on 2026-09-01, before work on it started (2026-10-03) — a delivery reports work that was done',
		])
	})

	it('reads TC-1.1 as another token than TC-1, and a sentence end as the same', () => {
		expect(citesToken('proves TC-1.1 only', 'TC-1')).toBe(false)
		expect(citesToken('proves TC-1.', 'TC-1')).toBe(true)
		expect(citesToken('TC-1 · SALES-AC-1', 'TC-1')).toBe(true)
	})
})

describe('P2-15 · next on a day-one docs', () => {
	it('says the docs is not written while pages are unfilled and the board is empty', async () => {
		const context = contextOf({
			[`${DOCS}/domains/sales/rules.mdx`]:
				'---\ntitle: R\ndescription: d\n---\n\n{/* turystack:unfilled */}\n\n> ⛔ **Not filled in.**\n',
			...board(),
		})

		expect(await notBootstrapped(context)).toMatch(
			/^the docs is not written yet — 1 page\(s\) still unfilled \(apps\/blueprint\/content\/domains\/sales\/rules\.mdx\)/,
		)
	})

	it('says nothing once the board has a task, or the docs declares ids', async () => {
		expect(
			await notBootstrapped(
				contextOf({
					...SITE,
					...board(),
				}),
			),
		).toBeUndefined()
		expect(
			await notBootstrapped(
				contextOf({
					...SITE,
					...board(task()),
				}),
			),
		).toBeUndefined()
	})
})

describe('test-bindings · an installed skill page is not the product', () => {
	it('does not apply the upload binding for a skill file named after uploads', async () => {
		const result = await testBindings.run(
			contextOf({
				'.claude/skills/turystack-frontend-pattern/16-file-uploads.md':
					'# uploads',
				'package.json': '{}',
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('does not apply it for a docs page that describes an upload', async () => {
		const result = await testBindings.run(
			contextOf({
				'apps/blueprint/content/domains/storage/signed-upload.mdx': '# upload',
				'package.json': '{}',
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('still applies it to the project’s own upload code', async () => {
		const result = await testBindings.run(
			contextOf({
				'src/upload/upload.handler.ts': 'export {}',
			}),
		)

		expect(result.violations.map((violation) => violation.rule)).toContain(
			'UPL-4',
		)
	})
})

describe('round 4 · what the third review still got through', () => {
	it('P2-a — who approved delivered work, and its delivery hash, are frozen', async () => {
		const before = done()

		expect(
			await messages(
				boardContinuous,
				{
					...SITE,
					...board(
						done('T-1', {
							approvedBy: 'someone-else',
							deliveries: [
								{
									at: '2026-10-04',
									report: 'reports/T-1/report.html',
									specHash: 'rewritten',
								},
							],
							title: 'Renamed',
						}),
					),
				},
				{
					...board(before),
				},
			),
		).toEqual([
			expect.stringMatching(/a delivery recorded at HEAD was changed/),
			expect.stringMatching(/done at HEAD and its title, approvedBy changed/),
		])
	})

	it('a delivery whose report ended red is refused', async () => {
		const files = {
			...SITE,
			[`${BOARD_DIR}/reports/T-1/gate-report.json`]: JSON.stringify({
				ladder: [
					{
						id: 'typecheck',
						state: 'pass',
					},
					{
						id: 'test',
						state: 'fail',
					},
				],
				schema: 'turystack.gate-report/1',
				task: {
					covers: [
						'SALES-1',
					],
					id: 'T-1',
				},
			}),
			[`${BOARD_DIR}/reports/T-1/report.html`]: '<html></html>',
			...board(done()),
		}

		expect(await messages(boardReportLinked, files)).toEqual([
			expect.stringMatching(/whose test rung is red/),
		])
	})

	it('P2-b — a delivery whose report claims no covers is refused', async () => {
		const files = {
			...SITE,
			[`${BOARD_DIR}/reports/T-1/gate-report.json`]: JSON.stringify({
				schema: 'turystack.gate-report/1',
				task: {
					id: 'T-1',
				},
			}),
			[`${BOARD_DIR}/reports/T-1/report.html`]: '<html></html>',
			...board(done()),
		}

		expect(await messages(boardReportLinked, files)).toEqual([
			expect.stringMatching(/claims no `task.covers`/),
		])
	})
})
