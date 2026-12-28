import { describe, expect, it } from 'vitest'

import {
	bareNameOf,
	contractEntityName,
	pathKeysOf,
	pathParamsOf,
	pluralOf,
	resourceSegments,
	tailsOf,
} from '@/checks/contract-entity-name.js'

async function runOn(files: Record<string, string>) {
	return contractEntityName.run({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})
}

const entity = (domain: string, name: string) =>
	`domains/${domain}/src/entities/${name}/${name}.entity.ts`

const contract = (audience: string, domain: string, folder: string) =>
	`apps/api/src/controllers/${audience}/${domain}/${folder}/${folder}.controller.contract.ts`

const controller = (audience: string, domain: string, folder: string) =>
	`apps/api/src/controllers/${audience}/${domain}/${folder}/${folder}.controller.ts`

const route = (method: string, path: string) =>
	`defineRoute({ audience: 'console', method: '${method}', path: '${path}' })`

const CUSTODY = {
	[entity('custody', 'custody-tag-sequence')]: '',
	[entity('custody', 'sea-session')]: '',
	[entity('custody', 'sea-session-stay')]: '',
	[entity('custody', 'stay')]: '',
}

describe('contract-entity-name', () => {
	it('pluralizes the last word of a kebab name', () => {
		expect(pluralOf('custody-tag-sequence')).toBe('custody-tag-sequences')
		expect(pluralOf('event-cancellation-policy')).toBe(
			'event-cancellation-policies',
		)
		expect(pluralOf('stay')).toBe('stays')
		expect(pluralOf('notification-push-device')).toBe(
			'notification-push-devices',
		)
		expect(pluralOf('address')).toBe('addresses')
	})

	it('cuts tails that are no entity of the domain', () => {
		const tails = tailsOf(
			new Set([
				'custody-tag-sequence',
				'sea-session-stay',
				'stay',
			]),
		)

		expect(tails.get('tag-sequence')).toEqual([
			'custody-tag-sequence',
		])
		expect(tails.get('sequence')).toEqual([
			'custody-tag-sequence',
		])
		expect(tails.get('session-stay')).toEqual([
			'sea-session-stay',
		])
		expect(tails.has('stay')).toBe(false)
	})

	it('reads an entity or its plural as named, a tail or its plural as bare', () => {
		const entities = new Set([
			'custody-tag-sequence',
			'stay',
		])
		const tails = tailsOf(entities)

		expect(bareNameOf('custody-tag-sequences', entities, tails)).toEqual([])
		expect(bareNameOf('stays', entities, tails)).toEqual([])
		expect(bareNameOf('tag-sequence', entities, tails)).toEqual([
			'custody-tag-sequence',
		])
		expect(bareNameOf('tag-sequences', entities, tails)).toEqual([
			'custody-tag-sequence',
		])
		expect(bareNameOf('sessions', entities, tails)).toEqual([])
	})

	it('reads the resource segments of a path, without params, verbs or reads', () => {
		expect(
			resourceSegments(
				'partners/{organization_id}/locations/{location_id}:archive',
			),
		).toEqual([
			'partners',
			'locations',
		])
		expect(
			resourceSegments('custody-tag-sequences/{tag_sequence_id}/impact'),
		).toEqual([
			'custody-tag-sequences',
		])
	})

	it('passes a weak entity served under its full name', async () => {
		const result = await runOn({
			...CUSTODY,
			[controller('console', 'custody', 'custody-tag-sequence')]: '',
			[contract('console', 'custody', 'custody-tag-sequence')]: [
				route('GET', 'custody-tag-sequences'),
				route('GET', 'custody-tag-sequences/{custody_tag_sequence_id}'),
				route('PATCH', 'custody-tag-sequences/{custody_tag_sequence_id}'),
			].join('\n'),
			[contract('console', 'custody', 'stay')]: [
				route('GET', 'stays'),
				route('POST', 'stays/{stay_id}:release'),
				route('GET', 'stays/{stay_id}/impact'),
			].join('\n'),
		})

		expect(result.state).toBe('pass')
		expect(result.violations).toEqual([])
	})

	it('refuses the folder and the segment that drop the context', async () => {
		const result = await runOn({
			...CUSTODY,
			[controller('console', 'custody', 'tag-sequence')]: '',
			[contract('console', 'custody', 'tag-sequence')]: [
				route('GET', 'tag-sequence'),
				route('PATCH', 'tag-sequences/{tag_sequence_id}'),
			].join('\n'),
		})

		expect(result.state).toBe('fail')
		expect(
			result.violations.map((violation) => [
				violation.rule,
				violation.message,
			]),
		).toEqual([
			[
				'CTL-10',
				"controller folder `tag-sequence/` names the weak entity `custody-tag-sequence` of `domains/custody` without its context — the folder is the entity's name: `controllers/console/custody/custody-tag-sequence/`",
			],
			[
				'CTL-7',
				'GET tag-sequence: segment `tag-sequence` names the weak entity `custody-tag-sequence` without its context — its collection is `custody-tag-sequences`, the id in the path',
			],
			[
				'CTL-7',
				'PATCH tag-sequences/{tag_sequence_id}: segment `tag-sequences` names the weak entity `custody-tag-sequence` without its context — its collection is `custody-tag-sequences`, the id in the path',
			],
		])
	})

	it('refuses a bare nested collection under the owner', async () => {
		const result = await runOn({
			[entity('partner', 'partner')]: '',
			[entity('partner', 'partner-location')]: '',
			[contract('console', 'partner', 'partner')]: route(
				'GET',
				'partners/{organization_id}/locations',
			),
		})

		expect(result.violations.map((violation) => violation.rule)).toEqual([
			'CTL-7',
		])
		expect(result.violations[0]?.message).toContain('`partner-locations`')
	})

	it('reads only the controller domain, and leaves entity-less resources alone', async () => {
		const result = await runOn({
			[entity('partner', 'partner-member')]: '',
			[entity('iam', 'membership')]: '',
			[entity('iam', 'user')]: '',
			[contract('console', 'iam', 'member')]: route('GET', 'members'),
			[contract('console', 'iam', 'session')]: route(
				'POST',
				'session:sign-out',
			),
			[contract('console', 'iam', 'profile')]: route('GET', 'profile'),
		})

		expect(result.state).toBe('pass')
	})

	it('names every entity a shared tail could mean', async () => {
		const result = await runOn({
			[entity('billing-catalog', 'product-price')]: '',
			[entity('billing-catalog', 'price-provider')]: '',
			[entity('billing-catalog', 'variant-price')]: '',
			[contract('console', 'billing-catalog', 'price')]: route('GET', 'prices'),
		})

		expect(result.violations[0]?.message).toContain(
			'`product-price` or `variant-price`',
		)
	})

	const REGISTRY = {
		'domains/custody/src/database.tables.ts': [
			"import { CustodyTagSequence } from '@/entities/custody-tag-sequence/custody-tag-sequence.entity.js'",
			"import { Stay } from '@/entities/stay/stay.entity.js'",
			'export const custodyTables = defineDatabaseTables(databaseSchema, {',
			'  custody_stay: { entity: Stay },',
			'  custody_tag_sequence: { entity: CustodyTagSequence },',
			'})',
		].join('\n'),
	}

	it('pairs each collection of a path with the id that follows it', () => {
		expect(pathParamsOf('stays/{stay_id}/facts/{fact_id}:move')).toEqual([
			{
				param: 'stay_id',
				segment: 'stays',
			},
			{
				param: 'fact_id',
				segment: 'facts',
			},
		])
		expect(pathParamsOf('custody-tag-sequences')).toEqual([])
	})

	it("reads a weak entity's key from the registry, and none for a strong aggregate", () => {
		const keys = pathKeysOf(
			[
				{
					domain: 'custody',
					entity: 'custody_tag_sequence',
					table: 'custody_tag_sequence',
				},
				{
					domain: 'custody',
					entity: 'stay',
					table: 'custody_stay',
				},
			],
			[
				'custody',
			],
		).get('custody')

		expect(keys?.get('custody-tag-sequence')).toBe('custody_tag_sequence_id')
		expect(keys?.has('stay')).toBe(false)
	})

	it("refuses an id after a weak entity's collection that is not its whole name (TAB-2, TAB-19)", async () => {
		const result = await runOn({
			...CUSTODY,
			...REGISTRY,
			[contract('console', 'custody', 'custody-tag-sequence')]: [
				route('GET', 'custody-tag-sequences/{tag_sequence_id}'),
				route('PATCH', 'custody-tag-sequences/{custody_tag_sequence_id}'),
				route('POST', 'custody-tag-sequences/{id}:reset'),
			].join('\n'),
			[contract('console', 'custody', 'stay')]: [
				route('POST', 'stays/{stay_id}:release'),
				route('GET', 'stays/{slug}'),
			].join('\n'),
		})

		expect(result.state).toBe('fail')
		expect(
			result.violations.map((violation) => [
				violation.rule,
				violation.message,
			]),
		).toEqual([
			[
				'CTL-7',
				'GET custody-tag-sequences/{tag_sequence_id}: `{tag_sequence_id}` follows `custody-tag-sequences` — the id in the path is the key of the weak entity `custody-tag-sequence`, its whole name: `{custody_tag_sequence_id}` (TAB-2, TAB-19)',
			],
			[
				'CTL-7',
				'POST custody-tag-sequences/{id}:reset: `{id}` follows `custody-tag-sequences` — the id in the path is the key of the weak entity `custody-tag-sequence`, its whole name: `{custody_tag_sequence_id}` (TAB-2, TAB-19)',
			],
		])
	})

	it('names the key in the path when a bare segment drops the context', async () => {
		const result = await runOn({
			...CUSTODY,
			...REGISTRY,
			[contract('console', 'custody', 'custody-tag-sequence')]: route(
				'GET',
				'tag-sequences',
			),
		})

		expect(result.violations[0]?.message).toContain(
			'its collection is `custody-tag-sequences`, `{custody_tag_sequence_id}` in the path',
		)
	})

	it('skips a project with no route contract of a domain with entities', async () => {
		const result = await runOn({
			[contract('console', 'iam', 'session')]: route('GET', 'sessions'),
		})

		expect(result.state).toBe('skipped')
	})
})

describe("contract-entity-name — the owner's named resources", () => {
	const MEMBER = {
		[entity('member', 'member-gear')]: '',
		[entity('member', 'member-profile')]: '',
	}

	it('accepts `gears` and the `gear/` folder as the short name of member-gear', async () => {
		const result = await runOn({
			...MEMBER,
			[contract('member', 'member', 'gear')]: route('GET', 'gears/{gear_id}'),
			[controller('member', 'member', 'gear')]: '',
		})

		expect(result.violations).toEqual([])
	})

	it('accepts `profile` — the session singleton — over member-profile', async () => {
		const result = await runOn({
			...MEMBER,
			[contract('member', 'member', 'profile')]: route('GET', 'profile'),
		})

		expect(result.violations).toEqual([])
	})

	it('still refuses another bare tail of the same domain', async () => {
		const result = await runOn({
			...MEMBER,
			[entity('member', 'member-badge')]: '',
			[contract('member', 'member', 'gear')]: route('GET', 'badges'),
		})

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining(
				'segment `badges` names the weak entity `member-badge`',
			),
		])
	})

	it('reads `gears` as a bare tail where the entity cut is not member-gear', async () => {
		const result = await runOn({
			[entity('rental', 'rental-gear')]: '',
			[contract('console', 'rental', 'rental-gear')]: route('GET', 'gears'),
		})

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining(
				'segment `gears` names the weak entity `rental-gear`',
			),
		])
	})

	it('reads `profile` as a bare tail when it is not where the path starts', async () => {
		const result = await runOn({
			...MEMBER,
			[contract('console', 'member', 'member-gear')]: route(
				'GET',
				'member-gears/{member_gear_id}/profile',
			),
		})

		expect(result.violations.map((violation) => violation.rule)).toEqual([
			'CTL-7',
		])
	})
})

describe('contract-entity-name · a path the owner kept', () => {
	const SUBSCRIPTION = {
		[entity('billing', 'subscription')]: '',
		[entity('billing', 'subscription-item')]: '',
		[controller('console', 'billing', 'subscription')]: '',
		[contract('console', 'billing', 'subscription')]: [
			route(
				'GET',
				'subscriptions/{subscription_id}/items/{subscription_item_id}',
			),
			route(
				'POST',
				'subscriptions/{subscription_id}/items/{subscription_item_id}:cancel',
			),
		].join('\n'),
	}
	const kept = (gates: string[]) =>
		JSON.stringify({
			turystack: {
				routeExceptions: [
					{
						gates,
						path: 'subscriptions/{subscription_id}/items/{subscription_item_id}',
						reason: 'the owner keeps the item nested in its subscription',
					},
				],
			},
		})

	it('names the bare segment when nobody kept it', async () => {
		const result = await runOn(SUBSCRIPTION)

		expect(result.violations).toHaveLength(2)
	})

	it('lets through the kept path and its custom methods', async () => {
		const result = await runOn({
			...SUBSCRIPTION,
			'package.json': kept([
				'contract-entity-name',
			]),
		})

		expect(result.state).toBe('pass')
	})

	it('does not borrow an exception kept for another gate', async () => {
		const result = await runOn({
			...SUBSCRIPTION,
			'package.json': kept([
				'route-shape',
			]),
		})

		expect(result.violations).toHaveLength(2)
	})
})

describe("contract-entity-name · a 1:1 extension is reached by its parent's key", () => {
	const schemaOf = (foreignKey: boolean) =>
		[
			'export const databaseSchema = defineDatabaseSchema((schema) => ({',
			'  account: schema.table({',
			"    account_id: schema.id('acc'),",
			'  }),',
			'  account_settings: schema.table(',
			'    {',
			"      account_id: schema.idRef('acc').primaryKey(),",
			'    },',
			'    (table, tables) => [',
			...(foreignKey
				? [
						'      schema.foreignKey({',
						'        columns: [table.account_id],',
						'        foreignColumns: [tables.account.account_id],',
						'      }),',
					]
				: []),
			'    ],',
			'  ),',
			'}))',
		].join('\n')

	const project = (foreignKey: boolean, paths: string[]) => ({
		'domains/account/src/database.tables.ts': [
			"import { AccountSettings } from '@/entities/account-settings/account-settings.entity.js'",
			'export const accountTables = defineDatabaseTables(databaseSchema, {',
			'  account_settings: { entity: AccountSettings },',
			'})',
		].join('\n'),
		[entity('account', 'account-settings')]: 'export class AccountSettings {}',
		'packages/database/src/database.schema.ts': schemaOf(foreignKey),
		[contract('console', 'account', 'account-settings')]: paths
			.map((path) => route('GET', path))
			.join('\n'),
	})

	it("reads the parent's key as the extension's path key", () => {
		const keys = pathKeysOf(
			[
				{
					domain: 'account',
					entity: 'account_settings',
					table: 'account_settings',
				},
			],
			[
				'account',
			],
			new Map([
				[
					'account_settings',
					{
						column: 'account_id',
						key: 'account_id',
						parent: 'account',
						prefix: 'acc',
					},
				],
			]),
		).get('account')

		expect(keys?.get('account-settings')).toBe('account_id')
	})

	it("accepts `{<parent>_id}` after the extension's collection", async () => {
		const result = await runOn(
			project(true, [
				'account-settings/{account_id}',
				'account-settings/{account_id}/impact',
			]),
		)

		expect(result.state).toBe('pass')
	})

	it("refuses the weak entity's own name once the row is keyed by its parent's", async () => {
		const result = await runOn(
			project(true, [
				'account-settings/{account_settings_id}',
			]),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			"GET account-settings/{account_settings_id}: `{account_settings_id}` follows `account-settings` — the id in the path is the key of `account-settings`, a 1:1 extension keyed by its parent's key: `{account_id}` (TAB-2, TAB-19)",
		])
	})

	it("still reproves the parent's key when no foreign key makes the table an extension", async () => {
		const result = await runOn(
			project(false, [
				'account-settings/{account_id}',
			]),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			'GET account-settings/{account_id}: `{account_id}` follows `account-settings` — the id in the path is the key of the weak entity `account-settings`, its whole name: `{account_settings_id}` (TAB-2, TAB-19)',
		])
	})
})
