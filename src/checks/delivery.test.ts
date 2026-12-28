import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { contextRecorded, reportEmitted } from '@/checks/delivery.js'

function withReport(report: unknown): CheckContext {
	const files: Record<string, string> = {
		'gate-report.json': JSON.stringify(report),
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

describe('DLV-14 · the evidence written before the run', () => {
	it('waits for it, and a verdict nobody computed does not', async () => {
		const state = async (report: unknown) =>
			(await reportEmitted.run(withReport(report))).state

		expect(
			await state({
				context: [],
			}),
		).toBe('skipped')
		expect(
			await state({
				verdict: 'pass',
			}),
		).toBe('fail')
	})
})

describe('DLV-3 · the inputs a delivery was built against', () => {
	it('accepts a delivery that records every input', async () => {
		const result = await contextRecorded.run(
			withReport({
				context: [
					{
						kind: 'Capability & rules',
						source: 'apps/blueprint/content/domains/sales/order.mdx',
					},
					{
						kind: 'Domain model',
						source: 'apps/blueprint/content/data-modelling/sales/order.mdx',
					},
					{
						kind: 'API contract',
						source: 'apps/web/src/~sdk',
					},
				],
			}),
		)

		expect(result.state).toBe('pass')
	})

	it('names the input that has no recorded source', async () => {
		const result = await contextRecorded.run(
			withReport({
				context: [
					{
						kind: 'Capability & rules',
						source: 'apps/blueprint/content/domains/sales/order.mdx',
					},
					{
						kind: 'Domain model',
						source: 'apps/blueprint/content/data-modelling/sales/order.mdx',
					},
				],
			}),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining("'API contract'"),
		])
	})
})
