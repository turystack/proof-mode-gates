import { describe, expect, it } from 'vitest'

import type { Check, CheckContext, CheckResult } from '@/types.js'

import {
	actionImpact,
	contractCalls,
	definitionsOf,
	entityCan,
	impactEnum,
	listItemOf,
	listPathOf,
	publishesCan,
	routeAction,
	shapeOf,
} from '@/checks/action-decisions.js'

function run(
	check: Check,
	files: Record<string, string>,
): Promise<CheckResult> | CheckResult {
	const context: CheckContext = {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}

	return check.run(context)
}

const FILE =
	'apps/api/src/controllers/console/sales/order/order.controller.contract.ts'

const ORDER_SCHEMAS = `import { ActionImpactSchema, CanSchema } from '@turystack/fields'
import { z } from 'zod'

export const orderSchema = z.object({
  order_id: z.string(),
  status: z.string(),
})

export const orderResponse = orderSchema
  .pick({ order_id: true, status: true })
  .extend({
    can: CanSchema(['cancel', 'delete']),
  })

export const orderImpactQuery = z.object({
  action: z.enum(['cancel', 'delete']),
})
`

type Options = {
	cancel?: string
	impactQuery?: string
	/** The response of `GET orders`; no list route when absent. */
	list?: string
	read?: string
	remove?: string
	withImpact?: boolean
	withRead?: boolean
}

function contract({
	cancel = "can: 'guarded',\n    impact: 'read',",
	impactQuery = 'orderImpactQuery',
	list,
	read = 'orderResponse',
	remove = "can: 'none',\n    impact: 'none',",
	withImpact = true,
	withRead = true,
}: Options = {}): Record<string, string> {
	const routes = [
		list === undefined
			? ''
			: `  defineRoute({
    audience: 'console',
    method: 'GET',
    mocks: { default: { data: [], meta: {} } },
    path: 'orders',
    response: ${list},
    summary: 'List orders',
    tag: 'Order',
  }),`,
		withRead
			? `  defineRoute({
    audience: 'console',
    method: 'GET',
    mocks: { default: {} },
    path: 'orders/{order_id}',
    response: ${read},
    summary: 'Get order',
    tag: 'Order',
  }),`
			: '',
		withImpact
			? `  defineRoute({
    audience: 'console',
    method: 'GET',
    mocks: { default: {}, notice: {}, blocked: {}, irreversible: {} },
    path: 'orders/{order_id}/impact',
    query: ${impactQuery},
    response: ActionImpactSchema(),
    summary: 'Get order impact',
    tag: 'Order',
  }),`
			: '',
		`  defineRoute({
    audience: 'console',
    ${cancel}
    method: 'POST',
    mocks: { default: undefined },
    path: 'orders/{order_id}:cancel',
    summary: 'Cancel order',
    tag: 'Order',
  }),`,
		`  defineRoute({
    audience: 'console',
    ${remove}
    method: 'DELETE',
    mocks: { default: undefined },
    path: 'orders/{order_id}',
    summary: 'Delete order',
    tag: 'Order',
  }),`,
	]

	return {
		[FILE]: `${ORDER_SCHEMAS}\nexport const orderRoutes = [\n${routes.join('\n')}\n]\n`,
		'apps/api/src/controllers/console/iam/session/session.controller.contract.ts': `export const signOutRoutes = [
  defineRoute({
    audience: 'console',
    impact: 'none',
    method: 'POST',
    mocks: { default: undefined },
    path: 'session:sign-out',
    summary: 'Sign out',
    tag: 'Session',
  }),
  defineRoute({
    audience: 'auth',
    method: 'POST',
    mocks: { default: {} },
    path: 'sign-in',
    summary: 'Sign in',
    tag: 'Session',
  }),
]
`,
	}
}

describe('what an action route is', () => {
	it('reads a DELETE on an item and a custom method on one, whatever its method', () => {
		expect(routeAction('DELETE', 'orders/{order_id}')).toEqual({
			key: 'delete',
			scope: 'item',
			target: 'orders/{order_id}',
		})
		expect(routeAction('POST', 'orders/{order_id}:mark-paid')).toEqual({
			key: 'mark_paid',
			scope: 'item',
			target: 'orders/{order_id}',
		})
		expect(routeAction('PUT', 'orders/{order_id}:cancel')?.scope).toBe('item')
		expect(routeAction('PATCH', 'orders/{order_id}:mark_paid')?.key).toBe(
			'mark_paid',
		)
	})

	it('reads a custom method or a DELETE on anything else as a collection action', () => {
		expect(routeAction('POST', 'session:sign-out')).toEqual({
			key: 'sign_out',
			scope: 'collection',
			target: 'session',
		})
		expect(routeAction('POST', 'orders:bulk-cancel')?.scope).toBe('collection')
		expect(routeAction('DELETE', 'profile')?.scope).toBe('collection')
	})

	it('leaves out an auth step and plain CRUD', () => {
		expect(routeAction('POST', 'sign-in')).toBeUndefined()
		expect(routeAction('PATCH', 'orders/{order_id}')).toBeUndefined()
		expect(routeAction('PUT', 'orders/{order_id}')).toBeUndefined()
	})

	it('reads the decisions and the schemas of a defineRoute', () => {
		const [read, , cancel] = contractCalls(FILE, contract()[FILE] ?? '')

		expect(read?.response).toBe('orderResponse')
		expect(cancel).toMatchObject({
			can: 'guarded',
			impact: 'read',
			method: 'POST',
			path: 'orders/{order_id}:cancel',
		})
	})

	it('follows a schema to its definition', () => {
		const definitions = definitionsOf([
			ORDER_SCHEMAS,
		])

		expect(impactEnum('orderImpactQuery', definitions)).toEqual([
			'cancel',
			'delete',
		])
		expect(publishesCan('orderResponse', 'cancel', definitions)).toBe(true)
		expect(publishesCan('orderSchema', 'cancel', definitions)).toBe(false)
		expect(publishesCan('externalSchema', 'cancel', definitions)).toBeNull()
	})
})

describe('CTL-9 · gate:action-impact', () => {
	it('passes the full pattern', async () => {
		const result = await run(actionImpact, contract())

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('3 action route(s)')
	})

	it("passes a contract whose only action is a collection's, without skipping it", async () => {
		const files = contract()
		const result = await run(actionImpact, {
			'apps/api/src/controllers/console/iam/session/session.controller.contract.ts':
				files[
					'apps/api/src/controllers/console/iam/session/session.controller.contract.ts'
				] ?? '',
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('1 action route(s)')
	})

	it('refuses an action route with no impact', async () => {
		const result = await run(
			actionImpact,
			contract({
				cancel: "can: 'guarded',",
			}),
		)

		expect(result.state).toBe('fail')
		expect(result.violations).toHaveLength(1)
		expect(result.violations[0]?.message).toContain(
			'POST console/orders/{order_id}:cancel is an action route and declares no `impact`',
		)
		expect(result.violations[0]?.rule).toBe('ARC-CON-11')
	})

	it('refuses impact: read without the impact read', async () => {
		const result = await run(
			actionImpact,
			contract({
				withImpact: false,
			}),
		)

		expect(result.violations[0]?.message).toContain(
			'has no GET orders/{order_id}/impact',
		)
		expect(result.violations[0]?.rule).toBe('CTL-9')
	})

	it('refuses an impact read whose enum lacks the verb', async () => {
		const result = await run(
			actionImpact,
			contract({
				impactQuery: "z.object({ action: z.enum(['delete']) })",
			}),
		)

		expect(result.violations[0]?.message).toContain(
			'does not accept ?action=cancel',
		)
	})

	const CONSTANTS = 'domains/sales/src/entities/order/order.constants.ts'
	const MEMBER = FILE.replace('/console/', '/member/')

	/** The console's enum is a constant of the domain; the member's contract spells the same query name for another. */
	const twoAudiences = (actions: string) => ({
		...contract(),
		[CONSTANTS]: `export const ORDER_ACTIONS = [\n${actions}\n] as const\n`,
		[FILE]: (contract()[FILE] ?? '').replace(
			"action: z.enum(['cancel', 'delete']),",
			'action: z.enum(ORDER_ACTIONS).meta({ description: "Action" }),',
		),
		[MEMBER]: `export const orderImpactQuery = z.object({\n  action: z\n    .enum([\n      'archive',\n    ]),\n})\n`,
	})

	it("reads the constant the enum names, in the contract's own query", async () => {
		const result = await run(
			actionImpact,
			twoAudiences("  'cancel',\n  'delete',"),
		)

		expect(result.violations).toEqual([])
		expect(result.summary).not.toContain('not literal')
	})

	it('refuses a constant that lacks the verb', async () => {
		const result = await run(actionImpact, twoAudiences("  'delete',"))

		expect(result.violations).toMatchObject([
			{
				file: FILE,
				message: expect.stringContaining('does not accept ?action=cancel'),
				rule: 'CTL-9',
			},
		])
	})

	it('counts, and does not judge, a constant built from another', async () => {
		const result = await run(
			actionImpact,
			twoAudiences("  ...BASE_ACTIONS,\n  'delete',"),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('1 not literal')
	})

	it('holds a collection action to impact', async () => {
		const files = contract()
		const result = await run(actionImpact, {
			'apps/api/src/controllers/console/iam/session/session.controller.contract.ts':
				(
					files[
						'apps/api/src/controllers/console/iam/session/session.controller.contract.ts'
					] ?? ''
				).replace("impact: 'none',\n", ''),
		})

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.message).toContain(
			'POST console/session:sign-out is an action route and declares no `impact`',
		)
	})

	it('refuses an impact read that does not answer ActionImpactSchema()', async () => {
		for (const response of [
			'z.object({ ok: z.boolean() })',
			'ActionImpactSchema().extend({ extra: z.string() })',
			'z.union([ActionImpactSchema(), z.object({ x: z.string() })])',
		]) {
			const files = contract()
			const result = await run(actionImpact, {
				[FILE]: (files[FILE] ?? '').replace(
					'response: ActionImpactSchema(),',
					`response: ${response},`,
				),
			})

			expect(result.state).toBe('fail')
			expect(result.violations[0]?.message).toContain(
				'answers something other than ActionImpactSchema()',
			)
		}
	})

	it('counts, and does not judge, a route whose options are spread', async () => {
		const result = await run(actionImpact, {
			[FILE]: `const del = { audience: 'console', method: 'DELETE', path: 'orders/{order_id}' } as const
export const routes = [defineRoute({ ...del, mocks: { default: undefined } }), defineRoute(options)]
`,
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('0 action route(s) · 2 not literal')
	})

	it('counts, and does not judge, a query it cannot follow', async () => {
		const result = await run(
			actionImpact,
			contract({
				impactQuery: 'importedQuery',
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('1 not literal')
	})
})

describe('ENT-9 · gate:entity-can', () => {
	it('passes the full pattern', async () => {
		expect((await run(entityCan, contract())).state).toBe('pass')
	})

	it('refuses an action route with no can', async () => {
		const result = await run(
			entityCan,
			contract({
				remove: "impact: 'none',",
			}),
		)

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.message).toContain(
			'DELETE console/orders/{order_id} is an action route and declares no `can`',
		)
		expect(result.violations[0]?.rule).toBe('ENT-9')
	})

	it('refuses can: guarded without the item read', async () => {
		const result = await run(
			entityCan,
			contract({
				withRead: false,
			}),
		)

		expect(result.violations[0]?.message).toContain(
			'has no GET orders/{order_id} on its audience and version to publish can.cancel',
		)
		expect(result.violations[0]?.rule).toBe('ARC-ERR-9')
	})

	it('refuses an item read with no can, or with can but not the verb', async () => {
		for (const read of [
			'orderSchema',
			"orderSchema.extend({ can: CanSchema(['delete']) })",
		]) {
			const result = await run(
				entityCan,
				contract({
					read,
				}),
			)

			expect(result.state).toBe('fail')
			expect(result.violations[0]?.message).toContain(
				'the response of GET orders/{order_id} has no',
			)
			expect(result.violations[0]?.message).toContain('can.cancel')
		}
	})

	it('refuses a can that is nested, optional or for another verb only', async () => {
		for (const [read, message] of [
			[
				"z.object({ status: z.enum(['open', 'cancel']), meta: z.object({ can: CanSchema(['cancel']) }) })",
				'has no top-level can.cancel',
			],
			[
				"orderSchema.extend({ can: CanSchema(['cancel']).optional() })",
				'has can optional',
			],
			[
				"z.object({ id: z.string().describe('cancel me'), can: CanSchema(['delete']) })",
				'has no can.cancel',
			],
			[
				'orderSchema.extend({ can: z.object({ cancel: VerdictSchema().optional() }) })',
				'has can.cancel optional',
			],
		] as const) {
			const result = await run(
				entityCan,
				contract({
					read,
				}),
			)

			expect(result.state).toBe('fail')
			expect(result.violations[0]?.message).toContain(message)
		}
	})

	it('refuses can on a collection action', async () => {
		const files = contract()
		const result = await run(entityCan, {
			'apps/api/src/controllers/console/iam/session/session.controller.contract.ts':
				(
					files[
						'apps/api/src/controllers/console/iam/session/session.controller.contract.ts'
					] ?? ''
				).replace("impact: 'none',\n", "impact: 'none',\n    can: 'none',\n"),
		})

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.message).toContain(
			"declares `can`, and 'sign_out' acts on session, not on one record",
		)
	})

	it('reads the sibling in the same version only', async () => {
		const files = contract()
		const result = await run(entityCan, {
			[FILE]: (files[FILE] ?? '').replace(
				"    path: 'orders/{order_id}:cancel',",
				"    path: 'orders/{order_id}:cancel',\n    version: 2,",
			),
		})

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.message).toContain(
			"POST console/v2/orders/{order_id}:cancel declares can: 'guarded', and the contract has no GET orders/{order_id} on its audience and version",
		)
	})

	it('counts, and does not judge, a can deeper than three definitions', async () => {
		const result = await run(entityCan, {
			[FILE]: `${ORDER_SCHEMAS}
export const L1 = L2.extend({})
export const L2 = L3.extend({})
export const L3 = L4.extend({})
export const L4 = z.object({ can: CanSchema(['cancel']) })
export const routes = [
  defineRoute({ audience: 'console', method: 'GET', path: 'orders/{order_id}', response: L1, mocks: { default: {} }, summary: 's', tag: 't' }),
  defineRoute({ audience: 'console', method: 'POST', path: 'orders/{order_id}:cancel', impact: 'none', can: 'guarded', mocks: { default: undefined }, summary: 's', tag: 't' }),
]
`,
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('1 not literal')
	})

	it('reads verbs held in a const and a can spread in through .shape', () => {
		const definitions = definitionsOf([
			`${ORDER_SCHEMAS}
const VERBS = ['cancel'] as const
export const withCan = z.object({ ...orderResponse.shape, id: z.string() })
export const viaConst = z.object({ can: CanSchema(VERBS) })
`,
		])

		expect(publishesCan('viaConst', 'cancel', definitions)).toBe(true)
		expect(publishesCan('withCan', 'delete', definitions)).toBe(true)
		expect(shapeOf('z.union([a, b])', definitions)).toBe('union')
	})

	it('accepts can: none with no can on the read', async () => {
		const result = await run(
			entityCan,
			contract({
				cancel: "can: 'none',\n    impact: 'none',",
				read: 'orderSchema',
			}),
		)

		expect(result.state).toBe('pass')
	})

	describe('each item of the list read', () => {
		it('passes a list paging the item response, directly, by name or with .meta', async () => {
			for (const list of [
				'PaginatedResponseSchema(orderResponse)',
				'CursorPaginatedResponseSchema(orderResponse)',
				"PaginatedResponseSchema(orderResponse).meta({ id: 'OrderPage' })",
				'z.object({ data: z.array(orderResponse), meta: z.object({}) })',
			]) {
				const result = await run(
					entityCan,
					contract({
						list,
					}),
				)

				expect(result.violations).toEqual([])
				expect(result.state).toBe('pass')
			}

			const files = contract({
				list: 'orderListResponse',
			})
			const result = await run(entityCan, {
				[FILE]: `${files[FILE]}\nexport const orderListResponse = PaginatedResponseSchema(orderResponse)\n`,
			})

			expect(result.state).toBe('pass')
			expect(result.summary).not.toContain('not literal')
		})

		it('refuses a list whose items carry no can.<verb>', async () => {
			for (const [list, message] of [
				[
					'PaginatedResponseSchema(orderSchema)',
					'each item of GET orders has no top-level can.cancel',
				],
				[
					"PaginatedResponseSchema(orderSchema.extend({ can: CanSchema(['delete']) }))",
					'each item of GET orders has no can.cancel',
				],
				[
					"PaginatedResponseSchema(orderSchema.extend({ can: CanSchema(['cancel']).optional() }))",
					'each item of GET orders has can optional',
				],
				[
					'z.object({ data: z.array(orderSchema), meta: z.object({}) })',
					'each item of GET orders has no top-level can.cancel',
				],
			] as const) {
				const result = await run(
					entityCan,
					contract({
						list,
					}),
				)

				expect(result.state).toBe('fail')
				expect(result.violations[0]?.message).toContain(message)
				expect(result.violations[0]?.message).toContain(
					"PaginatedResponseSchema(<item with can: CanSchema(['cancel'])>)",
				)
				expect(result.violations[0]?.rule).toBe('ENT-9')
			}
		})

		it('refuses a list read that is no page of items', async () => {
			const result = await run(
				entityCan,
				contract({
					list: 'z.object({ items: z.array(orderResponse) })',
				}),
			)

			expect(result.state).toBe('fail')
			expect(result.violations[0]?.message).toContain(
				'the response of GET orders is no page of items',
			)
		})

		it('counts, and does not judge, a list it cannot follow', async () => {
			for (const list of [
				'importedOrderPage',
				'makePage(orderResponse)',
				'z.object({ data: orderItems })',
			]) {
				const result = await run(
					entityCan,
					contract({
						list,
					}),
				)

				expect(result.state).toBe('pass')
				expect(result.summary).toContain('not literal')
			}
		})

		it('leaves the list alone when the action is can: none', async () => {
			const result = await run(
				entityCan,
				contract({
					cancel: "can: 'none',\n    impact: 'none',",
					list: 'PaginatedResponseSchema(orderSchema)',
					read: 'orderSchema',
				}),
			)

			expect(result.state).toBe('pass')
		})

		it('reads the list of a nested item and the item of an envelope', () => {
			expect(listPathOf('orders/{order_id}')).toBe('orders')
			expect(listPathOf('workspaces/{workspace_id}/invites/{invite_id}')).toBe(
				'workspaces/{workspace_id}/invites',
			)
			expect(listPathOf('session')).toBeUndefined()

			const definitions = definitionsOf([
				`${ORDER_SCHEMAS}
export const page = PagePaginatedResponseSchema(orderResponse).describe('x')
`,
			])

			expect(listItemOf('page', definitions)).toBe('orderResponse')
			expect(listItemOf('orderResponse', definitions)).toBe('none')
		})
	})
})

describe('shapeOf · the object a schema expression builds', () => {
	const definitions = definitionsOf([
		`const address = z.object({ city: z.string(), zip: z.string().optional() });
export const buyer = z.object({ name: z.string() })
export const either = z.union([address, buyer])
export const VERBS = ['cancel', 'refund'] as const
export const loop = loop
`,
	])

	/** `name` or `name?` per key, or what `shapeOf` answers instead of an object. */
	function read(expression: string) {
		const shape = shapeOf(expression, definitions)

		return shape === null || shape === 'union'
			? shape
			: [
					...shape.keys,
				].map(([key, { optional }]) => (optional ? `${key}?` : key))
	}

	it.each([
		[
			'z.intersection(address, buyer)',
			[
				'city',
				'zip?',
				'name',
			],
		],
		[
			'address.and(buyer)',
			[
				'city',
				'zip?',
				'name',
			],
		],
		[
			'address.merge(buyer)',
			[
				'city',
				'zip?',
				'name',
			],
		],
		[
			'address.extend(buyer.shape)',
			[
				'city',
				'zip?',
				'name',
			],
		],
		[
			'z.strictObject({ ...buyer.shape, age: z.number() })',
			[
				'name',
				'age',
			],
		],
		[
			'address.partial()',
			[
				'city?',
				'zip?',
			],
		],
		[
			'address.partial({ city: true })',
			[
				'city?',
				'zip?',
			],
		],
		[
			'address.extend({ a: z.string() }).partial({ a: true })',
			[
				'city',
				'zip?',
				'a?',
			],
		],
		[
			'address.required()',
			[
				'city',
				'zip',
			],
		],
		[
			"address.pick({ 'zip': true })",
			[
				'zip?',
			],
		],
		[
			'address.omit({ zip: true })',
			[
				'city',
			],
		],
		[
			'((buyer))',
			[
				'name',
			],
		],
		[
			"buyer.strict().meta({ id: 'Buyer' })",
			[
				'name',
			],
		],
		[
			'CanSchema(VERBS)',
			[
				'cancel',
				'refund',
			],
		],
	])('reads %s', (expression, keys) => {
		expect(read(expression)).toEqual(keys)
	})

	it.each([
		'either',
		'either.describe("one of two")',
		'z.intersection(either, buyer)',
		'buyer.merge(either)',
	])('answers a union for %s', (expression) => {
		expect(read(expression)).toBe('union')
	})

	it.each([
		'z.string()',
		'z.object(fields)',
		'z.object({ ...fields })',
		'z.object({ ...either.shape })',
		'z.object({ [KEY]: z.string() })',
		'z.object({ name: z.string()',
		'z.intersection(buyer, external)',
		'buyer.extend(either.shape)',
		'buyer.extend(fields)',
		'buyer.merge(external)',
		'buyer.transform(toName)',
		'buyer.extend({ name: z.string()',
		'either.extend({ name: z.string() })',
		'(buyer).extend({ name: z.string() })',
		'buildSchema(buyer)',
		'CanSchema(verbsOf(order))',
		'CanSchema(EXTERNAL)',
		'CanSchema([',
		'external',
		'loop',
		"'text'",
	])('leaves %s unread, never judged', (expression) => {
		expect(read(expression)).toBeNull()
	})
})

describe('what the contract does not write out', () => {
	const definitions = definitionsOf([
		"export const orderActionSchema = z.enum(['cancel'])",
	])

	it('accepts no action on an impact read with no query, and reads the enum its key names', () => {
		expect(impactEnum(undefined, definitions)).toEqual([])
		expect(
			impactEnum('z.object({ action: orderActionSchema })', definitions),
		).toEqual([
			'cancel',
		])
		expect(
			impactEnum('z.object({ action: externalSchema })', definitions),
		).toBeNull()
		expect(
			impactEnum('z.object({ action: z.enum(EXTERNAL) })', definitions),
		).toBeNull()
	})

	it('reads a version, defaults to 1 and leaves one that is no number unread', () => {
		const versionOf = (options: string) =>
			contractCalls(FILE, `defineRoute({ method: 'GET', ${options} })`)[0]
				?.version

		expect(versionOf("path: 'orders'")).toBe(1)
		expect(versionOf('version: 2')).toBe(2)
		expect(versionOf('version: CURRENT')).toBeNull()
	})

	it('reads no call out of a file that stops in the middle of one', () => {
		expect(contractCalls(FILE, "defineRoute({ method: 'GET',")).toEqual([])
	})

	it('follows no list item it cannot see', () => {
		expect(listItemOf(undefined, definitions)).toBe('none')
		expect(listItemOf('PaginatedResponseSchema()', definitions)).toBeNull()
		expect(
			listItemOf('PaginatedResponseSchema(order).transform(x)', definitions),
		).toBeNull()
		expect(listItemOf('z.object({ data: z.array() })', definitions)).toBeNull()
		expect(listItemOf('z.object({ data: orders })', definitions)).toBeNull()
		expect(
			listItemOf(
				'loop',
				definitionsOf([
					'export const loop = loop',
				]),
			),
		).toBeNull()
	})

	it('counts, and does not judge, an impact and a can that are no literal', async () => {
		const files = contract({
			cancel: 'can: CANCEL_CAN,\n    impact: CANCEL_IMPACT,',
		})

		for (const check of [
			actionImpact,
			entityCan,
		]) {
			const result = await run(check, files)

			expect(result.violations).toEqual([])
			expect(result.summary).toContain('1 not literal')
		}
	})

	it('refuses an item read that answers nothing, and one whose impact read does', async () => {
		const files = contract()
		const source = files[FILE] ?? ''
		const guarded = await run(entityCan, {
			[FILE]: source.replace('    response: orderResponse,\n', ''),
		})
		const impact = await run(actionImpact, {
			[FILE]: source.replace('    response: ActionImpactSchema(),\n', ''),
		})

		expect(guarded.violations.map(({ message }) => message)).toEqual([
			expect.stringContaining(
				'the response of GET orders/{order_id} has no response',
			),
		])
		expect(impact.violations.map(({ message }) => message)).toEqual([
			expect.stringContaining(
				'answers something other than ActionImpactSchema()',
			),
		])
	})

	it('counts an impact read whose response lives in another package', async () => {
		const files = contract()
		const result = await run(actionImpact, {
			[FILE]: (files[FILE] ?? '').replace(
				'response: ActionImpactSchema()',
				'response: externalImpact',
			),
		})

		expect(result.violations).toEqual([])
		expect(result.summary).toContain('1 not literal')
	})

	it('counts a can that is a union, and a list whose item lives in another package', async () => {
		const union = await run(
			entityCan,
			contract({
				read: 'z.object({ can: z.union([CanSchema([]), z.null()]) })',
			}),
		)
		const list = await run(
			entityCan,
			contract({
				list: 'PaginatedResponseSchema(externalOrder)',
			}),
		)

		expect([
			union.state,
			list.state,
		]).toEqual([
			'pass',
			'pass',
		])
		expect(union.summary).toContain('1 not literal')
		expect(list.summary).toContain('1 not literal')
	})

	it('names a route by its audience and its version', async () => {
		const result = await run(actionImpact, {
			[FILE]:
				"defineRoute({ audience: 'console', method: 'POST', path: 'orders:close', version: 2 })\ndefineRoute({ method: 'DELETE', path: 'orders/{order_id}' })",
		})

		expect(
			result.violations.map(({ message }) => message.split(' is an ')[0]),
		).toEqual([
			'POST console/v2/orders:close',
			'DELETE orders/{order_id}',
		])
	})
})
