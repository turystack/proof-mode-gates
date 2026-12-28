import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	declaresEntityTable,
	domainPrefixes,
	entityNameOf,
	isConfigSchema,
	isInstantValue,
	isPrimaryKeyName,
	isSnakeCase,
	keyNamingFindings,
	modelEnumCase,
	modelFieldCase,
	modelKeyNaming,
	offendingEnumValues,
	offendingFields,
	offendingInstants,
	parseModelTables,
	referencedTable,
	shortTableName,
	storageVisibilitiesOf,
	visibilitiesOfStem,
	weakEntityKey,
} from '@/checks/model-naming.js'

const SCHEMA_FIELD =
	/^[ \t]*([A-Za-z_$][\w$]*)[ \t]*:[ \t]*(?:z\.|[A-Za-z_$][\w$]*Schema\b)/gm

const ENTITY_FIELD =
	/^[ \t]+(?:readonly[ \t]+|private[ \t]+|public[ \t]+)*([A-Za-z_$][\w$]*)[!?]?[ \t]*:[ \t]*[^(\s]/gm

const names = (source: string, pattern: RegExp) =>
	offendingFields(source, pattern).map((offender) => offender.name)

describe('TAB-5 · a name the model layer accepts', () => {
	for (const name of [
		'user_id',
		'membership_id',
		'created_at',
		'password_hash',
		'is_default',
		'status',
		'attempts',
		'user_social_identity_id',
	]) {
		it(`accepts ${name}`, () => {
			expect(isSnakeCase(name)).toBe(true)
		})
	}

	for (const name of [
		'userId',
		'createdAt',
		'passwordHash',
		'UserId',
		'user__id',
		'_user_id',
		'user_',
		'USER_ID',
	]) {
		it(`refuses ${name}`, () => {
			expect(isSnakeCase(name)).toBe(false)
		})
	}
})

describe('TAB-5 · schema keys carry the column name', () => {
	it('passes a schema written in snake case', () => {
		const source = [
			'export const membershipSchema = z.object({',
			'  membership_id: z.string(),',
			'  organization_id: z.string(),',
			'  workspace_id: z.string().nullable(),',
			'  status: membershipStatusSchema,',
			'})',
		].join('\n')

		expect(names(source, SCHEMA_FIELD)).toEqual([])
	})

	it('catches a camel case key', () => {
		const source = [
			'export const membershipSchema = z.object({',
			'  membershipId: z.string(),',
			'  organization_id: z.string(),',
			'})',
		].join('\n')

		expect(names(source, SCHEMA_FIELD)).toEqual([
			'membershipId',
		])
	})

	it('points at the line the key is on', () => {
		const source = [
			'export const otpSchema = z.object({',
			'  otp_id: z.string(),',
			'  codeHash: z.string(),',
			'})',
		].join('\n')

		expect(offendingFields(source, SCHEMA_FIELD)).toEqual([
			{
				line: 3,
				name: 'codeHash',
			},
		])
	})

	it('reads a key whose value is another schema', () => {
		const source = '  workspaceMode: workspaceModeSchema,'

		expect(names(source, SCHEMA_FIELD)).toEqual([
			'workspaceMode',
		])
	})

	it("does not read Zod's own options as columns", () => {
		// `.meta({ description })` carries a string, not a schema. A law about
		// the data model must not fail on a library's option bag.
		const source = [
			'export const userSchema = z.object({',
			"  created_at: z.date().meta({ description: 'Creation timestamp' }),",
			'})',
		].join('\n')

		expect(names(source, SCHEMA_FIELD)).toEqual([])
	})
})

describe('TAB-5 · entity properties mirror the schema', () => {
	it('passes an entity written in snake case', () => {
		const source = [
			'export class Membership {',
			'  readonly membership_id: string',
			'  readonly workspace_id: string | null',
			'  readonly status: MembershipStatus',
			'}',
		].join('\n')

		expect(names(source, ENTITY_FIELD)).toEqual([])
	})

	it('catches a camel case property', () => {
		const source = '  readonly membershipId: string'

		expect(names(source, ENTITY_FIELD)).toEqual([
			'membershipId',
		])
	})

	it('reads a method as behaviour, not as a field', () => {
		// `isActive(): boolean` is camel case and must stay camel case — the
		// convention moved the data, never the code.
		const source = [
			'export class Membership {',
			'  readonly membership_id: string',
			'  isActive(): boolean {',
			'    return true',
			'  }',
			'  coversWholeOrganization(): boolean {',
			'    return true',
			'  }',
			'}',
		].join('\n')

		expect(names(source, ENTITY_FIELD)).toEqual([])
	})
})

describe('TAB-4 · a closed-set value is data in the row', () => {
	it('passes lower snake case values', () => {
		const source = "z.enum(['active', 'suspended'])"

		expect(offendingEnumValues(source)).toEqual([])
	})

	it('catches shouted values', () => {
		const source = "export const s = z.enum(['ACTIVE', 'SUSPENDED'])"

		expect(offendingEnumValues(source).map((one) => one.name)).toEqual([
			'ACTIVE',
			'SUSPENDED',
		])
	})

	it('catches a shouted value with a separator', () => {
		const source = "z.enum(['EMAIL_VERIFICATION', 'sign_in'])"

		expect(offendingEnumValues(source).map((one) => one.name)).toEqual([
			'EMAIL_VERIFICATION',
		])
	})

	it('reads an enum written across lines', () => {
		const source = [
			'export const otpPurposeSchema = z.enum([',
			"  'email_verification',",
			"  'PASSWORD_RESET',",
			'])',
		].join('\n')

		expect(offendingEnumValues(source)).toEqual([
			{
				line: 3,
				name: 'PASSWORD_RESET',
			},
		])
	})
})

const table = (name: string | null, columns: string[], primary?: string) => ({
	columns: columns.map((column, index) => ({
		isPrimaryKey: column === primary,
		line: index + 1,
		name: column,
	})),
	name,
})

const TABLES = new Set([
	'user',
	'organization',
	'subscription',
	'user_social_identity',
])

const keyFindings = (
	name: string | null,
	columns: string[],
	primary?: string,
	tables = TABLES,
) =>
	keyNamingFindings(table(name, columns, primary), tables).map(
		(finding) => `${finding.rule} ${finding.name}`,
	)

describe('model-key-naming · reading a schema', () => {
	it('reads the tables and columns of a defineDatabaseSchema', () => {
		const source = [
			'export const databaseSchema = defineDatabaseSchema((schema) => ({',
			'  user: schema.table(',
			'    {',
			'      user_id: schema.uuid().primaryKey(),',
			"      locale: schema.text().notNull().default('en,}'),",
			'      created_at: schema',
			'        .timestamp({',
			'          withTimezone: true,',
			'        })',
			'        .notNull(),',
			'    },',
			'    (table) => [',
			"      schema.uniqueIndex('user_email_key').on(table.email),",
			'    ],',
			'  ),',
			'  otp: schema.table({',
			'    // turystack:columns',
			'    otp_id: schema.uuid().primaryKey(),',
			'    user_id: schema.uuid().notNull(),',
			'  }),',
			'}))',
		].join('\n')

		expect(parseModelTables(source)).toEqual([
			{
				columns: [
					{
						isInstant: false,
						isPrimaryKey: true,
						line: 4,
						name: 'user_id',
					},
					{
						isInstant: false,
						isPrimaryKey: false,
						line: 5,
						name: 'locale',
					},
					{
						isInstant: true,
						isPrimaryKey: false,
						line: 6,
						name: 'created_at',
					},
				],
				name: 'user',
			},
			{
				columns: [
					{
						isInstant: false,
						isPrimaryKey: true,
						line: 18,
						name: 'otp_id',
					},
					{
						isInstant: false,
						isPrimaryKey: false,
						line: 19,
						name: 'user_id',
					},
				],
				name: 'otp',
			},
		])
	})

	it("reads a pgTable's explicit column names", () => {
		const source = [
			"export const order = pgTable('order', {",
			"  orderId: uuid('order_id').primaryKey(),",
			"  buyerUserId: uuid('buyer_user_id'),",
			'})',
		].join('\n')

		expect(parseModelTables(source)).toEqual([
			{
				columns: [
					{
						isInstant: false,
						isPrimaryKey: true,
						line: 2,
						name: 'order_id',
					},
					{
						isInstant: false,
						isPrimaryKey: false,
						line: 3,
						name: 'buyer_user_id',
					},
				],
				name: 'order',
			},
		])
	})

	it('reads a Zod row object without a table name', () => {
		const source = [
			'export const membershipSchema = z.object({',
			'  membership_id: z.string(),',
			'  status: membershipStatusSchema,',
			'})',
		].join('\n')

		expect(parseModelTables(source)).toEqual([
			{
				columns: [
					{
						isInstant: false,
						isPrimaryKey: false,
						line: 2,
						name: 'membership_id',
					},
					{
						isInstant: false,
						isPrimaryKey: false,
						line: 3,
						name: 'status',
					},
				],
				name: null,
			},
		])
	})

	it('reads nothing from a file that declares no model', () => {
		// A config schema keys environment variables, not columns. It must not
		// be read as a table, or `ACCESS_SECRET` would fail a law about rows.
		const source = [
			'export const configSchema = defineConfigSchema({',
			'  ACCESS_SECRET: z.string().min(32),',
			'  GOOGLE_CLIENT_ID: z.string().optional(),',
			'})',
		].join('\n')

		expect(parseModelTables(source)).toEqual([])
	})

	it('survives an unterminated object', () => {
		expect(
			parseModelTables('export const s = z.object({ a: z.string('),
		).toEqual([
			{
				columns: [],
				name: null,
			},
		])
	})
})

describe('TAB-2 · the primary key carries the table name', () => {
	it('passes <table>_id', () => {
		expect(
			keyFindings(
				'user',
				[
					'user_id',
				],
				'user_id',
			),
		).toEqual([])
	})

	it('catches a bare id', () => {
		expect(
			keyFindings(
				'user',
				[
					'id',
				],
				'id',
			),
		).toEqual([
			'TAB-2 id',
		])
	})

	it('catches another table’s name on the key', () => {
		expect(
			keyFindings(
				'user_social_identity',
				[
					'identity_id',
				],
				'identity_id',
			),
		).toEqual([
			'TAB-2 identity_id',
		])
	})

	it('says what the key should be called', () => {
		const [finding] = keyNamingFindings(
			table(
				'user',
				[
					'id',
				],
				'id',
			),
			TABLES,
		)

		expect(finding.message).toContain('`user_id`')
	})

	it('catches an `_id` that names no table — a key nothing points at is TAB-15', () => {
		expect(
			keyFindings('user', [
				'session_id',
			]),
		).toEqual([
			'TAB-15 session_id',
		])
	})
})

describe('TAB-11 · a role-prefixed foreign key names its table', () => {
	for (const name of [
		'organization_id',
		'buyer_organization_id',
		'actor_user_id',
		'target_subscription_id',
		'user_social_identity_id',
		'primary_user_social_identity_id',
	]) {
		it(`passes ${name}`, () => {
			expect(
				keyFindings('subscription', [
					name,
				]),
			).toEqual([])
		})
	}

	it('catches a role prefix on a table that does not exist', () => {
		expect(
			keyFindings('subscription', [
				'owner_account_id',
			]),
		).toEqual([
			'TAB-11 owner_account_id',
		])
	})

	it('stays silent on foreign keys when no table was read', () => {
		// A project whose Drizzle file the check could not parse must not see
		// every id as a stray: without the table set, the rule cannot be read.
		expect(
			keyFindings(
				null,
				[
					'owner_account_id',
				],
				undefined,
				new Set(),
			),
		).toEqual([])
	})
})

describe('TAB-12 · an external id says whose system issued it', () => {
	it('passes provider beside provider_customer_id', () => {
		expect(
			keyFindings('subscription', [
				'provider',
				'provider_customer_id',
			]),
		).toEqual([])
	})

	it('passes two ids from one provider beside one provider', () => {
		expect(
			keyFindings('subscription', [
				'provider',
				'provider_invoice_id',
				'provider_payment_id',
			]),
		).toEqual([])
	})

	it("reads provider_user_id as the provider's user, not a key to user", () => {
		expect(
			keyFindings('user_social_identity', [
				'user_id',
				'provider_user_id',
			]),
		).toEqual([
			'TAB-12 provider_user_id',
		])
	})

	it('passes two role-prefixed external ids', () => {
		expect(
			keyFindings('subscription', [
				'payment_provider',
				'payment_provider_charge_id',
				'identity_provider',
				'identity_provider_user_id',
			]),
		).toEqual([])
	})

	it('catches a bare provider_id', () => {
		expect(
			keyFindings('subscription', [
				'provider',
				'provider_id',
			]),
		).toEqual([
			'TAB-12 provider_id',
		])
	})

	it('catches a bare role-prefixed provider_id', () => {
		expect(
			keyFindings('subscription', [
				'payment_provider',
				'payment_provider_id',
			]),
		).toEqual([
			'TAB-12 payment_provider_id',
		])
	})

	it('catches provider_customer_id without provider', () => {
		expect(
			keyFindings('subscription', [
				'provider_customer_id',
			]),
		).toEqual([
			'TAB-12 provider_customer_id',
		])
	})

	it('catches a role-prefixed external id without its partner', () => {
		expect(
			keyFindings('subscription', [
				'provider',
				'payment_provider_charge_id',
			]),
		).toEqual([
			'TAB-12 payment_provider_charge_id',
		])
	})

	it('accepts a role-prefixed key to a table ending in provider', () => {
		expect(
			keyFindings(
				'order',
				[
					'buyer_service_provider_id',
				],
				undefined,
				new Set([
					'service_provider',
				]),
			),
		).toEqual([])
	})

	it('accepts a role-prefixed key to a table starting with provider_', () => {
		expect(
			keyFindings(
				'order',
				[
					'payment_provider_account_id',
				],
				undefined,
				new Set([
					'provider_account',
				]),
			),
		).toEqual([])
	})

	it('accepts provider_id when provider is a table', () => {
		expect(
			keyFindings(
				'subscription',
				[
					'provider_id',
				],
				undefined,
				new Set([
					'provider',
				]),
			),
		).toEqual([])
	})

	for (const name of [
		'external_id',
		'billing_external_id',
		'ref',
		'customer_ref',
		'stripe_id',
		'stripe_customer_id',
		'mercado_pago_payment_id',
		'google_user_id',
	]) {
		it(`refuses ${name}`, () => {
			expect(
				keyFindings('subscription', [
					name,
				]),
			).toEqual([
				`TAB-12 ${name}`,
			])
		})
	}

	it('does not read a table named like a vendor as a vendor', () => {
		expect(
			keyFindings(
				'order',
				[
					'paddle_id',
				],
				undefined,
				new Set([
					'paddle',
				]),
			),
		).toEqual([])
	})

	it('reads a vendor only as a whole segment', () => {
		// `stripe` inside `pinstripe` is not the vendor.
		expect(
			keyFindings(
				'order',
				[
					'pinstripe_id',
				],
				undefined,
				new Set([
					'pinstripe',
				]),
			),
		).toEqual([])
	})
})

describe('TAB-13 · a secret is a pointer, never the value', () => {
	it('passes a secret name', () => {
		expect(
			keyFindings('subscription', [
				'credentials_secret_name',
				'webhook_secret_name',
			]),
		).toEqual([])
	})

	it('passes a hash', () => {
		expect(
			keyFindings('user', [
				'password_hash',
				'code_hash',
			]),
		).toEqual([])
	})

	it('catches the secret itself', () => {
		expect(
			keyFindings('subscription', [
				'webhook_secret',
				'secret',
			]),
		).toEqual([
			'TAB-13 webhook_secret',
			'TAB-13 secret',
		])
	})

	it('names the pointer column to use instead', () => {
		const [finding] = keyNamingFindings(
			table('subscription', [
				'webhook_secret',
			]),
			TABLES,
		)

		expect(finding.message).toContain('`webhook_secret_name`')
	})
})

describe('gate:model-key-naming · across a project', () => {
	const contextOf = (files: Record<string, string>): CheckContext => ({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})

	const DATABASE = [
		'export const databaseSchema = defineDatabaseSchema((schema) => ({',
		'  user: schema.table({',
		"    user_id: schema.id('usr'),",
		'  }),',
		'  organization: schema.table({',
		"    organization_id: schema.id('org'),",
		'  }),',
		'}))',
	].join('\n')

	const WITH_ACCOUNT = DATABASE.replace(
		'}))',
		[
			'  account: schema.table({',
			"    account_id: schema.id('acc'),",
			'  }),',
			'}))',
		].join('\n'),
	)

	it('reads the Zod schemas against the tables Drizzle declares', async () => {
		const result = await modelKeyNaming.run(
			contextOf({
				'domains/billing/src/entities/account/account.schema.ts': [
					'export const accountSchema = z.object({',
					'  buyer_organization_id: z.string().nullable(),',
					'  buyer_user_id: z.string().nullable(),',
					'  seller_account_id: z.string(),',
					'  seller_wallet_id: z.string(),',
					'})',
				].join('\n'),
				'packages/database/src/database.schema.ts': WITH_ACCOUNT,
			}),
		)

		expect(result.state).toBe('fail')
		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'domains/billing/src/entities/account/account.schema.ts',
				line: 5,
				rule: 'TAB-11',
			}),
		])
	})

	it('waits for the table of an entity schema written before it', async () => {
		const result = await modelKeyNaming.run(
			contextOf({
				'domains/order/src/order.schema.ts': [
					'export const orderSchema = z.object({',
					"  order_id: PrefixedIdSchema('ord'),",
					"  invoice_id: PrefixedIdSchema('inv'),",
					'  created_at: z.date(),',
					'})',
				].join('\n'),
				'packages/database/src/database.schema.ts': DATABASE,
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.violations).toEqual([])
		expect(result.summary).toContain(
			'1 entity schema(s) before their table, not judged yet',
		)
	})

	it('judges an entity schema once its table exists', async () => {
		const result = await modelKeyNaming.run(
			contextOf({
				'domains/order/src/entities/order-item/order-item.schema.ts': [
					'export const orderItemSchema = z.object({',
					"  order_item_id: PrefixedIdSchema('itm'),",
					"  invoice_id: PrefixedIdSchema('inv'),",
					'})',
				].join('\n'),
				'packages/database/src/database.schema.ts': DATABASE.replace(
					'}))',
					[
						'  order_item: schema.table({',
						"    order_item_id: schema.id('itm'),",
						'  }),',
						'}))',
					].join('\n'),
				),
			}),
		)

		expect(result.state).toBe('fail')
		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'domains/order/src/entities/order-item/order-item.schema.ts',
				line: 3,
				rule: 'TAB-15',
			}),
		])
		expect(result.summary).not.toContain('before their table')
	})

	it("maps a context-named weak entity to its table through the domain's database.tables.ts", async () => {
		const result = await modelKeyNaming.run(
			contextOf({
				'domains/billing-catalog/src/database.tables.ts': [
					"import { defineDatabaseTables } from '@turystack/nestjs-database'",
					"import { ProductPrice } from '@/entities/product-price/product-price.entity.js'",
					'export const billingCatalogTables = defineDatabaseTables(databaseSchema, {',
					'  billing_catalog_price: {',
					'    entity: ProductPrice,',
					'  },',
					'})',
				].join('\n'),
				'domains/billing-catalog/src/entities/product-bundle/product-bundle.schema.ts':
					[
						'export const productBundleSchema = z.object({',
						"  product_bundle_id: PrefixedIdSchema('bun'),",
						'})',
					].join('\n'),
				'domains/billing-catalog/src/entities/product-price/product-price.entity.ts':
					[
						"import { productPriceSchema } from '@/entities/product-price/product-price.schema.js'",
						'export class ProductPrice {}',
					].join('\n'),
				'domains/billing-catalog/src/entities/product-price/product-price.schema.ts':
					[
						'export const productPriceSchema = z.object({',
						"  product_price_id: PrefixedIdSchema('pri'),",
						"  invoice_id: PrefixedIdSchema('inv'),",
						'})',
					].join('\n'),
				'packages/database/src/database.schema.ts': DATABASE.replace(
					'}))',
					[
						'  billing_catalog_price: schema.table({',
						"    product_price_id: schema.id('pri'),",
						'  }),',
						'}))',
					].join('\n'),
				),
			}),
		)

		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'domains/billing-catalog/src/entities/product-price/product-price.schema.ts',
				line: 3,
				rule: 'TAB-15',
			}),
		])
		expect(result.summary).toContain(
			'1 entity schema(s) before their table, not judged yet',
		)
		expect(result.summary).not.toContain('no table')
	})

	it('counts the schemas of a domain that declares no database.tables.ts as having no table', async () => {
		const result = await modelKeyNaming.run(
			contextOf({
				'domains/chat/src/entities/conversation/conversation.schema.ts': [
					'export const conversationSchema = z.object({',
					"  conversation_id: PrefixedIdSchema('con'),",
					'  external_id: z.string(),',
					'})',
				].join('\n'),
				'domains/chat/src/entities/message/message.schema.ts': [
					'export const messageSchema = z.object({',
					"  message_id: PrefixedIdSchema('msg'),",
					'})',
				].join('\n'),
				'domains/iam/src/database.tables.ts': [
					"import { User } from '@/entities/user/user.entity.js'",
					'export const iamTables = defineDatabaseTables(databaseSchema, {',
					'  user: { entity: User },',
					'})',
				].join('\n'),
				'domains/iam/src/entities/user/user.entity.ts': 'export class User {}',
				'domains/iam/src/entities/user/user.schema.ts': [
					'export const userSchema = z.object({',
					"  user_id: PrefixedIdSchema('usr'),",
					'})',
				].join('\n'),
				'packages/database/src/database.schema.ts': DATABASE,
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toContain(
			'2 entity schema(s) with no table (their domain declares no database.tables.ts), not judged',
		)
		expect(result.summary).not.toContain('before their table')
	})

	it('still judges a route contract, which is no table of its own', async () => {
		const result = await modelKeyNaming.run(
			contextOf({
				'apps/api/src/controllers/console/order/order.controller.contract.ts': [
					'export const orderResponse = z.object({',
					"  invoice_id: PrefixedIdSchema('inv'),",
					'})',
				].join('\n'),
				'packages/database/src/database.schema.ts': DATABASE,
			}),
		)

		expect(result.violations).toEqual([
			expect.objectContaining({
				line: 2,
				rule: 'TAB-15',
			}),
		])
	})

	it('ignores files that are not model sources', async () => {
		const result = await modelKeyNaming.run(
			contextOf({
				'apps/api/src/config.schema.ts':
					'export const configSchema = defineConfigSchema({\n  ACCESS_SECRET: z.string(),\n})',
				'apps/api/src/main.ts':
					'const x = z.object({ external_id: z.string() })',
				'packages/database/src/database.schema.test.ts':
					'const x = z.object({ external_id: z.string() })',
			}),
		)

		expect(result.state).toBe('skipped')
		expect(result.violations).toEqual([])
	})

	it('passes a clean schema set', async () => {
		const result = await modelKeyNaming.run(
			contextOf({
				'packages/database/src/database.schema.ts': DATABASE,
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('2 table(s)')
	})
})

describe('STG-1 · a stored file follows its storage context: public is a URL, private a key', () => {
	const CATALOGUE = [
		'export const storageContexts = defineStorageContexts({',
		'  user_avatar: {',
		"    accept: 'image',",
		"    upload: { member: 'customer:profile.update' },",
		"    visibility: 'public',",
		'  },',
		'  partner_logo: { owner: \'organization\', visibility: "public" },',
		"  invoice_document: { owner: 'organization', visibility: 'private' },",
		"  member_gear_photo: { visibility: 'PRIVATE' },",
		"  legacy_scan: { accept: 'pdf' },",
		'})',
	].join('\n')
	const visibilities = storageVisibilitiesOf(CATALOGUE)
	const findingsWith = (columns: string[]) =>
		keyNamingFindings(
			table('user', columns),
			TABLES,
			new Map(),
			[],
			new Map(),
			visibilities,
		).map((finding) => `${finding.rule} ${finding.name}`)

	it('reads each context of the catalogue with its visibility, lowercase, leaving out one with none', () => {
		expect(Object.fromEntries(visibilities)).toEqual({
			invoice_document: 'private',
			member_gear_photo: 'private',
			partner_logo: 'public',
			user_avatar: 'public',
		})
	})

	it('finds the contexts a stem names, by name or as the end of one', () => {
		expect([
			...visibilitiesOfStem('avatar', visibilities),
		]).toEqual([
			'public',
		])
		expect([
			...visibilitiesOfStem('document', visibilities),
		]).toEqual([
			'private',
		])
		expect(visibilitiesOfStem('cover', visibilities).size).toBe(0)
		expect(visibilitiesOfStem('logo_url', visibilities).size).toBe(0)
	})

	for (const name of [
		'avatar_url',
		'logo_url',
		'partner_logo_url',
	]) {
		it(`passes ${name}, the URL of a public context`, () => {
			expect(
				findingsWith([
					name,
				]),
			).toEqual([])
		})
	}

	for (const name of [
		'document_url',
		'member_gear_photo_url',
	]) {
		it(`refuses ${name}, the URL of a private context`, () => {
			expect(
				findingsWith([
					name,
				]),
			).toEqual([
				`STG-1 ${name}`,
			])
		})
	}

	for (const name of [
		'avatar_storage_key',
		'logo_storage_key',
	]) {
		it(`refuses ${name}, the key of a public context`, () => {
			expect(
				findingsWith([
					name,
				]),
			).toEqual([
				`STG-1 ${name}`,
			])
		})
	}

	for (const name of [
		'document_storage_key',
		'member_gear_photo_storage_key',
		'scan_storage_key',
		'result_storage_key',
	]) {
		it(`passes ${name}, the key of a private or undeclared context`, () => {
			expect(
				findingsWith([
					name,
				]),
			).toEqual([])
		})
	}

	it('names the key to use for a private file, and the public context for an undeclared one', () => {
		const [privateFile, undeclared] = keyNamingFindings(
			table('user', [
				'document_url',
				'profile_image_url',
			]),
			TABLES,
			new Map(),
			[],
			new Map(),
			visibilities,
		)

		expect(privateFile?.message).toContain('`document_storage_key`')
		expect(privateFile?.message).toContain('private')
		expect(undeclared?.message).toContain('`profile_image_storage_key`')
		expect(undeclared?.message).toContain("visibility: 'public'")
	})

	it('names the URL column for the key of a public file', () => {
		const [finding] = keyNamingFindings(
			table('user', [
				'avatar_storage_key',
			]),
			TABLES,
			new Map(),
			[],
			new Map(),
			visibilities,
		)

		expect(finding?.message).toContain('`avatar_url`')
	})

	for (const name of [
		'avatar_url',
		'document_url',
		'invoice_pdf_url',
		'profile_image_url',
		'attachment_url',
		'presigned_url',
	]) {
		it(`refuses ${name} when the project declares no storage context`, () => {
			expect(
				keyFindings('user', [
					name,
				]),
			).toEqual([
				`STG-1 ${name}`,
			])
		})
	}

	for (const name of [
		'website_url',
		'callback_url',
		'redirect_url',
		'link',
		'receipt_url',
		'download_url',
		'url',
		'avatar_storage_key',
		'filed_at_url',
	]) {
		it(`passes ${name} when the project declares no storage context`, () => {
			expect(
				keyFindings('user', [
					name,
				]),
			).toEqual([])
		})
	}

	it('reads the catalogue from the project and judges the schema by it', async () => {
		const files: Record<string, string> = {
			'apps/api/src/storage/storage.contexts.test.ts':
				"defineStorageContexts({ logo: { visibility: 'private' } })",
			'apps/api/src/storage/storage.contexts.ts': CATALOGUE,
			'packages/database/src/database.schema.ts': [
				'export const databaseSchema = defineDatabaseSchema((schema) => ({',
				'  user: schema.table(',
				'    {',
				'      user_id: schema.uuid().primaryKey(),',
				'      avatar_url: schema.text(),',
				'      logo_storage_key: schema.text(),',
				'    },',
				'  ),',
				'}))',
			].join('\n'),
		}
		const result = await modelKeyNaming.run({
			changed: Object.keys(files),
			files: Object.keys(files),
			async read(file: string) {
				return files[file] ?? ''
			},
			workingDirectory: '/virtual',
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				message: expect.stringContaining('`logo_url`'),
				rule: 'STG-1',
			}),
		])
	})
})

describe('ARC-TOP-6 · the config schema is not the data model', () => {
	const contextOf = (files: Record<string, string>): CheckContext => ({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})

	const CONFIG = [
		'export const configSchema = defineConfigSchema({',
		"  NODE_ENV: z.enum(['development', 'PRODUCTION']),",
		'  DATABASE_URL: z.string().url(),',
		'  ACCESS_SECRET: z.string().min(32),',
		'})',
	].join('\n')

	it('reads config.schema.ts as config, by name or by call', () => {
		expect(isConfigSchema('apps/api/src/config.schema.ts')).toBe(true)
		expect(isConfigSchema('config.schema.ts')).toBe(true)
		expect(isConfigSchema('apps/worker/src/env.schema.ts', CONFIG)).toBe(true)
		expect(isConfigSchema('src/orders/app-config.schema.ts')).toBe(false)
		expect(isConfigSchema('src/orders/orders.schema.ts', 'z.object({})')).toBe(
			false,
		)
	})

	for (const check of [
		modelFieldCase,
		modelEnumCase,
		modelKeyNaming,
	]) {
		it(`gate:${check.id} skips a project whose only schema is config`, async () => {
			const result = await check.run(
				contextOf({
					'apps/api/src/config.schema.ts': CONFIG,
				}),
			)

			expect(result.violations).toEqual([])
			expect(result.state).toBe('skipped')
		})

		it(`gate:${check.id} skips config filed under another name`, async () => {
			const result = await check.run(
				contextOf({
					'apps/worker/src/env.schema.ts': CONFIG,
				}),
			)

			expect(result.violations).toEqual([])
			expect(result.state).toBe('skipped')
		})
	}

	it('still reads the model beside the config', async () => {
		const result = await modelFieldCase.run(
			contextOf({
				'apps/api/src/config.schema.ts': CONFIG,
				'src/features/orders/orders.schema.ts':
					'export const orderSchema = z.object({\n  orderId: z.string(),\n})',
			}),
		)

		expect(result.state).toBe('fail')
		expect(result.summary).toContain('across 1 schema/entity file(s)')
		expect(result.violations.map((violation) => violation.file)).toEqual([
			'src/features/orders/orders.schema.ts',
		])
	})

	it('still reads shouted enum values beside the config', async () => {
		const result = await modelEnumCase.run(
			contextOf({
				'apps/api/src/config.schema.ts': CONFIG,
				'src/features/orders/orders.schema.ts':
					"export const s = z.enum(['OPEN'])",
			}),
		)

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'src/features/orders/orders.schema.ts',
		])
	})
})

describe('TAB-5 · an instant is named `_at`', () => {
	const contextOf = (files: Record<string, string>): CheckContext => ({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})

	const DATABASE = (column: string) =>
		[
			'export const databaseSchema = defineDatabaseSchema((schema) => ({',
			'  user: schema.table({',
			"    user_id: schema.id('usr'),",
			'    failed_sign_in_attempts: schema.integer().notNull(),',
			`    ${column}: schema.timestamp({ withTimezone: true }),`,
			'    birth_date: schema.date(),',
			'    created_at: schema',
			'      .timestamp({ withTimezone: true })',
			'      .notNull(),',
			'  }),',
			'}))',
		].join('\n')

	const ENTITY_SCHEMA = (column: string) =>
		[
			'export const userSchema = z.object({',
			"  user_id: PrefixedIdSchema('usr'),",
			`  ${column}: z.date().nullable().meta({ description: 'x' }),`,
			'  created_at: z.date(),',
			'})',
		].join('\n')

	for (const value of [
		'schema.timestamp({ withTimezone: true })',
		"timestamp('paid_at', { withTimezone: true })",
		'schema\n    .timestamp()',
		'z.date().nullable()',
		'z.coerce.date()',
		'z.iso.datetime()',
		'z.string().datetime()',
	]) {
		it(`reads ${JSON.stringify(value)} as an instant`, () => {
			expect(isInstantValue(value)).toBe(true)
		})
	}

	for (const value of [
		'schema.date()',
		'z.iso.date()',
		'z.string()',
		'schema.integer().notNull()',
		'timestampSchema',
	]) {
		it(`does not read ${JSON.stringify(value)} as an instant`, () => {
			expect(isInstantValue(value)).toBe(false)
		})
	}

	it('names the instant a Drizzle table does not end in `_at`', () => {
		expect(offendingInstants(DATABASE('sign_in_locked_until'))).toEqual([
			{
				line: 5,
				name: 'sign_in_locked_until',
			},
		])
	})

	it('fails gate:model-field-case on the Drizzle table and the entity schema', async () => {
		const result = await modelFieldCase.run(
			contextOf({
				'domains/iam/src/entities/user/user.schema.ts': ENTITY_SCHEMA(
					'sign_in_locked_until',
				),
				'packages/database/src/database.schema.ts': DATABASE(
					'sign_in_locked_until',
				),
			}),
		)

		expect(result.state).toBe('fail')
		expect(
			result.violations.map(
				(violation) => `${violation.rule} ${violation.file}:${violation.line}`,
			),
		).toEqual([
			'TAB-5 domains/iam/src/entities/user/user.schema.ts:3',
			'TAB-5 packages/database/src/database.schema.ts:5',
		])
		expect(result.violations[0].message).toContain('`sign_in_locked_until`')
		expect(result.violations[0].message).toContain('`_at`')
	})

	it('passes the same files once the instant is `sign_in_unlocks_at`', async () => {
		const result = await modelFieldCase.run(
			contextOf({
				'domains/iam/src/entities/user/user.schema.ts':
					ENTITY_SCHEMA('sign_in_unlocks_at'),
				'packages/database/src/database.schema.ts':
					DATABASE('sign_in_unlocks_at'),
			}),
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it("leaves a route contract's wire filters alone", async () => {
		const result = await modelFieldCase.run(
			contextOf({
				'apps/api/src/controllers/invoice/invoice.controller.contract.ts': [
					'export const listInvoicesQuery = z.object({',
					'  from: z.iso.datetime(),',
					'  until: z.iso.datetime(),',
					'})',
				].join('\n'),
			}),
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})
})

describe('TAB-2 · a table carries its domain prefix, its key may drop it', () => {
	const PREFIXED = new Set([
		'iam_user',
		'iam_organization',
		'billing_invoice',
		'billing_event',
		'partner_member',
	])
	const PREFIXED_KEYS = new Map([
		[
			'iam_user',
			'user_id',
		],
		[
			'iam_organization',
			'organization_id',
		],
		[
			'billing_invoice',
			'invoice_id',
		],
		[
			'billing_event',
			'billing_event_id',
		],
		[
			'partner_member',
			'partner_member_id',
		],
	])
	const prefixedFindings = (
		name: string,
		columns: string[],
		primary?: string,
	) =>
		keyNamingFindings(
			table(name, columns, primary),
			PREFIXED,
			PREFIXED_KEYS,
		).map((finding) => `${finding.rule} ${finding.name}`)

	it('reads the short name of a prefixed table', () => {
		expect(shortTableName('iam_user')).toBe('user')
		expect(shortTableName('iam_role_permission')).toBe('role_permission')
		expect(shortTableName('order')).toBe(null)
	})

	it('accepts `<table>_id` and `<table minus its prefix>_id`, nothing else', () => {
		expect(isPrimaryKeyName('user_id', 'iam_user')).toBe(true)
		expect(isPrimaryKeyName('iam_user_id', 'iam_user')).toBe(true)
		expect(isPrimaryKeyName('id', 'iam_user')).toBe(false)
		expect(isPrimaryKeyName('iam_user_uuid', 'iam_user')).toBe(false)
		expect(isPrimaryKeyName('order_id', 'order')).toBe(true)
	})

	it('passes a prefixed table with the short key', () => {
		expect(
			prefixedFindings(
				'iam_user',
				[
					'user_id',
				],
				'user_id',
			),
		).toEqual([])
	})

	it('passes a prefixed table with the full key', () => {
		expect(
			prefixedFindings(
				'billing_event',
				[
					'billing_event_id',
				],
				'billing_event_id',
			),
		).toEqual([])
	})

	it.each([
		'id',
		'iam_user_uuid',
	])('fails iam_user.%s', (key) => {
		expect(
			prefixedFindings(
				'iam_user',
				[
					key,
				],
				key,
			),
		).toEqual([
			`TAB-2 ${key}`,
		])
	})

	it('names both accepted forms in the message', () => {
		const [finding] = keyNamingFindings(
			table(
				'iam_user',
				[
					'id',
				],
				'id',
			),
			PREFIXED,
			PREFIXED_KEYS,
		)

		expect(finding.message).toContain('`iam_user_id`')
		expect(finding.message).toContain('`user_id`')
	})

	it('resolves a foreign key to the prefixed table its key names', () => {
		expect(referencedTable('user_id', PREFIXED, PREFIXED_KEYS)).toBe('iam_user')
		expect(referencedTable('actor_user_id', PREFIXED, PREFIXED_KEYS)).toBe(
			'iam_user',
		)
		expect(
			prefixedFindings('billing_invoice', [
				'user_id',
				'buyer_organization_id',
				'invoice_id',
			]),
		).toEqual([])
	})

	it('does not reach a table whose key kept the full name by its short name', () => {
		expect(referencedTable('event_id', PREFIXED, PREFIXED_KEYS)).toBe(null)
		expect(referencedTable('billing_event_id', PREFIXED, PREFIXED_KEYS)).toBe(
			'billing_event',
		)
		expect(
			prefixedFindings('billing_invoice', [
				'event_id',
			]),
		).toEqual([
			'TAB-15 event_id',
		])
	})

	it('prefers an exact `<table>_id` over a short key', () => {
		const tables = new Set([
			'user',
			'iam_user',
		])

		expect(referencedTable('user_id', tables)).toBe('user')
	})

	it('keeps an unprefixed schema as it was', () => {
		expect(referencedTable('user_id', TABLES)).toBe('user')
		expect(referencedTable('primary_user_social_identity_id', TABLES)).toBe(
			'user_social_identity',
		)
		expect(referencedTable('owner_account_id', TABLES)).toBe(null)
	})

	it('reads a vendor-named prefixed table as a table, not a vendor', () => {
		const tables = new Set([
			'billing_invoice',
			'billing_stripe',
		])

		expect(
			keyNamingFindings(
				table('billing_invoice', [
					'stripe_id',
				]),
				tables,
			).map((finding) => `${finding.rule} ${finding.name}`),
		).toEqual([])
	})

	it('reads a provider table by its short key as a foreign key, not an external id', () => {
		const tables = new Set([
			'billing_invoice',
			'billing_provider_account',
		])

		expect(
			keyNamingFindings(
				table('billing_invoice', [
					'provider_account_id',
				]),
				tables,
			).map((finding) => `${finding.rule} ${finding.name}`),
		).toEqual([])
	})

	it('finds the table of an entity schema under its domain prefix', () => {
		expect(declaresEntityTable(PREFIXED, 'user')).toBe(true)
		expect(declaresEntityTable(PREFIXED, 'invoice')).toBe(true)
		expect(declaresEntityTable(PREFIXED, 'order')).toBe(false)
	})

	it('judges an IAM entity schema against its prefixed table, across a project', async () => {
		const files: Record<string, string> = {
			'domains/iam/src/entities/membership/membership.schema.ts': [
				'export const membershipSchema = z.object({',
				"  membership_id: PrefixedIdSchema('mbr'),",
				"  user_id: PrefixedIdSchema('usr'),",
				"  organization_id: PrefixedIdSchema('org'),",
				"  team_id: PrefixedIdSchema('tea'),",
				'})',
			].join('\n'),
			'packages/database/src/database.schema.ts': [
				'export const databaseSchema = defineDatabaseSchema((schema) => ({',
				'  iam_user: schema.table({',
				"    user_id: schema.id('usr'),",
				'  }),',
				'  iam_organization: schema.table({',
				"    organization_id: schema.id('org'),",
				'  }),',
				'  iam_membership: schema.table({',
				"    membership_id: schema.id('mbr'),",
				"    user_id: schema.idRef('usr').notNull(),",
				"    organization_id: schema.idRef('org').notNull(),",
				'  }),',
				'  billing_event: schema.table({',
				"    billing_event_id: schema.id('eve'),",
				"    user_id: schema.idRef('usr'),",
				'  }),',
				'  iam_session: schema.table({',
				'    id: schema.uuid().primaryKey(),',
				'  }),',
				'}))',
			].join('\n'),
		}
		const result = await modelKeyNaming.run({
			changed: Object.keys(files),
			files: Object.keys(files),
			async read(file: string) {
				return files[file] ?? ''
			},
			workingDirectory: '/virtual',
		})

		expect(result.state).toBe('fail')
		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'domains/iam/src/entities/membership/membership.schema.ts',
				line: 5,
				rule: 'TAB-15',
			}),
			expect.objectContaining({
				file: 'packages/database/src/database.schema.ts',
				line: 18,
				rule: 'TAB-2',
			}),
		])
		expect(result.summary).not.toContain('before their table')
	})
})

describe('TAB-2 · a domain named in more than one word keeps every word in its prefix', () => {
	const PREFIXES = [
		'billing',
		'billing_catalog',
		'iam',
	]
	const CATALOG = new Set([
		'iam_user',
		'billing_invoice',
		'billing_catalog_product',
		'billing_catalog_price',
		'billing_catalog_event',
	])
	const CATALOG_KEYS = new Map([
		[
			'iam_user',
			'user_id',
		],
		[
			'billing_invoice',
			'invoice_id',
		],
		[
			'billing_catalog_product',
			'product_id',
		],
		[
			'billing_catalog_price',
			'price_id',
		],
		[
			'billing_catalog_event',
			'billing_catalog_event_id',
		],
	])
	const catalogFindings = (name: string, columns: string[], primary?: string) =>
		keyNamingFindings(
			table(name, columns, primary),
			CATALOG,
			CATALOG_KEYS,
			PREFIXES,
		).map((finding) => `${finding.rule} ${finding.name}`)

	it('reads the prefixes from the domain folders of the code and the docs, in snake case', () => {
		expect(
			domainPrefixes([
				'domains/iam/src/database.tables.ts',
				'domains/billing-catalog/src/index.ts',
				'apps/blueprint/content/domains/billing-catalog/index.mdx',
				'apps/blueprint/content/domains/partner/partner.mdx',
				'apps/blueprint/content/domains/_meta.ts',
				'apps/blueprint/content/domains/_drafts/x.mdx',
				'apps/blueprint/content/domains/index.mdx',
				'packages/database/src/database.schema.ts',
			]),
		).toEqual([
			'billing_catalog',
			'iam',
			'partner',
		])
		expect(domainPrefixes([])).toEqual([])
	})

	it('drops the longest prefix the table starts with', () => {
		expect(shortTableName('billing_catalog_product', PREFIXES)).toBe('product')
		expect(shortTableName('billing_catalog_product_variant', PREFIXES)).toBe(
			'product_variant',
		)
		expect(shortTableName('billing_invoice', PREFIXES)).toBe('invoice')
	})

	it('drops the first segment when no known prefix fits', () => {
		expect(shortTableName('iam_user', PREFIXES)).toBe('user')
		expect(shortTableName('partner_member', PREFIXES)).toBe('member')
		expect(shortTableName('billing_catalog', PREFIXES)).toBe('catalog')
		expect(shortTableName('order', PREFIXES)).toBe(null)
	})

	it('accepts the short and the full key under a multi-word prefix, nothing between', () => {
		expect(
			isPrimaryKeyName('product_id', 'billing_catalog_product', PREFIXES),
		).toBe(true)
		expect(
			isPrimaryKeyName(
				'billing_catalog_product_id',
				'billing_catalog_product',
				PREFIXES,
			),
		).toBe(true)
		expect(
			isPrimaryKeyName(
				'catalog_product_id',
				'billing_catalog_product',
				PREFIXES,
			),
		).toBe(false)
		expect(isPrimaryKeyName('id', 'billing_catalog_product', PREFIXES)).toBe(
			false,
		)
	})

	it('passes billing_catalog_product.product_id and the keys that point at it', () => {
		expect(
			catalogFindings(
				'billing_catalog_product',
				[
					'product_id',
				],
				'product_id',
			),
		).toEqual([])
		expect(
			catalogFindings(
				'billing_catalog_price',
				[
					'price_id',
					'product_id',
					'granted_product_id',
					'user_id',
				],
				'price_id',
			),
		).toEqual([])
		expect(referencedTable('product_id', CATALOG, CATALOG_KEYS, PREFIXES)).toBe(
			'billing_catalog_product',
		)
	})

	it.each([
		'catalog_product_id',
		'id',
		'billing_product_id',
	])('still fails billing_catalog_product.%s', (key) => {
		expect(
			catalogFindings(
				'billing_catalog_product',
				[
					key,
				],
				key,
			),
		).toEqual([
			`TAB-2 ${key}`,
		])
	})

	it('names the short key of a multi-word prefix in the message', () => {
		const [finding] = keyNamingFindings(
			table(
				'billing_catalog_product',
				[
					'catalog_product_id',
				],
				'catalog_product_id',
			),
			CATALOG,
			CATALOG_KEYS,
			PREFIXES,
		)

		expect(finding.message).toContain('`billing_catalog_product_id`')
		expect(finding.message).toContain('`product_id`')
		expect(finding.message).not.toContain('`catalog_product_id`,')
	})

	it('keeps the full name when the short one would be ambiguous', () => {
		expect(
			catalogFindings(
				'billing_catalog_event',
				[
					'billing_catalog_event_id',
				],
				'billing_catalog_event_id',
			),
		).toEqual([])
		expect(referencedTable('event_id', CATALOG, CATALOG_KEYS, PREFIXES)).toBe(
			null,
		)
		expect(
			referencedTable(
				'billing_catalog_event_id',
				CATALOG,
				CATALOG_KEYS,
				PREFIXES,
			),
		).toBe('billing_catalog_event')
	})

	it('leaves single-word prefixes as they were', () => {
		for (const prefixes of [
			[],
			PREFIXES,
		]) {
			expect(isPrimaryKeyName('user_id', 'iam_user', prefixes)).toBe(true)
			expect(isPrimaryKeyName('iam_user_id', 'iam_user', prefixes)).toBe(true)
			expect(isPrimaryKeyName('id', 'iam_user', prefixes)).toBe(false)
			expect(isPrimaryKeyName('invoice_id', 'billing_invoice', prefixes)).toBe(
				true,
			)
			expect(isPrimaryKeyName('order_id', 'order', prefixes)).toBe(true)
			expect(declaresEntityTable(CATALOG, 'invoice', prefixes)).toBe(true)
		}
	})

	describe('across a project', () => {
		const DATABASE = [
			'export const databaseSchema = defineDatabaseSchema((schema) => ({',
			'  iam_user: schema.table({',
			"    user_id: schema.id('usr'),",
			'  }),',
			'  billing_catalog_product: schema.table({',
			"    product_id: schema.id('pro'),",
			'  }),',
			'  billing_catalog_price: schema.table({',
			"    price_id: schema.id('pri'),",
			"    product_id: schema.idRef('pro').notNull(),",
			'  }),',
			'}))',
		].join('\n')
		const run = (files: Record<string, string>) =>
			modelKeyNaming.run({
				changed: Object.keys(files),
				files: Object.keys(files),
				async read(file: string) {
					return files[file] ?? ''
				},
				workingDirectory: '/virtual',
			})

		it('passes a multi-word domain declared in the docs', async () => {
			const result = await run({
				'apps/blueprint/content/domains/billing-catalog/index.mdx': '',
				'apps/blueprint/content/domains/iam/index.mdx': '',
				'packages/database/src/database.schema.ts': DATABASE,
			})

			expect(result.violations).toEqual([])
			expect(result.state).toBe('pass')
		})

		it('still fails a wrong key under the multi-word prefix', async () => {
			const result = await run({
				'domains/billing-catalog/src/index.ts': '',
				'packages/database/src/database.schema.ts': DATABASE.replace(
					"    price_id: schema.id('pri'),",
					"    catalog_price_id: schema.id('pri'),",
				),
			})

			expect(result.state).toBe('fail')
			expect(result.violations).toEqual([
				expect.objectContaining({
					line: 9,
					rule: 'TAB-2',
				}),
			])
		})

		it('reads the prefix from the first segment when no domain is declared', async () => {
			const result = await run({
				'packages/database/src/database.schema.ts': DATABASE,
			})

			expect(result.violations.map((violation) => violation.rule)).toEqual([
				'TAB-2',
				'TAB-2',
				'TAB-15',
			])
		})
	})
})

describe('TAB-2 · TAB-19 · a weak entity keys its table with its whole name', () => {
	const PREFIXES = [
		'billing',
		'billing_catalog',
		'custody',
		'iam',
		'notification',
		'partner',
	]

	const contextOf = (files: Record<string, string>): CheckContext => ({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})

	it('names the entity by its folder, or by its class outside entities/', () => {
		expect(
			entityNameOf(
				'domains/custody/src/entities/custody-tag-sequence/custody-tag-sequence.entity.ts',
				'Whatever',
			),
		).toBe('custody_tag_sequence')
		expect(
			entityNameOf(
				'domains/iam/src/user-social-identity.entity.ts',
				'UserSocialIdentity',
			),
		).toBe('user_social_identity')
	})

	it('gives a weak entity its whole name as key, and none when the short key already is it', () => {
		expect(
			weakEntityKey('custody_tag_sequence', 'custody_tag_sequence', PREFIXES),
		).toBe('custody_tag_sequence_id')
		expect(
			weakEntityKey('billing_catalog_price', 'product_price', PREFIXES),
		).toBe('product_price_id')
		// Renamed to prefix + entity, the short key is the whole name already.
		expect(
			weakEntityKey('billing_catalog_product_price', 'product_price', PREFIXES),
		).toBe(null)
		expect(
			isPrimaryKeyName(
				'product_price_id',
				'billing_catalog_product_price',
				PREFIXES,
			),
		).toBe(true)
		expect(
			weakEntityKey(
				'iam_user_social_identity',
				'user_social_identity',
				PREFIXES,
			),
		).toBe(null)
		expect(
			weakEntityKey(
				'notification_preference',
				'notification_preference',
				PREFIXES,
			),
		).toBe('notification_preference_id')
		expect(weakEntityKey('partner_member', 'partner_member', PREFIXES)).toBe(
			'partner_member_id',
		)
		expect(weakEntityKey('iam_user', 'user', PREFIXES)).toBe(null)
		expect(weakEntityKey('custody_stay', 'stay', PREFIXES)).toBe(null)
		expect(weakEntityKey('partner', 'partner', PREFIXES)).toBe(null)
	})

	it('reaches a weak table by its whole-name key, before the table is renamed', () => {
		const tables = new Set([
			'billing_catalog_price',
			'billing_catalog_product',
		])
		const weak = new Map([
			[
				'billing_catalog_price',
				'product_price_id',
			],
		])

		expect(
			referencedTable(
				'scheduled_product_price_id',
				tables,
				new Map([
					[
						'billing_catalog_price',
						'price_id',
					],
				]),
				PREFIXES,
				weak,
			),
		).toBe('billing_catalog_price')
	})

	const PRICE_TABLES = new Set([
		'billing_catalog_price',
		'billing_subscription',
	])
	const WEAK = new Map([
		[
			'billing_catalog_price',
			'product_price_id',
		],
	])
	const column = (name: string, line: number, isPrimaryKey = false) => ({
		isPrimaryKey,
		line,
		name,
	})

	it('refuses the short key on a weak table and names the whole one', () => {
		const findings = keyNamingFindings(
			{
				columns: [
					column('price_id', 1, true),
				],
				name: 'billing_catalog_price',
			},
			PRICE_TABLES,
			new Map([
				[
					'billing_catalog_price',
					'price_id',
				],
			]),
			PREFIXES,
			WEAK,
		)

		expect(findings).toEqual([
			expect.objectContaining({
				line: 1,
				name: 'price_id',
				rule: 'TAB-2',
			}),
		])
		expect(findings[0]?.message).toContain('`product_price_id`')
		expect(findings[0]?.message).toContain('TAB-19')
	})

	it('refuses the table form too: the whole name is the entity, not the table', () => {
		const findings = keyNamingFindings(
			{
				columns: [
					column('billing_catalog_price_id', 1, true),
				],
				name: 'billing_catalog_price',
			},
			PRICE_TABLES,
			new Map(),
			PREFIXES,
			WEAK,
		)

		expect(findings.map((one) => one.rule)).toEqual([
			'TAB-2',
		])
	})

	it('flags every foreign key still named for the old key, role kept', () => {
		const declared = new Map([
			[
				'billing_catalog_price',
				'price_id',
			],
		])
		const findings = keyNamingFindings(
			{
				columns: [
					column('subscription_id', 1, true),
					column('price_id', 2),
					column('scheduled_price_id', 3),
					column('billing_catalog_price_id', 4),
					column('product_price_id', 5),
				],
				name: 'billing_subscription',
			},
			PRICE_TABLES,
			declared,
			PREFIXES,
			WEAK,
		)

		expect(
			findings.map((one) => [
				one.name,
				one.rule,
			]),
		).toEqual([
			[
				'price_id',
				'TAB-2',
			],
			[
				'scheduled_price_id',
				'TAB-2',
			],
			[
				'billing_catalog_price_id',
				'TAB-2',
			],
		])
		expect(findings[1]?.message).toContain('`scheduled_product_price_id`')
	})

	it('flags an old foreign key once the weak table is already keyed by its whole name', () => {
		const findings = keyNamingFindings(
			{
				columns: [
					column('subscription_id', 1, true),
					column('price_id', 2),
				],
				name: 'billing_subscription',
			},
			PRICE_TABLES,
			new Map([
				[
					'billing_catalog_price',
					'product_price_id',
				],
			]),
			PREFIXES,
			WEAK,
		)

		expect(findings).toEqual([
			expect.objectContaining({
				name: 'price_id',
				rule: 'TAB-2',
			}),
		])
		expect(findings[0]?.message).toContain('`product_price_id`')
	})

	const REGISTRY = {
		'domains/billing-catalog/src/database.tables.ts': [
			"import { Product } from '@/entities/product/product.entity.js'",
			"import { ProductPrice } from '@/entities/product-price/product-price.entity.js'",
			'export const billingCatalogTables = defineDatabaseTables(databaseSchema, {',
			'  billing_catalog_price: { entity: ProductPrice },',
			'  billing_catalog_product: { entity: Product },',
			'})',
		].join('\n'),
		'domains/billing-catalog/src/entities/product-price/product-price.entity.ts':
			'export class ProductPrice {}',
		'domains/billing-catalog/src/entities/product/product.entity.ts':
			'export class Product {}',
	}

	const schemaWith = (priceKey: string, foreignKey: string) =>
		[
			'export const databaseSchema = defineDatabaseSchema((schema) => ({',
			'  billing_catalog_product: schema.table({',
			"    product_id: schema.id('pro'),",
			'  }),',
			'  billing_catalog_price: schema.table({',
			`    ${priceKey}: schema.id('pri'),`,
			"    product_id: schema.idRef('pro').notNull(),",
			'  }),',
			'  billing_catalog_stock: schema.table({',
			"    stock_id: schema.id('sto'),",
			`    ${foreignKey}: schema.idRef('prd').notNull(),`,
			'  }),',
			'}))',
		].join('\n')

	it('reads which tables are weak from the domain registry, across a project', async () => {
		const result = await modelKeyNaming.run(
			contextOf({
				...REGISTRY,
				'packages/database/src/database.schema.ts': schemaWith(
					'price_id',
					'price_id',
				),
			}),
		)

		expect(result.state).toBe('fail')
		expect(
			result.violations.map((one) => [
				one.line,
				one.rule,
			]),
		).toEqual([
			[
				6,
				'TAB-2',
			],
			[
				11,
				'TAB-2',
			],
		])
	})

	it('passes the weak table keyed by its whole name, and the strong one by its short name', async () => {
		const result = await modelKeyNaming.run(
			contextOf({
				...REGISTRY,
				'packages/database/src/database.schema.ts': schemaWith(
					'product_price_id',
					'product_price_id',
				),
			}),
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})
})

describe('model-field-case · a field of the model, and not every name beside a colon', () => {
	const ENTITY = 'domains/service/src/entities/request/request.entity.ts'
	const GOOGLE =
		'apps/api/src/controllers/webhooks/billing/google-play/google-play.controller.contract.ts'

	async function offenders(file: string, source: string) {
		const result = await modelFieldCase.run({
			changed: [],
			files: [
				file,
			],
			read: async () => source,
			workingDirectory: '/virtual',
		})

		return result.violations.map(({ message }) => /`(\w+)`/.exec(message)?.[1])
	}

	it('leaves a parameter, a library option and a local of an entity', async () => {
		expect(
			await offenders(
				ENTITY,
				`export class ServiceRequest extends Entity {
  service_request_id!: Row['service_request_id']

  static timeOfDayIn(instant: Date, time_zone: string): string {
    return new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      hourCycle: 'h23',
      timeZone: time_zone,
    }).format(instant)
  }

  static bySlug(slug: string) {
    return {
      withDeleted: true,
      where: slug,
    }
  }

  static priceOf(
    offer: Pick<Offer, 'member_price' | 'price'>,
    isMember: boolean,
  ): ServiceRequestPrice | null {
    return null
  }
}`,
			),
		).toEqual([])
	})

	it('reads the class, its nested types and the types beside it', async () => {
		expect(
			await offenders(
				ENTITY,
				`export type RequestSnapshot = {
  productName: string
  buyer: null | {
    userId: string
  }
}

interface RequestRow {
  workspaceId: string
}

export class ServiceRequest extends Entity {
  private readonly completedBy!: string
  buyer!: {
    organizationId: string
  }

  priceOf(
    isMember: boolean,
  ): void {}

  unitCount!: number
}`,
			),
		).toEqual([
			'productName',
			'userId',
			'workspaceId',
			'completedBy',
			'organizationId',
			'unitCount',
		])
	})

	const contract = (receipt: string) =>
		`export const googlePlayNotificationHeaders = z.object({
  xGoogToken: z.string(),
})

const pubSubMessage = z.looseObject({
  messageId: z.string(),
  publishTime: z.string(),
})

export const googlePlayNotificationBody = z.looseObject({
  message: pubSubMessage,
})

export const googlePlayWebhookReceipt = z.object({
  ${receipt}: z.literal(true),
})

export const routes = [
  defineRoute({
    audience: 'webhooks',
    body: googlePlayNotificationBody,
    headers: googlePlayNotificationHeaders,
    method: 'POST',
    path: 'google-play',
    response: googlePlayWebhookReceipt,
  }),
]`

	it('leaves what the provider posts, with the names it chose', async () => {
		expect(await offenders(GOOGLE, contract('received'))).toEqual([])
	})

	it('reads what our webhook route answers', async () => {
		expect(await offenders(GOOGLE, contract('wasReceived'))).toEqual([
			'wasReceived',
		])
	})

	it('reads the same body on a surface that is ours', async () => {
		expect(
			await offenders(
				GOOGLE.replace('webhooks', 'console'),
				contract('received'),
			),
		).toEqual([
			'xGoogToken',
			'messageId',
			'publishTime',
		])
	})
})
