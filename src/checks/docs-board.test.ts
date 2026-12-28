import { describe, expect, it } from 'vitest'

import { boardFiles } from '@/board-files.fixture.js'
import { phasesFor } from '@/board-model.js'
import { next } from '@/next.js'
import { hashOfAll, specHashes } from '@/spec-hash.js'
import type { CheckContext } from '@/types.js'

import { boardContinuous, phaseEvidence, taskShape } from '@/checks/board.js'
import { docsIds, docsUnfilled } from '@/checks/docs-shape.js'
import {
	boardCoversSpec,
	bootstrapComplete,
	declaredIds,
	retiredIds,
} from '@/checks/harness.js'
import { unfilled } from '@/checks/unfilled.js'

type Files = Record<string, string>

function contextOf(files: Files, head?: Files): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		read: async (file) => files[file] ?? '',
		workingDirectory: '/virtual',
		...(head
			? {
					atHead: async (file: string) => head[file],
					filesAtHead: async (folder: string) =>
						Object.keys(head).filter((file) => file.startsWith(`${folder}/`)),
				}
			: {}),
	}
}

const DOCS = 'apps/blueprint/content'
const BOARD_DIR = '.board'
const SALES = `${DOCS}/domains/sales`
const HARNESS = {
	'.claude/skills/turystack-harness/SKILL.md': '# harness',
}

/** The sales domain with one entity page holding `page`. */
function docs(page: string): Files {
	return {
		[`${SALES}/index.mdx`]:
			'---\ntitle: Sales\ndescription: x\n---\n\nVendas.\n\n**Prefixo:** `SALES`.\n',
		[`${SALES}/order.mdx`]: `---\ntitle: Order\ndescription: x\n---\n\n${page}`,
	}
}

const REGISTRY = 'apps/blueprint/ids-retired.json'

/** The registry of retired ids, as `ids-retired.json` holds it. */
function registry(...ids: unknown[]): Files {
	return {
		[REGISTRY]: JSON.stringify({
			ids,
		}),
	}
}

function history(...statuses: string[]) {
	return statuses.map((status, index) => ({
		at: `2026-10-0${index + 1}`,
		by: 'harness',
		status,
	}))
}

function board(...tasks: Record<string, unknown>[]): Record<string, string> {
	return boardFiles(BOARD_DIR, {
		project: 'acme',
		schema: 'turystack.board/3',
		tasks,
	})
}

describe('a project with no docs, or none of it filled', () => {
	it('skips a repository that is not a harness project', async () => {
		const bare = contextOf({
			'src/index.ts': 'export {}',
		})

		for (const check of [
			bootstrapComplete,
			unfilled,
		]) {
			expect((await check.run(bare)).state, check.id).toBe('skipped')
		}
	})

	it('holds a harness project to its docs and its board', async () => {
		const result = await bootstrapComplete.run(contextOf(HARNESS))

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringMatching(/has no docs/),
			expect.stringMatching(/has no board/),
		])
	})

	it('names the unfilled pages, and passes once they are filled and the board exists', async () => {
		const unfilledDocs = await bootstrapComplete.run(
			contextOf({
				...HARNESS,
				...docs('{/* turystack:unfilled */}\n'),
				...board(),
			}),
		)
		const ready = await bootstrapComplete.run(
			contextOf({
				...HARNESS,
				...docs('- `SALES-AC-1` — decided\n'),
				...board(),
			}),
		)

		expect(
			unfilledDocs.violations.map((violation) => violation.message),
		).toEqual([
			expect.stringMatching(
				/1 of 2 docs page\(s\) still unfilled \(apps\/blueprint\/content\/domains\/sales\/order\.mdx\)/,
			),
		])
		expect(ready.state).toBe('pass')
	})
})

describe('what the docs declares', () => {
	it('reads table first cells and leading bullets on domain pages, and nothing else', async () => {
		const declared = await declaredIds(
			contextOf({
				...docs(
					[
						'| Id | Regra |',
						'|---|---|',
						'| `SALES-1` | um pedido enviado não é cancelado |',
						'| ~~`SALES-2`~~ | retired — absorvida por SALES-1 |',
						'| Capability | uses SALES-3 |',
						'',
						'- `SALES-AC-1` — dado, quando, então.',
						'- ~~`SALES-AC-2`~~ retired — absorvido.',
						'- o fluxo segue `SALES-AC-3`.',
						'',
						'Veja `ARC-DAT-3` e DOC-6.',
					].join('\n'),
				),
				[`${DOCS}/data-modelling/sales/order.mdx`]:
					'| SALES-9 | a modelling page owns no id |',
				[`${DOCS}/domains/_template/order.mdx`]: '| SALES-8 | not a domain |',
				[`${SALES}/order-flow.mdx`]:
					"| PAY-1 | another prefix is not this domain's |",
			}),
		)

		expect(
			[
				...declared.keys(),
			].sort(),
		).toEqual([
			'SALES-1',
			'SALES-AC-1',
		])
		expect(declared.get('SALES-1')?.file).toBe(`${SALES}/order.mdx`)
	})

	it('keeps retired ids apart, so a delivered task may still name one', async () => {
		const retired = await retiredIds(
			contextOf({
				...docs('- `SALES-AC-1` — dado, quando, então.\n'),
				...registry({
					id: 'SALES-2',
					reason: 'Absorvida.',
				}),
			}),
		)

		expect([
			...retired,
		]).toEqual([
			'SALES-2',
		])
	})

	it('still counts a retirement left struck through on a page, until it moves', async () => {
		const retired = await retiredIds(
			contextOf({
				...docs('- ~~`SALES-AC-2`~~ retired — merged\n'),
				...registry({
					id: 'SALES-2',
					reason: 'Absorvida.',
				}),
			}),
		)

		expect(
			[
				...retired,
			].sort(),
		).toEqual([
			'SALES-2',
			'SALES-AC-2',
		])
	})

	it('a struck id without the word retired still counts — fail safe', async () => {
		const declared = await declaredIds(
			contextOf(docs('| ~~`SALES-2`~~ | merged |\n')),
		)

		expect(declared.has('SALES-2')).toBe(true)
	})

	it('declares nothing for a domain whose prefix is missing', async () => {
		const declared = await declaredIds(
			contextOf({
				[`${SALES}/index.mdx`]:
					'---\ntitle: Sales\ndescription: x\n---\n\nVendas.\n',
				[`${SALES}/order.mdx`]: '| SALES-1 | x |',
			}),
		)

		expect(declared.size).toBe(0)
	})
})

describe('BRD-2 · covers cite only the docs grammar', () => {
	it('refuses an id in the old grammar, and one no domain declares', async () => {
		const files = {
			...docs('- `SALES-AC-1` — x\n'),
			...board({
				covers: [
					'SALES-AC-1',
					'SALES-R-1',
					'SALES-EVN-1',
					'XD-R-1',
				],
				history: history('open'),
				id: 'T-1',
				status: 'open',
			}),
		}
		const shape = await taskShape.run(contextOf(files))
		const covered = await boardCoversSpec.run(contextOf(files))

		expect(
			shape.violations
				.filter((violation) => violation.rule === 'BRD-2')
				.map((violation) => violation.message),
		).toEqual([
			expect.stringMatching(/"SALES-R-1", which the docs does not declare/),
			expect.stringMatching(/"SALES-EVN-1", which the docs does not declare/),
			expect.stringMatching(/"XD-R-1", which the docs does not declare/),
		])
		expect(covered.violations).toEqual([])
	})

	it('reads a task domain against the folders under apps/blueprint/content/domains', async () => {
		const result = await taskShape.run(
			contextOf({
				...docs('- `SALES-AC-1` — x\n'),
				...board(
					{
						covers: [
							'SALES-AC-1',
						],
						evidence: [],
						history: history('open'),
						id: 'T-1',
						intent: 'x',
						owner: 'Ana Lopes',
						status: 'open',
						title: 'x',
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
					},
					{
						covers: [
							'SALES-AC-1',
						],
						history: history('open'),
						id: 'T-2',
						intent: 'x',
						status: 'open',
						title: 'x',
						touches: {
							apis: [],
							apps: [],
							consumers: [],
							domains: [
								'billing',
							],
							events: [],
							schedules: [],
						},
					},
				),
			}),
		)

		expect(
			result.violations
				.filter((violation) => /domain/.test(violation.message))
				.map((violation) => violation.message),
		).toEqual([
			expect.stringMatching(
				/T-2 · touches\.domains names "billing", which has no folder under apps\/blueprint\/content\/domains\//,
			),
		])
	})
})

describe('BRD-9 · the board against the last commit', () => {
	const t1 = {
		history: history('open'),
		id: 'T-1',
		status: 'open',
	}
	const t2 = {
		history: history('open', 'doing'),
		id: 'T-2',
		status: 'doing',
	}

	it('calls a task that was committed and is gone a deletion', async () => {
		const result = await boardContinuous.run(
			contextOf(
				{
					...board(t1),
				},
				{
					...board(t1, t2),
				},
			),
		)

		expect(result.state).toBe('fail')
		expect(result.violations[0].message).toMatch(/T-2 is on the board at HEAD/)
		expect(result.summary).not.toMatch(/HEAD not readable/)
	})

	it('calls a history that no longer extends the committed one a rewrite', async () => {
		const result = await boardContinuous.run(
			contextOf(
				{
					...board({
						...t2,
						history: [
							{
								at: '2026-10-02',
								by: 'harness',
								status: 'doing',
							},
						],
					}),
				},
				{
					...board(t2),
				},
			),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringMatching(
				/history starts in doing — every task is born open/,
			),
			expect.stringMatching(/append-only/),
		])
	})

	it('accepts a board that only grew since HEAD, or a board HEAD never had', async () => {
		const grown = await boardContinuous.run(
			contextOf(
				{
					...board(t1, {
						...t2,
						history: history('open', 'doing', 'blocked'),
						status: 'blocked',
					}),
				},
				{
					...board(t1, t2),
				},
			),
		)
		const fresh = await boardContinuous.run(
			contextOf(
				{
					...board(t1),
				},
				{},
			),
		)

		expect(grown.violations).toEqual([])
		expect(fresh.violations).toEqual([])
	})

	it('refuses a reused id and a board on the old schema', async () => {
		const result = await boardContinuous.run(
			contextOf({
				...boardFiles(BOARD_DIR, {
					schema: 'turystack.board/1',
					tasks: [
						t1,
						t1,
					],
				}),
			}),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringMatching(/turystack\.board\/1/),
			expect.stringMatching(/T-1 is used by 2 tasks/),
		])
	})
})

describe('BRD-10 · the phases an impact implies', () => {
	it('derives them in execution order, from the six fields only', () => {
		expect(
			phasesFor({
				effects: [
					'event',
				],
				screens: [
					'detail',
				],
			}),
		).toEqual([
			'domain',
			'async',
			'contract',
			'e2e',
		])
		expect(
			phasesFor({
				data: [],
				scheduled: [
					'nightly',
				],
			}),
		).toEqual([
			'async',
		])
		expect(phasesFor(undefined)).toEqual([])
	})

	it('reports a delivery whose report carries no payload at all', async () => {
		const result = await phaseEvidence.run(
			contextOf({
				[`${BOARD_DIR}/reports/T-1/report.html`]: '<html></html>',
				...board({
					deliveries: [
						{
							report: 'reports/T-1/report.html',
						},
					],
					id: 'T-1',
					impact: {
						data: [
							'order: + cancelled_at',
						],
					},
					status: 'done',
				}),
			}),
		)

		expect(result.violations[0].message).toMatch(/no readable gate-report/)
	})
})

describe('the selector on a v2 board', () => {
	const overview = '- `SALES-AC-1` — a\n- `SALES-AC-2` — b\n'
	const ready = {
		approvedAt: '2026-10-01',
		approvedBy: 'ana',
		covers: [
			'SALES-AC-1',
		],
		status: 'open',
	}

	it('never offers a superseded task, and does not count it as coverage', async () => {
		const rows = await next(
			contextOf({
				...docs(overview),
				...board(
					{
						...ready,
						covers: [
							'SALES-AC-2',
						],
						id: 'T-1',
						status: 'superseded',
					},
					{
						...ready,
						id: 'T-2',
					},
				),
			}),
		)

		expect(rows.map((row) => `${row.kind}:${row.key}`)).toEqual([
			'uncovered:SALES-AC-2',
			'ready:T-2',
		])
	})

	it('holds a task whose list is unsigned, or whose dependency is not done', async () => {
		const rows = await next(
			contextOf({
				...docs(overview),
				...board(
					{
						...ready,
						approvedBy: null,
						id: 'T-1',
					},
					{
						...ready,
						covers: [
							'SALES-AC-2',
						],
						dependsOn: [
							'T-1',
						],
						id: 'T-2',
					},
				),
			}),
		)

		expect(rows.map((row) => row.evidence)).toEqual([
			'its list has not been approved by a person',
			'waits on T-1, not done yet',
		])
	})

	it("reads the HTML report's payload, and falls back to the delivery digest", async () => {
		const files = {
			...docs(overview),
		}
		const hashes = await specHashes(contextOf(files))
		const done = (specHash: string) => ({
			...ready,
			deliveries: [
				{
					report: 'reports/T-1/report.html',
					specHash,
				},
			],
			id: 'T-1',
			status: 'done',
		})
		const current = hashOfAll([
			hashes.get('SALES-AC-1') ?? '',
		])

		const fromPage = await next(
			contextOf({
				...files,
				[`${BOARD_DIR}/reports/T-1/report.html`]: `<script type="application/json" id="gate-report">${JSON.stringify(
					{
						task: {
							specHash: {
								'SALES-AC-1': 'stale-digest',
							},
						},
					},
				)}</script>`,
				...board(done(current), {
					...ready,
					covers: [
						'SALES-AC-2',
					],
					id: 'T-2',
				}),
			}),
		)
		const fresh = await next(
			contextOf({
				...files,
				...board(done(current), {
					...ready,
					covers: [
						'SALES-AC-2',
					],
					id: 'T-2',
				}),
			}),
		)
		const moved = await next(
			contextOf({
				...files,
				...board(done('0000'), {
					...ready,
					covers: [
						'SALES-AC-2',
					],
					id: 'T-2',
				}),
			}),
		)

		expect(fromPage[0]).toMatchObject({
			key: 'T-1',
			kind: 'stale',
		})
		expect(fresh.map((row) => row.key)).toEqual([
			'T-2',
		])
		expect(moved[0].evidence).toMatch(/unreadable/)
	})
})

describe('DOC-6 · docs-ids, prefix by prefix', () => {
	it('refuses a malformed prefix, a missing one and a missing index', async () => {
		const result = await docsIds.run(
			contextOf({
				[`${DOCS}/domains/billing/invoice.mdx`]: '| BIL-1 | x |',
				[`${DOCS}/domains/refunds/index.mdx`]: '**Prefixo:** `refunds`',
				[`${SALES}/index.mdx`]: 'Vendas, sem prefixo.',
			}),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringMatching(/billing has no index\.mdx/),
			expect.stringMatching(/prefix "refunds"/),
			expect.stringMatching(/sales declares no prefix/),
		])
	})

	it('names the line of an old-grammar id, and leaves law ids alone', async () => {
		const result = await docsIds.run(
			contextOf(docs('Segue ARC-DAT-3 e DOC-6.\n\nVer SALES-R-4 e XD-R-1.\n')),
		)

		expect(
			result.violations.map((violation) => [
				violation.line,
				violation.message.split(' — ')[0],
			]),
		).toEqual([
			[
				8,
				'SALES-R-4 is in the old id grammar',
			],
			[
				8,
				'XD-R-1 is in the old id grammar',
			],
		])
	})

	it('refuses a criterion declared twice across pages, and a retired one reused', async () => {
		const result = await docsIds.run(
			contextOf({
				...docs('- `SALES-AC-1` — x\n'),
				...registry({
					id: 'SALES-AC-2',
					reason: 'Absorvido por SALES-AC-1.',
					replacedBy: [
						'SALES-AC-1',
					],
				}),
				[`${SALES}/order-flow.mdx`]:
					'- `SALES-AC-1` — again\n- `SALES-AC-2` — reused\n',
			}),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringMatching(/SALES-AC-1 is declared again/),
			expect.stringMatching(
				/SALES-AC-2 is retired \(apps\/blueprint\/ids-retired\.json\) and declared again/,
			),
		])
	})

	it('accepts a retired id that appears on no page — the expected state', async () => {
		const result = await docsIds.run(
			contextOf({
				...docs('- `SALES-AC-1` — dado, quando, então.\n'),
				...registry(
					{
						id: 'SALES-AC-2',
						reason: 'Absorvido.',
						replacedBy: [
							'SALES-AC-1',
						],
					},
					{
						id: 'SALES-AC-3',
						reason: 'Saiu do produto.',
					},
					{
						id: 'SALES-AC-4',
						reason: 'Absorvido por um retirado depois.',
						replacedBy: [
							'SALES-AC-2',
						],
					},
				),
			}),
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('refuses a page that cites a retired id, naming the line and what replaced it', async () => {
		const result = await docsIds.run(
			contextOf({
				...docs(
					[
						'- `SALES-AC-1` — dado, quando, então.',
						'',
						'O fluxo segue `SALES-AC-2`.',
						'',
						'```mermaid',
						'note: SALES-3',
						'```',
					].join('\n'),
				),
				...registry(
					{
						id: 'SALES-AC-2',
						reason: 'Absorvido.',
						replacedBy: [
							'SALES-AC-1',
						],
					},
					{
						id: 'SALES-3',
						reason: 'Saiu do produto.',
					},
				),
				[`${DOCS}/overview/index.mdx`]:
					'---\ntitle: Overview\ndescription: x\n---\n\nVer SALES-3 e DOC-6.\n',
			}),
		)

		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.line,
				violation.message,
			]),
		).toEqual([
			[
				`${SALES}/order.mdx`,
				8,
				expect.stringMatching(
					/SALES-AC-2 is retired .* still cited .*cite what replaced it \(SALES-AC-1\)/,
				),
			],
			[
				`${SALES}/order.mdx`,
				11,
				expect.stringMatching(/SALES-3 is retired .* say it without the id/),
			],
			[
				`${DOCS}/overview/index.mdx`,
				6,
				expect.stringMatching(/SALES-3 is retired .* still cited/),
			],
		])
	})

	it('refuses a retirement still written on the page — it belongs in the registry', async () => {
		const result = await docsIds.run(
			contextOf(
				docs(
					'| Id | Regra |\n|---|---|\n| `SALES-1` | x |\n| ~~`SALES-2`~~ | retired — absorvida por `SALES-1` |\n',
				),
			),
		)

		expect(
			result.violations.map((violation) => [
				violation.line,
				violation.message,
			]),
		).toEqual([
			[
				9,
				expect.stringMatching(
					/SALES-2 is retired on the page .* goes to apps\/blueprint\/ids-retired\.json/,
				),
			],
		])
	})

	it('refuses an id struck through anywhere on a page, with or without retired, and history written on a rule', async () => {
		const result = await docsIds.run(
			contextOf(
				docs(
					[
						'| Id | Regra |',
						'|---|---|',
						'| `SALES-1` | Substituída por `SALES-7`: o envio limita o cancelamento. |',
						'| ~~`SALES-2`~~ | obsoleta |',
						'',
						'~~`SALES-3`~~ retired — dizia outra coisa.',
						'',
						'Salvar os preços substitui o conjunto; ~~texto~~ riscado não é id.',
					].join('\n'),
				),
			),
		)

		expect(
			result.violations.map((violation) => [
				violation.line,
				violation.message.split(' — ')[0],
			]),
		).toEqual([
			[
				8,
				'"Substituída por `SALES-7" is history on the page',
			],
			[
				9,
				'SALES-2 is struck through on the page',
			],
			[
				11,
				'SALES-3 is struck through on the page',
			],
		])
	})

	it('keeps the id of an entry it cannot fully read out of circulation, and reads a duplicate once', async () => {
		const result = await docsIds.run(
			contextOf({
				...docs('- `SALES-AC-1` — x\n\nSegue `SALES-AC-2`.\n'),
				...registry(
					{
						id: 'SALES-AC-2',
					},
					{
						id: 'SALES-AC-3',
						reason: 'x',
						replacedBy: [
							'SALES-AC-2',
						],
					},
					{
						id: 'SALES-AC-4',
						reason: 'x',
						replacedBy: [
							'SALES-AC-99',
						],
					},
					{
						id: 'SALES-AC-4',
						reason: 'again',
						replacedBy: [
							'SALES-AC-99',
						],
					},
				),
			}),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringMatching(/^SALES-AC-2 has no reason/),
			expect.stringMatching(/^SALES-AC-4 is registered twice/),
			expect.stringMatching(/^SALES-AC-4 is replaced by SALES-AC-99/),
			expect.stringMatching(/^SALES-AC-2 is retired .* still cited/),
		])
	})

	it('refuses a registry it cannot read, or entries that keep nothing out of circulation', async () => {
		const unreadable = await docsIds.run(
			contextOf({
				...docs('- `SALES-AC-1` — x\n'),
				[REGISTRY]: '{ not json',
			}),
		)
		const shapeless = await docsIds.run(
			contextOf({
				...docs('- `SALES-AC-1` — x\n'),
				[REGISTRY]: '[]',
			}),
		)
		const entries = await docsIds.run(
			contextOf({
				...docs('- `SALES-AC-1` — x\n'),
				...registry(
					'SALES-9',
					{
						id: 'sales-9',
						reason: 'x',
					},
					{
						id: 'SALES-AC-2',
					},
					{
						id: 'SALES-AC-3',
						reason: 'x',
						replacedBy: 'SALES-AC-1',
					},
					{
						id: 'SALES-AC-4',
						reason: 'x',
					},
					{
						id: 'SALES-AC-4',
						reason: 'twice',
					},
					{
						id: 'PAY-1',
						reason: 'no domain declares PAY',
					},
					{
						id: 'SALES-AC-5',
						reason: 'x',
						replacedBy: [
							'SALES-AC-5',
							'SALES-AC-77',
						],
					},
				),
			}),
		)

		expect(unreadable.violations.map((violation) => violation.message)).toEqual(
			[
				expect.stringMatching(/^is not JSON/),
			],
		)
		expect(unreadable.violations[0].file).toBe(REGISTRY)
		expect(shapeless.violations.map((violation) => violation.message)).toEqual([
			expect.stringMatching(/has no `ids` list/),
		])
		expect(entries.violations.map((violation) => violation.message)).toEqual([
			expect.stringMatching(/^entry 1 is not an object/),
			expect.stringMatching(/^entry 2 has id "sales-9"/),
			expect.stringMatching(/^SALES-AC-2 has no reason/),
			expect.stringMatching(/^SALES-AC-3 has replacedBy "SALES-AC-1"/),
			expect.stringMatching(/^SALES-AC-4 is registered twice/),
			expect.stringMatching(
				/^PAY-1 carries prefix PAY, which no domain declares/,
			),
			expect.stringMatching(/^SALES-AC-5 is replaced by itself/),
			expect.stringMatching(
				/^SALES-AC-5 is replaced by SALES-AC-77, which no page declares/,
			),
		])
	})

	it('reads a first cell that only cites an id as a reference, not a second declaration', async () => {
		const result = await docsIds.run(
			contextOf(
				docs(
					[
						'| Id | Regra |',
						'|---|---|',
						'| `SALES-1` | publicar exige um frete ativo |',
						'',
						'| Condição | Error code |',
						'|---|---|',
						'| Falta um pré-requisito de `SALES-1` | `sales.not_ready` |',
						'',
					].join('\n'),
				),
			),
		)

		expect(result.violations).toEqual([])
	})

	it('refuses a domain id declared on a page that owns none', async () => {
		const result = await docsIds.run(
			contextOf({
				...docs('- `SALES-AC-1` — x\n'),
				[`${DOCS}/data-modelling/sales/order.mdx`]:
					'| SALES-7 | declared in modelling |\n| DOC-6 | a law |',
				[`${SALES}/index.mdx`]:
					'---\ntitle: Sales\ndescription: x\n---\n\n**Prefixo:** `SALES`\n\n| SALES-8 | declared on the index |\n',
			}),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringMatching(/SALES-7 is declared on a page that owns no id/),
			expect.stringMatching(/SALES-8 is declared on a page that owns no id/),
		])
	})
})

describe('DOC-8 · docs-unfilled reads what docs:check-unfilled reads', () => {
	it('names the marker, the placeholder, an empty body, the frontmatter and an H1', async () => {
		const result = await docsUnfilled.run(
			contextOf({
				[`${SALES}/a.mdx`]:
					'---\ntitle: A\ndescription: x\n---\n\n{/* turystack:unfilled */}\nx\n',
				[`${SALES}/b.mdx`]:
					'---\ntitle: B\ndescription: x\n---\n\n__ENTITY__ x\n',
				[`${SALES}/c.mdx`]:
					'---\ntitle: C\ndescription: x\n---\n\n## Only a heading\n',
				[`${SALES}/d.mdx`]: '---\ntitle: D\n---\n\n# D\n\nx\n',
				[`${SALES}/e.mdx`]:
					'---\ntitle: E\ndescription: x\n---\n\n```sh\n# a shell comment\n```\n\nx\n',
			}),
		)

		expect(
			result.violations.map((violation) => [
				violation.file.split('/').pop(),
				violation.rule,
				violation.line,
			]),
		).toEqual([
			[
				'a.mdx',
				'DOC-8',
				6,
			],
			[
				'b.mdx',
				'DOC-8',
				6,
			],
			[
				'c.mdx',
				'DOC-8',
				1,
			],
			[
				'd.mdx',
				'DOC-3',
				1,
			],
			[
				'd.mdx',
				'DOC-3',
				5,
			],
		])
	})
})
