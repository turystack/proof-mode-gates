import { describe, expect, it } from 'vitest'

import { boardFiles } from '@/board-files.fixture.js'
import { LEDGER_FILE, next } from '@/next.js'
import {
	fingerprint,
	hashOf,
	hashOfAll,
	specHashes,
	specHashesFor,
} from '@/spec-hash.js'
import type { CheckContext } from '@/types.js'

type Project = Record<string, string>

/** The sales domain's page: where the prefix every id carries is declared. */
const INDEX = 'apps/blueprint/content/domains/sales/index.mdx'

/** A project, with the sales domain's index unless the test brings its own. */
function contextOf(given: Project): CheckContext {
	const files: Project = {
		[INDEX]: '---\ntitle: Sales\ndescription: x\n---\n\n**Prefixo:** `SALES`\n',
		...given,
	}

	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

const SPEC = 'apps/blueprint/content/domains/sales/order.mdx'
const OVERVIEW = 'apps/blueprint/content/overview/index.mdx'
const REPORT = '.board/reports/t-4.json'
const LEDGER = `.board/${LEDGER_FILE}`
const NOW = new Date('2026-08-25T12:00:00.000Z')

/** An entity page declaring the given rows. */
function spec(rules: string[]): string {
	return [
		'---',
		'title: Order',
		'description: x',
		'---',
		'',
		'| AC | Given / When / Then |',
		'|---|---|',
		...rules,
		'',
	].join('\n')
}

function board(tasks: unknown[]): Record<string, string> {
	return boardFiles('.board', {
		project: 'acme',
		tasks,
	})
}

const RULES = [
	'| SALES-AC-1 | a delivered order refuses cancellation |',
	'| SALES-AC-2 | a pending order cancels |',
]

describe('T1 · a decision carries a digest of what it says', () => {
	it('is short, and stable for the same text', () => {
		expect(fingerprint('a', 'b')).toHaveLength(12)
		expect(fingerprint('a', 'b')).toBe(fingerprint('a', 'b'))
	})

	it('separates the parts, so two joinings are not one digest', () => {
		expect(fingerprint('a', 'b')).not.toBe(fingerprint('ab'))
	})

	it('digests one declaration from its lines, and nothing else about it', () => {
		const lines = [
			'| SALES-AC-1 | a delivered order refuses cancellation |',
		]

		// The file a declaration was found in is not part of what it says: moving
		// a decision between two spec sections must not read as rewording it.
		expect(
			hashOf({
				file: 'one.md',
				lines,
			}),
		).toBe(
			hashOf({
				file: 'another.md',
				lines,
			}),
		)
		expect(
			hashOf({
				file: 'one.md',
				lines,
			}),
		).toBe(fingerprint(...lines))
	})

	it('digests a whole claim from the parts, in the order it was given', () => {
		expect(
			hashOfAll([
				'a',
				'b',
			]),
		).toBe(fingerprint('a', 'b'))
		expect(
			hashOfAll([
				'b',
				'a',
			]),
		).not.toBe(
			hashOfAll([
				'a',
				'b',
			]),
		)
	})

	it('gives a task the digest of the decisions it claims', async () => {
		const files = {
			...board([
				{
					approvedAt: '2026-10-01',
					approvedBy: 'ana',
					covers: [
						'SALES-AC-1',
						'SALES-AC-2',
					],
					id: 'T-1',
					status: 'open',
				},
			]),
			[SPEC]: spec(RULES),
		}
		const hashes = await specHashes(contextOf(files))
		const rows = await next(contextOf(files))

		expect(rows[0].contentHash).toBe(
			hashOfAll([
				hashes.get('SALES-AC-1') ?? '',
				hashes.get('SALES-AC-2') ?? '',
			]),
		)
	})

	it('digests the ids the project declared, not the laws its pages cite', async () => {
		const hashes = await specHashes(
			contextOf({
				[OVERVIEW]:
					'| DOC-6 | a law the docs cites |\n| SALES-AC-9 | not a domain page |',
				[SPEC]: spec([
					...RULES,
					'| ~~SALES-AC-7~~ | retired — merged into SALES-AC-1 |',
					'Prose that mentions SALES-AC-8 declares nothing.',
				]),
			}),
		)

		expect([
			...hashes.keys(),
		]).toEqual([
			'SALES-AC-1',
			'SALES-AC-2',
		])
	})

	it('moves when the decision is reworded, and only then', async () => {
		const before = await specHashes(
			contextOf({
				[SPEC]: spec(RULES),
			}),
		)
		const untouched = await specHashes(
			contextOf({
				[SPEC]: `${spec(RULES)}\n\nsome prose nobody indexed\n`,
			}),
		)
		const reworded = await specHashes(
			contextOf({
				[SPEC]: spec([
					'| SALES-AC-1 | a delivered order refuses, and says to return it |',
					RULES[1],
				]),
			}),
		)

		expect(untouched.get('SALES-AC-1')).toBe(before.get('SALES-AC-1'))
		expect(reworded.get('SALES-AC-1')).not.toBe(before.get('SALES-AC-1'))
		expect(reworded.get('SALES-AC-2')).toBe(before.get('SALES-AC-2'))
	})

	it('takes the prose that follows a row, not just the row naming the id', async () => {
		const heading = (closing: string) =>
			[
				'## Cancel',
				'',
				'| SALES-AC-4 | a delivered order refuses cancellation |',
				'',
				closing,
				'',
				'## Create',
				'',
				'| SALES-AC-5 | a pending order cancels |',
				'',
			].join('\n')

		const before = await specHashes(
			contextOf({
				[SPEC]: heading('The message names return.'),
			}),
		)
		const after = await specHashes(
			contextOf({
				[SPEC]: heading('The message names refund.'),
			}),
		)

		// The row naming SALES-AC-4 never changed. Hashing only that line would call
		// this proved, which is the failure the block unit exists to prevent.
		expect(after.get('SALES-AC-4')).not.toBe(before.get('SALES-AC-4'))
		expect(after.get('SALES-AC-5')).toBe(before.get('SALES-AC-5'))
	})

	it('stops one decision at the next, so a table row is its own block', async () => {
		const before = await specHashes(
			contextOf({
				[SPEC]: spec(RULES),
			}),
		)
		const after = await specHashes(
			contextOf({
				[SPEC]: spec([
					RULES[0],
					'| SALES-AC-2 | a pending order cancels, and refunds |',
				]),
			}),
		)

		expect(after.get('SALES-AC-1')).toBe(before.get('SALES-AC-1'))
		expect(after.get('SALES-AC-2')).not.toBe(before.get('SALES-AC-2'))
	})

	it('omits a claimed id the spec never declared, rather than digesting nothing', async () => {
		const claimed = await specHashesFor(
			contextOf({
				[SPEC]: spec(RULES),
			}),
			[
				'SALES-AC-1',
				'SALES-AC-404',
			],
		)

		expect(Object.keys(claimed)).toEqual([
			'SALES-AC-1',
		])
	})
})

describe('T2 · what is open is derived, not remembered', () => {
	it('has nothing to select from without a board', async () => {
		expect(
			await next(
				contextOf({
					[SPEC]: spec(RULES),
				}),
			),
		).toEqual([])
	})

	it('names a declared id no task schedules', async () => {
		const rows = await next(
			contextOf({
				...board([
					{
						approvedAt: '2026-10-01',
						approvedBy: 'ana',
						covers: [
							'SALES-AC-1',
						],
						id: 'T-1',
						status: 'open',
					},
				]),
				[SPEC]: spec(RULES),
			}),
		)

		expect(rows[0]).toMatchObject({
			actionable: true,
			key: 'SALES-AC-2',
			kind: 'uncovered',
		})
	})

	it('offers a task whose cases a person approved', async () => {
		const rows = await next(
			contextOf({
				...board([
					{
						approvedAt: '2026-10-01',
						approvedBy: 'ana',
						covers: [
							'SALES-AC-1',
							'SALES-AC-2',
						],
						id: 'T-1',
						status: 'open',
					},
				]),
				[SPEC]: spec(RULES),
			}),
		)

		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({
			actionable: true,
			key: 'T-1',
			kind: 'ready',
		})
		expect(rows[0].evidence).toContain('ana')
	})

	it('holds back a task nobody approved, and one already in flight', async () => {
		const rows = await next(
			contextOf({
				...board([
					{
						covers: [
							'SALES-AC-1',
						],
						id: 'T-1',
						status: 'open',
					},
					{
						approvedAt: '2026-10-01',
						approvedBy: 'ana',
						covers: [
							'SALES-AC-2',
						],
						id: 'T-2',
						status: 'doing',
					},
				]),
				[SPEC]: spec(RULES),
			}),
		)

		expect(rows.map((row) => row.actionable)).toEqual([
			false,
			false,
		])
		expect(rows.every((row) => row.kind === 'waiting')).toBe(true)
		expect(rows[0].evidence).toBe('its list has not been approved by a person')
		expect(rows[1].evidence).toContain('doing')
	})

	const done = (report: string | null) => [
		{
			approvedAt: '2026-10-01',
			approvedBy: 'ana',
			covers: [
				'SALES-AC-1',
				'SALES-AC-2',
			],
			deliveries: report
				? [
						{
							at: '2026-10-04',
							report,
						},
					]
				: [],
			id: 'T-4',
			status: 'done',
		},
	]

	it('says nothing about a proved task whose decisions have not moved', async () => {
		const files = {
			...board(done('reports/t-4.json')),
			[SPEC]: spec(RULES),
		}
		const hashes = await specHashes(contextOf(files))

		const rows = await next(
			contextOf({
				...files,
				[REPORT]: JSON.stringify({
					task: {
						specHash: {
							'SALES-AC-1': hashes.get('SALES-AC-1'),
							'SALES-AC-2': hashes.get('SALES-AC-2'),
						},
					},
				}),
			}),
		)

		expect(rows).toEqual([])
	})

	it('flags the proved task whose decision was reworded afterwards', async () => {
		const before = await specHashes(
			contextOf({
				[SPEC]: spec(RULES),
			}),
		)

		const rows = await next(
			contextOf({
				...board(done('reports/t-4.json')),
				[REPORT]: JSON.stringify({
					task: {
						specHash: {
							'SALES-AC-1': before.get('SALES-AC-1'),
							'SALES-AC-2': before.get('SALES-AC-2'),
						},
					},
				}),
				[SPEC]: spec([
					'| SALES-AC-1 | a delivered order refuses, and says to return it |',
					RULES[1],
				]),
			}),
		)

		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({
			actionable: true,
			key: 'T-4',
			kind: 'stale',
		})
		expect(rows[0].evidence).toContain('SALES-AC-1')
		expect(rows[0].evidence).not.toContain('SALES-AC-2')
	})

	it('refuses to call a report fresh when it recorded no digest', async () => {
		const rows = await next(
			contextOf({
				...board(done('reports/t-4.json')),
				[REPORT]: JSON.stringify({
					task: {
						covers: [
							'SALES-AC-1',
						],
					},
				}),
				[SPEC]: spec(RULES),
			}),
		)

		expect(rows[0]).toMatchObject({
			actionable: false,
			key: 'T-4',
			kind: 'unproven',
		})
		expect(rows[0].evidence).toContain('SALES-AC-1')
	})

	it('says so when the report a done task points at cannot be read', async () => {
		const missing = await next(
			contextOf({
				...board(done('reports/t-4.json')),
				[SPEC]: spec(RULES),
			}),
		)
		const unnamed = await next(
			contextOf({
				...board(done(null)),
				[SPEC]: spec(RULES),
			}),
		)
		const broken = await next(
			contextOf({
				...board(done('reports/t-4.json')),
				[REPORT]: '{ not json',
				[SPEC]: spec(RULES),
			}),
		)

		for (const rows of [
			missing,
			unnamed,
			broken,
		]) {
			expect(rows[0]).toMatchObject({
				actionable: false,
				kind: 'unproven',
			})
		}
	})

	it('puts what can be picked up above what cannot', async () => {
		const rows = await next(
			contextOf({
				...board([
					{
						covers: [
							'SALES-AC-2',
						],
						id: 'T-2',
						status: 'open',
					},
					{
						approvedAt: '2026-10-01',
						approvedBy: 'ana',
						covers: [
							'SALES-AC-1',
						],
						id: 'T-1',
						status: 'open',
					},
				]),
				[SPEC]: spec([
					...RULES,
					'| SALES-AC-9 | refunds are manual |',
				]),
			}),
		)

		expect(rows.map((row) => row.kind)).toEqual([
			'uncovered',
			'ready',
			'waiting',
		])
		expect(rows[0].key).toBe('SALES-AC-9')
	})

	it('falls back to a label when a task carries no id', async () => {
		const rows = await next(
			contextOf({
				...board([
					{
						covers: [
							'SALES-AC-1',
							'SALES-AC-2',
						],
						title: 'cancel an order',
					},
				]),
				[SPEC]: spec(RULES),
			}),
		)

		expect(rows[0].key).toBe('cancel an order')
	})
})

describe('T3 · a task that keeps failing stops being offered', () => {
	const ready = (extra: Record<string, unknown> = {}) => ({
		...board([
			{
				approvedAt: '2026-10-01',
				approvedBy: 'ana',
				covers: [
					'SALES-AC-1',
					'SALES-AC-2',
				],
				id: 'T-1',
				status: 'open',
			},
		]),
		[SPEC]: spec(RULES),
		...extra,
	})

	const ledger = (failCount: number, failedAt: Date) =>
		JSON.stringify({
			'T-1': {
				failCount,
				failedAt: failedAt.toISOString(),
				failedOn: 'typecheck',
				firstSeen: failedAt.toISOString(),
				lastSeen: failedAt.toISOString(),
			},
		})

	it('still offers a task that has failed once, and says so', async () => {
		const rows = await next(
			contextOf(
				ready({
					[LEDGER]: ledger(1, NOW),
				}),
			),
			{
				now: NOW,
			},
		)

		expect(rows[0]).toMatchObject({
			actionable: true,
			kind: 'ready',
		})
		expect(rows[0].evidence).toContain('1 failed run(s)')
		expect(rows[0].evidence).toContain('typecheck')
	})

	it('holds back a task in backoff, and says when it comes back', async () => {
		const rows = await next(
			contextOf(
				ready({
					[LEDGER]: ledger(3, NOW),
				}),
			),
			{
				now: NOW,
			},
		)

		expect(rows[0]).toMatchObject({
			actionable: false,
			kind: 'waiting',
		})
		expect(rows[0].evidence).toContain('backing off until')
	})

	it('offers it again once the cooldown has passed', async () => {
		const rows = await next(
			contextOf(
				ready({
					[LEDGER]: ledger(3, new Date(NOW.getTime() - 7 * 3_600_000)),
				}),
			),
			{
				now: NOW,
			},
		)

		expect(rows[0]).toMatchObject({
			actionable: true,
			kind: 'ready',
		})
	})

	it('reads a broken ledger as no history rather than as no work', async () => {
		const rows = await next(
			contextOf(
				ready({
					[LEDGER]: '{ not json',
				}),
			),
			{
				now: NOW,
			},
		)

		expect(rows[0]).toMatchObject({
			actionable: true,
			kind: 'ready',
		})
		expect(rows[0].evidence).not.toContain('failed run')
	})
})

describe('a delivery, by its parts', () => {
	const project = (task: Record<string, unknown>) =>
		contextOf({
			...board([
				{
					cases: [
						{
							id: 'TC-1',
						},
					],
					covers: [
						'SALES-AC-1',
					],
					id: 'T-1',
					impact: {
						operations: [
							'cancel',
						],
						screens: [
							'order',
						],
					},
					...task,
				},
			]),
			[SPEC]: spec(RULES.slice(0, 1)),
		})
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

	it('says which parts may start', async () => {
		expect(
			await next(
				project({
					mode: 'together',
					status: 'open',
					subtasks: parts(),
				}),
			),
		).toEqual([
			expect.objectContaining({
				actionable: true,
				evidence:
					'made together with the person · contract ready to start · may start too: frontend-draft · covers SALES-AC-1',
			}),
		])
		expect(
			await next(
				project({
					approvedAt: '2026-10-01',
					approvedBy: 'Ana',
					mode: 'talk',
					status: 'doing',
					subtasks: parts('done', 'doing'),
				}),
			),
		).toEqual([
			expect.objectContaining({
				evidence: expect.stringContaining('may start: backend'),
			}),
		])
	})

	it('puts the contracts that may start first, and says what holds the rest', async () => {
		const parted = (id: string, change: Record<string, unknown> = {}) => ({
			approvedAt: '2026-10-01',
			approvedBy: 'Ana',
			cases: [
				{
					id: 'TC-1',
				},
			],
			covers: [
				'SALES-AC-1',
			],
			id,
			impact: {
				operations: [
					'cancel',
				],
			},
			mode: 'talk',
			status: 'open',
			subtasks: [
				'contract',
				'backend',
			].map((part) => ({
				part,
				status: 'open',
			})),
			...change,
		})
		const rowsOf = async (...tasks: Record<string, unknown>[]) =>
			(
				await next(
					contextOf({
						...board(tasks),
						[SPEC]: spec(RULES.slice(0, 1)),
					}),
				)
			).map(({ evidence, key, kind }) => `${key} ${kind} ${evidence}`)
		const flat = {
			mode: undefined,
			subtasks: undefined,
		}

		expect(
			await rowsOf(
				parted('T-1', {
					...flat,
					designValidatedAt: '2026-10-01',
					designValidatedBy: 'Ana',
				}),
				parted('T-2', {
					dependsOn: [
						'T-1',
					],
				}),
				parted('T-3', {
					...flat,
					dependsOn: [
						'T-1',
					],
					designValidatedAt: '2026-10-01',
					designValidatedBy: 'Ana',
				}),
			),
		).toEqual([
			'T-2 ready approved by Ana · contract ready to start · backend after T-1 · covers SALES-AC-1',
			'T-1 ready approved by Ana · covers SALES-AC-1',
			'T-3 waiting waits on T-1, not done yet',
		])

		// Its contract is done, so nothing of it may start before T-1.
		expect(
			await rowsOf(
				parted('T-1'),
				parted('T-2', {
					dependsOn: [
						'T-1',
					],
					status: 'doing',
					subtasks: [
						{
							part: 'contract',
							status: 'done',
						},
						{
							part: 'backend',
							status: 'open',
						},
					],
				}),
			),
		).toEqual([
			expect.stringMatching(/^T-1 ready .* contract ready to start · covers/),
			expect.stringMatching(
				/^T-2 waiting .*in the way · backend after T-1 code$/,
			),
		])
	})

	it('waits for the yes when the person only talks', async () => {
		expect(
			await next(
				project({
					mode: 'talk',
					status: 'open',
					subtasks: parts(),
				}),
			),
		).toEqual([
			expect.objectContaining({
				evidence: 'its list has not been approved by a person',
				kind: 'waiting',
			}),
		])
	})
})
