import { describe, expect, it } from 'vitest'

import {
	contractFormOf,
	decisionProblems,
	isKeptRoute,
	projectDecisions,
} from '@/checks/project-decisions.js'

const contextOf = (manifest?: unknown) => {
	const files: Record<string, string> =
		manifest === undefined
			? {}
			: {
					'package.json':
						typeof manifest === 'string' ? manifest : JSON.stringify(manifest),
				}

	return {
		changed: [],
		files: Object.keys(files),
		read: async (file: string) => files[file] ?? '',
		workingDirectory: '/virtual',
	}
}

describe('project decisions', () => {
	it('writes both route syntaxes in the contract form', () => {
		expect(contractFormOf('/sellers/:seller_id/balance/')).toBe(
			'sellers/{seller_id}/balance',
		)
		expect(contractFormOf('subscriptions/:subscription_id::cancel')).toBe(
			'subscriptions/{subscription_id}:cancel',
		)
		expect(contractFormOf('subscriptions/{subscription_id}:cancel')).toBe(
			'subscriptions/{subscription_id}:cancel',
		)
	})

	it('covers the kept path and what is beneath it, never a sibling that shares its prefix', async () => {
		const decisions = await projectDecisions(
			contextOf({
				turystack: {
					routeExceptions: [
						{
							gates: [
								'route-shape',
							],
							path: 'sellers/:seller_id/balance',
							reason: 'kept',
						},
					],
				},
			}),
		)

		expect(
			isKeptRoute(decisions, 'route-shape', 'sellers/{seller_id}/balance'),
		).toBe(true)
		expect(
			isKeptRoute(
				decisions,
				'route-shape',
				'sellers/:seller_id/balance/impact',
			),
		).toBe(true)
		expect(
			isKeptRoute(
				decisions,
				'route-shape',
				'sellers/{seller_id}/balance:refresh',
			),
		).toBe(true)
		expect(
			isKeptRoute(decisions, 'route-shape', 'sellers/{seller_id}/balances'),
		).toBe(false)
		expect(
			isKeptRoute(
				decisions,
				'action-permission',
				'sellers/{seller_id}/balance',
			),
		).toBe(false)
	})

	it('reads nothing from a project with no manifest, or one it cannot parse', async () => {
		for (const manifest of [
			undefined,
			'{ not json',
			{
				name: 'no-turystack',
			},
		]) {
			const decisions = await projectDecisions(contextOf(manifest))

			expect(decisions.routeExceptions).toEqual([])
			expect(decisions.selfServiceNamespaces.size).toBe(0)
			expect(decisions.problems).toEqual([])
		}
	})

	it('reports what it cannot honour, to the gate the entry names or to every gate', async () => {
		const decisions = await projectDecisions(
			contextOf({
				turystack: {
					routeExceptions: [
						{
							gates: [
								'route-shape',
							],
							path: 'sellers/{seller_id}/balance',
						},
						'sellers',
					],
					selfServiceNamespaces: 'customer',
				},
			}),
		)

		expect(decisions.routeExceptions).toEqual([])
		expect(decisionProblems(decisions, 'route-shape', 'CTL-7')).toHaveLength(2)
		expect(
			decisionProblems(decisions, 'contract-entity-name', 'CTL-7'),
		).toHaveLength(1)
		expect(decisionProblems(decisions, 'action-permission', 'CTL-14')).toEqual([
			expect.objectContaining({
				file: 'package.json',
				message:
					'turystack.routeExceptions: "sellers" is not honoured — an exception names its gates, the path and the reason the owner gave',
			}),
			expect.objectContaining({
				message: 'turystack.selfServiceNamespaces is not a list of namespaces',
			}),
		])
	})
})
