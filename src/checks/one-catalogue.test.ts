import { describe, expect, it } from 'vitest'

import { oneCatalogue } from '@/checks/one-catalogue.js'

const run = (file: string, prefix: string) =>
	oneCatalogue.run({
		changed: [],
		files: [
			file,
		],
		read: async () =>
			`export const exceptions = createExceptions((e) => e.module('${prefix}', { conflict: ['taken'] }))\n`,
		workingDirectory: '/virtual',
	})

describe('ARC-ERR-1 · gate:one-catalogue', () => {
	it('passes a kebab-case domain publishing its name in snake_case', async () => {
		const result = await run(
			'domains/order-item/src/support/order-item.exceptions.ts',
			'order_item',
		)

		expect(result.state).toBe('pass')
	})

	it("refuses the kebab-case spelling and another domain's name", async () => {
		for (const prefix of [
			'order-item',
			'order',
		]) {
			const result = await run(
				'domains/order-item/src/support/order-item.exceptions.ts',
				prefix,
			)

			expect(result.state).toBe('fail')
			expect(result.violations[0]?.message).toContain(
				"the prefix is the domain's name in snake_case, 'order_item'",
			)
		}
	})

	const runAll = (files: Record<string, string>) =>
		oneCatalogue.run({
			changed: [],
			files: Object.keys(files),
			read: async (file) => files[file] ?? '',
			workingDirectory: '/virtual',
		})
	const catalogue = "createExceptions((e) => e.module('order', {}))"

	it('refuses a catalogue outside a domain, and a second one of a domain', async () => {
		const result = await runAll({
			'apps/api/src/api.exceptions.ts': catalogue,
			'domains/order/src/support/order.exceptions.test.ts': catalogue,
			'domains/order/src/support/order.exceptions.ts': catalogue,
			'domains/order/src/support/refund.exceptions.ts': catalogue,
			'README.md': catalogue,
		})

		expect(result.violations.map(({ file }) => file)).toEqual([
			'apps/api/src/api.exceptions.ts',
			'domains/order/src/support/refund.exceptions.ts',
		])
		expect(result.violations[1]?.message).toContain('already published by')
	})

	it('warns while a project raises no error of its own, and skips an empty one', async () => {
		expect(
			(
				await runAll({
					'domains/order/src/index.ts': '',
				})
			).state,
		).toBe('warn')
		expect((await runAll({})).state).toBe('skipped')
	})
})
