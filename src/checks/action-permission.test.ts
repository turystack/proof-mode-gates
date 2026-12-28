import { describe, expect, it } from 'vitest'

import { actionPermission } from '@/checks/action-permission.js'

const FILE =
	'apps/api/src/controllers/console/billing-catalog/product/product.controller.ts'

async function messages(body: string, prefix = ''): Promise<string[]> {
	const source = `${prefix}export class ProductConsoleController {\n${body}\n}`
	const result = await actionPermission.run({
		changed: [
			FILE,
		],
		files: [
			FILE,
		],
		async read() {
			return source
		},
		workingDirectory: '/virtual',
	})

	return result.violations.map((violation) => violation.message)
}

/** One route: `@ACL(<guard>)` over `@Route({ method, path })`. */
const route = (guard: string, method: string, path: string, name: string) =>
	[
		`  @ACL(${guard}, {`,
		'    requireOrganization: true,',
		'  })',
		'  @Route({',
		`    method: '${method}',`,
		`    path: '${path}',`,
		'  })',
		`  async ${name}() {}`,
	].join('\n')

const ACTIONS = [
	route(
		'PERMISSION.console.product.read',
		'GET',
		'products/:product_id',
		'read',
	),
	route(
		'PERMISSION.console.product.update',
		'PATCH',
		'products/:product_id',
		'update',
	),
	route(
		'PERMISSION.console.product.delete',
		'DELETE',
		'products/:product_id',
		'remove',
	),
	route(
		'PERMISSION.console.product.archive',
		'POST',
		'products/:product_id::archive',
		'archive',
	),
	route(
		'PERMISSION.console.product.change_offer',
		'POST',
		'products/:product_id::change-offer',
		'changeOffer',
	),
].join('\n\n')

const impact = (guard: string) =>
	route(guard, 'GET', 'products/:product_id/impact', 'impact')

const map = (keys: string) =>
	`{\n    byQuery: 'action',\n    keys: {\n${keys}\n    },\n  }`

describe('action-permission (CTL-14) — the impact read', () => {
	it('accepts a fixed key that is the key of an action of the same target', async () => {
		expect(
			await messages(
				`${ACTIONS}\n\n${impact('PERMISSION.console.product.archive')}`,
			),
		).toEqual([])
	})

	it("accepts the PATCH's key as the fixed key of the update's impact", async () => {
		expect(
			await messages(
				`${ACTIONS}\n\n${impact('PERMISSION.console.product.update')}`,
			),
		).toEqual([])
	})

	it("refuses the resource's read key", async () => {
		expect(
			await messages(
				`${ACTIONS}\n\n${impact('PERMISSION.console.product.read')}`,
			),
		).toEqual([
			expect.stringMatching(
				/^GET products\/:product_id\/impact is gated by `console\.product\.read`, which is no action key of `products\/:product_id` — the impact asks for the key of the action it previews \(`console\.product\.update`, `console\.product\.delete`, `console\.product\.archive`, `console\.product\.change_offer`\); when it previews several, declare the map/,
			),
		])
	})

	it("refuses a key borrowed from another target's action", async () => {
		const other = route(
			'PERMISSION.console.product_price.archive',
			'POST',
			'product-prices/:product_price_id::archive',
			'archivePrice',
		)

		expect(
			await messages(
				`${ACTIONS}\n\n${other}\n\n${impact('PERMISSION.console.product_price.archive')}`,
			),
		).toEqual([
			// The action sees its key asked by another target's impact, as before.
			expect.stringContaining(
				'POST product-prices/:product_price_id::archive shares `console.product_price.archive` with GET products/:product_id/impact',
			),
			expect.stringContaining(
				'is gated by `console.product_price.archive`, which is no action key of `products/:product_id`',
			),
		])
	})

	it('accepts a map whose every verb is an action of the target, with its key', async () => {
		const guard = map(
			[
				'      archive: PERMISSION.console.product.archive,',
				"      change_offer: 'console:product.change_offer',",
				'      delete: PERMISSION.console.product.delete,',
				// The resource's update is the PATCH's own key: not borrowed here.
				'      update: PERMISSION.console.product.update,',
			].join('\n'),
		)

		expect(await messages(`${ACTIONS}\n\n${impact(guard)}`)).toEqual([])
	})

	it("refuses a verb mapped to a key that is not its action's", async () => {
		const guard = map(
			[
				'      archive: PERMISSION.console.product.read,',
				'      delete: PERMISSION.console.product.delete,',
			].join('\n'),
		)

		expect(await messages(`${ACTIONS}\n\n${impact(guard)}`)).toEqual([
			"GET products/:product_id/impact maps `archive` to `console.product.read`, and POST products/:product_id::archive asks for `console.product.archive` — the impact of an action asks for that action's own key",
		])
	})

	it('refuses a dead verb — one no action route of the target runs', async () => {
		const guard = map(
			[
				'      delete: PERMISSION.console.product.delete,',
				'      publish: PERMISSION.console.product.publish,',
			].join('\n'),
		)

		expect(await messages(`${ACTIONS}\n\n${impact(guard)}`)).toEqual([
			expect.stringMatching(
				/^GET products\/:product_id\/impact maps the verb `publish` to a key, and no action route of `products\/:product_id` runs it/,
			),
		])
	})

	it('does not read a key it cannot resolve (a constant, a call)', async () => {
		const guard = map('      delete: DELETE_KEY,')

		expect(await messages(`${ACTIONS}\n\n${impact(guard)}`)).toEqual([])
		expect(await messages(`${ACTIONS}\n\n${impact('IMPACT_KEY')}`)).toEqual([])
	})

	it("does not count the map's value as a key the action shares", async () => {
		const guard = map('      archive: PERMISSION.console.product.archive,')

		expect(await messages(`${ACTIONS}\n\n${impact(guard)}`)).toEqual([])
	})

	it("joins the controller's own path to the route's", async () => {
		const body = [
			route(
				'PERMISSION.console.product.delete',
				'DELETE',
				':product_id',
				'remove',
			),
			route(
				'PERMISSION.console.product.read',
				'GET',
				':product_id/impact',
				'impact',
			),
		].join('\n\n')

		expect(
			await messages(
				body,
				"@Controller({ path: 'products', prefix: 'console' })\n",
			),
		).toEqual([
			expect.stringContaining(
				'GET products/:product_id/impact is gated by `console.product.read`',
			),
		])
	})

	it('leaves the self-service profile alone', async () => {
		const body = route(
			'PERMISSION.console.profile.read',
			'GET',
			'profile/impact',
			'impact',
		)

		expect(await messages(body)).toEqual([])
	})
})

describe('action-permission (CTL-14) — the action routes, as before', () => {
	it("refuses an action gated by the resource's update", async () => {
		const body = route(
			'PERMISSION.console.product.update',
			'POST',
			'products/:product_id::archive',
			'archive',
		)

		expect(await messages(body)).toEqual([
			expect.stringContaining(
				"POST products/:product_id::archive is gated by `console.product.update` — an action has its own key, named for its verb (`<audience>:<resource>.<verb>`), never the resource's update",
			),
		])
	})

	it('refuses two actions sharing one key, and reads a string key', async () => {
		const body = [
			route(
				"'console:product.archive'",
				'POST',
				'products/:product_id::archive',
				'archive',
			),
			route(
				'PERMISSION.console.product.archive',
				'POST',
				'products/:product_id::restore',
				'restore',
			),
		].join('\n\n')

		expect(await messages(body)).toEqual([
			expect.stringContaining(
				'POST products/:product_id::archive shares `console.product.archive` with POST products/:product_id::restore',
			),
			expect.stringContaining(
				'POST products/:product_id::restore shares `console.product.archive` with POST products/:product_id::archive',
			),
		])
	})
})

describe('CTL-14 · a namespace the project declares self-service', () => {
	const CHECKOUT =
		'apps/api/src/controllers/checkout/billing/cart/cart.controller.ts'
	const run = (body: string, manifest?: unknown) => {
		const files: Record<string, string> = {
			[CHECKOUT]: `export class CartCheckoutController {\n${body}\n}`,
		}

		if (manifest !== undefined) {
			files['package.json'] = JSON.stringify(manifest)
		}

		return actionPermission.run({
			changed: [],
			files: Object.keys(files),
			read: async (file) => files[file] ?? '',
			workingDirectory: '/virtual',
		})
	}
	const SHARED = [
		route(
			'PERMISSION.customer.order.create',
			'POST',
			'carts/:cart_id::quote',
			'quote',
		),
		route(
			'PERMISSION.customer.order.create',
			'POST',
			'carts/:cart_id::remove-item',
			'removeItem',
		),
	].join('\n\n')

	it('refuses two actions sharing a key of a namespace nobody declared', async () => {
		const result = await run(SHARED)

		expect(result.violations).toHaveLength(2)
	})

	it('reads the keys of a declared namespace as it reads the profile: no route of it is judged', async () => {
		const result = await run(SHARED, {
			turystack: {
				selfServiceNamespaces: [
					'customer',
				],
			},
		})

		expect(result.state).toBe('pass')
	})

	it('still judges the namespaces left out of the declaration', async () => {
		const body = SHARED.replaceAll('customer', 'console')
		const result = await run(body, {
			turystack: {
				selfServiceNamespaces: [
					'customer',
				],
			},
		})

		expect(result.violations).toHaveLength(2)
	})

	it('reports an entry that is no namespace', async () => {
		const result = await run(SHARED, {
			turystack: {
				selfServiceNamespaces: [
					'Customer:',
				],
			},
		})

		expect(result.violations[0]).toEqual(
			expect.objectContaining({
				file: 'package.json',
				message: expect.stringContaining('is no permission namespace'),
			}),
		)
	})
})

describe('action-permission (CTL-14) — one key per action, across the controllers', () => {
	const CONTROLLERS = 'apps/api/src/controllers'
	const INSPECTION = `${CONTROLLERS}/console/custody/custody-inspection/custody-inspection.controller.ts`
	const RENTAL = `${CONTROLLERS}/console/rental/rental/rental.controller.ts`
	const TEAM_INSPECTION = INSPECTION.replace('/console/', '/management/')
	const TEAM_RENTAL = RENTAL.replace('/console/', '/management/')
	const KEY = 'PERMISSION.console.custody_inspection.resolve_dispute'
	const resolveDispute = route(
		KEY,
		'POST',
		'custody-inspections/:custody_inspection_id::resolve-dispute',
		'resolveDispute',
	)
	const resolveDamage = (key: string) =>
		route(
			key,
			'POST',
			'rentals/:rental_id::resolve-damage-dispute',
			'resolveDamageDispute',
		)

	async function run(files: Record<string, string>) {
		const result = await actionPermission.run({
			changed: [],
			files: Object.keys(files),
			read: async (file) =>
				file in files ? `export class Api {\n${files[file]}\n}` : '',
			workingDirectory: '/virtual',
		})

		return result.violations.map(
			({ file, message }) => `${file.split('/').at(-1)} ${message}`,
		)
	}

	it('refuses the key of an action of another controller, told once per action', async () => {
		expect(
			await run({
				[INSPECTION]: resolveDispute,
				[RENTAL]: resolveDamage(KEY),
				[TEAM_RENTAL]: resolveDamage(KEY),
			}),
		).toEqual([
			expect.stringContaining(
				'custody-inspection.controller.ts POST custody-inspections/:custody_inspection_id::resolve-dispute shares `console.custody_inspection.resolve_dispute` with POST rentals/:rental_id::resolve-damage-dispute',
			),
			expect.stringContaining(
				'rental.controller.ts POST rentals/:rental_id::resolve-damage-dispute shares',
			),
			expect.stringContaining(
				'rental.controller.ts POST rentals/:rental_id::resolve-damage-dispute shares',
			),
		])
	})

	it('accepts one action served by two controllers under the one key of the catalogue', async () => {
		expect(
			await run({
				[INSPECTION]: `${resolveDispute}\n\n${route(KEY, 'GET', 'custody-inspections/:custody_inspection_id/impact', 'impact')}`,
				[TEAM_INSPECTION]: resolveDispute.replaceAll(
					'custody_inspection_id',
					'inspection_id',
				),
			}),
		).toEqual([])
	})

	it('refuses the preview and the quote that ride on the key of their action', async () => {
		const sale = 'PERMISSION.console.invoice.counter_sale'

		expect(
			await run({
				[INSPECTION]: route(sale, 'POST', 'invoices::counter-sale', 'sell'),
				[RENTAL]: route(
					sale,
					'POST',
					'invoices::counter-sale-preview',
					'preview',
				),
			}),
		).toHaveLength(2)
	})
})

describe('action-permission · a key that says something else', () => {
	it('refuses a write gated by a reading key', async () => {
		const found = await messages(
			route('PERMISSION.console.product.read', 'POST', 'products', 'create'),
		)

		expect(found).toHaveLength(1)
		expect(found[0]).toContain('may only read')
	})

	it('refuses two actions with their keys swapped', async () => {
		const found = await messages(
			[
				route(
					'PERMISSION.console.invoice.refund',
					'POST',
					'invoices/:invoice_id::cancel',
					'cancel',
				),
				route(
					'PERMISSION.console.invoice.cancel',
					'POST',
					'invoices/:invoice_id::refund',
					'refund',
				),
			].join('\n\n'),
		)

		expect(found).toHaveLength(2)
		expect(found[0]).toContain('the name of POST invoices/:invoice_id::refund')
	})

	it('accepts a synonym no other action of the target runs', async () => {
		expect(
			await messages(
				route(
					'PERMISSION.console.event.leave',
					'POST',
					'events/:event_id::withdraw',
					'withdraw',
				),
			),
		).toEqual([])
	})
})
