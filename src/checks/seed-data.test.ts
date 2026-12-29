import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { constantsFile } from '@/checks/code-text.js'
import { domainAnatomy } from '@/checks/domain-anatomy.js'
import {
	i18nFieldsOf,
	seedDataPlacement,
	seedI18nCurated,
	uncuratedWrites,
} from '@/checks/seed-data.js'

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

const POLICY_CONSTANTS =
	'domains/event/src/entities/event-cancellation-policy/event-cancellation-policy.constants.ts'

const POLICY_TYPES =
	'domains/event/src/entities/event-cancellation-policy/event-cancellation-policy.types.ts'

const SEED = 'domains/event/src/support/event.seed.ts'

const SEED_DATA = 'domains/event/src/support/event.seed.data.ts'

const SEED_TEST = 'domains/event/src/support/event.seed.test.ts'

const BARREL = 'domains/event/src/entities/event-cancellation-policy/index.ts'

const USE_CASE =
	'domains/event/src/use-cases/event/create-event/create-event.use-case.ts'

describe('seed-data-placement · PRJ-18, the rows a seed writes live in support/', () => {
	it('finds a *_SEEDS constant and a *Seed type in an entity constants file', async () => {
		const result = await seedDataPlacement.run(
			contextOf({
				[POLICY_CONSTANTS]: [
					"import type { PolicySeed } from './policy.types.js'",
					'',
					'export const MAXIMUM_REFUND_PERCENT = 100',
					'',
					'export const EVENT_CANCELLATION_POLICY_ENVIRONMENT_SEEDS: readonly PolicySeed[] = [',
					"  { is_default: true, name: 'Flexível', rules: [] },",
					']',
				].join('\n'),
			}),
		)

		expect(result.state).toBe('fail')
		expect(
			result.violations.map((violation) => [
				violation.line,
				violation.rule,
				violation.message.slice(0, 50),
			]),
		).toEqual([
			[
				5,
				'PRJ-18',
				'`EVENT_CANCELLATION_POLICY_ENVIRONMENT_SEEDS` is s',
			],
			[
				1,
				'PRJ-18',
				"`PolicySeed` types seed data inside an entity's co",
			],
			[
				5,
				'PRJ-18',
				"`PolicySeed` types seed data inside an entity's co",
			],
		])
	})

	it('finds a list of written content that only the seed reads, whatever its name', async () => {
		const result = await seedDataPlacement.run(
			contextOf({
				[BARREL]:
					"export { PLATFORM_EVENT_KINDS } from './event-kind.constants.js'",
				[POLICY_CONSTANTS]: [
					'export const PLATFORM_EVENT_KINDS = [',
					"  { key: 'downwind', name: 'Downwind', sort_order: 1 },",
					'] as const',
				].join('\n'),
				[SEED]: 'const missing = PLATFORM_EVENT_KINDS.filter((kind) => kind)',
				[SEED_TEST]: 'expect(PLATFORM_EVENT_KINDS).toHaveLength(5)',
			}),
		)

		expect(result.violations).toHaveLength(1)
		expect(result.violations[0]?.message).toContain(
			'`PLATFORM_EVENT_KINDS` holds written content',
		)
	})

	it('leaves alone a catalogue the rules read at run time, and an unused one', async () => {
		const result = await seedDataPlacement.run(
			contextOf({
				[POLICY_CONSTANTS]: [
					'export const PERMISSIONS = [',
					"  { key: 'console:event.read', title: 'Ver eventos', description: 'Ver.' },",
					']',
					'',
					'export const UNUSED_LABELS = [',
					"  { label: 'Nada' },",
					']',
					'',
					'export const ROLE_RELATIONS = {',
					'  organization: { columns: { name: true } },',
					'} as const',
				].join('\n'),
				[SEED]: 'for (const permission of PERMISSIONS) {}\nROLE_RELATIONS',
				[USE_CASE]: 'return PERMISSIONS.filter((entry) => entry)',
			}),
		)

		expect(result.state).toBe('pass')
	})

	it('finds a *Seed type declared among an entity types, never one in support/', async () => {
		const result = await seedDataPlacement.run(
			contextOf({
				[POLICY_TYPES]: [
					'export type EventCancellationPolicyRow = z.infer<typeof schema>',
					'',
					"export type EventCancellationPolicySeed = Pick<EventCancellationPolicyRow, 'name'>",
				].join('\n'),
				'domains/event/src/support/event.seed.types.ts':
					'export type EventCancellationPolicySeed = { name: string }',
			}),
		)

		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.line,
			]),
		).toEqual([
			[
				POLICY_TYPES,
				3,
			],
		])
	})

	it('reads nothing outside the entities of a domain', async () => {
		const result = await seedDataPlacement.run(
			contextOf({
				[SEED_DATA]:
					"export const EVENT_KIND_SEEDS = [{ key: 'downwind', name: { 'pt-br': 'Downwind' } }]",
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('domain-anatomy · PRJ-4 leaves a domain seed types file to PRJ-18', () => {
	it('places support/<domain>.seed.types.ts beside its seed, never a stray types file', async () => {
		const result = await domainAnatomy.run(
			contextOf({
				'domains/iam/src/entities/role/index.ts': '',
				'domains/iam/src/entities/role/role.entity.ts': '',
				'domains/iam/src/entities/role/role.mock.ts': '',
				'domains/iam/src/entities/role/role.schema.ts': '',
				'domains/iam/src/entities/role/role.types.ts': '',
				'domains/iam/src/support/iam.seed.types.ts': '',
				'domains/iam/src/support/iam.types.ts': '',
			}),
		)

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'domains/iam/src/support/iam.types.ts',
		])
	})
})

describe('constants-file · PRJ-12 leaves a domain seed data file to PRJ-18', () => {
	it('accepts an UPPER_CASE export in support/<domain>.seed.data.ts only', async () => {
		const result = await constantsFile.run(
			contextOf({
				[SEED_DATA]: 'export const EVENT_KIND_SEEDS = []',
				'domains/event/src/support/event.helpers.ts':
					'export const EVENT_KIND_SEEDS = []',
			}),
		)

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'domains/event/src/support/event.helpers.ts',
		])
	})
})

const SCHEMA = [
	'export const databaseSchema = defineDatabaseSchema((schema) => ({',
	'  event_kind: schema.table(',
	'    {',
	"      event_kind_id: schema.id('evk'),",
	'      name: schema',
	'        .i18nText(CONTENT_LOCALES, { search: true })',
	'        .notNull(),',
	'      sort_order: schema.integer().notNull(),',
	'    },',
	'  ),',
	'  spot: schema.table({',
	"    spot_id: schema.id('spt'),",
	'    name: schema.text().notNull(),',
	'  }),',
	'  iam_role: schema.table({',
	'    name: schema.i18nText(CONTENT_LOCALES).notNull(),',
	'    description: schema.i18nText(CONTENT_LOCALES),',
	'  }),',
	'}))',
].join('\n')

const CURATED_SEED = [
	'export class SeedEvent {',
	'  constructor(',
	"    @InjectRepository('event_kind')",
	"    private readonly eventKindRepository: Repository<'event_kind'>,",
	"    @InjectRepository('spot') private readonly spotRepository: Repository<'spot'>,",
	'    private readonly i18nService: I18nService,',
	'  ) {}',
	'',
	'  async execute() {',
	'    const kinds = await this.eventKindRepository.insertMany(',
	'      missing.map((kind) => ({ key: kind.key, name: kind.name.pt, sort_order: 1 })),',
	'    )',
	"    await this.spotRepository.insert({ name: 'Taíba', slug: 'taiba' })",
	"    await this.i18nService.writeCuratedTexts('event_kind', id, {",
	'      name: { sourceLocale, texts: kind.name },',
	'    })',
	'  }',
	'}',
].join('\n')

describe('seed-i18n-curated · PRJ-18, a seed writes its i18n fields in every content locale', () => {
	it('reads the i18n fields of each table from the database schema', () => {
		expect(Object.fromEntries(i18nFieldsOf(SCHEMA))).toEqual({
			event_kind: [
				'name',
			],
			iam_role: [
				'name',
				'description',
			],
		})
	})

	it('accepts a seed that gives every i18n field it writes its curated texts', async () => {
		const result = await seedI18nCurated.run(
			contextOf({
				'packages/database/src/database.schema.ts': SCHEMA,
				[SEED]: CURATED_SEED,
			}),
		)

		expect(result.state).toBe('pass')
	})

	it('finds an i18n field written with the reference only, by key or shorthand', () => {
		const roles = [
			"  constructor(@InjectRepository('iam_role') private readonly roleRepository: Repository<'iam_role'>) {}",
			'  async seed() {',
			'    await this.roleRepository.insert({',
			'      description,',
			"      name: 'Owner',",
			'    })',
			"    await this.i18nService.writeCuratedTexts('iam_role', id, {",
			'      name: { sourceLocale, texts },',
			'    })',
			'  }',
		].join('\n')

		expect(uncuratedWrites(roles, i18nFieldsOf(SCHEMA))).toEqual([
			{
				at: roles.indexOf('this.roleRepository.insert'),
				field: 'description',
				table: 'iam_role',
			},
		])
	})

	it('reports a seed that never writes curated texts, on its seed file only', async () => {
		const plain = CURATED_SEED.replace(
			/await this\.i18nService[\s\S]*?\}\)\n/u,
			'',
		)
		const result = await seedI18nCurated.run(
			contextOf({
				'packages/database/src/database.schema.ts': SCHEMA,
				[SEED]: plain,
				[SEED_TEST]: plain,
			}),
		)

		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.line,
				violation.message.slice(0, 40),
			]),
		).toEqual([
			[
				SEED,
				10,
				'the seed writes `event_kind.name`, an i1',
			],
		])
	})

	it('reads the tables of a project that splits its schema by domain', async () => {
		const files = {
			'packages/database/src/schema/iam.enums.ts': '',
			'packages/database/src/schema/iam.ts': SCHEMA,
		}
		const right = await seedI18nCurated.run(
			contextOf({
				...files,
				[SEED]: CURATED_SEED,
			}),
		)
		const wrong = await seedI18nCurated.run(
			contextOf({
				...files,
				[SEED]: CURATED_SEED.replace(
					/await this\.i18nService[\s\S]*?\}\)\n/u,
					'',
				),
			}),
		)

		expect(right.state).toBe('pass')
		expect(wrong.violations).toHaveLength(1)
	})

	it('fails, never skips, when a seed writes tables nobody can find', async () => {
		const result = await seedI18nCurated.run(
			contextOf({
				'packages/database/src/tables/iam.ts': SCHEMA,
				[SEED]: CURATED_SEED,
			}),
		)

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.message).toContain('cannot be read')
	})

	it('skips when the schema declares no i18n field', async () => {
		const result = await seedI18nCurated.run(
			contextOf({
				'packages/database/src/database.schema.ts': SCHEMA.replaceAll(
					'i18nText',
					'text',
				),
				[SEED]: CURATED_SEED,
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('seed data in code the gate reads only in part', () => {
	const constants = (source: string) =>
		seedDataPlacement.run(
			contextOf({
				[POLICY_CONSTANTS]: source,
				[SEED]: 'const kinds = EVENT_KINDS',
			}),
		)

	it('takes no list for written content when its value is a call, is missing or never closes', async () => {
		for (const source of [
			"export const EVENT_KINDS = kindsOf({ name: 'Downwind' })",
			"export const EVENT_KINDS: Kinds\nexport const OTHER = [{ name: 'Downwind' }]",
			'export const EVENT_KINDS',
			"export const EVENT_KINDS = [{ name: 'Downwind' }",
		]) {
			expect((await constants(source)).violations).toEqual([])
		}
	})

	it('reads a seed type in the types of an entity, on its line', async () => {
		const result = await seedDataPlacement.run(
			contextOf({
				[POLICY_TYPES]:
					'export type Policy = { name: string }\nexport type PolicySeed = { name: string }',
			}),
		)

		expect(
			result.violations.map(({ file, line }) => `${file}:${line}`),
		).toEqual([
			`${POLICY_TYPES}:2`,
		])
	})

	it('reads a write and its curated texts to the end of a file that is cut short', () => {
		const fields = i18nFieldsOf(
			'export const tables = {\n  event_kind: schema.table({\n    name: schema.i18nText(),\n  }),\n  event: schema.table({ starts_at: schema.timestamp() }),\n}',
		)
		const repositories =
			"@InjectRepository('event_kind') private readonly kindRepository: Repository<'event_kind'>\n@InjectRepository('event') private readonly eventRepository: Repository<'event'>\n"

		expect([
			...fields,
		]).toEqual([
			[
				'event_kind',
				[
					'name',
				],
			],
		])
		expect(
			uncuratedWrites(
				`${repositories}this.kindRepository.insert({ name: 'Downwind' `,
				fields,
			).map(({ field, table }) => `${table}.${field}`),
		).toEqual([
			'event_kind.name',
		])
		expect(
			uncuratedWrites(
				`${repositories}this.kindRepository.insert({ name: 'Downwind' })\nthis.i18n.writeCuratedTexts('event_kind', id, { name: `,
				fields,
			),
		).toEqual([])
	})

	it('reads no write of a table without i18n fields, nor of a repository it does not know', () => {
		const fields = new Map([
			[
				'event_kind',
				[
					'name',
				],
			],
		])

		expect(
			uncuratedWrites(
				"@InjectRepository('event') private readonly eventRepository: Repository<'event'>\nthis.eventRepository.insert({ name: 'Open' })\nthis.ghostRepository.insert({ name: 'Ghost' })\nthis.i18n.writeCuratedTexts('event', id, { name: texts })",
				fields,
			),
		).toEqual([])
	})
})
