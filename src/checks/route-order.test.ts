import { describe, expect, it } from 'vitest'

import { firstOutOfOrder, routeOrder } from '@/checks/route-order.js'

const FILE = 'apps/api/src/controllers/console/order/order.controller.ts'

function run(methods: string[], file = FILE) {
	const source = methods
		.map(
			(method) => `  @Route({ method: '${method}', path: 'orders' })\n  a() {}`,
		)
		.join('\n')

	return routeOrder.run({
		changed: [],
		files: [
			file,
		],
		read: async () => source,
		workingDirectory: '/virtual',
	})
}

describe('CTL-5 · gate:route-order', () => {
	it('passes a controller listed GET → POST → PUT → PATCH → DELETE, a method repeated', async () => {
		const result = await run([
			'GET',
			'GET',
			'POST',
			'PUT',
			'PATCH',
			'DELETE',
		])

		expect(result.state).toBe('pass')
	})

	it('names the first endpoint out of order, on its line', async () => {
		const result = await run([
			'POST',
			'GET',
			'DELETE',
			'PATCH',
		])

		expect(result.violations).toEqual([
			{
				file: FILE,
				line: 3,
				message:
					'GET appears after POST — endpoints are listed GET → POST → PUT → PATCH → DELETE',
				rule: 'CTL-5',
			},
		])
	})

	it('gives no place to a method the order does not list', () => {
		expect(
			firstOutOfOrder([
				'POST',
				'HEAD',
				'DELETE',
			]),
		).toBe(-1)
		expect(
			firstOutOfOrder([
				'DELETE',
				'HEAD',
				'GET',
			]),
		).toBe(2)
	})

	it('has nothing to read without a controller', async () => {
		const result = await run(
			[
				'POST',
				'GET',
			],
			'apps/api/src/order.service.ts',
		)

		expect(result.state).toBe('skipped')
	})
})
