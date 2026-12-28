import { describe, expect, it } from 'vitest'

import { aclCoverage } from '@/checks/acl-coverage.js'

const CONTROLLER = 'apps/api/src/controllers/console/order/order.controller.ts'

async function run(source: string) {
	return aclCoverage.run({
		changed: [
			CONTROLLER,
		],
		files: [
			CONTROLLER,
		],
		async read() {
			return source
		},
		workingDirectory: '/virtual',
	})
}

describe('acl-coverage · CTL-4, a mutating route names who may call it', () => {
	it('counts only the routes, and leaves one that names no method alone', async () => {
		const result = await run(
			"export class OrderController {\n  @Inject(Clock)\n  private readonly clock: Clock\n\n  @Route({ path: ':order_id' })\n  async read() {}\n}",
		)

		expect(result.violations).toEqual([])
		expect(result.summary).toBe('1 route(s) across 1 controller(s) inspected')
	})

	it('refuses a mutating route nobody authorized, with its path or without one', async () => {
		const result = await run(
			"export class OrderController {\n  @Route({ method: 'POST' })\n  async create() {}\n\n  @Auth()\n  @Route({ method: 'DELETE', path: ':order_id' })\n  async remove() {}\n}",
		)

		expect(
			result.violations.map(({ line, message }) => [
				line,
				message.split(' — ')[0],
			]),
		).toEqual([
			[
				2,
				'POST  has no @ACL',
			],
			[
				6,
				'DELETE :order_id has no @ACL',
			],
		])
	})
})
