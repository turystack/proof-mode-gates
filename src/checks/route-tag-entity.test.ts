import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { owningDomain, routeTagEntity } from '@/checks/route-tag-entity.js'

function run(files: Record<string, string>) {
	const context: CheckContext = {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}

	return routeTagEntity.run(context)
}

const BILLING_TABLES = [
	"import { BillingWebhook } from '@/entities/billing-webhook/billing-webhook.entity.js'",
	"import { Invoice } from '@/entities/invoice/invoice.entity.js'",
	'export const billingTables = defineDatabaseTables(databaseSchema, {',
	'  billing_invoice: { entity: Invoice },',
	'  billing_webhook: { entity: BillingWebhook },',
	'})',
].join('\n')

function route(options: {
	audience?: string
	operationId?: string
	path: string
	tag: string
	extra?: string
}): string {
	return [
		"import { defineRoute } from '@turystack/nestjs-server/contract'",
		'export const routes = [',
		'  defineRoute({',
		...(options.audience === undefined
			? []
			: [
					`    audience: '${options.audience}',`,
				]),
		"    method: 'GET',",
		...(options.extra === undefined
			? []
			: [
					options.extra,
				]),
		`    operationId: '${options.operationId ?? 'getThing'}',`,
		`    path: '${options.path}',`,
		`    tag: '${options.tag}',`,
		'  }),',
		']',
	].join('\n')
}

const INVOICE_CONTRACT =
	'apps/api/src/controllers/console/billing/invoice/invoice.controller.contract.ts'

describe('route-tag-entity (CTL-2)', () => {
	it('reads the owning domain from the controller folder', () => {
		expect(owningDomain(INVOICE_CONTRACT, true)).toBe('billing')
		expect(
			owningDomain(
				'apps/api/src/controllers/webhooks/billing/stripe/stripe.controller.contract.ts',
				true,
			),
		).toBe('billing')
		expect(
			owningDomain('src/controllers/order/order.controller.contract.ts', false),
		).toBe('order')
		expect(owningDomain('apps/api/src/contract.ts', true)).toBeUndefined()
	})

	describe('accepts', () => {
		it('a tag that is an entity database.tables.ts registers', async () => {
			const result = await run({
				'domains/billing/src/database.tables.ts': BILLING_TABLES,
				[INVOICE_CONTRACT]: route({
					audience: 'console',
					path: 'invoices',
					tag: 'Invoice',
				}),
			})

			expect(result.violations).toEqual([])
			expect(result.state).toBe('pass')
		})

		it("a provider webhook tagged with billing's webhook entity", async () => {
			const result = await run({
				'apps/api/src/controllers/webhooks/billing/stripe/stripe.controller.contract.ts':
					route({
						audience: 'webhooks',
						path: 'stripe',
						tag: 'BillingWebhook',
					}),
				'domains/billing/src/database.tables.ts': BILLING_TABLES,
			})

			expect(result.violations).toEqual([])
		})

		it('a domain with no database.tables.ts, by its entity folders', async () => {
			const result = await run({
				'apps/api/src/controllers/member/chat/conversation/conversation.controller.contract.ts':
					route({
						audience: 'member',
						path: 'conversations',
						tag: 'Conversation',
					}),
				'domains/chat/src/entities/conversation/conversation.entity.ts':
					'export class Conversation {}',
				'domains/chat/src/entities/message/message.entity.ts':
					'export class Message {}',
			})

			expect(result.violations).toEqual([])
		})

		it("the owner's named tags: Otp, PlatformPlan, PaymentMethod, Storage", async () => {
			const result = await run({
				'apps/api/src/controllers/auth/iam/otp/otp.controller.contract.ts':
					route({
						audience: 'auth',
						path: 'otps',
						tag: 'Otp',
					}),
				'apps/api/src/controllers/checkout/billing/payment-method/payment-method.controller.contract.ts':
					route({
						audience: 'checkout',
						path: 'payment-methods',
						tag: 'PaymentMethod',
					}),
				'apps/api/src/controllers/checkout/billing/platform-plan/platform-plan.controller.contract.ts':
					route({
						audience: 'checkout',
						path: 'platform-plans',
						tag: 'PlatformPlan',
					}),
				'apps/api/src/controllers/console/iam/storage/storage.controller.contract.ts':
					route({
						audience: 'console',
						path: 'storage:sign-upload',
						tag: 'Storage',
					}),
				'domains/billing/src/database.tables.ts': BILLING_TABLES,
				'domains/iam/src/entities/user/user.entity.ts': 'export class User {}',
			})

			expect(result.violations).toEqual([])
		})

		it('Gear where the owning domain has MemberGear', async () => {
			const result = await run({
				'apps/api/src/controllers/member/member/gear/gear.controller.contract.ts':
					route({
						audience: 'member',
						path: 'gears',
						tag: 'Gear',
					}),
				'domains/member/src/entities/member-gear/member-gear.entity.ts':
					'export class MemberGear {}',
			})

			expect(result.violations).toEqual([])
		})

		it('Term where the owning domain has TermVersion', async () => {
			const result = await run({
				'apps/api/src/controllers/console/term/term/term.controller.contract.ts':
					route({
						audience: 'console',
						path: 'terms/{kind}:publish-version',
						tag: 'Term',
					}),
				'domains/term/src/entities/term-version/term-version.entity.ts':
					'export class TermVersion {}',
			})

			expect(result.violations).toEqual([])
		})

		it('Profile on a path that starts with profile', async () => {
			const result = await run({
				'apps/api/src/controllers/member/iam/password/password.controller.contract.ts':
					route({
						audience: 'member',
						path: 'profile:change-password',
						tag: 'Profile',
					}),
				'apps/api/src/controllers/member/iam/profile/profile.controller.contract.ts':
					route({
						audience: 'member',
						path: 'profile',
						tag: 'Profile',
					}),
				'domains/iam/src/entities/user/user.entity.ts': 'export class User {}',
			})

			expect(result.violations).toEqual([])
		})

		it('ignores a tag: inside mock data', async () => {
			const result = await run({
				'domains/billing/src/database.tables.ts': BILLING_TABLES,
				[INVOICE_CONTRACT]: route({
					audience: 'console',
					extra: "    mocks: { many: { data: [{ tag: 'OKP-0042' }] } },",
					path: 'invoices',
					tag: 'Invoice',
				}),
			})

			expect(result.violations).toEqual([])
		})
	})

	describe('refuses', () => {
		it('a tag that is no entity of the owning domain, naming the accepted ones', async () => {
			const result = await run({
				'apps/api/src/controllers/webhooks/billing/stripe/stripe.controller.contract.ts':
					route({
						audience: 'webhooks',
						operationId: 'receiveStripeEvent',
						path: 'stripe',
						tag: 'Stripe',
					}),
				'domains/billing/src/database.tables.ts': BILLING_TABLES,
			})

			expect(result.state).toBe('fail')
			expect(result.violations).toEqual([
				expect.objectContaining({
					line: 3,
					message: expect.stringMatching(
						/receiveStripeEvent \(GET stripe\): tag 'Stripe' is no entity of the owning domain `billing`.*accepted: BillingWebhook, Invoice$/,
					),
					rule: 'CTL-2',
				}),
			])
		})

		it("an entity of another domain, not the controller's", async () => {
			const result = await run({
				'domains/billing/src/database.tables.ts': BILLING_TABLES,
				'domains/custody/src/entities/custody-slot/custody-slot.entity.ts':
					'export class CustodySlot {}',
				[INVOICE_CONTRACT]: route({
					audience: 'console',
					path: 'invoices',
					tag: 'CustodySlot',
				}),
			})

			expect(result.violations).toHaveLength(1)
		})

		it('Gear where the owning domain has no MemberGear', async () => {
			const result = await run({
				'apps/api/src/controllers/console/rental/gear/gear.controller.contract.ts':
					route({
						audience: 'console',
						path: 'gears',
						tag: 'Gear',
					}),
				'domains/rental/src/entities/rental/rental.entity.ts':
					'export class Rental {}',
			})

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining("tag 'Gear' is no entity"),
			])
		})

		it('Term where the owning domain has no TermVersion', async () => {
			const result = await run({
				'apps/api/src/controllers/console/rental/term/term.controller.contract.ts':
					route({
						audience: 'console',
						path: 'terms',
						tag: 'Term',
					}),
				'domains/rental/src/entities/rental/rental.entity.ts':
					'export class Rental {}',
			})

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining("tag 'Term' is no entity"),
			])
		})

		it('Profile on a path that is not the profile singleton', async () => {
			const result = await run({
				'apps/api/src/controllers/member/member/member-profile/member-profile.controller.contract.ts':
					route({
						audience: 'member',
						path: 'member-profiles',
						tag: 'Profile',
					}),
				'domains/member/src/entities/member-profile/member-profile.entity.ts':
					'export class MemberProfile {}',
			})

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining("tag 'Profile' is no entity"),
			])
		})

		it('a screen tag over an aggregating read', async () => {
			const result = await run({
				'apps/api/src/controllers/console/custody/board/board.controller.contract.ts':
					route({
						audience: 'console',
						path: 'custody-boards',
						tag: 'Board',
					}),
				'domains/custody/src/entities/custody-sea-session/custody-sea-session.entity.ts':
					'export class CustodySeaSession {}',
			})

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining('accepted: CustodySeaSession'),
			])
		})

		it('a tag that is not a literal, and a route with no tag', async () => {
			const result = await run({
				'domains/billing/src/database.tables.ts': BILLING_TABLES,
				[INVOICE_CONTRACT]:
					"defineRoute({ audience: 'console', method: 'GET', operationId: 'listInvoices', path: 'invoices', tag: TAG })\ndefineRoute({ audience: 'console', method: 'GET', operationId: 'getInvoice', path: 'invoices/{invoice_id}' })",
			})

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining('not a string literal'),
				expect.stringContaining('declares no tag'),
			])
		})

		it('a route of a domain with no entity at all', async () => {
			const result = await run({
				'apps/api/src/controllers/console/health/health/health.controller.contract.ts':
					route({
						audience: 'console',
						path: 'health',
						tag: 'Health',
					}),
			})

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining(
					'none — domains/health/src has no database.tables.ts',
				),
			])
		})
	})

	describe('reads the registry and the route as written', () => {
		it('an Entity suffix, a namespaced class and an entity after nested options', async () => {
			const result = await run({
				'apps/api/src/controllers/console/billing/cart/cart.controller.contract.ts':
					route({
						audience: 'console',
						path: 'carts',
						tag: 'Cart',
					}),
				'apps/api/src/controllers/console/billing/invoice/invoice.controller.contract.ts':
					route({
						audience: 'console',
						path: 'invoices',
						tag: 'Invoice',
					}),
				'apps/api/src/controllers/console/billing/payout/payout.controller.contract.ts':
					route({
						audience: 'console',
						path: 'payouts',
						tag: 'Payout',
					}),
				'domains/billing/src/database.tables.ts': [
					"import { InvoiceEntity } from '@/entities/invoice/invoice.entity.js'",
					"import * as E from '@/entities/cart/cart.entity.js'",
					"import { Payout } from '@/entities/payout/payout.entity.js'",
					'export const t = defineDatabaseTables(s, {',
					'  billing_invoice: { entity: InvoiceEntity },',
					'  billing_cart: { entity: E.Cart },',
					'  billing_payout: { indexes: { a: 1 }, entity: Payout },',
					'})',
				].join('\n'),
			})

			expect(result.violations).toEqual([])
		})

		it('ignores a table that is commented out', async () => {
			const result = await run({
				'apps/api/src/controllers/console/billing/payout/payout.controller.contract.ts':
					route({
						audience: 'console',
						path: 'payouts',
						tag: 'Payout',
					}),
				'domains/billing/src/database.tables.ts': [
					"import { Invoice } from '@/entities/invoice/invoice.entity.js'",
					"import { Payout } from '@/entities/payout/payout.entity.js'",
					'export const t = defineDatabaseTables(s, {',
					'  billing_invoice: { entity: Invoice },',
					'  // billing_payout: { entity: Payout },',
					'})',
				].join('\n'),
			})

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining('accepted: Invoice'),
			])
		})

		it('Profile on a path written with a leading slash', async () => {
			const result = await run({
				'apps/api/src/controllers/console/iam/profile/profile.controller.contract.ts':
					route({
						audience: 'console',
						path: '/profile',
						tag: 'Profile',
					}),
			})

			expect(result.violations).toEqual([])
		})

		it('a non-literal audience still owns the domain folder', async () => {
			const result = await run({
				'domains/billing/src/database.tables.ts': BILLING_TABLES,
				[INVOICE_CONTRACT]:
					"defineRoute({ audience: AUDIENCE, method: 'GET', operationId: 'listInvoices', path: 'invoices', tag: 'Invoice' })",
			})

			expect(result.violations).toEqual([])
		})
	})

	it('nothing to read is skipped, not passed', async () => {
		expect((await run({})).state).toBe('skipped')
	})

	it('names no domain for a contract that sits right under its audience', async () => {
		const file =
			'apps/api/src/controllers/console/invoice.controller.contract.ts'
		const messagesOf = async (source: string) =>
			(
				await run({
					'domains/billing/src/database.tables.ts': BILLING_TABLES,
					[file]: source,
				})
			).violations.map(({ message }) => message)

		expect(
			await messagesOf(
				route({
					audience: 'console',
					path: 'invoices',
					tag: 'Invoice',
				}),
			),
		).toEqual([
			expect.stringContaining(
				"tag 'Invoice' is no entity of the owning domain `?`",
			),
		])
		expect(
			await messagesOf(
				"defineRoute({ audience: 'console', method: 'GET', operationId: 'getThing', path: 'invoices', tag: TAG })",
			),
		).toEqual([
			expect.stringContaining('entities of `?`: none — domains/?/src has no'),
		])
		expect(
			await messagesOf(
				"defineRoute({ audience: 'console', method: 'GET', operationId: 'getThing', path: 'invoices' })",
			),
		).toEqual([
			expect.stringContaining(
				'getThing (GET invoices): declares no tag — the tag is the PascalCase name of an entity of `?`',
			),
		])
	})

	it('still names a route whose operationId, method and path it cannot read', async () => {
		const result = await run({
			'domains/billing/src/database.tables.ts': BILLING_TABLES,
			[INVOICE_CONTRACT]:
				"defineRoute({ audience: 'console', method: METHOD, path: PATH, tag: 'Ghost' })",
		})

		expect(result.violations.map(({ message }) => message)).toEqual([
			expect.stringContaining("(no operationId) (GET ?): tag 'Ghost'"),
		])
	})

	it('takes no entity from a class the tables file does not import', async () => {
		const result = await run({
			'domains/billing/src/database.tables.ts': `${BILLING_TABLES}\nconst ghost = { entity: Ghost }`,
			[INVOICE_CONTRACT]: route({
				audience: 'console',
				path: 'ghosts',
				tag: 'Ghost',
			}),
		})

		expect(result.violations.map(({ message }) => message)).toEqual([
			expect.stringContaining('accepted: BillingWebhook, Invoice'),
		])
	})
})
