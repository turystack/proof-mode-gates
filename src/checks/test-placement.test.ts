import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import {
	businessFileTested,
	e2eOutsideSource,
	isDeclarationOnly,
	ownTestsOf,
	routeEndToEnd,
	routeNoUnitTest,
} from '@/checks/test-placement.js'
import {
	controllerEndToEnd,
	controllerEndToEndOf,
	handlerEndToEnd,
	handlerEndToEndOf,
} from '@/checks/testing.js'

// turystack-proof:pattern-data — the dirty projects below are deliberate violations, held as data so the checks can be proved to fire on them.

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

async function findingsOf(check: Check, files: Record<string, string>) {
	const result = await check.run(contextOf(files))

	return result.violations.map(
		(violation) => `${violation.rule} ${violation.file}`,
	)
}

const SPA = {
	'apps/console/package.json': '{}',
	'apps/console/vite.config.ts': 'export default {}',
}

describe('route-no-unit-test · TST-9 · a route carries no test', () => {
	it('refuses every test under src/routes/, the ignored prefix included', async () => {
		expect(
			await findingsOf(routeNoUnitTest, {
				'apps/console/src/routes/_app/-profile.test.tsx': 'it()',
				'apps/console/src/routes/_app/profile.tsx': 'export const Route = {}',
				'apps/console/src/routes/_app/settings/-components/row.spec.tsx':
					'it()',
			}),
		).toEqual([
			'TST-9 apps/console/src/routes/_app/-profile.test.tsx',
			'TST-9 apps/console/src/routes/_app/settings/-components/row.spec.tsx',
		])
	})

	it('skips a project with no route', async () => {
		const result = await routeNoUnitTest.run(
			contextOf({
				'apps/console/src/features/a.test.tsx': 'it()',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('route-e2e · TST-9 · one E2E per page route, at the mirrored path', () => {
	const ROUTES = {
		'apps/console/src/routes/__root.tsx': '',
		'apps/console/src/routes/_app.tsx': '',
		'apps/console/src/routes/_app/index.tsx': '',
		'apps/console/src/routes/_app/settings.tsx': '',
		'apps/console/src/routes/_app/settings/index.tsx': '',
		'apps/console/src/routes/_app/settings/members.tsx': '',
		'apps/console/src/routes/_app/users/$userId.tsx': '',
		'apps/console/src/routes/_auth.tsx': '',
		'apps/console/src/routes/(public)/terms.lazy.tsx': '',
		'apps/console/src/routes/callback.tsx': '',
		'apps/console/src/routes/reports.weekly.tsx': '',
	}

	it('asks each page for its mirror, never the root, the layouts or the callback', async () => {
		expect(await findingsOf(routeEndToEnd, ROUTES)).toEqual([
			'TST-9 apps/console/src/routes/_app/index.tsx',
			'TST-9 apps/console/src/routes/_app/settings/index.tsx',
			'TST-9 apps/console/src/routes/_app/settings/members.tsx',
			'TST-9 apps/console/src/routes/_app/users/$userId.tsx',
			'TST-9 apps/console/src/routes/(public)/terms.lazy.tsx',
			'TST-9 apps/console/src/routes/reports.weekly.tsx',
		])
	})

	it('passes when every page has its mirror, with helpers in e2e/support/', async () => {
		const result = await routeEndToEnd.run(
			contextOf({
				...ROUTES,
				'apps/console/e2e/index.e2e.test.ts': '',
				'apps/console/e2e/reports/weekly.e2e.test.ts': '',
				'apps/console/e2e/settings/index.e2e.test.ts': '',
				'apps/console/e2e/settings/members.e2e.test.ts': '',
				'apps/console/e2e/support/sign-in.e2e.test.ts': '',
				'apps/console/e2e/terms.e2e.test.ts': '',
				'apps/console/e2e/users/$userId.e2e.test.ts': '',
			}),
		)

		expect(result.violations).toEqual([])
		expect(result.summary).toBe('6 page route(s) inspected')
	})

	it('names the expected path and refuses a flow file that mirrors no page', async () => {
		const result = await routeEndToEnd.run(
			contextOf({
				'apps/console/e2e/password.e2e.test.ts': '',
				'apps/console/src/routes/_app/settings/members.tsx': '',
			}),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining(
				'expected apps/console/e2e/settings/members.e2e.test.ts',
			),
			expect.stringContaining('mirrors no page route'),
		])
	})
})

describe('e2e-outside-src · the E2E is the app’s e2e/, never src/', () => {
	it('files the API under the backend law and an SPA under the frontend one', async () => {
		expect(
			await findingsOf(e2eOutsideSource, {
				...SPA,
				'apps/api/package.json': '{}',
				'apps/api/src/controllers/console/iam/member/member.controller.e2e.test.ts':
					'',
				'apps/api/src/e2e/e2e.database.ts': '',
				'apps/console/src/e2e.e2e.test.ts': '',
				'domains/iam/src/use-cases/role/create-role/create-role.e2e.test.ts':
					'',
			}),
		).toEqual([
			'TST-18 apps/api/src/controllers/console/iam/member/member.controller.e2e.test.ts',
			'TST-18 apps/api/src/e2e/e2e.database.ts',
			'TST-17 apps/console/src/e2e.e2e.test.ts',
			'TST-18 domains/iam/src/use-cases/role/create-role/create-role.e2e.test.ts',
		])
	})

	it('leaves a package’s exported helpers, a library and the suites outside src/ alone', async () => {
		const result = await e2eOutsideSource.run(
			contextOf({
				'apps/api/e2e/console/iam/member.e2e.test.ts': '',
				'apps/api/e2e/support/harness.ts': '',
				'packages/oauth-clients/src/e2e/sign-in.ts': '',
				'src/server.boot.e2e.test.ts': '',
			}),
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('still refuses an E2E test file under a package’s src/', async () => {
		expect(
			await findingsOf(e2eOutsideSource, {
				'packages/oauth-clients/package.json': '{}',
				'packages/oauth-clients/src/e2e/sign-in.e2e.test.ts': '',
			}),
		).toEqual([
			'TST-18 packages/oauth-clients/src/e2e/sign-in.e2e.test.ts',
		])
	})
})

describe('business-file-tested · every business file has its own test', () => {
	it('accepts one test file beside it, its unit and database cases together', () => {
		expect(ownTestsOf('domains/iam/src/a/b.ts')).toEqual([
			'domains/iam/src/a/b.test.ts',
			'domains/iam/src/a/b.test.tsx',
		])
	})

	it('refuses a business file proved only by an integration-level file, or by two test files', async () => {
		expect(
			await findingsOf(businessFileTested, {
				'domains/iam/package.json': '{}',
				'domains/iam/src/a/b.integration.test.ts': '',
				'domains/iam/src/a/b.ts': '',
				'domains/iam/src/c/d.test.ts': '',
				'domains/iam/src/c/d.test.tsx': '',
				'domains/iam/src/c/d.ts': '',
				'domains/iam/src/e/f.test.ts': '',
				'domains/iam/src/e/f.ts': '',
			}),
		).toEqual([
			'TST-19 domains/iam/src/a/b.ts',
			'TST-19 domains/iam/src/c/d.ts',
		])
	})

	it('files each finding under the law of the file’s skill', async () => {
		expect(
			await findingsOf(businessFileTested, {
				...SPA,
				'apps/api/package.json': '{}',
				'apps/api/src/database/seed.ts': '',
				'apps/api/src/testing/iam-test-tenant.factory.ts': '',
				'apps/console/src/features/members/member-list.tsx': '',
				'apps/console/src/ui/money/money.tsx': '',
				'apps/console/src/ui/money/money.utils.ts': '',
				'domains/iam/package.json': '{}',
				'domains/iam/src/notifications/emails/invitation.email.tsx': '',
				'packages/web-ui/package.json': '{}',
				'packages/web-ui/src/features/account/account-menu.tsx': '',
			}),
		).toEqual([
			'TST-19 apps/api/src/testing/iam-test-tenant.factory.ts',
			'TST-18 apps/console/src/features/members/member-list.tsx',
			'TST-9 apps/console/src/ui/money/money.tsx',
			'TST-5 apps/console/src/ui/money/money.utils.ts',
			'TST-19 domains/iam/src/notifications/emails/invitation.email.tsx',
			'TST-9 packages/web-ui/src/features/account/account-menu.tsx',
		])
	})

	it('asks nothing of what the scope leaves out', async () => {
		const result = await businessFileTested.run(
			contextOf({
				'apps/api/src/app.module.ts': '',
				'apps/api/src/config/config.schema.ts': '',
				'apps/api/src/contract/contract.ts': '',
				'apps/api/src/controllers/console/iam/member/member.controller.ts': '',
				'apps/api/src/i18n/en/index.ts': '',
				'apps/api/src/main.ts': '',
				'apps/blueprint/src/x.ts': '',
				'apps/console/src/~sdk/hooks.ts': '',
				'apps/console/src/main.tsx': '',
				'apps/console/src/routes/_app/members.tsx': '',
				'apps/console/src/routeTree.gen.ts': '',
				'apps/console/src/support/test/render.tsx': '',
				'apps/workers/src/handlers/order/order.handler.ts': '',
				'domains/iam/src/database.tables.ts': '',
				'domains/iam/src/entities/otp/otp.constants.ts': '',
				'domains/iam/src/entities/otp/otp.mock.ts': '',
				'domains/iam/src/entities/otp/otp.schema.ts': '',
				'domains/iam/src/entities/otp/otp.types.ts': '',
				'domains/iam/src/index.ts': '',
				'domains/iam/src/support/iam.exceptions.ts': '',
				'packages/database/src/database.enums.ts': '',
				'packages/database/src/database.migration.ts': '',
				'packages/database/src/database.schema.ts': '',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

const STORAGE_CONTEXTS = `import type {} from '@turystack/nestjs-storage'
import {
  defineStorageContexts,
  type InferStorageContexts,
} from '@turystack/nestjs-storage/contract'
import { mebibytes } from '@turystack/units'

import { PERMISSION } from '@bookingshop/iam'

const { backoffice, console: consoleKey, customer } = PERMISSION

// downloads check the nearest key: gear → update, invoice → pay
export const storageContexts = defineStorageContexts({
  gear_photo: {
    accept: 'image',
    download: {
      'console,management': consoleKey.custody_stay.read,
      member: customer.gear.update,
    },
    maxSizeBytes: mebibytes(5),
    owner: 'user',
    visibility: 'private',
  },
  invoice_document: {
    accept: 'pdf',
    download: { backoffice: backoffice.billing.read },
    maxSizeBytes: mebibytes(10),
    owner: 'organization',
    visibility: 'private',
  },
})

declare module '@turystack/nestjs-storage' {
  interface StorageContextMap
    extends InferStorageContexts<typeof storageContexts> {}
}
`

const CONFIG_SCHEMA = `import { z } from 'zod'

import { defineConfigSchema, envSchema, ORIGIN_SCHEMA } from '@turystack/nestjs-config'

export const configSchema = defineConfigSchema({
  ...envSchema('NODE_ENV', 'PORT'),
  CONSOLE_ORIGIN: ORIGIN_SCHEMA,
  // unset leaves the app's client unregistered: does it fail? yes.
  MEMBER_APP_REDIRECT_SCHEME: z.string().optional(),
})

declare module '@turystack/nestjs-config' {
  interface ConfigSchemaRegistry {
    schema: typeof configSchema
  }
}
`

const CONTRACT = `import { defineContract } from '@turystack/nestjs-server/contract'

import { brand } from '@bookingshop/brand'

import { memberRoutes } from '@/controllers/member/member.controller.contract.js'

export type Contract = typeof contract

export const contract = defineContract({
  routes: [...memberRoutes],
  title: brand.name,
}) satisfies object
`

describe('isDeclarationOnly · TST-19 · a file with no logic of its own', () => {
	it.each([
		[
			'storage contexts',
			STORAGE_CONTEXTS,
		],
		[
			'a config schema',
			CONFIG_SCHEMA,
		],
		[
			'a contract',
			CONTRACT,
		],
		[
			'a define call with type arguments and `as const`',
			"import { defineX } from 'x'\nexport const x = defineX<{ a?: string }>({ a: 'b' }) as const",
		],
		[
			'a default-exported define call, statements ended by `;`',
			"import { defineX } from 'x';\nexport default defineX({ a: 1 });",
		],
		[
			'types and nothing else',
			"import type { A } from 'a'\nexport type B = A\nexport interface C { d?: string }",
		],
		[
			'a one-expression arrow in the data',
			"import { defineX } from 'x'\nexport const x = defineX({ id: () => randomUUID() })",
		],
	])('reads %s as declaration-only', (_name, source) => {
		expect(isDeclarationOnly(source)).toBe(true)
	})

	it.each([
		[
			'an empty file',
			'',
		],
		[
			'nothing but re-exports',
			"export * from './a.js'",
		],
		[
			'a define file that also declares a helper function',
			`${STORAGE_CONTEXTS}\nexport function contextOf(key: string) {\n  return storageContexts[key]\n}\n`,
		],
		[
			'a define file with a helper arrow',
			`${CONFIG_SCHEMA}\nexport const originOf = (stage: string) => stage + '.app'\n`,
		],
		[
			'a define file with a class',
			`${CONTRACT}\nexport class ContractReader {}\n`,
		],
		[
			'a define file with an enum',
			`${CONTRACT}\nexport enum Kind { A = 'a' }\n`,
		],
		[
			'a top-level call',
			`${CONTRACT}\nregister(contract)\n`,
		],
		[
			'a top-level branch',
			`${CONTRACT}\nif (contract) {\n  console.log(contract)\n}\n`,
		],
		[
			'a `let`',
			"import { defineX } from 'x'\nlet x = defineX({})\nexport { x }",
		],
		[
			'a constant computed outside a define call',
			"import { defineX } from 'x'\nexport const x = defineX({})\nexport const y = Object.keys(x)",
		],
		[
			'a ternary in the data',
			"import { defineX } from 'x'\nexport const x = defineX({ a: process.env.A ? 1 : 2 })",
		],
		[
			'a `??` in the data',
			"import { defineX } from 'x'\nexport const x = defineX({ a: process.env.A ?? 'b' })",
		],
		[
			'a block-bodied arrow in the data',
			"import { defineX } from 'x'\nexport const x = defineX({ id: () => {\n  return randomUUID()\n} })",
		],
		[
			'a call chained on the define call',
			"import { defineX } from 'x'\nexport const x = defineX({}).extend({})",
		],
		[
			'a call whose name only starts with define',
			"import { definedOr } from 'x'\nexport const x = definedOr({})",
		],
		[
			'a dynamic import',
			"import { defineX } from 'x'\nexport const x = defineX({})\nawait import('y')",
		],
	])('keeps %s required', (_name, source) => {
		expect(isDeclarationOnly(source)).toBe(false)
	})
})

describe('business-file-tested · TST-19 · a declaration-only file owes no test', () => {
	it('exempts a declaration-only backend file and says so in the summary', async () => {
		const result = await businessFileTested.run(
			contextOf({
				'apps/api/package.json': '{}',
				'apps/api/src/storage/storage.contexts.ts': STORAGE_CONTEXTS,
				'domains/iam/package.json': '{}',
				'domains/iam/src/a/b.test.ts': '',
				'domains/iam/src/a/b.ts': 'export const b = 1',
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('1 declaration-only, exempt (TST-19)')
	})

	it('still requires a define file that also declares a helper function', async () => {
		expect(
			await findingsOf(businessFileTested, {
				'apps/api/package.json': '{}',
				'apps/api/src/storage/storage.contexts.ts': `${STORAGE_CONTEXTS}\nexport function contextOf(key: string) {\n  return storageContexts[key]\n}\n`,
			}),
		).toEqual([
			'TST-19 apps/api/src/storage/storage.contexts.ts',
		])
	})

	it('still refuses two test files beside a declaration-only file', async () => {
		expect(
			await findingsOf(businessFileTested, {
				'domains/files/package.json': '{}',
				'domains/files/src/storage.contexts.test.ts': '',
				'domains/files/src/storage.contexts.test.tsx': '',
				'domains/files/src/storage.contexts.ts': STORAGE_CONTEXTS,
			}),
		).toEqual([
			'TST-19 domains/files/src/storage.contexts.ts',
		])
	})

	it('exempts nothing outside the backend law', async () => {
		expect(
			await findingsOf(businessFileTested, {
				...SPA,
				'apps/console/src/features/members/member-routes.ts': CONTRACT,
			}),
		).toEqual([
			'TST-18 apps/console/src/features/members/member-routes.ts',
		])
	})
})

describe('controller-e2e · TST-7 · the E2E mirrors the controller under e2e/', () => {
	it('maps the controller folder to e2e/<audience>/<domain>/<resource>', () => {
		expect(
			controllerEndToEndOf(
				'apps/api/src/controllers/console/iam/member/member.controller.ts',
			),
		).toBe('apps/api/e2e/console/iam/member.e2e.test.ts')
		expect(
			controllerEndToEndOf(
				'apps/worker/src/controllers/order/order.controller.ts',
			),
		).toBe('apps/worker/e2e/order.e2e.test.ts')
		expect(controllerEndToEndOf('src/orders/orders.controller.ts')).toBe(
			'e2e/orders.e2e.test.ts',
		)
	})

	it('no longer accepts the E2E beside the controller', async () => {
		expect(
			await findingsOf(controllerEndToEnd, {
				'apps/api/src/controllers/console/iam/member/member.controller.e2e.test.ts':
					'',
				'apps/api/src/controllers/console/iam/member/member.controller.ts': '',
			}),
		).toEqual([
			'TST-7 apps/api/src/controllers/console/iam/member/member.controller.ts',
		])
	})

	it('passes with the mirrored E2E', async () => {
		const result = await controllerEndToEnd.run(
			contextOf({
				'apps/api/e2e/console/iam/member.e2e.test.ts': '',
				'apps/api/src/controllers/console/iam/member/member.controller.ts': '',
			}),
		)

		expect(result.state).toBe('pass')
	})
})

describe('handler-e2e · TST-8 · the E2E mirrors the handler under e2e/', () => {
	it('mirrors the handler path as it is', () => {
		expect(
			handlerEndToEndOf(
				'apps/workers/src/domains/iam/delete-expired-sessions.handler.ts',
			),
		).toBe('apps/workers/e2e/domains/iam/delete-expired-sessions.e2e.test.ts')
		expect(
			handlerEndToEndOf(
				'apps/workers/src/notifications/send-notification.handler.ts',
			),
		).toBe('apps/workers/e2e/notifications/send-notification.e2e.test.ts')
	})

	it('no longer accepts the E2E beside the handler', async () => {
		expect(
			await findingsOf(handlerEndToEnd, {
				'apps/workers/src/domains/iam/delete-expired-sessions.handler.e2e.test.ts':
					'',
				'apps/workers/src/domains/iam/delete-expired-sessions.handler.ts': '',
			}),
		).toEqual([
			'TST-8 apps/workers/src/domains/iam/delete-expired-sessions.handler.ts',
		])
	})

	it('passes with the mirrored E2E', async () => {
		const result = await handlerEndToEnd.run(
			contextOf({
				'apps/workers/e2e/domains/iam/delete-expired-sessions.e2e.test.ts': '',
				'apps/workers/src/domains/iam/delete-expired-sessions.handler.ts': '',
			}),
		)

		expect(result.state).toBe('pass')
	})
})
