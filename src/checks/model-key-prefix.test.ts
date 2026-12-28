import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	columnIdOf,
	entityIdPrefix,
	extensionTables,
	modelKeyNaming,
	modelKeyPrefix,
	parseModelTables,
} from '@/checks/model-naming.js'

function contextOf(files: Record<string, string>): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

const DATABASE = 'packages/database/src/database.schema.ts'

function database(...tables: string[]): string {
	return [
		'export const databaseSchema = defineDatabaseSchema((schema) => ({',
		...tables,
		'}))',
	].join('\n')
}

async function findings(files: Record<string, string>) {
	const result = await modelKeyPrefix.run(contextOf(files))

	return result.violations.map(
		(violation) => `${violation.line} ${violation.message}`,
	)
}

describe('model-key-prefix · reading the id builders', () => {
	it.each([
		[
			"schema.id('inv')",
			{
				kind: 'id',
				prefix: 'inv',
			},
		],
		[
			"schema\n      .idRef('org')\n      .notNull()",
			{
				kind: 'idRef',
				prefix: 'org',
			},
		],
		[
			"id('usr')",
			{
				kind: 'id',
				prefix: 'usr',
			},
		],
		[
			'schema.id(INVOICE_PREFIX)',
			{
				kind: 'id',
				prefix: null,
			},
		],
		[
			'schema.uuid().primaryKey()',
			undefined,
		],
		[
			"schema.text('identifier')",
			undefined,
		],
	])('reads %s', (value, expected) => {
		expect(columnIdOf(value)).toEqual(expected)
	})

	it('reads schema.id as the primary key, and its prefix as no column name', () => {
		const source = database(
			'  billing_invoice: schema.table({',
			"    invoice_id: schema.id('inv'),",
			"    organization_id: schema.idRef('org').notNull(),",
			'  }),',
		)

		expect(parseModelTables(source)).toEqual([
			{
				columns: [
					{
						id: {
							kind: 'id',
							prefix: 'inv',
						},
						isInstant: false,
						isPrimaryKey: true,
						line: 3,
						name: 'invoice_id',
					},
					{
						id: {
							kind: 'idRef',
							prefix: 'org',
						},
						isInstant: false,
						isPrimaryKey: false,
						line: 4,
						name: 'organization_id',
					},
				],
				name: 'billing_invoice',
			},
		])
	})

	it("never reads a Zod value's first string as a column name", () => {
		const source =
			"export const invoiceSchema = z.object({\n  invoice_id: PrefixedIdSchema('inv'),\n  status: z.literal('paid'),\n})"

		expect(
			parseModelTables(source)[0]?.columns.map((column) => column.name),
		).toEqual([
			'invoice_id',
			'status',
		])
	})
})

describe("model-key-prefix · TAB-20, a table's key and its references", () => {
	it('passes keys declared with schema.id and references with schema.idRef', async () => {
		expect(
			await findings({
				[DATABASE]: database(
					'  iam_organization: schema.table({',
					"    organization_id: schema.id('org'),",
					'  }),',
					'  billing_invoice: schema.table({',
					"    invoice_id: schema.id('inv'),",
					"    organization_id: schema.idRef('org').notNull(),",
					"    parent_invoice_id: schema.idRef('inv'),",
					'    provider: schema.text().notNull(),',
					'    provider_invoice_id: schema.text().notNull(),',
					'  }),',
				),
			}),
		).toEqual([])
	})

	it('refuses a uuid or a text key, naming the builder', async () => {
		expect(
			await findings({
				[DATABASE]: database(
					'  order: schema.table({',
					'    order_id: schema.uuid().primaryKey(),',
					'  }),',
					'  ticket: schema.table({',
					'    ticket_id: schema.text().primaryKey(),',
					'  }),',
				),
			}),
		).toEqual([
			expect.stringMatching(
				/^3 `order_id` is the key of `order` and is not declared with `schema\.id\('<prefix>'\)`/,
			),
			expect.stringMatching(/^6 `ticket_id` is the key of `ticket`/),
		])
	})

	it('leaves a key not named _id to the name law', async () => {
		expect(
			await findings({
				[DATABASE]: database(
					'  locale: schema.table({',
					'    code: schema.text().primaryKey(),',
					'  }),',
				),
			}),
		).toEqual([])
	})

	it('refuses a foreign key not declared with schema.idRef, naming the prefix', async () => {
		expect(
			await findings({
				[DATABASE]: database(
					'  iam_user: schema.table({',
					"    user_id: schema.id('usr'),",
					'  }),',
					'  order: schema.table({',
					"    order_id: schema.id('ord'),",
					'    buyer_user_id: schema.uuid().notNull(),',
					'  }),',
				),
			}),
		).toEqual([
			expect.stringContaining(
				"7 `buyer_user_id` points at `iam_user` and is not declared with `schema.idRef('usr')`",
			),
		])
	})

	it('refuses a reference holding another table’s prefix, naming both', async () => {
		expect(
			await findings({
				[DATABASE]: database(
					'  iam_user: schema.table({',
					"    user_id: schema.id('usr'),",
					'  }),',
					'  iam_organization: schema.table({',
					"    organization_id: schema.id('org'),",
					"    owner_user_id: schema.idRef('org'),",
					'  }),',
				),
			}),
		).toEqual([
			expect.stringContaining(
				"7 `owner_user_id` is `schema.idRef('org')`, but it points at `iam_user`, whose key is `schema.id('usr')`",
			),
		])
	})

	it('refuses two tables with one prefix, naming both', async () => {
		expect(
			await findings({
				[DATABASE]: database(
					'  billing_invoice: schema.table({',
					"    invoice_id: schema.id('inv'),",
					'  }),',
					'  iam_invitation: schema.table({',
					"    invitation_id: schema.id('inv'),",
					'  }),',
				),
			}),
		).toEqual([
			expect.stringContaining(
				'6 `iam_invitation` and `billing_invoice` both key their rows with the prefix `inv`',
			),
		])
	})

	it.each([
		'Inv',
		'i',
		'invoice',
		'in1',
	])('refuses the prefix %s', async (prefix) => {
		expect(
			await findings({
				[DATABASE]: database(
					'  billing_invoice: schema.table({',
					`    invoice_id: schema.id('${prefix}'),`,
					'  }),',
				),
			}),
		).toEqual([
			expect.stringContaining(
				`3 \`billing_invoice\` keys its rows with the prefix \`${prefix}\` — a prefix is two to four lowercase letters`,
			),
		])
	})

	it('refuses a prefix the stack keeps for its own table', async () => {
		expect(
			await findings({
				[DATABASE]: database(
					'  iam_session: schema.table({',
					"    session_id: schema.id('tre'),",
					'  }),',
				),
			}),
		).toEqual([
			expect.stringContaining(
				'`iam_session` takes the prefix `tre`, which the stack keeps for `test_run_entry`',
			),
		])
	})

	it('refuses a reference whose prefix no table owns, and accepts a reserved one', async () => {
		expect(
			await findings({
				[DATABASE]: database(
					'  order: schema.table({',
					"    order_id: schema.id('ord'),",
					"    wallet_id: schema.idRef('wal'),",
					"    outbox_event_id: schema.idRef('obx'),",
					'  }),',
				),
			}),
		).toEqual([
			expect.stringContaining(
				"4 `wallet_id` is `schema.idRef('wal')`, and no table keys its rows with `wal`",
			),
		])
	})

	it('judges a plain Drizzle table the same', async () => {
		expect(
			await findings({
				[DATABASE]: [
					"export const order = pgTable('order', {",
					"  orderId: uuid('order_id').primaryKey(),",
					'})',
				].join('\n'),
			}),
		).toEqual([
			expect.stringContaining('2 `order_id` is the key of `order`'),
		])
	})

	it('is skipped without a table', async () => {
		const result = await modelKeyPrefix.run(
			contextOf({
				'domains/order/src/order.schema.ts':
					'export const orderSchema = z.object({ order_id: z.uuid() })',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

const ORGANIZATION =
	'domains/iam/src/entities/organization/organization.schema.ts'
const MEMBERSHIP = 'domains/iam/src/entities/membership/membership.schema.ts'

const IAM = database(
	'  iam_organization: schema.table({',
	"    organization_id: schema.id('org'),",
	'  }),',
	'  iam_membership: schema.table({',
	"    membership_id: schema.id('mbr'),",
	"    organization_id: schema.idRef('org').notNull(),",
	'  }),',
)

async function entityFindings(files: Record<string, string>) {
	const result = await entityIdPrefix.run(contextOf(files))

	return result.violations.map(
		(violation) => `${violation.file}:${violation.line} ${violation.message}`,
	)
}

describe("entity-id-prefix · SCH-3, a schema's ids hold their tables' prefixes", () => {
	it("passes the row's own PrefixedIdSchema and a referenced owner's field", async () => {
		expect(
			await entityFindings({
				[DATABASE]: IAM,
				[MEMBERSHIP]:
					"export const membershipSchema = z.object({\n  membership_id: PrefixedIdSchema('mbr'),\n  organization_id: organizationSchema.shape.organization_id,\n})",
				[ORGANIZATION]:
					"export const organizationSchema = z.object({\n  organization_id: PrefixedIdSchema('org'),\n})",
			}),
		).toEqual([])
	})

	it("refuses the row's own id written as z.uuid() or IdSchema()", async () => {
		expect(
			await entityFindings({
				[DATABASE]: IAM,
				[MEMBERSHIP]:
					'export const membershipSchema = z.object({\n  membership_id: IdSchema(),\n})',
				[ORGANIZATION]:
					'export const organizationSchema = z.object({\n  organization_id: z.uuid(),\n})',
			}),
		).toEqual([
			expect.stringContaining(
				`${MEMBERSHIP}:2 \`membership_id\` is the id of \`iam_membership\`, written \`IdSchema()\` — the table keys its rows with \`schema.id('mbr')\``,
			),
			expect.stringContaining(
				`${ORGANIZATION}:2 \`organization_id\` is the id of \`iam_organization\`, written \`z.uuid()\``,
			),
		])
	})

	it("refuses another prefix on the row's id and on a foreign key, naming both", async () => {
		expect(
			await entityFindings({
				[DATABASE]: IAM,
				[MEMBERSHIP]:
					"export const membershipSchema = z.object({\n  membership_id: PrefixedIdSchema('mem'),\n  organization_id: PrefixedIdSchema('usr'),\n})",
			}),
		).toEqual([
			expect.stringContaining(
				`${MEMBERSHIP}:2 \`membership_id\` is \`PrefixedIdSchema('mem')\`, but \`iam_membership\` keys its rows with \`schema.id('mbr')\``,
			),
			expect.stringContaining(
				`${MEMBERSHIP}:3 \`organization_id\` is \`PrefixedIdSchema('usr')\`, but it points at \`iam_organization\`, whose key is \`schema.id('org')\``,
			),
		])
	})

	it('reads a route contract’s path ids against their tables', async () => {
		expect(
			await entityFindings({
				'apps/api/src/controllers/console/iam/membership/membership.controller.contract.ts':
					"export const readMembershipRequest = createRequestSchema({\n  params: z.object({ membership_id: PrefixedIdSchema('org') }),\n})",
				[DATABASE]: IAM,
			}),
		).toEqual([
			expect.stringContaining(
				"`membership_id` is `PrefixedIdSchema('org')`, but it points at `iam_membership`, whose key is `schema.id('mbr')`",
			),
		])
	})

	it('waits for a table whose key has no prefix yet', async () => {
		const result = await entityIdPrefix.run(
			contextOf({
				[DATABASE]: database(
					'  order: schema.table({',
					'    order_id: schema.uuid().primaryKey(),',
					'  }),',
				),
				'domains/order/src/order.schema.ts':
					'export const orderSchema = z.object({\n  order_id: z.uuid(),\n})',
			}),
		)

		expect(result.state).toBe('skipped')
		expect(result.summary).toContain('no table declares its key with schema.id')
	})
})

describe("TAB-2 · TAB-20 · a 1:1 extension shares its parent's key", () => {
	const ACCOUNT = [
		'  account: schema.table({',
		"    account_id: schema.id('acc'),",
		'  }),',
		'  account_group: schema.table({',
		"    account_group_id: schema.id('agr'),",
		'  }),',
	]

	/** `account_settings` keyed by `account_id`, its key's builder and foreign key given. */
	const settings = (key: string, foreignColumn: string | null) => [
		'  account_settings: schema.table(',
		'    {',
		`      account_id: ${key},`,
		'      theme: schema.text(),',
		'    },',
		'    (table, tables) => [',
		...(foreignColumn === null
			? []
			: [
					'      schema',
					'        .foreignKey({',
					'          columns: [',
					'            table.account_id,',
					'          ],',
					'          foreignColumns: [',
					`            tables.${foreignColumn},`,
					'          ],',
					"          name: 'account_settings_account_fk',",
					'        })',
					"        .onDelete('cascade'),",
				]),
		'    ],',
		'  ),',
	]

	const extension = settings(
		"schema.idRef('acc').primaryKey()",
		'account.account_id',
	)

	const registry = {
		'domains/account/src/database.tables.ts': [
			"import { AccountSettings } from '@/entities/account-settings/account-settings.entity.js'",
			'export const accountTables = defineDatabaseTables(databaseSchema, {',
			'  account_settings: { entity: AccountSettings },',
			'})',
		].join('\n'),
		'domains/account/src/entities/account-settings/account-settings.entity.ts':
			'export class AccountSettings {}',
	}

	async function keyFindings(tables: string[]) {
		const files = {
			...registry,
			[DATABASE]: database(...ACCOUNT, ...tables),
		}
		const naming = await modelKeyNaming.run(contextOf(files))
		const prefix = await modelKeyPrefix.run(contextOf(files))

		return [
			...naming.violations,
			...prefix.violations,
		].map((violation) => `${violation.rule} ${violation.message}`)
	}

	it('reads the foreign keys of a table, in its config and on a column', () => {
		const [, , settingsTable] = parseModelTables(
			database(...ACCOUNT, ...extension),
		)

		expect(settingsTable?.foreignKeys).toEqual([
			{
				columns: [
					'account_id',
				],
				foreignColumns: [
					'account_id',
				],
				table: 'account',
			},
		])

		const [inline] = parseModelTables(
			database(
				'  account_settings: schema.table({',
				"    account_id: schema.idRef('acc').primaryKey().references(() => tables.account.account_id),",
				'  }),',
			),
		)

		expect(inline?.foreignKeys).toEqual([
			{
				columns: [
					'account_id',
				],
				foreignColumns: [
					'account_id',
				],
				table: 'account',
			},
		])
	})

	it("detects the extension by its key: idRef of the parent's prefix, foreign key to the parent's key", () => {
		const tables = parseModelTables(database(...ACCOUNT, ...extension))

		expect(extensionTables(tables).get('account_settings')).toEqual({
			column: 'account_id',
			key: 'account_id',
			parent: 'account',
			prefix: 'acc',
		})
	})

	it("accepts the extension keyed by the parent's key, weak entity or not", async () => {
		expect(await keyFindings(extension)).toEqual([])

		const withoutRegistry = {
			[DATABASE]: database(...ACCOUNT, ...extension),
		}

		expect(
			(await modelKeyNaming.run(contextOf(withoutRegistry))).violations,
		).toEqual([])
	})

	it('still reproves an idRef key with no foreign key to its parent', async () => {
		const found = await keyFindings(
			settings("schema.idRef('acc').primaryKey()", null),
		)

		expect(found).toEqual([
			expect.stringMatching(
				/^TAB-2 `account_id` is the primary key of `account_settings`, the table of the weak entity `account_settings`/,
			),
			expect.stringMatching(
				/^TAB-20 `account_id` is the key of `account_settings` and is not declared with `schema\.id\('<prefix>'\)`.*Only a 1:1 extension/,
			),
		])
	})

	it("still reproves an idRef key whose prefix is not the parent's", async () => {
		const found = await keyFindings(
			settings("schema.idRef('agr').primaryKey()", 'account.account_id'),
		)

		expect(found.map((one) => one.slice(0, 6))).toEqual([
			'TAB-2 ',
			'TAB-20',
		])
		expect(
			extensionTables(
				parseModelTables(
					database(
						...ACCOUNT,
						...settings(
							"schema.idRef('agr').primaryKey()",
							'account.account_id',
						),
					),
				),
			).size,
		).toBe(0)
	})

	it('still reproves a foreign key that points at a table of another prefix, or at no key', async () => {
		expect(
			(
				await keyFindings(
					settings(
						"schema.idRef('acc').primaryKey()",
						'account_group.account_group_id',
					),
				)
			).length,
		).toBe(2)
		expect(
			(
				await keyFindings(
					settings("schema.idRef('acc').primaryKey()", 'account.theme'),
				)
			).length,
		).toBe(2)
	})

	it('still reproves a key not named for the parent, even on an extension', async () => {
		const found = await keyFindings([
			'  account_settings: schema.table(',
			'    {',
			"      owner_id: schema.idRef('acc').primaryKey(),",
			'    },',
			'    (table, tables) => [',
			'      schema.foreignKey({',
			'        columns: [table.owner_id],',
			'        foreignColumns: [tables.account.account_id],',
			'      }),',
			'    ],',
			'  ),',
		])

		expect(found).toEqual([
			expect.stringMatching(
				/^TAB-2 `owner_id` is the primary key of `account_settings`/,
			),
		])
	})

	it("lets a reference to the extension hold the parent's prefix", async () => {
		expect(
			await keyFindings([
				...extension,
				'  account_note: schema.table({',
				"    account_note_id: schema.id('ant'),",
				"    account_settings_id: schema.idRef('acc').notNull(),",
				'  }),',
			]),
		).toEqual([])
	})
})
