import { describe, expect, it } from 'vitest'

import {
	controllerPath,
	inspectRoutePath,
	routeDeclarations,
	routeShape,
} from '@/checks/route-shape.js'

/**
 * The fixture pair matters more than the rule here.
 *
 * A detector written from one example catches that example. The nominalized
 * case (`cancellation-impact`) is in the negative fixtures on purpose: it is
 * the one a verb blacklist lets through, and it is the mistake that produced
 * this rule in the first place.
 */
describe('CTL-7 · route shape', () => {
	describe('accepts', () => {
		const legal: [
			string,
			string,
		][] = [
			[
				'a custom method on POST',
				':orderId::cancel',
			],
			[
				'a kebab-case custom method on a collection',
				'session::sign-out',
			],
			[
				'a collection',
				'orders',
			],
			[
				'a nested collection',
				':orderId/shipments',
			],
			[
				'a surface prefix',
				'api/v1/app/orders',
			],
			[
				'a param on its own',
				':orderId',
			],
		]

		for (const [description, path] of legal) {
			it(description, () => {
				expect(inspectRoutePath(path, 'POST')).toBeUndefined()
			})
		}
	})

	describe('refuses', () => {
		it('a verb as a segment', () => {
			expect(inspectRoutePath(':invoiceId/pay', 'POST')).toContain('singular')
		})

		it('a nominalized action, which a verb blacklist would miss', () => {
			expect(inspectRoutePath(':orderId/cancellation-impact', 'GET')).toContain(
				'hyphenated',
			)
		})

		it('a custom method outside POST', () => {
			expect(inspectRoutePath(':invoiceId::pay', 'GET')).toContain(
				'must be POST',
			)
		})

		it('a kebab-case custom method outside POST', () => {
			expect(inspectRoutePath('session::sign-out', 'GET')).toContain(
				'must be POST',
			)
		})

		it('a trailing hyphen, which is no verb', () => {
			expect(inspectRoutePath('session::sign-', 'POST')).toBeDefined()
		})

		it('a custom method whose verb is not camelCase or kebab-case, whatever its method', () => {
			for (const method of [
				'PATCH',
				'POST',
				'PUT',
			]) {
				expect(
					inspectRoutePath('orders/:orderId::mark_paid', method),
				).toContain("'mark_paid' is not a verb")
				expect(inspectRoutePath('orders/:orderId::cancel2', method)).toContain(
					"'cancel2' is not a verb",
				)
			}
			expect(inspectRoutePath('orders::x/items', 'POST')).toContain(
				"holds '::' before its last segment",
			)
		})
	})

	describe('a singleton sub-resource (CTL-8)', () => {
		const accepted: [
			string,
			string,
		][] = [
			[
				'availability',
				'GET',
			],
			[
				'users/availability',
				'GET',
			],
			[
				'profile',
				'PATCH',
			],
			[
				'users/:userId/profile',
				'PUT',
			],
			[
				':order_id/impact',
				'GET',
			],
			[
				'orders/:order_id/impact',
				'GET',
			],
		]

		for (const [path, method] of accepted) {
			it(`accepts ${method} ${path}`, () => {
				expect(inspectRoutePath(path, method)).toBeUndefined()
			})
		}

		const refused: [
			string,
			string,
		][] = [
			[
				'profile',
				'POST',
			],
			[
				'pay',
				'POST',
			],
			[
				'profile',
				'DELETE',
			],
			[
				'profile/photos',
				'GET',
			],
			[
				'availability',
				'DELETE',
			],
			[
				'products/availability',
				'POST',
			],
			[
				':order_id/approve',
				'GET',
			],
			[
				':order_id/impact',
				'POST',
			],
			[
				':order_id/impact',
				'DELETE',
			],
			[
				':order_id/impact/items',
				'GET',
			],
			[
				':order_id/approve',
				'PATCH',
			],
			[
				':order_id/approve',
				'PUT',
			],
			[
				':order_id/cancel',
				'GET',
			],
			[
				':order_id/cancel',
				'PATCH',
			],
			[
				':order_id/cancel',
				'PUT',
			],
			[
				':invoice_id/pay',
				'GET',
			],
			[
				':invoice_id/pay',
				'PATCH',
			],
			[
				':invoice_id/pay',
				'PUT',
			],
			[
				'reports/export',
				'GET',
			],
			[
				'reports/export',
				'PATCH',
			],
			[
				'reports/export',
				'PUT',
			],
		]

		for (const [path, method] of refused) {
			it(`refuses ${method} ${path}`, () => {
				expect(inspectRoutePath(path, method)).toContain('singular')
			})
		}
	})

	it('states its limit: a plural nominalization still passes', () => {
		// Documented in turystack-backend-pattern: this half of CTL-7 stays
		// `manual`, and the report shows it as signed rather than checked.
		expect(inspectRoutePath(':orderId/cancellations', 'GET')).toBeUndefined()
	})
})

/**
 * The routes a controller declares, read from the class — and the auth surface
 * that `turystack-backend-pattern` › `CTL-7` exempts, identified by three facts
 * together rather than by a name. Each refused case below drops one of them.
 */
describe('CTL-7 · every route is read, and the auth surface is exact', () => {
	const ACCESS = "import { Public } from '@turystack/nestjs-access'"
	const OAUTH = "import { OAuthService } from '@turystack/nestjs-oauth'"
	const controller = (
		body: string,
		{
			imports = `${ACCESS}\n${OAUTH}`,
			ctor = 'constructor(@Inject(OAuthService) private readonly oauth: OAuthService) {}',
		} = {},
	) => `${imports}\nexport class AuthController {\n  ${ctor}\n${body}\n}\n`
	const route = (path: string, method = 'POST', decorators = '@Public()') =>
		`  ${decorators}\n  @Route({\n    description: 'x',\n    method: '${method}',\n    parameters: {\n      body: someBody,\n    },\n    path: '${path}',\n    responses: { 200: ok },\n  })\n  async handler() {\n    return this.oauth.readTransaction(tx)\n  }\n`
	const shape = async (source: string) => {
		const { routeShape } = await import('@/checks/route-shape.js')

		return routeShape.run({
			changed: [],
			files: [
				'apps/api/src/controllers/x/x.controller.ts',
			],
			read: async () => source,
			workingDirectory: '/virtual',
		})
	}

	it('reads a route whose `parameters` come before `path`', () => {
		const routes = routeDeclarations(
			controller(route('sign-in'), {
				ctor: '',
				imports: ACCESS,
			}),
		)

		expect(routes).toEqual([
			expect.objectContaining({
				authSurface: false,
				method: 'POST',
				path: 'sign-in',
			}),
		])
	})

	it('passes the sign-in surface: public POSTs of the controller holding the OAuth authorization', async () => {
		const result = await shape(
			controller(
				[
					route('sign-in'),
					route('sign-up'),
					route('code'),
					route('sign-in-with-code'),
					route('social'),
				].join('\n'),
			),
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
		expect(result.summary).toContain('5 on the auth surface')
	})

	it('accepts the service injected by its type, without @Inject', () => {
		const [declared] = routeDeclarations(
			controller(route('sign-in'), {
				ctor: 'constructor(private readonly oauth: OAuthService) {}',
			}),
		)

		expect(declared.authSurface).toBe(true)
	})

	const refused: Array<
		[
			string,
			string,
		]
	> = [
		[
			'a public verb route on a controller without the OAuth authorization',
			controller(route('sign-in'), {
				ctor: 'constructor(@Inject(OrderService) private readonly orders: OrderService) {}',
			}),
		],
		[
			'an authenticated verb route on the auth controller',
			controller(route('change-password', 'POST', "@ACL('user:update')")),
		],
		[
			'a public GET verb on the auth controller',
			controller(route('sign-in', 'GET')),
		],
		[
			'an OAuthService that is not the one of @turystack/nestjs-oauth',
			controller(route('sign-in'), {
				imports: `${ACCESS}\nimport { OAuthService } from './oauth.service.js'`,
			}),
		],
		[
			'a Public that is not the one of @turystack/nestjs-access',
			controller(route('sign-in'), {
				imports: `import { Public } from './public.js'\n${OAUTH}`,
			}),
		],
	]

	for (const [description, source] of refused) {
		it(`still refuses ${description}`, async () => {
			const result = await shape(source)

			expect(result.state).toBe('fail')
			expect(result.violations).toHaveLength(1)
			expect(result.violations[0].rule).toBe('CTL-7')
		})
	}

	it('refuses a path it cannot read rather than skipping it', async () => {
		const result = await shape(
			controller(
				"  @Route({ method: 'GET', path: ORDERS_PATH })\n  async list() {}\n",
				{
					ctor: '',
					imports: '',
				},
			),
		)

		expect(result.violations[0].message).toContain('not a string literal')
	})

	it('reads a route with no path as the controller root', () => {
		const [declared] = routeDeclarations(
			controller("  @Route({ method: 'GET' })\n  async list() {}\n", {
				ctor: '',
				imports: '',
			}),
		)

		expect(declared.path).toBe('')
	})
})

describe('CTL-7 · what the review found the reader let through', () => {
	const OAUTH = "import { OAuthService } from '@turystack/nestjs-oauth'"
	const ACCESS = "import { Public } from '@turystack/nestjs-access'"
	const auth = ({
		imports = `${ACCESS}\n${OAUTH}`,
		ctor = 'constructor(@Inject(OAuthService) private readonly oauth: OAuthService) {}',
		decorator = '@Public()',
		body = 'return this.oauth.readTransaction(tx)',
	} = {}) =>
		`${imports}\nexport class AuthController {\n  ${ctor}\n  ${decorator}\n  @Route({ method: 'POST', path: 'sign-in' })\n  async signIn() {\n    ${body}\n  }\n}\n`
	const surface = (source: string) => routeDeclarations(source)[0]?.authSurface

	it('grants nothing to an OAuthService the class never reads', () => {
		expect(
			surface(
				auth({
					body: 'return null',
				}),
			),
		).toBe(false)
	})

	it('grants nothing to a type-only import Nest cannot inject', () => {
		expect(
			surface(
				auth({
					imports: `${ACCESS}\nimport type { OAuthService } from '@turystack/nestjs-oauth'`,
				}),
			),
		).toBe(false)
	})

	it('reads forwardRef injection and a namespace Public', () => {
		expect(
			surface(
				auth({
					ctor: 'constructor(@Inject(forwardRef(() => OAuthService)) private readonly oauth: OAuthService) {}',
				}),
			),
		).toBe(true)
		expect(
			surface(
				auth({
					decorator: '@access.Public()',
					imports: `import * as access from '@turystack/nestjs-access'\n${OAUTH}`,
				}),
			),
		).toBe(true)
	})

	it('reads an aliased Route', () => {
		const [declared] = routeDeclarations(
			"import { Route as R } from '@turystack/nestjs-server'\nclass C {\n  @R({ method: 'GET', path: 'orders/export' })\n  async x() {}\n}\n",
		)

		expect(declared?.path).toBe('orders/export')
	})

	it('reads `as const`, and refuses options it cannot read', () => {
		const declared = routeDeclarations(
			"class C {\n  @Route({ method: 'POST' as const, path: 'orders::export' as const })\n  async a() {}\n  @Route(options)\n  async b() {}\n  @Route({ ...base, method: 'GET' })\n  async c() {}\n  @Route({ method: RequestMethod.POST, path: 'orders' })\n  async d() {}\n}\n",
		)

		expect(
			declared.map((route) => [
				route.method,
				route.path,
			]),
		).toEqual([
			[
				'POST',
				'orders::export',
			],
			[
				null,
				null,
			],
			[
				'GET',
				null,
			],
			[
				null,
				'orders',
			],
		])
		expect(inspectRoutePath('orders::export', 'POST')).toBeUndefined()
	})
})

describe('CTL-7 · the contract is held to the same shape', () => {
	const FILE =
		'apps/api/src/controllers/console/sales/order/order.controller.contract.ts'
	const route = (method: string, path: string, audience = 'console') =>
		`  defineRoute({ audience: '${audience}', method: '${method}', path: '${path}', mocks: { default: undefined }, summary: 's', tag: 't' }),`
	const shape = (routes: string[]) =>
		routeShape.run({
			changed: [],
			files: [
				FILE,
			],
			read: async () => `export const routes = [\n${routes.join('\n')}\n]\n`,
			workingDirectory: '/virtual',
		})

	it('translates a contract path to the controller syntax', () => {
		expect(controllerPath('orders/{order_id}:cancel')).toEqual({
			path: 'orders/:order_id::cancel',
		})
		expect(controllerPath('session:sign-out')).toEqual({
			path: 'session::sign-out',
		})
		expect(controllerPath('orders/{orderId}')).toEqual({
			problem:
				"'{orderId}' is not a path param — a contract names it '{snake_case}': {order_id}",
		})
	})

	it("passes the shapes a contract declares, and the auth audience's steps", async () => {
		const result = await shape([
			route('GET', 'orders/{order_id}'),
			route('POST', 'orders/{order_id}:cancel'),
			route('GET', 'orders/{order_id}/impact'),
			route('POST', 'session:sign-out'),
			route('GET', 'profile'),
			route('POST', 'sign-in', 'auth'),
			route('POST', 'sign-in-with-code', 'auth'),
		])

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('2 on the auth surface')
	})

	it('refuses a non-POST custom method, a verb outside the grammar, a camelCase param and a verb segment', async () => {
		const result = await shape([
			route('PUT', 'orders/{order_id}:cancel'),
			route('POST', 'orders/{order_id}:mark_paid'),
			route('POST', 'orders/{orderId}'),
			route('POST', 'orders/{order_id}/cancel'),
			route('POST', 'orders/{order_id}/impact'),
			route('GET', 'sign-in'),
		])

		expect(
			result.violations.map((violation) => [
				violation.rule,
				violation.message,
			]),
		).toEqual([
			[
				'CTL-7',
				"PUT orders/{order_id}:cancel: custom method 'orders/:order_id::cancel' must be POST, not PUT",
			],
			[
				'CTL-7',
				expect.stringContaining("'mark_paid' is not a verb"),
			],
			[
				'CTL-7',
				expect.stringContaining("'{orderId}' is not a path param"),
			],
			[
				'CTL-7',
				expect.stringContaining("segment 'cancel' is singular"),
			],
			[
				'CTL-9',
				expect.stringContaining("segment 'impact' is singular"),
			],
			[
				'CTL-7',
				expect.stringContaining("segment 'sign-in' is hyphenated"),
			],
		])
	})

	it('refuses a route whose path it cannot read', async () => {
		const result = await shape([
			'  defineRoute({ ...options }),',
		])

		expect(result.violations[0]?.message).toContain(
			'is not a string literal in a written-out defineRoute',
		)
	})
})

describe('CTL-7 · a collection in kebab-case (DV-214)', () => {
	for (const path of [
		'rental-units',
		'sea-sessions/:sea_session_id/impact',
		'term-versions',
		'partners/:partner_id/term-versions',
		'event-cancellation-policies',
		'rental-units/availability',
	]) {
		it(`accepts ${path}`, () => {
			expect(inspectRoutePath(path, 'GET')).toBeUndefined()
		})
	}

	it('accepts a custom method on a kebab-case collection or a singleton', () => {
		expect(
			inspectRoutePath('rental-units/:rental_unit_id::release', 'POST'),
		).toBeUndefined()
		expect(
			inspectRoutePath('service-requests/:service_request_id::take', 'POST'),
		).toBeUndefined()
		expect(inspectRoutePath('profile::delete-account', 'POST')).toBeUndefined()
	})

	it('refuses a camelCase or snake_case target of a custom method', () => {
		expect(
			inspectRoutePath('rentalUnits/:rental_unit_id::release', 'POST'),
		).toContain("segment 'rentalUnits' is not kebab-case")
		expect(inspectRoutePath('rental_units::export', 'POST')).toContain(
			"segment 'rental_units' is not kebab-case",
		)
	})

	it('refuses camelCase and snake_case segments', () => {
		expect(inspectRoutePath('rentalUnits', 'GET')).toContain(
			"segment 'rentalUnits' is not kebab-case",
		)
		expect(inspectRoutePath('rental_units/:id', 'GET')).toContain(
			"segment 'rental_units' is not kebab-case",
		)
		expect(inspectRoutePath('Orders', 'GET')).toContain('is not kebab-case')
	})

	it('refuses a kebab-case segment whose last word is singular — the nominalized action', () => {
		expect(inspectRoutePath(':orderId/cancellation-impact', 'GET')).toContain(
			"its last word 'impact' is singular",
		)
		expect(inspectRoutePath('rental-unit', 'GET')).toContain(
			"its last word 'unit' is singular",
		)
		expect(inspectRoutePath('tag-sequence', 'PATCH')).toContain(
			"its last word 'sequence' is singular",
		)
	})

	it('refuses a verb of the table or the lifecycle wearing a plural', () => {
		expect(inspectRoutePath('create-orders', 'POST')).toContain(
			"opens with the verb 'create'",
		)
		expect(inspectRoutePath(':order_id/revoke-invitations', 'POST')).toContain(
			"opens with the verb 'revoke'",
		)
	})

	it('still refuses a verb as a single segment and a singular where a collection is expected', () => {
		expect(inspectRoutePath('rental-units/:id/release', 'POST')).toContain(
			"segment 'release' is singular",
		)
		expect(inspectRoutePath('order/:order_id', 'GET')).toContain(
			"segment 'order' is singular",
		)
	})
})

describe('CTL-9 · the impact read of an action on the profile singleton', () => {
	it('accepts GET profile/impact', () => {
		expect(inspectRoutePath('profile/impact', 'GET')).toBeUndefined()
	})

	it('refuses it on any other method, and anything else under profile', () => {
		expect(inspectRoutePath('profile/impact', 'POST')).toContain(
			"segment 'profile' is singular",
		)
		expect(inspectRoutePath('profile/photos', 'GET')).toContain(
			"segment 'profile' is singular",
		)
		expect(inspectRoutePath('profile/impact/items', 'GET')).toContain(
			"segment 'profile' is singular",
		)
		expect(inspectRoutePath('order/impact', 'GET')).toContain(
			"segment 'order' is singular",
		)
	})
})

describe("CTL-7 · a provider's webhook endpoint in the contract", () => {
	const FILE =
		'apps/api/src/controllers/webhooks/billing/stripe/stripe.controller.contract.ts'
	const route = (method: string, path: string, audience = 'webhooks') =>
		`  defineRoute({ audience: '${audience}', method: '${method}', path: '${path}', mocks: { default: undefined }, summary: 's', tag: 't' }),`
	const shape = (routes: string[]) =>
		routeShape.run({
			changed: [],
			files: [
				FILE,
			],
			read: async () => `export const routes = [\n${routes.join('\n')}\n]\n`,
			workingDirectory: '/virtual',
		})

	it('passes POST <provider> of the webhooks audience', async () => {
		const result = await shape([
			route('POST', 'stripe'),
			route('POST', 'app-store'),
			route('POST', 'google-play'),
		])

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('3 provider webhook endpoint(s)')
	})

	it('holds every other webhook route, and the same path on another audience, to the shape', async () => {
		const result = await shape([
			route('GET', 'stripe'),
			route('POST', 'stripe/events'),
			route('POST', 'stripe', 'console'),
			route('POST', 'appStore'),
		])

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining("GET stripe: segment 'stripe' is singular"),
			expect.stringContaining(
				"POST stripe/events: segment 'stripe' is singular",
			),
			expect.stringContaining("POST stripe: segment 'stripe' is singular"),
			expect.stringContaining(
				"POST appStore: segment 'appStore' is not kebab-case",
			),
		])
	})
})

describe('CTL-7 · what the owner kept and the provider webhooks', () => {
	const CONTRACT =
		'apps/api/src/controllers/console/billing/seller/seller.controller.contract.ts'
	const CONTROLLER =
		'apps/api/src/controllers/console/billing/seller/seller.controller.ts'
	const WEBHOOK =
		'apps/api/src/controllers/webhooks/billing/stripe/stripe.controller.ts'
	const decisions = (exceptions: unknown) =>
		JSON.stringify({
			turystack: {
				routeExceptions: exceptions,
			},
		})
	const controller = (path: string, method = 'GET') =>
		[
			'export class SellerController {',
			'  @Route({',
			`    method: '${method}',`,
			`    path: '${path}',`,
			'  })',
			'  async read() {}',
			'}',
		].join('\n')
	const run = (files: Record<string, string>) =>
		routeShape.run({
			changed: [],
			files: Object.keys(files),
			read: async (file) => files[file] ?? '',
			workingDirectory: '/virtual',
		})

	it('lets through a path the owner kept, in the contract and in the controller, and the paths beneath it', async () => {
		const result = await run({
			[CONTRACT]: [
				'export const routes = [',
				"  defineRoute({ audience: 'console', method: 'GET', path: 'sellers/{seller_id}/balance', mocks: { default: undefined }, summary: 's', tag: 't' }),",
				"  defineRoute({ audience: 'console', method: 'POST', path: 'sellers/{seller_id}/balance:refresh', mocks: { default: undefined }, summary: 's', tag: 't' }),",
				']',
			].join('\n'),
			[CONTROLLER]: controller('sellers/:seller_id/balance'),
			'package.json': decisions([
				{
					gates: [
						'route-shape',
					],
					path: 'sellers/{seller_id}/balance',
					reason: 'the owner keeps the balance as one read of the seller',
				},
			]),
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('3 kept by the owner')
	})

	it('still refuses a path the exception does not cover, or one kept for another gate', async () => {
		const result = await run({
			[CONTROLLER]: [
				controller('sellers/:seller_id/balance-history'),
				controller('payouts/:payout_id/summary'),
			].join('\n'),
			'package.json': decisions([
				{
					gates: [
						'route-shape',
					],
					path: 'sellers/{seller_id}/balance',
					reason: 'kept',
				},
				{
					gates: [
						'contract-entity-name',
					],
					path: 'payouts/{payout_id}/summary',
					reason: 'kept for another gate',
				},
			]),
		})

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining("segment 'balance-history'"),
			expect.stringContaining("segment 'summary' is singular"),
		])
	})

	it('reports an exception with no reason instead of honouring it', async () => {
		const result = await run({
			[CONTROLLER]: controller('sellers/:seller_id/balance'),
			'package.json': decisions([
				{
					gates: [
						'route-shape',
					],
					path: 'sellers/{seller_id}/balance',
				},
			]),
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'package.json',
				message: expect.stringContaining('is not honoured'),
			}),
			expect.objectContaining({
				file: CONTROLLER,
				message: expect.stringContaining("segment 'balance' is singular"),
			}),
		])
	})

	it("passes the POST <provider> of a webhooks controller, as the contract's webhooks audience does", async () => {
		const result = await run({
			[WEBHOOK]: controller('stripe', 'POST'),
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('1 provider webhook endpoint(s)')
	})

	it('still holds a GET of a webhooks controller, and a POST <provider> elsewhere, to the shape', async () => {
		const result = await run({
			[CONTROLLER]: controller('stripe', 'POST'),
			[WEBHOOK]: controller('stripe'),
		})

		expect(result.violations).toHaveLength(2)
	})
})
