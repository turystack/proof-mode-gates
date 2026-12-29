import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { apiSourceShape } from '@/checks/api-source-shape.js'

const APP_MODULE = `import { Module } from '@nestjs/common'

import { ConsoleAudienceModule } from '@/modules/audiences/console.module.js'
import { SalesDomainModule } from '@/modules/domains/sales.module.js'
import { DatabasePlatformModule } from '@/modules/platform/database.module.js'

// the controllers: each audience registers its own, and DatabaseModule.register( is platform's
@Module({
  imports: [ConsoleAudienceModule, ContextModule.register(), SalesDomainModule, DatabasePlatformModule],
})
export class AppModule {}
`

const SHAPE: Record<string, string> = {
	'apps/api/src/app.module.ts': APP_MODULE,
	'apps/api/src/config/config.schema.ts': '',
	'apps/api/src/contract/contract.ts': '',
	'apps/api/src/contract/design.ts': '',
	'apps/api/src/contract/document/optional-auth.ts': '',
	'apps/api/src/contract/fields/counts.test.ts': '',
	'apps/api/src/contract/fields/counts.ts': '',
	'apps/api/src/contract/impact/action-impact.ts': '',
	'apps/api/src/contract/mocks/preferences.ts': '',
	'apps/api/src/contract/openapi.ts': '',
	'apps/api/src/contract/routes/oauth.ts': '',
	'apps/api/src/contract/tests/sales/refusals-by-shape.test.ts': '',
	'apps/api/src/main.ts': '',
	'apps/api/src/modules/audiences/console.module.ts':
		'@Module({ controllers: [OrderConsoleController], imports: [SalesDomainModule] })',
	'apps/api/src/modules/domains/sales.module.ts': '',
	'apps/api/src/modules/platform/database.module.ts':
		'DatabaseModule.register((config) => ({}))',
	'apps/api/src/notifications/notification.topics.ts': '',
	'apps/api/src/serverless.ts': '',
}

async function found(changes: Record<string, string>) {
	const files = {
		...SHAPE,
		...changes,
	}
	const context: CheckContext = {
		changed: [],
		files: Object.keys(files),
		async read(file: string) {
			return files[file as keyof typeof files] ?? ''
		},
		workingDirectory: '/virtual',
	}
	const result = await apiSourceShape.run(context)

	return result.violations.map(
		({ file, line }) =>
			`${file.replace('apps/api/src/', '')}${line ? `:${line}` : ''}`,
	)
}

describe('gate:api-source-shape (PRJ-23)', () => {
	it('passes the whole shape, a comment that names a call included', async () => {
		expect(await found({})).toEqual([])
	})

	it('passes an API with none of the optional folders', async () => {
		const files = [
			'apps/api/src/app.module.ts',
			'apps/api/src/main.ts',
		]
		const result = await apiSourceShape.run({
			changed: [],
			files,
			async read() {
				return '@Module({ imports: [] })\nexport class AppModule {}'
			},
			workingDirectory: '/virtual',
		})

		expect(result.state).toBe('pass')
	})

	it('does not read an application with no app.module.ts', async () => {
		const result = await apiSourceShape.run({
			changed: [],
			files: [
				'apps/console/src/router.tsx',
				'apps/workers/src/workers.module.ts',
			],
			async read() {
				return ''
			},
			workingDirectory: '/virtual',
		})

		expect(result.state).toBe('skipped')
	})

	it.each([
		'exceptions.ts',
		'modules/billing-domain.module.ts',
		'contract/counts.ts',
		'contract/contract.test.ts',
	])('refuses the file src/%s', async (path) => {
		expect(
			await found({
				[`apps/api/src/${path}`]: '',
			}),
		).toEqual([
			path,
		])
	})

	it('reports a folder off the shape once, however many files it holds', async () => {
		expect(
			await found({
				'apps/api/src/contract/helpers/a.ts': '',
				'apps/api/src/contract/helpers/b.ts': '',
				'apps/api/src/modules/shared/a.module.ts': '',
				'apps/api/src/modules/shared/b.module.ts': '',
			}),
		).toEqual([
			'contract/helpers',
			'modules/shared',
		])
	})

	it('sends a test with a file of its own back beside it', async () => {
		expect(
			await found({
				'apps/api/src/contract/tests/sales/counts.test.ts': '',
			}),
		).toEqual([
			'contract/tests/sales/counts.test.ts',
		])
	})

	it('refuses controllers and a configured library in app.module.ts', async () => {
		expect(
			await found({
				'apps/api/src/app.module.ts':
					'@Module({\n  controllers: [OrderController],\n  imports: [\n    DatabaseModule.register((config) => ({})),\n    PublisherModule\n      .registerAsync({}),\n  ],\n})\nexport class AppModule {}',
			}),
		).toEqual([
			'app.module.ts:2',
			'app.module.ts:4',
			'app.module.ts:5',
		])
	})

	it('refuses a text in the API, which only resolves the locale', async () => {
		expect(
			await found({
				'apps/api/src/i18n/en/iam/index.ts': '',
				'apps/api/src/i18n/index.ts': '',
			}),
		).toEqual([
			'i18n/en',
		])
	})
})
