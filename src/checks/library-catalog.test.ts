import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	approvedInfrastructure,
	infrastructureApproved,
	libraryCard,
} from '@/checks/library-catalog.js'

// turystack-proof:pattern-data — the sources below are held as data, so the checks can be proved to fire on them.

const contextOf = (files: Record<string, string>): CheckContext => ({
	changed: [],
	files: Object.keys(files),
	read: async (file) => files[file] ?? '',
	workingDirectory: '/virtual',
})

const DECISIONS = 'blueprint/content/overview/decisions.mdx'
const API = {
	'apps/api/src/app.module.ts': 'export class AppModule {}',
}

const findings = async (files: Record<string, string>) => {
	const result = await infrastructureApproved.run(
		contextOf({
			...API,
			...files,
		}),
	)

	return result.violations.map(({ file, line, message }) => ({
		at: `${file}:${line}`,
		name: /has ([\w ]+?) and/.exec(message)?.[1],
	}))
}

describe('HRN-54 · gate:infrastructure-approved', () => {
	it('names each infrastructure once, where it entered the project', async () => {
		expect(
			await findings({
				'apps/api/src/app.module.ts':
					"SearchModule.register({ adapter: 'opensearch' })",
				'apps/api/src/config.schema.ts':
					"defineConfigSchema({\n  ...envSchema('REDIS_URL', 'PUSH_DELIVERY'),\n})",
				'docker-compose.yml':
					'services:\n  valkey:\n    image: valkey/valkey:9\n',
				'domains/iam/src/notifications/whatsapp/code.whatsapp.ts':
					"import { defineWhatsApp } from '@turystack/nestjs-notifications/whatsapp'",
				'infra/infra.ts':
					"defineInfra({\n  realtime: realtime(),\n  repository: 'acme/acme',\n})",
			}),
		).toEqual([
			{
				at: 'apps/api/src/app.module.ts:1',
				name: 'OpenSearch',
			},
			{
				at: 'apps/api/src/config.schema.ts:2',
				name: 'Push',
			},
			{
				at: 'apps/api/src/config.schema.ts:2',
				name: 'Redis',
			},
			{
				at: 'domains/iam/src/notifications/whatsapp/code.whatsapp.ts:1',
				name: 'WhatsApp',
			},
			{
				at: 'infra/infra.ts:3',
				name: 'AWS',
			},
			{
				at: 'infra/infra.ts:2',
				name: 'Realtime',
			},
		])
	})

	it('passes what a decision in force approves, and only that', async () => {
		const files = {
			[DECISIONS]:
				'## D-3 — Aviso no celular\n\n**Status:** aceita.\n\n**Infraestrutura:** Push, WhatsApp.\n',
			'apps/workers/src/config.schema.ts':
				"envSchema('PUSH_DELIVERY', 'WHATSAPP_ACCESS_TOKEN', 'REDIS_URL')",
		}

		expect(await findings(files)).toEqual([
			{
				at: 'apps/workers/src/config.schema.ts:1',
				name: 'Redis',
			},
		])
	})

	it.each([
		[
			'apps/workers/src/config.schema.ts',
			"envSchema('TRANSLATION_PROVIDER', 'TRANSLATION_MODEL')",
		],
		[
			'infra/infra.ts',
			"defineInfra({ environment: { TRANSLATION_PROVIDER: 'openai' } })",
		],
		[
			'apps/workers/src/database-translation/translate-content.handler.ts',
			"AiModule.register({ roles: { translator: { provider: 'anthropic', model: 'x' } } })",
		],
		[
			'apps/workers/src/config.schema.ts',
			"envSchema('BLOG_WRITER_MODEL', 'GEMINI_API_KEY')",
		],
	])(
		'asks for the ok of a translator that calls an AI, in %s',
		async (file, source) => {
			const decision = (status: string) =>
				`## D-5 — Textos traduzidos por IA\n\n**Status:** ${status}.\n\n**Infraestrutura:** AI translation.\n`
			const found = [
				{
					at: `${file}:1`,
					name: 'AI translation',
				},
			]

			expect(
				await findings({
					[file]: source,
				}),
			).toEqual(found)
			expect(
				await findings({
					[DECISIONS]: decision('proposta'),
					[file]: source,
				}),
			).toEqual(found)
			expect(
				await findings({
					[DECISIONS]: decision('aceita'),
					[file]: source,
				}),
			).toEqual([])
		},
	)

	it('leaves alone a translator that is off or answers with no AI', async () => {
		expect(
			await findings({
				'apps/workers/src/config.schema.ts':
					"envSchema('TRANSLATION_PROVIDER')",
				'apps/workers/src/database-translation/translate-content.handler.ts':
					"import { TranslationHandler, TranslationModule } from '@turystack/nestjs-database/translation'\n// provider: 'anthropic' waits for the ok\nTranslationModule.forRoot({ provider: 'none' })",
				'infra/infra.ts':
					"defineInfra({ environment: { TRANSLATION_PROVIDER: 'local' } })",
			}),
		).toEqual([])
	})

	it('does not take a comment, a type, a test or the default store for the infrastructure', async () => {
		expect(
			await findings({
				'apps/api/e2e/support/stage.ts': "{ adapter: 'redis' }",
				'apps/api/src/cache.test.ts': "{ adapter: 'redis' }",
				'apps/api/src/config.schema.ts':
					"// REDIS_URL comes with turystack add redis\nenvSchema('DATABASE_URL')",
				'apps/api/src/inbox.ts':
					"import type { WhatsAppMessage } from '@turystack/nestjs-notifications/whatsapp'",
				'apps/api/src/search.ts': "{ adapter: 'postgres' }",
				'docker-compose.yml':
					'services:\n  # image: redis:8\n  postgres:\n    image: postgres:16\n',
				'infra/infra.ts':
					"/**\n * Before the first deploy, set\n * repository: '<owner>/<name>'\n */\ndefineInfra({ api: service() })",
			}),
		).toEqual([])
	})

	it('reads products only: a library runs its own servers in its tests', async () => {
		const result = await infrastructureApproved.run(
			contextOf({
				'docker-compose.yml': 'services:\n  redis:\n    image: redis:8\n',
				'package.json': '{ "name": "@turystack/nestjs-cache" }',
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('approves by the line of a decision in force, never by its title', () => {
		expect([
			...approvedInfrastructure(
				[
					'**Infraestrutura:** Redis',
					'## D-1 — Sem Redis por enquanto\n\nA tabela responde.',
					'## D-2 — Busca\n\n**Status:** proposta.\n\n**Infraestrutura:** OpenSearch',
					'## D-3 — Avisos\n\n**Status:** substituída por D-4.\n\n**Infraestrutura:** WhatsApp',
					'## D-4 — Avisos\n\n**Status:** aceita.\n\n**Infraestrutura:** push, AWS.',
				].join('\n\n'),
			),
		]).toEqual([
			'aws-deploy',
			'push',
		])
	})
})

describe('HRN-53 · gate:library-card', () => {
	it('refuses a library with no card and one whose card is broken', async () => {
		const missing = await libraryCard.run(
			contextOf({
				'package.json': '{ "name": "@turystack/units" }',
			}),
		)

		expect(missing.state).toBe('fail')
		expect(missing.violations[0]?.rule).toBe('HRN-53')
		expect(missing.violations[0]?.message).toContain('the card is missing')

		const broken = await libraryCard.run(
			contextOf({
				'package.json':
					'{ "name": "@turystack/units", "turystack": { "catalog": { "level": "sometimes" } } }',
			}),
		)

		expect(broken.violations.length).toBeGreaterThan(1)
	})

	it('has nothing to read in a product, a skill or an unreadable manifest', async () => {
		const nothingToRead: Record<string, string>[] = [
			{
				'package.json': '{ "name": "acme" }',
			},
			{
				'package.json': '{ "name": "@turystack/harness" }',
				'SKILL.md': '',
			},
			{
				'package.json': '{',
			},
			{},
		]

		for (const files of nothingToRead) {
			expect((await libraryCard.run(contextOf(files))).state).toBe('skipped')
		}
	})
})
