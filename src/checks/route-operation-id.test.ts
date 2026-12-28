import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { routeOperationId } from '@/checks/route-operation-id.js'

type Project = Record<string, string>

function contextOf(files: Project): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

const CONTRACTS: Project = {
	'apps/api/src/controllers/console/iam/member/member.controller.contract.ts': `export const memberConsoleRoutes = [\n  defineRoute({\n    audience: 'console',\n    method: 'GET',\n    operationId: 'getMember',\n    path: 'members/{membership_id}',\n  }),\n  defineRoute({\n    audience: 'console',\n    method: 'GET',\n    operationId: 'getMemberImpact',\n    path: 'members/{membership_id}/impact',\n  }),\n]`,
	'apps/api/src/controllers/member/iam/profile/profile.controller.contract.ts': `export const profileMemberRoutes = [\n  defineRoute({\n    audience: 'member',\n    method: 'GET',\n    operationId: 'getProfile',\n    path: 'profile',\n  }),\n]`,
}

async function findings(
	source: string,
	file = 'apps/console/src/features/members/membership-sheet.tsx',
): Promise<string[]> {
	const result = await routeOperationId.run(
		contextOf({
			...CONTRACTS,
			'apps/portal/kubb.config.ts':
				"export default defineConfig({ input: { path: '../api/openapi/member.json' } })",
			[file]: source,
		}),
	)

	return result.violations.map((violation) => violation.message)
}

const PATH_SHAPED = (name: string) =>
	`'${name}' is a name read off the path and the HTTP method — the route lost its operationId; name it in the contract and import use<OperationId>`

describe('gate:route-operation-id', () => {
	it("reads the SDK's names of a declared operation as named, when its resource reads like an audience", async () => {
		expect(
			await findings(
				[
					"import { useGetMember } from '@/~sdk/hooks'",
					"import { getMemberImpactQueryOptions, getMemberQueryKey, getMemberQueryOptions } from '@/~sdk/hooks'",
					"import type { GetMemberQueryResponse, GetMember404 } from '@/~sdk/types'",
					"import { getMemberImpactQueryParamsActionEnumKey, useGetMemberImpactSuspense } from '@/~sdk/hooks'",
				].join('\n'),
			),
		).toEqual([])
	})

	it('still refuses a name read off the path of that audience', async () => {
		expect(
			await findings("import { useGetMemberProfile } from '@/~sdk/hooks'"),
		).toEqual([
			"'useGetMemberProfile' is a name read off the path and the HTTP method — the route lost its operationId; name it in the contract and import use<OperationId>",
		])
	})

	it('memberNoOpId: names only what the audience the app reads declares — a console operation is no name of the member app', async () => {
		expect(
			await findings(
				"import { useGetMember, getMemberQueryOptions } from '@/~sdk/hooks'",
				'apps/portal/src/features/profile/profile-card.tsx',
			),
		).toEqual([
			PATH_SHAPED('useGetMember'),
			PATH_SHAPED('getMemberQueryOptions'),
		])
	})

	it('suffixCollision: refuses a name that only starts like an operation and one of its helpers', async () => {
		expect(
			await findings(
				"import { getMemberQueryLog, useGetMemberExport } from '@/~sdk/hooks'",
			),
		).toEqual([
			PATH_SHAPED('getMemberQueryLog'),
			PATH_SHAPED('useGetMemberExport'),
		])
	})
})

describe('gate:route-operation-id · the name each route declares', () => {
	const route = (fields: string) =>
		`export const routes = [\n  defineRoute({\n    audience: 'console',\n    method: 'GET',\n    path: 'orders',\n${fields}  }),\n]`

	async function refusals(...sources: string[]): Promise<string[]> {
		const files = Object.fromEntries(
			sources.map((source, index) => [
				`apps/api/src/controllers/console/sales/order-${index}/order-${index}.controller.contract.ts`,
				source,
			]),
		)
		const result = await routeOperationId.run(contextOf(files))

		return result.violations.map((violation) => violation.message)
	}

	it('refuses a route with no name, even when a nested object has one', async () => {
		const [message] = await refusals(
			route("    mocks: [{ operationId: 'listOrders' }],\n"),
		)

		expect(message).toContain('GET orders: declares no operationId')
	})

	it('refuses a name computed instead of written', async () => {
		const [message] = await refusals(route('    operationId: nameOf(order),\n'))

		expect(message).toContain('its operationId is not a string literal')
	})

	it('refuses a name that is not camelCase, and one that starts with no known verb', async () => {
		const [snake] = await refusals(route("    operationId: 'list_orders',\n"))
		const [noun] = await refusals(route("    operationId: 'orders',\n"))

		expect(snake).toContain("operationId 'list_orders'")
		expect(noun).toContain("operationId 'orders'")
	})

	it('says which route it could not read, and reads one that states no audience', async () => {
		const [message] = await refusals(
			'export const routes = [defineRoute({ operationId, summary: text() })]',
		)

		expect(message).toContain('its operationId is not a string literal')
		expect(
			await refusals(
				"export const routes = [defineRoute({ operationId: 'listOrders' })]",
			),
		).toEqual([])
	})

	it("refuses a path-shaped name in the shared web package, which reads no audience's document", async () => {
		const [message] = await findings(
			"import { useGetConsoleOrders } from '@/~sdk/hooks'",
			'packages/web-ui/src/order-list.tsx',
		)

		expect(message).toBe(PATH_SHAPED('useGetConsoleOrders'))
	})

	it('refuses one name on two routes of an audience, and lets another audience repeat it', async () => {
		const named = route("    operationId: 'listOrders',\n")

		expect(await refusals(named, named)).toEqual([
			"GET orders: operationId 'listOrders' is GET orders's too on console — one name, one operation",
		])
		expect(
			await refusals(named, named.replace("'console'", "'backoffice'")),
		).toEqual([])
	})
})

describe('gate:route-operation-id · the lifecycle verbs the project declares (UC-13)', () => {
	const CONTRACT =
		'apps/api/src/controllers/console/custody/service-request/service-request.controller.contract.ts'
	const route = (operationId: string) =>
		`  defineRoute({ audience: 'console', method: 'POST', operationId: '${operationId}', path: 'service-requests/{service_request_id}:x' }),`
	const run = async (operationIds: string[], manifest?: unknown) => {
		const files: Project = {
			[CONTRACT]: `export const routes = [\n${operationIds.map(route).join('\n')}\n]\n`,
		}

		if (manifest !== undefined) {
			files['package.json'] = JSON.stringify(manifest)
		}

		const result = await routeOperationId.run(contextOf(files))

		return result.violations.map((violation) => violation.message)
	}

	it('refuses a verb the project has not declared', async () => {
		expect(
			await run([
				'takeServiceRequest',
			]),
		).toEqual([
			expect.stringContaining(
				"operationId 'takeServiceRequest' — camelCase, starting with a verb of the table",
			),
		])
	})

	it("accepts the project's verbs — one word or several, as kebab-case or PascalCase", async () => {
		expect(
			await run(
				[
					'takeServiceRequest',
					'handOverRental',
					'pickUpSeaSession',
					'checkInSeaSession',
					'revokeInvitation',
				],
				{
					turystack: {
						lifecycleVerbs: [
							'Take',
							'hand-over',
							'PickUp',
							'check-in',
						],
					},
				},
			),
		).toEqual([])
	})

	it('reads a multi-word verb whole: its first word alone is still no verb', async () => {
		expect(
			await run(
				[
					'handRental',
					'pickSeaSession',
				],
				{
					turystack: {
						lifecycleVerbs: [
							'HandOver',
							'PickUp',
						],
					},
				},
			),
		).toEqual([
			expect.stringContaining("operationId 'handRental'"),
			expect.stringContaining("operationId 'pickSeaSession'"),
		])
	})

	it('names the declared verbs in its message, and where to declare a new one', async () => {
		const [message] = await run(
			[
				'joinEvent',
			],
			{
				turystack: {
					lifecycleVerbs: [
						'HandOver',
					],
				},
			},
		)

		expect(message).toContain('handOver')
		expect(message).toContain("root package.json's turystack.lifecycleVerbs")
	})
})

describe('CTL-15 · a route names its operation', () => {
	const CONTRACT =
		'apps/api/src/controllers/console/iam/member/member.controller.contract.ts'

	async function named(...calls: string[]): Promise<string[]> {
		const result = await routeOperationId.run(
			contextOf({
				[CONTRACT]: calls.join('\n'),
			}),
		)

		return result.violations.map(
			({ line, message }) => `${line}: ${message.split(' — ')[0]}`,
		)
	}

	it('passes a verb and a resource, quoted any way, beside keys of nested objects', async () => {
		expect(
			await named(
				"defineRoute({ audience: 'console', params: { operationId: z.string() }, method: 'GET', operationId: 'getMember', path: 'members/{id}' })",
				'defineRoute({ audience: "console", method: "GET", operationId: "listMembers", path: "members" })',
			),
		).toEqual([])
	})

	it('names a route with no operationId, and one a literal does not give', async () => {
		expect(
			await named(
				"defineRoute({ audience: 'console', method: 'GET', path: 'members' })",
				"defineRoute({ audience: 'console', method: 'GET', operationId: LIST_MEMBERS, path: 'members' })",
				"defineRoute({ audience: 'console', method: 'GET', operationId, path: 'members' })",
				'defineRoute(memberRoute)',
			),
		).toEqual([
			'1: GET members: declares no operationId',
			'2: GET members: its operationId is not a string literal',
			'3: GET members: its operationId is not a string literal',
			expect.stringContaining('declares no operationId'),
		])
	})

	it('says ? for a method and a path it cannot read', async () => {
		expect(
			await named(
				'defineRoute({ audience: AUDIENCE, method: METHOD, operationId: LIST, path: PATH })',
			),
		).toEqual([
			'1: ? ?: its operationId is not a string literal',
		])
	})

	it('names one operation declared twice on an audience, a version apart being another', async () => {
		expect(
			await named(
				"defineRoute({ audience: 'console', method: 'GET', operationId: 'getMember', path: 'members/{id}' })",
				"defineRoute({ audience: 'console', method: 'GET', operationId: 'getMember', path: 'members/{id}', version: 2 })",
				"defineRoute({ audience: 'console', method: 'GET', operationId: 'getMember', path: 'people/{id}' })",
			),
		).toEqual([
			"3: GET people/{id}: operationId 'getMember' is GET members/{id}'s too on console",
		])
	})

	it('does not read a route that never closes', async () => {
		expect(
			await named("defineRoute({ audience: 'console', method: 'GET'"),
		).toEqual([])
	})
})
