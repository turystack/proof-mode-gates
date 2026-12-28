import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import { entityDecorator } from '@/checks/backend-structure.js'
import { childEntity } from '@/checks/child-entity.js'
import { domainAnatomy } from '@/checks/domain-anatomy.js'

const FOLDER = 'domains/campaign/src/entities/campaign-evaluator'
const ENTITY = `${FOLDER}/campaign-evaluator.entity.ts`
const TABLES = 'domains/campaign/src/database.tables.ts'
const USE_CASE =
	'domains/campaign/src/use-cases/campaign-evaluator/run-evaluation/run-evaluation.use-case.ts'

const IMPORTS =
	"import { campaignEvaluatorSchema, campaignEvaluatorUsageSchema } from '@/entities/campaign-evaluator/campaign-evaluator.schema.js'\n"
const PARENT =
	"@Entity('campaign.campaign_evaluator')\nexport class CampaignEvaluator extends EntityOf(campaignEvaluatorSchema) {}\n"
const CHILD =
	"@Entity('campaign.campaign_evaluator_usage')\nexport class CampaignEvaluatorUsage extends EntityOf(\n  campaignEvaluatorUsageSchema,\n) {}\n"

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

async function found(
	files: Record<string, string>,
	check: Check = childEntity,
): Promise<string[]> {
	const { violations } = await check.run(contextOf(files))

	return violations.map(
		({ file, line, message }) =>
			`${file.split('/').at(-1)}:${line ?? ''} ${message.split(' — ')[0]}`,
	)
}

const tablesOf = (rows: string) =>
	`import { CampaignEvaluator, CampaignEvaluatorUsage as Usage } from '@/entities/campaign-evaluator/campaign-evaluator.entity.js'\nexport const campaignTables = defineDatabaseTables(databaseSchema, {\n${rows}\n})\n`

describe('ENT-12 · what passes', () => {
	it.each([
		[
			'a child before its parent',
			IMPORTS + CHILD + PARENT,
		],
		[
			'a child after its parent',
			IMPORTS + PARENT + CHILD,
		],
		[
			"a schema from the folder's barrel",
			IMPORTS.replace('campaign-evaluator.schema.js', 'index.js') +
				PARENT +
				CHILD,
		],
		[
			'an entity with no child',
			IMPORTS + PARENT,
		],
		[
			'the `Entity` suffix on both',
			(IMPORTS + PARENT + CHILD)
				.replace('class CampaignEvaluator ', 'class CampaignEvaluatorEntity ')
				.replace(
					'class CampaignEvaluatorUsage ',
					'class CampaignEvaluatorUsageEntity ',
				),
		],
		[
			'a helper class that is no entity',
			`${IMPORTS + PARENT}class Tally {}\n`,
		],
		[
			'a child in a comment',
			`${IMPORTS + PARENT}// @Entity('x') export class Usage extends EntityOf(usageSchema) {}\n`,
		],
		[
			'one entity spelled unlike its folder',
			(IMPORTS + PARENT).replace(
				'class CampaignEvaluator ',
				'class Evaluator ',
			),
		],
	])('%s', async (_, source) => {
		expect(
			await found({
				[ENTITY]: source,
				[TABLES]: tablesOf(
					'  campaign_evaluator: { entity: CampaignEvaluator },',
				),
			}),
		).toEqual([])
	})

	it('counts the children it read', async () => {
		const { summary } = await childEntity.run(
			contextOf({
				[ENTITY]: IMPORTS + PARENT + CHILD,
			}),
		)

		expect(summary).toBe('1 entity file(s) inspected, 1 child entity')
	})
})

describe('ENT-12 · what is refused', () => {
	it('a child whose schema has its type written', async () => {
		expect(
			await found({
				[ENTITY]: `${IMPORTS + PARENT}export class Usage extends EntityOf<UsageRow>(campaignEvaluatorUsageSchema) {}\n`,
			}),
		).toEqual([
			'campaign-evaluator.entity.ts:4 `Usage` is a child of `campaign-evaluator` and does not say so',
		])
	})

	it.each([
		[
			'Usage',
			'CampaignEvaluatorUsage',
		],
		[
			'EvaluatorUsage',
			'CampaignEvaluatorEvaluatorUsage',
		],
		// The parent's name is a word, not a run of letters.
		[
			'CampaignEvaluators',
			'CampaignEvaluatorCampaignEvaluators',
		],
	])('a child named `%s`', async (name) => {
		expect(
			await found({
				[ENTITY]:
					IMPORTS + PARENT + CHILD.replace('CampaignEvaluatorUsage', name),
			}),
		).toEqual([
			`campaign-evaluator.entity.ts:5 \`${name}\` is a child of \`campaign-evaluator\` and does not say so`,
		])
	})

	it.each([
		[
			'written in place',
			IMPORTS +
				PARENT +
				CHILD.replace('campaignEvaluatorUsageSchema', 'z.object({})'),
		],
		[
			"another entity's",
			IMPORTS +
				PARENT +
				CHILD.replace('campaignEvaluatorUsageSchema', 'campaignSchema') +
				"import { campaignSchema } from '@/entities/campaign/campaign.schema.js'\n",
		],
	])('a schema %s', async (_, source) => {
		expect(
			await found({
				[ENTITY]: source,
			}),
		).toEqual([
			'campaign-evaluator.entity.ts:5 the schema of `CampaignEvaluatorUsage` is not in `campaign-evaluator.schema.ts`',
		])
	})

	it('a child registered with a table, under any local name', async () => {
		expect(
			await found({
				[ENTITY]: IMPORTS + PARENT + CHILD,
				[TABLES]: tablesOf(
					'  campaign_evaluator: { entity: CampaignEvaluator },\n  campaign_evaluator_usage: { entity: Usage },',
				),
			}),
		).toEqual([
			'database.tables.ts:4 table `campaign_evaluator_usage` is registered with `CampaignEvaluatorUsage`, a child in `campaign-evaluator.entity.ts`',
		])
	})

	it.each([
		'campaign_evaluator_usage',
		'campaign_campaign_evaluator_usage',
	])('a repository of the child: `%s`, once per file', async (table) => {
		const files = {
			[ENTITY]: IMPORTS + PARENT + CHILD,
			[USE_CASE]: `@InjectRepository('${table}') private readonly usage: Repository<'${table}'>`,
		}

		expect(await found(files)).toEqual([
			`run-evaluation.use-case.ts:1 a repository of \`${table}\` is injected, and \`CampaignEvaluatorUsage\` is a child in \`campaign-evaluator.entity.ts\``,
		])
	})

	it("not the parent's repository, nor one in another domain", async () => {
		expect(
			await found({
				[ENTITY]: IMPORTS + PARENT + CHILD,
				[USE_CASE]: "@InjectRepository('campaign_evaluator') x",
				[USE_CASE.replace('domains/campaign/', 'domains/billing/')]:
					"@InjectRepository('campaign_evaluator_usage') x",
			}),
		).toEqual([])
	})

	it('an entity in another file of the folder', async () => {
		expect(
			await found({
				[ENTITY]: IMPORTS + PARENT,
				[`${FOLDER}/usage.ts`]: IMPORTS + CHILD,
			}),
		).toEqual([
			'usage.ts:3 `CampaignEvaluatorUsage` is an entity outside `campaign-evaluator.entity.ts`',
		])
	})
})

describe('the gates beside it', () => {
	it.each([
		`${FOLDER}/campaign-evaluator-usage.entity.ts`,
		`${FOLDER}/usage/usage.entity.ts`,
	])('domain-anatomy alone refuses a second entity file: %s', async (file) => {
		const files = {
			[ENTITY]: IMPORTS + PARENT,
			[file]: IMPORTS + CHILD,
		}
		const anatomy = await found(files, domainAnatomy)

		expect(await found(files)).toEqual([])
		expect(anatomy).toContain(
			`${file.split('/').at(-1)}: an entity's folder holds one \`.entity.ts\``,
		)
	})

	it('entity-decorator reads each entity of the file', async () => {
		expect(
			await found(
				{
					[ENTITY]:
						IMPORTS + PARENT + CHILD.slice(CHILD.indexOf('export class')),
				},
				entityDecorator,
			),
		).toEqual([
			'campaign-evaluator.entity.ts:4 `CampaignEvaluatorUsage` has no @Entity() of its own',
		])
	})
})
