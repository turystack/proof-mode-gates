import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	mirroredGroupsOf,
	seededRowsOf,
	uiContentMirror,
} from '@/checks/ui-content-mirror.js'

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

const SCHEMA = 'packages/database/src/database.schema.ts'

const IAM_CONSTANTS = 'domains/iam/src/entities/role/role.constants.ts'

const IAM_SEED_DATA = 'domains/iam/src/support/iam.seed.data.ts'

const EVENT_SEED_DATA = 'domains/event/src/support/event.seed.data.ts'

const CONSOLE_IAM = 'apps/console/src/i18n/pt-br/iam/index.ts'

const CONSOLE_EVENT = 'apps/console/src/i18n/pt-br/event/index.ts'

const WEB_UI_TEST_MESSAGES = 'packages/web-ui/src/support/test/messages.ts'

const schema = [
	'export const databaseSchema = defineDatabaseSchema((schema) => ({',
	'  iam_role: schema.table({',
	'    key: schema.text().notNull(),',
	'    name: schema.i18nText(CONTENT_LOCALES, { search: true }).notNull(),',
	'    description: schema.i18nText(CONTENT_LOCALES, { queryable: false }),',
	'  }),',
	'  event_kind: schema.table({',
	'    key: schema.text().notNull(),',
	'    name: schema.i18nText(CONTENT_LOCALES).notNull(),',
	'  }),',
	'}))',
].join('\n')

const roleConstants = [
	"export const OWNER_ROLE_KEY = 'owner'",
	"export const ATTENDANT_ROLE_KEY = 'attendant'",
	"// export const LEGACY_ROLE_KEY = 'legacy'",
].join('\n')

const roleSeeds = [
	"import { ATTENDANT_ROLE_KEY, OWNER_ROLE_KEY } from '@/entities/role/index.js'",
	'',
	'export const SHIPPED_ROLE_SEEDS: readonly RoleSeed[] = [',
	'  {',
	"    description: { 'pt-br': 'Tudo.', en: 'Everything.' },",
	'    key: OWNER_ROLE_KEY,',
	"    kind: 'environment',",
	"    name: { 'pt-br': 'Proprietário', en: 'Owner' },",
	'    permissions: keysOfRole(OWNER_ROLE_KEY),',
	'  },',
	'  {',
	"    description: { 'pt-br': 'Balcão.', en: 'Counter.' },",
	'    key: ATTENDANT_ROLE_KEY,',
	"    kind: 'environment',",
	"    name: { 'pt-br': 'Atendente', en: 'Attendant' },",
	'    permissions: keysOfRole(ATTENDANT_ROLE_KEY),',
	'  },',
	']',
].join('\n')

const kindSeeds = [
	'export const EVENT_KIND_SEEDS: readonly EventKindSeed[] = [',
	"  { key: 'downwind', name: { 'pt-br': 'Downwind', en: 'Downwind' }, sort_order: 1 },",
	"  { key: 'crossing', name: { 'pt-br': 'Travessia', en: 'Crossing' }, sort_order: 2 },",
	']',
].join('\n')

const seeds = {
	[EVENT_SEED_DATA]: kindSeeds,
	[IAM_CONSTANTS]: roleConstants,
	[IAM_SEED_DATA]: roleSeeds,
	[SCHEMA]: schema,
}

describe('seededRowsOf', () => {
	it('reads each row’s key, as written or through its constant, and the fields it carries per locale', () => {
		const rows = seededRowsOf(
			IAM_SEED_DATA,
			roleSeeds,
			new Map([
				[
					'OWNER_ROLE_KEY',
					'owner',
				],
				[
					'ATTENDANT_ROLE_KEY',
					'attendant',
				],
			]),
		)

		expect(rows).toEqual([
			{
				fields: [
					'description',
					'name',
				],
				group: `${IAM_SEED_DATA}#SHIPPED_ROLE_SEEDS`,
				key: 'owner',
				texts: [
					'Tudo.',
					'Everything.',
					'Proprietário',
					'Owner',
				],
			},
			{
				fields: [
					'description',
					'name',
				],
				group: `${IAM_SEED_DATA}#SHIPPED_ROLE_SEEDS`,
				key: 'attendant',
				texts: [
					'Balcão.',
					'Counter.',
					'Atendente',
					'Attendant',
				],
			},
		])
	})

	it('keeps only the fields the schema declares as i18nText, and drops a row whose key it cannot resolve', () => {
		const rows = seededRowsOf(
			IAM_SEED_DATA,
			roleSeeds,
			new Map([
				[
					'OWNER_ROLE_KEY',
					'owner',
				],
			]),
			new Set([
				'name',
			]),
		)

		expect(rows).toEqual([
			{
				fields: [
					'name',
				],
				group: `${IAM_SEED_DATA}#SHIPPED_ROLE_SEEDS`,
				key: 'owner',
				texts: [
					'Proprietário',
					'Owner',
				],
			},
		])
	})

	it('reads a row with no key by its texts, and never a nested object without texts per locale', () => {
		const rows = seededRowsOf(
			'domains/event/src/support/event.seed.data.ts',
			[
				'export const EVENT_CANCELLATION_POLICY_SEEDS = [',
				"  { is_default: true, name: { 'pt-br': 'Flexível', en: 'Flexible' }, rules: [{ days_before: 1, refund_percent: 100 }] },",
				']',
			].join('\n'),
			new Map(),
		)

		expect(rows).toEqual([
			{
				fields: [
					'name',
				],
				group:
					'domains/event/src/support/event.seed.data.ts#EVENT_CANCELLATION_POLICY_SEEDS',
				texts: [
					'Flexível',
					'Flexible',
				],
			},
		])
	})
})

describe('mirroredGroupsOf', () => {
	const rows = [
		{
			fields: [
				'name',
				'description',
			],
			group: 'roles',
			key: 'owner',
			texts: [
				'Proprietário',
				'Owner',
				'Tudo.',
			],
		},
		{
			fields: [
				'name',
				'description',
			],
			group: 'roles',
			key: 'attendant',
			texts: [
				'Atendente',
				'Attendant',
			],
		},
		{
			fields: [
				'name',
			],
			group: 'kinds',
			key: 'group_session',
			texts: [
				'Velejo em grupo',
				'Group session',
			],
		},
		{
			fields: [
				'name',
			],
			group: 'kinds',
			key: 'other',
			texts: [
				'Outro',
				'Other',
			],
		},
		{
			fields: [
				'name',
			],
			group: 'policies',
			texts: [
				'Flexível',
				'Flexible',
			],
		},
		{
			fields: [
				'name',
			],
			group: 'policies',
			texts: [
				'Rígida',
				'Strict',
			],
		},
	]

	it('finds an object that words two rows of one group by key', () => {
		const found = mirroredGroupsOf(
			"export const iam = {\n  shippedRoles: {\n    attendant: { name: 'Atendente' },\n    owner: { description: 'Tudo.', name: 'Proprietário' },\n  },\n}",
			rows,
		)

		expect(
			found.map((mirrored) => [
				mirrored.group,
				mirrored.keys,
			]),
		).toEqual([
			[
				'roles',
				[
					'attendant',
					'owner',
				],
			],
		])
	})

	it('finds a flat map of key → text too', () => {
		expect(
			mirroredGroupsOf(
				"export const roles = { attendant: 'Atendente', owner: 'Proprietário' }",
				rows,
			),
		).toHaveLength(1)
	})

	it('finds a camelCase key of a snake key, and a keyless row by its text', () => {
		expect(
			mirroredGroupsOf(
				"export const event = { kinds: { groupSession: 'Group session', other: 'Other' } }",
				rows,
			).map((mirrored) => mirrored.keys),
		).toEqual([
			[
				'group_session',
				'other',
			],
		])
		expect(
			mirroredGroupsOf(
				"export const event = { policies: { flexible: 'Flexível', strict: 'Rígida' } }",
				rows,
			).map((mirrored) => mirrored.keys),
		).toEqual([
			[
				'Flexível',
				'Rígida',
			],
		])
	})

	it('never reads one row alone, keys whose words are none of the seed’s, nor keys that name no field', () => {
		expect(
			mirroredGroupsOf(
				[
					'export const iam = {',
					"  members: { owner: 'Proprietário' },",
					"  persona: { attendant: 'Atendo no balcão', owner: 'Sou dono' },",
					'  hints: { attendant: { tooltip: 1 }, owner: { tooltip: 2 } },',
					"  copy: { first: 'Outro texto', second: 'Proprietário da conta' },",
					'}',
				].join('\n'),
				rows,
			),
		).toEqual([])
	})
})

describe('ui-content-mirror · TXT-10, a database row’s words come from the API', () => {
	it('fails a catalogue and a test copy of it that word the shipped roles by key', async () => {
		const result = await uiContentMirror.run(
			contextOf({
				...seeds,
				[CONSOLE_IAM]: [
					'export const iam = {',
					'  shippedRoles: {',
					"    attendant: { description: 'Balcão.', name: 'Atendente' },",
					"    owner: { description: 'Tudo.', name: 'Proprietário' },",
					'  },',
					'}',
				].join('\n'),
				[WEB_UI_TEST_MESSAGES]: [
					'export const messages = {',
					'  iam: {',
					'    shippedRoles: {',
					"      attendant: { name: 'Atendente' },",
					"      owner: { name: 'Proprietário' },",
					'    },',
					'  },',
					'}',
				].join('\n'),
			}),
		)

		expect(result.state).toBe('fail')
		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.line,
				violation.rule,
			]),
		).toEqual([
			[
				CONSOLE_IAM,
				2,
				'TXT-10',
			],
			[
				WEB_UI_TEST_MESSAGES,
				3,
				'TXT-10',
			],
		])
		expect(result.violations[0]?.message).toContain('`attendant`, `owner`')
		expect(result.violations[0]?.message).toContain('SHIPPED_ROLE_SEEDS')
	})

	it('fails a catalogue that names seeded event kinds by key', async () => {
		const result = await uiContentMirror.run(
			contextOf({
				...seeds,
				[CONSOLE_EVENT]:
					"export const event = { kinds: { crossing: 'Travessia', downwind: 'Downwind' } }",
			}),
		)

		expect(result.state).toBe('fail')
		expect(result.violations).toHaveLength(1)
	})

	it('passes enum labels, a permission catalogue and copy that only mentions a role', async () => {
		const result = await uiContentMirror.run(
			contextOf({
				...seeds,
				[CONSOLE_IAM]: [
					'export const iam = {',
					"  statuses: { active: 'Ativo', pending: 'Pendente' },",
					'  shippedPermissions: {',
					"    console: { member: { read: { description: 'Ver a equipe.', title: 'Ver membros' } } },",
					'  },',
					"  members: { owner: 'Você é o proprietário desta conta.' },",
					"  roles: { builtIn: 'Padrão', custom: 'Personalizado' },",
					'}',
				].join('\n'),
			}),
		)

		expect(result.state).toBe('pass')
	})

	it('reads no file outside a UI catalogue: the API’s mocks and the seed’s tests name the keys freely', async () => {
		const result = await uiContentMirror.run(
			contextOf({
				...seeds,
				'apps/api/src/controllers/console/iam/role/role.controller.contract.ts':
					"const roles = { attendant: 'Atendente', owner: 'Proprietário' }",
				'apps/console/src/features/roles/components/role-table/role-table.test.tsx':
					"const roles = { attendant: 'Atendente', owner: 'Proprietário' }",
				[CONSOLE_IAM]: 'export const iam = {}',
			}),
		)

		expect(result.state).toBe('pass')
	})

	it('ignores a key constant written only in a comment', async () => {
		const result = await uiContentMirror.run(
			contextOf({
				...seeds,
				[IAM_SEED_DATA]: roleSeeds.replace(
					'key: ATTENDANT_ROLE_KEY',
					'key: LEGACY_ROLE_KEY',
				),
				[CONSOLE_IAM]:
					"export const iam = { roles: { legacy: 'Antigo', owner: 'Proprietário' } }",
			}),
		)

		expect(result.state).toBe('pass')
	})

	it('skips, saying why, a project whose seeds write no translated field', async () => {
		const result = await uiContentMirror.run(
			contextOf({
				[CONSOLE_IAM]: 'export const iam = {}',
			}),
		)

		expect(result.state).toBe('skipped')
		expect(result.summary).toContain('no seeded row with translated fields')
	})
})
