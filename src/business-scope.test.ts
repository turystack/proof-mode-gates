import { describe, expect, it } from 'vitest'

import {
	BUSINESS_SCOPE,
	coverageScopeOf,
	isBusinessFile,
	matchesGlob,
	NOT_BUSINESS,
	scopeEntryOf,
} from '@/business-scope.js'

describe('the glob reading the coverage config shares', () => {
	it.each([
		[
			'src/a.ts',
			'src/**/*.ts',
			true,
		],
		[
			'src/a/b/c.ts',
			'src/**/*.ts',
			true,
		],
		[
			'a.test.ts',
			'**/*.test.{ts,tsx}',
			true,
		],
		[
			'src/x/a.test.tsx',
			'**/*.test.{ts,tsx}',
			true,
		],
		[
			'src/main.tsx',
			'src/main.{ts,tsx}',
			true,
		],
		[
			'src/controllers/a/b.ts',
			'src/controllers/**',
			true,
		],
		[
			'src/controllersx/b.ts',
			'src/controllers/**',
			false,
		],
		[
			'src/a.ts',
			'src/*.tsx',
			false,
		],
		[
			'src/a/b.ts',
			'src/*.ts',
			false,
		],
		[
			'domains/iam',
			'domains/*',
			true,
		],
		[
			'domains/iam/x',
			'domains/*',
			false,
		],
		[
			'src/a.b.ts',
			'src/a?b.ts',
			true,
		],
	])('%s against %s is %s', (path, glob, expected) => {
		expect(matchesGlob(path, glob)).toBe(expected)
	})
})

describe('one scope for the gate and the coverage config', () => {
	it('picks the first entry that names the package', () => {
		expect(scopeEntryOf('apps/api')?.packages).toBe('apps/api')
		expect(scopeEntryOf('apps/console')?.packages).toBe('apps/*')
		expect(scopeEntryOf('packages/web-ui')?.packages).toBe('packages/web-ui')
		expect(scopeEntryOf('packages/oauth-clients')?.packages).toBe('packages/*')
		expect(scopeEntryOf('infra')).toBeUndefined()
		expect(scopeEntryOf('apps/blueprint')?.packages).toBe('apps/blueprint')
		expect(scopeEntryOf('blueprint')?.packages).toBe('blueprint')
	})

	it('reads the blueprint at the root as a package', () => {
		expect(isBusinessFile('blueprint/src/lib/board.ts')).toBe(false)
		expect(isBusinessFile('blueprint/content/index.mdx')).toBe(false)
		expect(isBusinessFile('apps/blueprint/src/lib/board.ts')).toBe(false)
	})

	it('hands Vitest package-relative include and exclude', () => {
		expect(coverageScopeOf('apps/console')).toEqual({
			exclude: NOT_BUSINESS,
			include: [
				'src/features/**/*.{ts,tsx}',
				'src/ui/**/*.{ts,tsx}',
				'src/hooks/**/*.{ts,tsx}',
				'src/support/**/*.{ts,tsx}',
			],
		})
		expect(coverageScopeOf('apps/blueprint').include).toEqual([])
		expect(coverageScopeOf('pipeline').include).toEqual([])
	})

	it('every entry explains itself', () => {
		for (const entry of BUSINESS_SCOPE) {
			expect(entry.reason.length).toBeGreaterThan(0)
		}
	})

	it.each([
		[
			'domains/iam/src/use-cases/role/create-role/create-role.ts',
			true,
		],
		[
			'domains/iam/src/entities/role/role.entity.ts',
			true,
		],
		[
			'domains/iam/src/entities/role/role.constants.ts',
			false,
		],
		[
			'apps/api/src/database/seed.ts',
			false,
		],
		[
			'apps/api/src/testing/iam-test-tenant.factory.ts',
			true,
		],
		[
			'apps/api/src/controllers/auth/iam/session/session.controller.ts',
			false,
		],
		[
			'apps/workers/src/handlers/x/x.handler.ts',
			false,
		],
		[
			'apps/console/src/features/members/member-list.tsx',
			true,
		],
		[
			'apps/console/src/routes/_app/members.tsx',
			false,
		],
		[
			'apps/console/src/layouts/app-layout.tsx',
			false,
		],
		[
			'apps/console/e2e/settings/members.e2e.test.ts',
			false,
		],
		[
			'packages/web-ui/src/client/configure.ts',
			true,
		],
		[
			'packages/web-ui/src/i18n/en/index.ts',
			false,
		],
		[
			'packages/database/src/database.schema.ts',
			false,
		],
		[
			'packages/oauth-clients/src/react/session.tsx',
			true,
		],
		[
			'src/orders.ts',
			false,
		],
		[
			'apps/api/src/design.ts',
			false,
		],
		[
			'apps/api/src/e2e/e2e.harness.ts',
			false,
		],
		[
			'apps/blueprint/src/lib/board.ts',
			false,
		],
	])('%s is business: %s', (file, expected) => {
		expect(isBusinessFile(file)).toBe(expected)
	})
})
