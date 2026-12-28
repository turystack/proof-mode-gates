import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	entityModels,
	isModelPrimaryKey,
	modelFieldOrder,
	modelMarkdownFindings,
	orderFindings,
	placementOf,
	schemaModels,
	snakeOf,
} from '@/checks/model-field-order.js'

const model = (name: string | null, fields: string[], primary?: string) => ({
	fields: fields.map((field, index) => ({
		isPrimaryKey: field === primary,
		line: index + 1,
		name: field,
	})),
	name,
})

/** `name` of every field reported out of place. */
const misplaced = (
	name: string | null,
	fields: string[],
	tables = new Set<string>(),
) => orderFindings(model(name, fields), tables).map((finding) => finding.name)

const groupOf = (name: string, fields: string[], table = 'order') => {
	const one = model(table, fields)
	const field = one.fields.find((candidate) => candidate.name === name)

	if (!field) {
		throw new Error(`${name} is not in the model`)
	}

	return placementOf(field, one).group
}

describe('ENT-5 · SCH-8 · where a field belongs', () => {
	const row = [
		'order_id',
		'buyer_user_id',
		'buyer_user',
		'provider',
		'provider_payment_id',
		'total',
		'is_gift',
		'has_discount',
		'status',
		'payment_status',
		'paid_at',
		'created_at',
		'updated_at',
		'deleted_at',
		'created_by',
		'updated_by',
		'deleted_by',
	]

	for (const [name, group] of [
		[
			'order_id',
			1,
		],
		[
			'buyer_user_id',
			2,
		],
		[
			'buyer_user',
			2,
		],
		[
			'provider',
			3,
		],
		[
			'provider_payment_id',
			3,
		],
		[
			'total',
			3,
		],
		[
			'paid_at',
			6,
		],
		[
			'is_gift',
			4,
		],
		[
			'has_discount',
			4,
		],
		[
			'status',
			5,
		],
		[
			'payment_status',
			5,
		],
		[
			'created_at',
			6,
		],
		[
			'deleted_at',
			6,
		],
		[
			'created_by',
			7,
		],
		[
			'deleted_by',
			7,
		],
	] as const) {
		it(`puts ${name} in group ${group}`, () => {
			expect(groupOf(name, row)).toBe(group)
		})
	}

	it('passes a row written in the order', () => {
		expect(misplaced('order', row)).toEqual([])
	})

	it('reads the primary key from `.primaryKey()` when the name does not say it', () => {
		expect(
			orderFindings(
				model(
					null,
					[
						'id',
						'user_id',
					],
					'id',
				),
			),
		).toEqual([])
	})

	it('reads provider_id as a foreign key when provider is a table', () => {
		const one = model('order', [
			'order_id',
			'provider_id',
		])

		expect(
			placementOf(
				one.fields[1],
				one,
				new Set([
					'provider',
				]),
			).group,
		).toBe(2)
	})

	it('reads a role-prefixed external id as a field', () => {
		expect(
			groupOf('payment_provider_charge_id', [
				'payment_provider',
				'payment_provider_charge_id',
			]),
		).toBe(3)
	})

	it('reads a role-prefixed key to a provider_ table as a foreign key', () => {
		const one = model('order', [
			'order_id',
			'payment_provider_account_id',
		])

		expect(
			placementOf(
				one.fields[1],
				one,
				new Set([
					'provider_account',
				]),
			).group,
		).toBe(2)
	})

	it('reads provider_user_id as a field even beside a user table', () => {
		const one = model('user_social_identity', [
			'user_social_identity_id',
			'provider_user_id',
		])

		expect(
			placementOf(
				one.fields[1],
				one,
				new Set([
					'user',
				]),
			).group,
		).toBe(3)
	})

	it('reads a name with no `_id` beside it as a field, not an Identity', () => {
		expect(
			groupOf('category', [
				'order_id',
				'category',
			]),
		).toBe(3)
	})
})

describe('ENT-5 · SCH-8 · group 1, the primary key opens the row', () => {
	it('passes the key first', () => {
		expect(
			misplaced('order', [
				'order_id',
				'total',
			]),
		).toEqual([])
	})

	it('catches a field above the key', () => {
		expect(
			misplaced('order', [
				'total',
				'order_id',
			]),
		).toEqual([
			'order_id',
		])
	})

	it('catches a foreign key above the key', () => {
		expect(
			misplaced('membership', [
				'user_id',
				'membership_id',
			]),
		).toEqual([
			'membership_id',
		])
	})
})

describe('ENT-5 · SCH-8 · group 1 · a prefixed table and its short key', () => {
	it('reads the short key of a prefixed table as its primary key', () => {
		expect(
			groupOf(
				'user_id',
				[
					'user_id',
					'name',
				],
				'iam_user',
			),
		).toBe(1)
		expect(
			misplaced('iam_membership', [
				'membership_id',
				'user_id',
				'organization_id',
				'status',
			]),
		).toEqual([])
	})

	it('catches a foreign key above the short key', () => {
		expect(
			misplaced('iam_membership', [
				'user_id',
				'membership_id',
			]),
		).toEqual([
			'membership_id',
		])
	})

	it('keeps the full key of an unprefixed pivot: its last word is a foreign key', () => {
		expect(
			groupOf(
				'permission_id',
				[
					'role_permission_id',
					'role_id',
					'permission_id',
				],
				'role_permission',
			),
		).toBe(2)
		expect(
			misplaced('role_permission', [
				'role_permission_id',
				'role_id',
				'permission_id',
			]),
		).toEqual([])
	})
})

describe('ENT-5 · SCH-8 · group 2, foreign keys and their Identity', () => {
	it('passes foreign keys before the fields', () => {
		expect(
			misplaced('membership', [
				'membership_id',
				'user_id',
				'organization_id',
				'buyer_organization_id',
				'name',
			]),
		).toEqual([])
	})

	it('catches a foreign key below a field', () => {
		expect(
			misplaced('membership', [
				'membership_id',
				'name',
				'user_id',
			]),
		).toEqual([
			'user_id',
		])
	})

	it('passes the Identity right after its key', () => {
		expect(
			misplaced('product', [
				'product_id',
				'category_id',
				'category',
				'name',
			]),
		).toEqual([])
	})

	it('catches an Identity that left its key', () => {
		const findings = orderFindings(
			model('product', [
				'product_id',
				'category_id',
				'owner_user_id',
				'category',
			]),
		)

		expect(findings.map((finding) => finding.name)).toEqual([
			'category',
		])
		expect(findings[0].message).toContain('`category_id`')
	})

	it('catches an Identity among the fields', () => {
		expect(
			misplaced('product', [
				'product_id',
				'category_id',
				'name',
				'category',
			]),
		).toEqual([
			'category',
			'category',
		])
	})

	it('catches a foreign key below provider, which is a field', () => {
		expect(
			misplaced('user_social_identity', [
				'user_social_identity_id',
				'provider',
				'provider_user_id',
				'user_id',
			]),
		).toEqual([
			'user_id',
		])
	})
})

describe('ENT-5 · SCH-8 · group 3, the fields', () => {
	it('catches a field below a business instant', () => {
		expect(
			misplaced('otp', [
				'otp_id',
				'user_id',
				'code_hash',
				'expires_at',
				'attempts',
			]),
		).toEqual([
			'attempts',
		])
	})

	it('catches a field below a boolean', () => {
		expect(
			misplaced('coupon', [
				'coupon_id',
				'is_highlighted',
				'code',
			]),
		).toEqual([
			'code',
		])
	})

	it('catches a field below the lifecycle columns', () => {
		expect(
			misplaced('user', [
				'user_id',
				'created_at',
				'locale',
			]),
		).toEqual([
			'locale',
		])
	})
})

describe('ENT-5 · SCH-8 · group 4, booleans', () => {
	it('passes booleans after the fields and before the status', () => {
		expect(
			misplaced('price', [
				'price_id',
				'amount',
				'is_default',
				'has_trial',
				'status',
			]),
		).toEqual([])
	})

	it('catches a boolean below the status', () => {
		expect(
			misplaced('price', [
				'price_id',
				'status',
				'is_default',
			]),
		).toEqual([
			'is_default',
		])
	})
})

describe('ENT-5 · SCH-8 · group 5, the status', () => {
	it('passes the status before the lifecycle columns', () => {
		expect(
			misplaced('payment', [
				'payment_id',
				'status',
				'created_at',
			]),
		).toEqual([])
	})

	it('catches the status below a lifecycle column', () => {
		expect(
			misplaced('payment', [
				'payment_id',
				'created_at',
				'status',
			]),
		).toEqual([
			'status',
		])
	})

	it('catches a role-prefixed status below a lifecycle column', () => {
		expect(
			misplaced('payment', [
				'payment_id',
				'updated_at',
				'delivery_status',
			]),
		).toEqual([
			'delivery_status',
		])
	})
})

describe('ENT-5 · SCH-8 · groups 6 and 7, timestamps then audit', () => {
	it('passes business instants below the status and above created_at', () => {
		expect(
			misplaced('otp', [
				'otp_id',
				'user_id',
				'attempts',
				'status',
				'expires_at',
				'consumed_at',
				'created_at',
				'updated_at',
			]),
		).toEqual([])
	})

	it('catches a business instant below created_at', () => {
		expect(
			misplaced('otp', [
				'otp_id',
				'created_at',
				'expires_at',
			]),
		).toEqual([
			'expires_at',
		])
	})

	it('catches a business instant above the status', () => {
		expect(
			misplaced('invitation', [
				'invitation_id',
				'expires_at',
				'status',
			]),
		).toEqual([
			'status',
		])
	})

	it('passes the six in their written order', () => {
		expect(
			misplaced('user', [
				'user_id',
				'created_at',
				'updated_at',
				'deleted_at',
				'created_by',
				'updated_by',
				'deleted_by',
			]),
		).toEqual([])
	})

	it('passes a table that skips some of them', () => {
		expect(
			misplaced('user', [
				'user_id',
				'created_at',
				'updated_at',
				'created_by',
				'updated_by',
			]),
		).toEqual([])
	})

	it('catches updated_at above created_at', () => {
		const findings = orderFindings(
			model('user', [
				'user_id',
				'updated_at',
				'created_at',
			]),
		)

		expect(findings.map((finding) => finding.name)).toEqual([
			'created_at',
		])
		expect(findings[0].message).toContain('the last group is written')
	})

	it('catches an audit column above a timestamp', () => {
		expect(
			misplaced('user', [
				'user_id',
				'created_at',
				'created_by',
				'deleted_at',
			]),
		).toEqual([
			'deleted_at',
		])
	})

	it('reports one finding per misplaced field, not one per field it passed', () => {
		expect(
			misplaced('user', [
				'user_id',
				'name',
				'email',
				'status',
				'created_at',
				'organization_id',
			]),
		).toEqual([
			'organization_id',
		])
	})

	it('says where the field belongs', () => {
		const [finding] = orderFindings(
			model('user', [
				'user_id',
				'is_active',
				'name',
			]),
		)

		expect(finding.message).toContain('`name` is a field')
		expect(finding.message).toContain('`is_active`, a boolean')
	})
})

describe('model-field-order · reading the sources', () => {
	it('names a Zod row object by its variable', () => {
		const source = [
			'export const billingBuyerSchema = z.object({',
			"  billing_buyer_id: PrefixedIdSchema('bby'),",
			"  user_id: PrefixedIdSchema('usr'),",
			'})',
		].join('\n')

		expect(schemaModels(source)).toEqual([
			{
				fields: [
					{
						line: 2,
						name: 'billing_buyer_id',
					},
					{
						line: 3,
						name: 'user_id',
					},
				],
				name: 'billing_buyer',
			},
		])
	})

	it('reads a Drizzle table with its primary key, schema.id included', () => {
		const source = [
			'export const databaseSchema = defineDatabaseSchema((schema) => ({',
			'  order: schema.table({',
			"    order_id: schema.id('ord'),",
			'  }),',
			'}))',
		].join('\n')

		expect(schemaModels(source)).toEqual([
			{
				fields: [
					{
						id: {
							kind: 'id',
							prefix: 'ord',
						},
						isInstant: false,
						isPrimaryKey: true,
						line: 3,
						name: 'order_id',
					},
				],
				name: 'order',
			},
		])
	})

	it("reads only an entity's own fields, in declaration order", () => {
		const source = [
			'@Entity()',
			'export class InvoiceEntity {',
			'  static MAX_OPEN_PER_USER = 5',
			'',
			'  /** the key */',
			"  invoice_id!: Invoice['invoice_id']",
			'  // a comment: with a colon',
			"  readonly total_in_cents!: Invoice['total_in_cents']",
			'  private status?: Invoice["status"]',
			'',
			'  constructor(data: Invoice) {',
			'    Object.assign(this, data)',
			'  }',
			'',
			'  isOpen(): boolean {',
			'    const shape = { created_at: 1 }',
			"    return this.status === 'open'",
			'  }',
			'}',
		].join('\n')

		expect(entityModels(source)).toEqual([
			{
				fields: [
					{
						line: 6,
						name: 'invoice_id',
					},
					{
						line: 8,
						name: 'total_in_cents',
					},
					{
						line: 9,
						name: 'status',
					},
				],
				name: 'invoice',
			},
		])
	})

	it('turns a variable or class name into a table name', () => {
		expect(snakeOf('userSocialIdentitySchema')).toBe('user_social_identity')
		expect(snakeOf('MembershipEntity')).toBe('membership')
		expect(snakeOf('Membership')).toBe('membership')
	})
})

const MODEL = [
	'### `order`',
	'',
	'| Column | Type | Null | Meaning |',
	'| --- | --- | --- | --- |',
	'| `order_id` | `text` | no | Prefixed id `ord_…` |',
	'| `buyer_user_id` | `text` → `user` | no | The buyer |',
	'| `total` | integer | no | Minor units, `a \\| b` |',
	'| `status` | text | no | |',
	'| `created_at` | timestamptz | no | |',
	'',
	'```json',
	'{',
	'  "order_id": "01930f4e-6b21-7c3a-9f10-2c1a5b7d4e00",',
	'  "buyer_user_id": "01930f4e-6b21-7c3a-9f10-2c1a5b7d4e01",',
	'  "total": 1000,',
	'  "status": "open",',
	'  "created_at": "2026-09-01T14:20:02.000Z"',
	'}',
	'```',
]

const markdown = (lines: string[]) =>
	modelMarkdownFindings(lines.join('\n')).map(
		(finding) => `${finding.rule}:${finding.line}`,
	)

describe('model-field-order · the canonical model file', () => {
	it('passes a table and an example that agree', () => {
		expect(markdown(MODEL)).toEqual([])
	})

	it('catches a column out of order in the table', () => {
		const lines = [
			...MODEL,
		]
		lines.splice(8, 1)
		lines.splice(5, 0, '| `created_at` | timestamptz | no | |')

		expect(markdown(lines)).toContain('ENT-5:7')
	})

	it('reads a `→` type as a foreign key', () => {
		const findings = modelMarkdownFindings(
			[
				'### `order`',
				'',
				'| Column | Type | Null | Meaning |',
				'| --- | --- | --- | --- |',
				'| `order_id` | `text` | no | |',
				'| `total` | integer | no | |',
				'| `provider_id` | text → `provider` | no | |',
				'',
				'```json',
				'{ "order_id": "a", "total": 1, "provider_id": "b" }',
				'```',
			].join('\n'),
		)

		expect(findings.map((finding) => finding.rule)).toEqual([
			'ENT-5',
		])
	})

	it('catches an example that drops a column', () => {
		const lines = MODEL.filter((line) => !line.includes('"total"'))

		expect(markdown(lines)).toEqual([
			'MODEL:12',
		])
	})

	it('catches an example that carries a column the table lacks', () => {
		const lines = [
			...MODEL,
		]
		lines.splice(15, 0, '  "note": "x",')

		expect(markdown(lines)).toEqual([
			'MODEL:16',
		])
	})

	it('catches an example written in another order', () => {
		const lines = [
			...MODEL,
		]
		const [total] = lines.splice(14, 1)
		lines.splice(13, 0, total)

		expect(markdown(lines)).toEqual([
			'MODEL:14',
		])
	})

	const INSTANT_MODEL = (column: string, type: string) => [
		'### `order`',
		'',
		'| Column | Type | Null | Meaning |',
		'| --- | --- | --- | --- |',
		'| `order_id` | `text` | no | |',
		`| \`${column}\` | ${type} | yes | |`,
		'| `created_at` | timestamptz | no | |',
		'',
		'```json',
		`{ "order_id": "a", "${column}": null, "created_at": "b" }`,
		'```',
	]

	it('catches TAB-5, an instant column not named `_at`', () => {
		expect(markdown(INSTANT_MODEL('grace_until', 'timestamptz'))).toEqual([
			'TAB-5:6',
		])
		expect(markdown(INSTANT_MODEL('grace_until', 'timestamp'))).toEqual([
			'TAB-5:6',
		])
	})

	it('passes the same instant once it is named `_at`', () => {
		expect(markdown(INSTANT_MODEL('grace_ends_at', 'timestamptz'))).toEqual([])
	})

	it('leaves a calendar day alone: `date` is not an instant', () => {
		expect(markdown(INSTANT_MODEL('grace_day', 'date'))).toEqual([])
	})

	it('catches an example that is not JSON', () => {
		const lines = MODEL.map((line) => {
			const statusLine = line.includes('"status"')

			return statusLine ? '  status: "open",' : line
		})

		expect(markdown(lines)).toEqual([
			'MODEL:12',
		])
	})

	it('catches a table with no example', () => {
		expect(markdown(MODEL.slice(0, 9))).toEqual([
			'MODEL:3',
		])
	})

	it('does not take the next table’s example as this one’s', () => {
		expect(
			markdown([
				...MODEL.slice(0, 9),
				'',
				'### `user`',
				'',
				'```json',
				'{ "user_id": "x" }',
				'```',
			]),
		).toEqual([
			'MODEL:3',
		])
	})

	it('ignores tables that are not model tables', () => {
		expect(
			markdown([
				'| Surface | Where | Who |',
				'| --- | --- | --- |',
				'| `created_at` | x | y |',
				'| `user_id` | x | y |',
			]),
		).toEqual([])
	})
})

describe('gate:model-field-order · across a project', () => {
	const contextOf = (files: Record<string, string>): CheckContext => ({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})

	it('cites ENT-5 for an entity and SCH-8 for a schema', async () => {
		const result = await modelFieldOrder.run(
			contextOf({
				'domains/iam/src/entities/user/user.entity.ts':
					'export class User {\n  readonly name: string\n  readonly user_id: string\n}',
				'domains/iam/src/entities/user/user.schema.ts':
					'export const userSchema = z.object({\n  status: z.string(),\n  name: z.string(),\n})',
			}),
		)

		expect(result.state).toBe('fail')
		expect(
			result.violations.map(
				(violation) => `${violation.rule} ${violation.file}:${violation.line}`,
			),
		).toEqual([
			'ENT-5 domains/iam/src/entities/user/user.entity.ts:3',
			'SCH-8 domains/iam/src/entities/user/user.schema.ts:3',
		])
	})

	it('reads provider_id as a key when the Drizzle schema declares provider', async () => {
		const result = await modelFieldOrder.run(
			contextOf({
				'packages/database/src/database.schema.ts':
					"export const databaseSchema = defineDatabaseSchema((schema) => ({\n  provider: schema.table({\n    provider_id: schema.id('prv'),\n  }),\n  order: schema.table({\n    order_id: schema.id('ord'),\n    total: schema.integer(),\n    provider_id: schema.idRef('prv'),\n  }),\n}))",
			}),
		)

		expect(result.violations.map((violation) => violation.line)).toEqual([
			8,
		])
	})

	it("places a weak entity's whole-name key first, read from the domain registry (TAB-19)", async () => {
		const files = {
			'domains/billing-catalog/src/database.tables.ts':
				"import { ProductPrice } from '@/entities/product-price/product-price.entity.js'\nexport const billingCatalogTables = defineDatabaseTables(databaseSchema, {\n  billing_catalog_price: { entity: ProductPrice },\n})",
			'domains/billing-catalog/src/entities/product-price/product-price.entity.ts':
				'export class ProductPrice {}',
			'packages/database/src/database.schema.ts':
				'export const databaseSchema = defineDatabaseSchema((schema) => ({\n  billing_catalog_price: schema.table({\n    product_id: schema.uuid(),\n    product_price_id: schema.uuid(),\n  }),\n}))',
		}
		const result = await modelFieldOrder.run(contextOf(files))

		expect(result.violations.map((violation) => violation.line)).toEqual([
			4,
		])
		expect(
			isModelPrimaryKey(
				{
					line: 1,
					name: 'product_price_id',
				},
				model('billing_catalog_price', [
					'product_price_id',
				]),
				[
					'billing_catalog',
				],
				new Map([
					[
						'billing_catalog_price',
						'product_price_id',
					],
				]),
			),
		).toBe(true)
	})

	it('skips the config schema and files that are not models', async () => {
		const result = await modelFieldOrder.run(
			contextOf({
				'apps/api/src/config.schema.ts':
					'export const configSchema = defineConfigSchema({\n  PORT: z.number(),\n  DATABASE_URL: z.string(),\n})',
				'apps/api/src/main.ts':
					'const x = z.object({ created_at: z.date(), name: z.string() })',
				'domains/iam/src/entities/user/user.schema.test.ts':
					'const x = z.object({ created_at: z.date(), name: z.string() })',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('ENT-5 · SCH-8 · group 1 · a domain named in more than one word', () => {
	const PREFIXES = [
		'billing',
		'billing_catalog',
	]
	const PRODUCT = model('billing_catalog_product', [
		'workspace_id',
		'product_id',
		'name',
	])

	it('reads the short key under the whole prefix as the primary key', () => {
		const [, productId] = PRODUCT.fields

		expect(isModelPrimaryKey(productId, PRODUCT, PREFIXES)).toBe(true)
		expect(placementOf(productId, PRODUCT, new Set(), PREFIXES).group).toBe(1)
	})

	it('catches a foreign key above the short key', () => {
		expect(
			orderFindings(PRODUCT, new Set(), PREFIXES).map(
				(finding) => finding.name,
			),
		).toEqual([
			'product_id',
		])
	})

	it('does not read the half-stripped name as the key', () => {
		const half = model('billing_catalog_product', [
			'catalog_product_id',
			'name',
		])
		const [key] = half.fields

		expect(isModelPrimaryKey(key, half, PREFIXES)).toBe(false)
	})

	it('keeps a single-word prefix as it was', () => {
		const user = model('iam_user', [
			'user_id',
			'name',
		])
		const [key] = user.fields

		expect(isModelPrimaryKey(key, user, PREFIXES)).toBe(true)
		expect(isModelPrimaryKey(key, user)).toBe(true)
	})

	it('reads the prefixes from the project, across a project', async () => {
		const schema = {
			'domains/billing-catalog/src/entities/product/product.schema.ts': [
				'export const billingCatalogProductSchema = z.object({',
				"  workspace_id: PrefixedIdSchema('wks'),",
				"  product_id: PrefixedIdSchema('prd'),",
				'  name: z.string(),',
				'})',
			].join('\n'),
		}
		const run = (files: Record<string, string>) =>
			modelFieldOrder.run({
				changed: Object.keys(files),
				files: Object.keys(files),
				async read(file: string) {
					return files[file] ?? ''
				},
				workingDirectory: '/virtual',
			})

		const withDomain = await run(schema)

		expect(withDomain.state).toBe('fail')
		expect(withDomain.violations).toEqual([
			expect.objectContaining({
				line: 3,
				rule: 'SCH-8',
			}),
		])

		const renamed = await run({
			'apps/blueprint/content/domains/billing/index.mdx': '',
			'packages/catalog/src/product.schema.ts':
				schema[
					'domains/billing-catalog/src/entities/product/product.schema.ts'
				],
		})

		expect(renamed.state).toBe('pass')
	})
})
