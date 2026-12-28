import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import {
	audienceImports,
	audienceReached,
	configAtRoot,
	controllerContractMirror,
	controllerFolder,
	handlerPlacement,
	harnessFromReactTesting,
	isBarrel,
	mirrorOfController,
	noApiFolder,
	noDuplicateAcrossApps,
	noFeatureScreen,
	noLocalTestHelper,
	propsInTypesFile,
	reachesWebUiClient,
	requestDoor,
	themePackage,
	webUiNoRequest,
} from '@/checks/placement.js'
import { sharedSetup } from '@/checks/testing.js'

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

describe('PRJ-9 / STR-7 · configuration at the package root, no src/test/', () => {
	it('refuses every configuration file below its root, with the rule of its layer', async () => {
		expect(
			await findingsOf(configAtRoot, {
				'apps/api/package.json': '{}',
				'apps/api/src/e2e/e2e.global.ts': 'export {}',
				'apps/console/package.json': '{}',
				'apps/console/src/main.tsx': 'export {}',
				'packages/oauth-clients/package.json': '{}',
				'packages/oauth-clients/src/react/session.tsx': 'export {}',
				'packages/oauth-clients/src/support/vitest.setup.ts': 'export {}',
			}),
		).toEqual([
			'PRJ-9 apps/api/src/e2e/e2e.global.ts',
			'STR-7 packages/oauth-clients/src/support/vitest.setup.ts',
		])
	})

	it('reads src/tests/ as the same parallel tree', async () => {
		expect(
			await findingsOf(configAtRoot, {
				'apps/console/package.json': '{}',
				'apps/console/src/tests/render.tsx': 'export {}',
			}),
		).toEqual([
			'STR-7 apps/console/src/tests/',
		])
	})

	it('reports a src/test/ folder once, whatever it holds', async () => {
		expect(
			await findingsOf(configAtRoot, {
				'apps/console/package.json': '{}',
				'apps/console/src/test/fixtures/user.ts': 'export {}',
				'apps/console/src/test/render.tsx': 'export {}',
				'apps/console/vitest.config.ts': 'export default {}',
			}),
		).toEqual([
			'STR-7 apps/console/src/test/',
		])
	})

	it('accepts the test source sets of a Gradle module', async () => {
		expect(
			await findingsOf(configAtRoot, {
				'apps/member/android/build.gradle.kts': '',
				'apps/member/android/src/androidTest/kotlin/HomeTest.kt': '',
				'apps/member/android/src/test/kotlin/HomeTest.kt': '',
				'packages/mobile-cards/android/cards/build.gradle': '',
				'packages/mobile-cards/android/cards/src/test/kotlin/CardTest.kt': '',
			}),
		).toEqual([])
	})

	it('still refuses src/test/ without a build script beside src/, and src/tests/ or a configuration file in a Gradle module', async () => {
		expect(
			await findingsOf(configAtRoot, {
				'apps/console/android/build.gradle.kts': '',
				'apps/console/package.json': '{}',
				'apps/console/src/test/render.tsx': 'export {}',
				'apps/member/android/build.gradle.kts': '',
				'apps/member/android/src/test/vitest.setup.ts': 'export {}',
				'apps/member/android/src/tests/HomeTest.kt': '',
				'build.gradle.kts': '',
			}),
		).toEqual([
			'PRJ-9 apps/member/android/src/test/vitest.setup.ts',
			'STR-7 apps/console/src/test/',
			'PRJ-9 apps/member/android/src/tests/',
		])
	})

	it('accepts a single package with its configuration at the root', async () => {
		const result = await configAtRoot.run(
			contextOf({
				'package.json': '{}',
				'src/support/test/render.tsx': 'export {}',
				'vitest.config.ts': 'export default {}',
				'vitest.e2e.setup.ts': 'export {}',
			}),
		)

		expect(result.state).toBe('pass')
	})
})

describe('CTL-10 / TST-9 · one folder per controller, holding only it and its contract', () => {
	it('refuses a flat controller, an E2E beside it and a controller unit test', async () => {
		expect(
			await findingsOf(controllerFolder, {
				'apps/api/src/controllers/auth/iam/session.controller.e2e.test.ts':
					'it("x", () => {})',
				'apps/api/src/controllers/auth/iam/session.controller.test.ts':
					'it("x", () => {})',
				'apps/api/src/controllers/auth/iam/session.controller.ts':
					'export class SessionController {}',
			}),
		).toEqual([
			'CTL-10 apps/api/src/controllers/auth/iam/session.controller.ts',
			'CTL-10 apps/api/src/controllers/auth/iam/session.controller.e2e.test.ts',
			'TST-9 apps/api/src/controllers/auth/iam/session.controller.test.ts',
		])
	})

	it('refuses any unit-test spelling and leaves the app root controller alone', async () => {
		expect(
			await findingsOf(controllerFolder, {
				'apps/api/src/app.controller.ts': 'export class AppController {}',
				'apps/api/src/controllers/auth/iam/session/session.controller.ts':
					'export class SessionController {}',
				'apps/api/src/controllers/auth/iam/session/session.controller.unit.test.ts':
					'it("x", () => {})',
			}),
		).toEqual([
			'TST-9 apps/api/src/controllers/auth/iam/session/session.controller.unit.test.ts',
		])
	})

	it('refuses the E2E beside the controller, a helper of the audience and a flat route contract', async () => {
		expect(
			await findingsOf(controllerFolder, {
				'apps/api/src/controllers/auth/iam/auth.rate-limit.ts':
					'export const limit = 1',
				'apps/api/src/controllers/auth/iam/role.controller.contract.ts':
					'export const route = {}',
				'apps/api/src/controllers/auth/iam/session/session.controller.e2e.test.ts':
					'it("x", () => {})',
				'apps/api/src/controllers/auth/iam/session/session.controller.ts':
					'export class SessionController {}',
			}),
		).toEqual([
			'CTL-10 apps/api/src/controllers/auth/iam/auth.rate-limit.ts',
			'CTL-10 apps/api/src/controllers/auth/iam/role.controller.contract.ts',
			'CTL-10 apps/api/src/controllers/auth/iam/session/session.controller.e2e.test.ts',
		])
	})

	it('accepts a controller folder holding the controller and its route contract', async () => {
		expect(
			await findingsOf(controllerFolder, {
				'apps/api/e2e/auth/iam/session.e2e.test.ts': 'it("x", () => {})',
				'apps/api/src/controllers/auth/iam/session/.gitkeep': '',
				'apps/api/src/controllers/auth/iam/session/session.controller.contract.ts':
					'export const route = {}',
				'apps/api/src/controllers/auth/iam/session/session.controller.ts':
					'export class SessionController {}',
			}),
		).toEqual([])
	})
})

describe('CTL-11 / CTL-12 · the controller imports the route contract beside it', () => {
	it('maps a controller to its mirror, in its own folder or not', () => {
		expect(mirrorOfController('console/iam/member/member')).toBe(
			'console/iam/member',
		)
		expect(mirrorOfController('console/iam/member')).toBe('console/iam/member')
	})

	it('refuses zod in a controller even with no route contract', async () => {
		expect(
			await findingsOf(controllerContractMirror, {
				'apps/api/src/controllers/console/iam/member/member.controller.ts':
					"import { z } from 'zod'\nexport class MemberController {}",
			}),
		).toEqual([
			'CTL-11 apps/api/src/controllers/console/iam/member/member.controller.ts',
		])
	})

	it('does not read a z inside a string or a comment', async () => {
		expect(
			await findingsOf(controllerContractMirror, {
				'apps/api/src/controllers/console/iam/member/member.controller.ts':
					"// z.object is not here\nconst text = 'z.string'\nexport class MemberController {}",
			}),
		).toEqual([])
	})

	it('accepts a controller with its route contract beside it', async () => {
		expect(
			await findingsOf(controllerContractMirror, {
				'apps/api/src/controllers/console/iam/member/member.controller.contract.ts':
					'export const listMembersRoute = defineRoute({})',
				'apps/api/src/controllers/console/iam/member/member.controller.ts':
					"import { listMembersRoute } from './member.controller.contract.js'\nexport class MemberController {}",
			}),
		).toEqual([])
	})

	it('refuses a route contract kept away from its controller', async () => {
		expect(
			await findingsOf(controllerContractMirror, {
				'apps/api/src/controllers/console/iam/member.controller.contract.ts':
					'export const listMembersRoute = defineRoute({})',
				'apps/api/src/controllers/console/iam/member/member.controller.ts':
					'export class MemberController {}',
			}),
		).toEqual([
			'CTL-12 apps/api/src/controllers/console/iam/member/member.controller.ts',
			'CTL-12 apps/api/src/controllers/console/iam/member.controller.contract.ts',
		])
	})

	it('refuses each side of a broken mirror', async () => {
		expect(
			await findingsOf(controllerContractMirror, {
				'apps/api/src/controllers/console/iam/permission/permission.controller.contract.ts':
					'export const route = defineRoute({})',
				'apps/api/src/controllers/console/iam/role/role.controller.ts':
					'export class RoleController {}',
			}),
		).toEqual([
			'CTL-12 apps/api/src/controllers/console/iam/role/role.controller.ts',
			'CTL-12 apps/api/src/controllers/console/iam/permission/permission.controller.contract.ts',
		])
	})
})

describe('CTL-16 · an audience declares its own contract', () => {
	const backofficePassword =
		'apps/api/src/controllers/backoffice/iam/password/password.controller.contract.ts'

	it('resolves the alias and a relative path to the audience they land in', () => {
		expect(
			audienceReached(
				backofficePassword,
				'@/controllers/console/iam/password/password.controller.contract.js',
			),
		).toBe('console')
		expect(
			audienceReached(
				backofficePassword,
				'../../../console/iam/password/password.controller.contract.js',
			),
		).toBe('console')
		expect(
			audienceReached(backofficePassword, './password.controller.contract.js'),
		).toBe('backoffice')
		expect(audienceReached(backofficePassword, '@acme/iam')).toBeUndefined()
		expect(
			audienceReached(backofficePassword, '@/contract/contract.js'),
		).toBeUndefined()
	})

	it('refuses a controller or a contract importing another audience, by any door', async () => {
		expect(
			await findingsOf(audienceImports, {
				'apps/api/src/controllers/auth/iam/session/session.controller.ts':
					"export type { RedirectResponse } from '../../../console/iam/session/session.controller.contract.js'",
				'apps/api/src/controllers/backoffice/iam/password/password.controller.contract.ts':
					"import { changePasswordBody } from '@/controllers/console/iam/password/password.controller.contract.js'",
				'apps/api/src/controllers/backoffice/iam/profile/profile.controller.ts':
					"const contract = await import('@/controllers/console/iam/profile/profile.controller.contract.js')",
			}),
		).toEqual([
			'CTL-16 apps/api/src/controllers/auth/iam/session/session.controller.ts',
			'CTL-16 apps/api/src/controllers/backoffice/iam/password/password.controller.contract.ts',
			'CTL-16 apps/api/src/controllers/backoffice/iam/profile/profile.controller.ts',
		])
	})

	it('accepts its own audience, the domain and a comment naming another audience', async () => {
		expect(
			await findingsOf(audienceImports, {
				'apps/api/src/controllers/backoffice/iam/password/password.controller.contract.ts':
					"import { PasswordSchema } from '@turystack/fields'\n// was '@/controllers/console/iam/password/password.controller.contract.js'\nconst note = \"from '@/controllers/console/x.js'\"",
				'apps/api/src/controllers/backoffice/iam/password/password.controller.ts':
					"import { changePasswordBody } from './password.controller.contract.js'\nimport { iamExceptions } from '@acme/iam'",
				'apps/api/src/controllers/backoffice/iam/verification/verification.controller.ts':
					"import { profileResponse } from '@/controllers/backoffice/iam/profile/profile.controller.contract.js'",
			}),
		).toEqual([])
	})
})

describe('PRJ-16 · a workers handler is one file, in its domain folder', () => {
	const DOMAINS = {
		'domains/billing/package.json': '{}',
		'domains/iam/package.json': '{}',
	}

	it('accepts the library consumers, a consumer and a scheduler under a domain package', async () => {
		const result = await handlerPlacement.run(
			contextOf({
				...DOMAINS,
				'apps/workers/e2e/domains/iam/schedulers/delete-expired-sessions.e2e.test.ts':
					'',
				'apps/workers/src/database-translation/translate-content.handler.ts':
					'',
				'apps/workers/src/domains/billing/consumers/confirm-payment.handler.ts':
					"@Handler('eventbridge-sqs', { event: PaymentSucceeded })\nexport class ConfirmPaymentHandler {}",
				'apps/workers/src/domains/iam/schedulers/delete-expired-sessions.handler.ts':
					"@Handler('schedule')\nexport class DeleteExpiredSessionsHandler {}",
				'apps/workers/src/notifications/send-notification.handler.ts': '',
			}),
		)

		expect(result.violations).toEqual([])
		expect(result.summary).toBe('4 workers handler file(s) inspected')
	})

	it('refuses a handler straight in its domain, a scheduler under consumers/ and a consumer under schedulers/', async () => {
		const result = await handlerPlacement.run(
			contextOf({
				...DOMAINS,
				'apps/workers/src/domains/billing/confirm-payment.handler.ts':
					"@Handler('eventbridge-sqs', { event: PaymentSucceeded })\nexport class ConfirmPaymentHandler {}",
				'apps/workers/src/domains/billing/schedulers/confirm-payment.handler.ts':
					"@Handler('eventbridge-sqs', { event: PaymentSucceeded })\nexport class ConfirmPaymentHandler {}",
				'apps/workers/src/domains/iam/consumers/delete-expired-sessions.handler.ts':
					"// not @Handler('eventbridge')\n@Handler('schedule')\nexport class DeleteExpiredSessionsHandler {}",
			}),
		)

		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.line,
				violation.message.split(' — ')[0],
			]),
		).toEqual([
			[
				'apps/workers/src/domains/billing/confirm-payment.handler.ts',
				undefined,
				'a handler straight in domains/billing/',
			],
			[
				'apps/workers/src/domains/billing/schedulers/confirm-payment.handler.ts',
				1,
				'a consumer under schedulers/',
			],
			[
				'apps/workers/src/domains/iam/consumers/delete-expired-sessions.handler.ts',
				2,
				'a scheduler under consumers/',
			],
		])
	})

	it('refuses a handlers/ tree, a folder per handler, an unknown domain and a nested notifications handler', async () => {
		expect(
			await findingsOf(handlerPlacement, {
				...DOMAINS,
				'apps/workers/src/confirm-payment.handler.ts': '',
				'apps/workers/src/database-translation/nested/translate.handler.ts': '',
				'apps/workers/src/domains/iam/sessions/delete-expired-sessions.handler.ts':
					'',
				'apps/workers/src/domains/order/consumers/confirm-order.handler.ts': '',
				'apps/workers/src/handlers/index-product.handler.ts': '',
				'apps/workers/src/notifications/digest/send-digest.handler.ts': '',
				'apps/workers/src/translation/translate-content.handler.ts': '',
			}),
		).toEqual([
			'PRJ-16 apps/workers/src/confirm-payment.handler.ts',
			'PRJ-16 apps/workers/src/database-translation/nested/translate.handler.ts',
			'PRJ-16 apps/workers/src/domains/iam/sessions/delete-expired-sessions.handler.ts',
			'PRJ-16 apps/workers/src/domains/order/consumers/confirm-order.handler.ts',
			'PRJ-16 apps/workers/src/handlers/index-product.handler.ts',
			'PRJ-16 apps/workers/src/notifications/digest/send-digest.handler.ts',
			'PRJ-16 apps/workers/src/translation/translate-content.handler.ts',
		])
	})

	it('refuses a unit test beside a handler, never its E2E elsewhere', async () => {
		expect(
			await findingsOf(handlerPlacement, {
				...DOMAINS,
				'apps/workers/src/domains/iam/schedulers/delete-expired-sessions.handler.spec.ts':
					'',
				'apps/workers/src/domains/iam/schedulers/delete-expired-sessions.handler.test.ts':
					'',
				'apps/workers/src/domains/iam/schedulers/delete-expired-sessions.handler.ts':
					"@Handler('schedule')\nexport class DeleteExpiredSessionsHandler {}",
			}),
		).toEqual([
			'PRJ-16 apps/workers/src/domains/iam/schedulers/delete-expired-sessions.handler.spec.ts',
			'PRJ-16 apps/workers/src/domains/iam/schedulers/delete-expired-sessions.handler.test.ts',
		])
	})

	it('skips a project with no workers handler', async () => {
		const result = await handlerPlacement.run(
			contextOf({
				...DOMAINS,
				'src/orders/cancel.handler.ts': '',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('API-9 · no src/api/ in an app', () => {
	it('does not judge a backend app', async () => {
		expect(
			await findingsOf(noApiFolder, {
				'apps/api/package.json': '{}',
				'apps/api/src/api/router.ts': 'export {}',
			}),
		).toEqual([])
	})

	it('reports each app once, with its file count', async () => {
		const result = await noApiFolder.run(
			contextOf({
				'apps/console/src/api/http-client.ts': 'export {}',
				'apps/console/src/api/members.ts': 'export {}',
				'apps/customer/src/main.tsx': 'export {}',
			}),
		)

		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'apps/console/src/api/',
				message: expect.stringContaining('2 file(s)'),
			}),
		])
		expect(result.violations[0]?.message).toContain('configureSdkClient')
	})
})

describe('RTE-10 · no screen inside features/ or ui/', () => {
	it('reads ui/ and packages/web-ui like an app, and leaves a use-…-screen hook alone', async () => {
		expect(
			await findingsOf(noFeatureScreen, {
				'apps/console/src/features/layout/use-small-screen.ts': 'export {}',
				'apps/console/src/ui/profile-screen/profile-screen.tsx': 'export {}',
				'packages/web-ui/src/features/account/components/settings-screen/settings-screen.tsx':
					'export {}',
				'packages/web-ui/src/ui/status-screen/status-screen.tsx': 'export {}',
			}),
		).toEqual([
			'RTE-10 apps/console/src/ui/profile-screen',
			'RTE-10 packages/web-ui/src/features/account/components/settings-screen',
			'RTE-10 packages/web-ui/src/ui/status-screen',
		])
	})

	it('reports a screen folder once, and a screen file', async () => {
		expect(
			await findingsOf(noFeatureScreen, {
				'apps/backoffice/src/features/profile/components/profile-screen/index.ts':
					'export {}',
				'apps/backoffice/src/features/profile/components/profile-screen/profile-screen.tsx':
					'export {}',
				'apps/console/src/features/roles/roles-screen.tsx': 'export {}',
			}),
		).toEqual([
			'RTE-10 apps/backoffice/src/features/profile/components/profile-screen',
			'RTE-10 apps/console/src/features/roles/roles-screen',
		])
	})
})

describe('STR-8 · no file identical in two apps', () => {
	const shared = 'export function a() {\n  return 1\n}\n'

	it('reports every copy, across three apps', async () => {
		expect(
			await findingsOf(noDuplicateAcrossApps, {
				'apps/backoffice/src/api/http-client.ts': shared,
				'apps/console/src/api/http-client.ts': shared,
				'apps/customer/src/api/http-client.ts': shared,
			}),
		).toEqual([
			'STR-8 apps/backoffice/src/api/http-client.ts',
			'STR-8 apps/console/src/api/http-client.ts',
			'STR-8 apps/customer/src/api/http-client.ts',
		])
	})

	it('reads a copy that differs only in line endings', async () => {
		expect(
			await findingsOf(noDuplicateAcrossApps, {
				'apps/console/src/support/a.ts': shared,
				'apps/customer/src/support/a.ts': shared.replace(/\n/g, '\r\n'),
			}),
		).toHaveLength(2)
	})

	it('does not judge the entrypoints each app needs', async () => {
		expect(
			await findingsOf(noDuplicateAcrossApps, {
				'apps/console/src/main.tsx': shared,
				'apps/console/src/routes/__root.tsx': shared,
				'apps/customer/src/main.tsx': shared,
				'apps/customer/src/routes/__root.tsx': shared,
			}),
		).toEqual([])
	})

	it('does not judge the routes nor the i18n wiring each app owns', async () => {
		expect(
			await findingsOf(noDuplicateAcrossApps, {
				'apps/console/src/i18n/en/index.ts': shared,
				'apps/console/src/i18n/index.ts': shared,
				'apps/console/src/routes/_app/-profile.test.tsx': shared,
				'apps/console/src/routes/_app/profile.tsx': shared,
				'apps/customer/src/i18n/en/index.ts': shared,
				'apps/customer/src/i18n/index.ts': shared,
				'apps/customer/src/routes/_app/-profile.test.tsx': shared,
				'apps/customer/src/routes/_app/profile.tsx': shared,
			}),
		).toEqual([])
	})

	it('does not judge the messages of a namespace each app owns', async () => {
		expect(
			await findingsOf(noDuplicateAcrossApps, {
				'apps/backoffice/src/i18n/en/order/errors.ts': shared,
				'apps/backoffice/src/i18n/en/order/index.ts': shared,
				'apps/console/src/i18n/en/order/errors.ts': shared,
				'apps/console/src/i18n/en/order/index.ts': shared,
				'apps/customer/src/i18n/pt-br/order/index.ts': shared,
			}),
		).toEqual([])
	})

	it('still judges the rest of i18n/ — a hook copied beside the wiring', async () => {
		expect(
			await findingsOf(noDuplicateAcrossApps, {
				'apps/console/src/i18n/en/app.ts': shared,
				'apps/console/src/i18n/use-error-text.ts': shared,
				'apps/customer/src/i18n/en/app.ts': shared,
				'apps/customer/src/i18n/use-error-text.ts': shared,
			}),
		).toEqual([
			'STR-8 apps/console/src/i18n/en/app.ts',
			'STR-8 apps/console/src/i18n/use-error-text.ts',
			'STR-8 apps/customer/src/i18n/en/app.ts',
			'STR-8 apps/customer/src/i18n/use-error-text.ts',
		])
	})

	it('does not judge generated files, declarations, short files or copies inside one app', async () => {
		expect(
			await findingsOf(noDuplicateAcrossApps, {
				'apps/console/src/~sdk/client.ts': shared,
				'apps/console/src/a.ts': shared,
				'apps/console/src/b.ts': shared,
				'apps/console/src/routeTree.gen.ts': shared,
				'apps/console/src/styles.css': "@import '@acme/theme';\n",
				'apps/console/src/vite-env.d.ts': shared,
				'apps/customer/src/~sdk/client.ts': shared,
				'apps/customer/src/routeTree.gen.ts': shared,
				'apps/customer/src/styles.css': "@import '@acme/theme';\n",
				'apps/customer/src/vite-env.d.ts': shared,
			}),
		).toEqual([])
	})

	it('reads a barrel statement by statement, a multi-line re-export included', async () => {
		const barrel =
			"export {\n  UserNameSetting,\n  UserSessionList,\n} from './components'\nexport type {\n  UserNameSettingProps,\n} from './types'\nexport * as account from './account'\n"

		expect(isBarrel(barrel)).toBe(true)
		expect(isBarrel("export * from './a'\nexport type * from './c';")).toBe(
			true,
		)
		expect(
			isBarrel(
				"export {\n  a,\n} from './a'\nexport const b = 1\nexport { c } from './c'",
			),
		).toBe(false)
		expect(isBarrel('')).toBe(false)
		expect(
			await findingsOf(noDuplicateAcrossApps, {
				'apps/console/src/features/account/index.ts': barrel,
				'apps/customer/src/features/account/index.ts': barrel,
			}),
		).toEqual([])
	})
})

describe('STR-9 · props in the .types.ts, always', () => {
	it('refuses a one-line alias and an interface beside the implementation', async () => {
		expect(
			await findingsOf(propsInTypesFile, {
				'apps/console/src/i18n/locale-provider.tsx':
					'interface LocaleProviderProps {\n  children: ReactNode\n}',
				'packages/web-ui/src/features/account/components/user-name-setting/user-name-setting.tsx':
					'type UserNameSettingProps = Pick<User, "name">',
			}),
		).toEqual([
			'STR-9 apps/console/src/i18n/locale-provider.tsx',
			'STR-9 packages/web-ui/src/features/account/components/user-name-setting/user-name-setting.tsx',
		])
	})

	it('allows other types beside the implementation and props in tests', async () => {
		expect(
			await findingsOf(propsInTypesFile, {
				'apps/console/src/ui/a/a.test.tsx': 'type FixtureProps = {}',
				'apps/console/src/ui/a/a.tsx': 'type Row = { id: string }',
			}),
		).toEqual([])
	})
})

describe('TST-L5 · test helpers come from the library', () => {
	it('reads the idiomatic shapes of a hand-built clock and fake, in test code only', async () => {
		expect(
			await findingsOf(noLocalTestHelper, {
				'domains/iam/src/a.test.ts':
					'const clockService: ClockService = { now: () => new Date() }',
				'domains/iam/src/b.test.ts':
					'const fakeRepository = <T,>() => ({}) as T',
				'domains/iam/src/support/test/clock.ts':
					'export const clock = { now: () => new Date() } satisfies ClockService',
				'domains/iam/src/user/user.ts': 'export function fakeId<T>() {}',
				'package.json': '{"name":"acme"}',
			}),
		).toEqual([
			'TST-L5 domains/iam/src/a.test.ts',
			'TST-L5 domains/iam/src/b.test.ts',
			'TST-L5 domains/iam/src/support/test/clock.ts',
		])
	})

	it('refuses a local readQuery and each helper on its own', async () => {
		expect(
			await findingsOf(noLocalTestHelper, {
				'domains/iam/src/a.test.ts': 'const readQuery = () => null',
				'domains/iam/src/b.test.ts': 'function fakeUser<T>() {}',
				'package.json': '{"name":"acme"}',
			}),
		).toEqual([
			'TST-L5 domains/iam/src/a.test.ts',
			'TST-L5 domains/iam/src/b.test.ts',
		])
	})

	it('does not judge the Turystack library that ships the helpers', async () => {
		const result = await noLocalTestHelper.run(
			contextOf({
				'package.json': '{"name":"@turystack/nestjs-database"}',
				'src/testing/read-query.ts': 'export function readQuery() {}',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('TST-3 · the shared setup lives where the skills put it now', () => {
	const tests = {
		'apps/api/package.json': '{}',
		'apps/api/src/a.test.ts': 'beforeEach(() => x())',
		'apps/api/src/b.test.ts': 'beforeEach(() => x())',
	}

	it.each([
		'apps/api/src/test/app.ts',
		'apps/api/src/support/iam.test-utils.ts',
	])('no longer takes %s for the shared module', async (module) => {
		const result = await sharedSetup.run(
			contextOf({
				...tests,
				[module]: 'export function boot() {}',
			}),
		)

		expect(result.state).toBe('fail')
	})

	it('takes the root vitest.setup.ts', async () => {
		const result = await sharedSetup.run(
			contextOf({
				...tests,
				'apps/api/vitest.setup.ts': "import 'reflect-metadata'",
			}),
		)

		expect(result.state).toBe('pass')
	})
})

describe('STR-10 · the theme is packages/theme', () => {
	it('refuses a theme.css in packages/web-ui and in an app', async () => {
		expect(
			await findingsOf(themePackage, {
				'apps/console/src/theme.css': ':root {}',
				'packages/theme/theme.css': ':root {}',
				'packages/web-ui/theme.css': ':root {}',
			}),
		).toEqual([
			'STR-10 apps/console/src/theme.css',
			'STR-10 packages/web-ui/theme.css',
		])
	})

	it('passes the theme package alone, and reads no build output', async () => {
		const result = await themePackage.run(
			contextOf({
				'packages/theme/dist/theme.css': ':root {}',
				'packages/theme/theme.css': ':root {}',
				'packages/web-ui/node_modules/x/theme.css': ':root {}',
			}),
		)

		expect(result.state).toBe('pass')
	})
})

describe('TST-8 · every app mounts through @turystack/react-testing', () => {
	const setup =
		"import { configureTestHarness } from '@turystack/react-testing'\nbeforeEach(() => configureTestHarness({ catalog, messages }))\n"

	it('refuses render and renderHook from Testing Library in an app, aliased too', async () => {
		expect(
			await findingsOf(harnessFromReactTesting, {
				'apps/console/package.json': '{}',
				'apps/console/src/routes/_app/-profile.test.tsx':
					"import { render, screen } from '@testing-library/react'\n",
				'apps/console/src/support/test/mount.tsx':
					"import { renderHook as mountHook } from '@testing-library/react'\n",
				'apps/console/vitest.setup.ts': setup,
			}),
		).toEqual([
			'TST-8 apps/console/src/routes/_app/-profile.test.tsx',
			'TST-8 apps/console/src/support/test/mount.tsx',
		])
	})

	it('refuses a namespace import and a subpath of Testing Library', async () => {
		expect(
			await findingsOf(harnessFromReactTesting, {
				'apps/console/package.json': '{}',
				'apps/console/src/features/a/a.test.tsx':
					"import * as rtl from '@testing-library/react'\nrtl.render(<A />)\n",
				'apps/console/src/features/b/b.test.tsx':
					"import { render } from '@testing-library/react/pure'\n",
				'apps/console/src/features/c/c.test.tsx':
					"import { screen } from '@testing-library/react/pure'\nimport { renderHook } from '@testing-library/react-hooks'\n",
				'apps/console/vitest.setup.ts': setup,
			}),
		).toEqual([
			'TST-8 apps/console/src/features/a/a.test.tsx',
			'TST-8 apps/console/src/features/b/b.test.tsx',
		])
	})

	it('names the harness of react-testing in both findings', async () => {
		const result = await harnessFromReactTesting.run(
			contextOf({
				'apps/console/package.json': '{}',
				'apps/console/src/features/a/a.test.tsx':
					"import { render } from '@testing-library/react'\n",
			}),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining(
				'`renderWithProviders` of @turystack/react-testing',
			),
			expect.stringContaining(
				'apps/console has component specs and its root vitest.setup.ts does not configure @turystack/react-testing',
			),
		])
	})

	it('refuses an app with component specs whose root setup does not configure the harness', async () => {
		expect(
			await findingsOf(harnessFromReactTesting, {
				'apps/console/package.json': '{}',
				'apps/console/src/features/a/a.test.tsx':
					"import { screen } from '@testing-library/react'\n",
				'apps/console/vitest.setup.ts': "import '@testing-library/jest-dom'\n",
				'apps/customer/package.json': '{}',
				'apps/customer/src/features/a/a.test.tsx':
					"import { screen } from '@testing-library/react'\n",
			}),
		).toEqual([
			'TST-8 apps/console/vitest.setup.ts',
			'TST-8 apps/customer/vitest.setup.ts',
		])
	})

	it('does not take a harness import quoted in a comment, nor one of another package', async () => {
		expect(
			await findingsOf(harnessFromReactTesting, {
				'apps/console/package.json': '{}',
				'apps/console/src/features/a/a.test.tsx':
					"import { screen } from '@testing-library/react'\n",
				'apps/console/vitest.setup.ts':
					"// import { configureTestHarness } from '@turystack/react-testing'\n",
				'apps/customer/package.json': '{}',
				'apps/customer/src/features/a/a.test.tsx':
					"import { screen } from '@testing-library/react'\n",
				'apps/customer/vitest.setup.ts':
					"import { configureTestHarness } from '@acme/ui/testing'\n",
			}),
		).toEqual([
			'TST-8 apps/console/vitest.setup.ts',
			'TST-8 apps/customer/vitest.setup.ts',
		])
	})

	it('reads packages/web-ui like an app: its specs and its root setup', async () => {
		expect(
			await findingsOf(harnessFromReactTesting, {
				'packages/web-ui/package.json': '{}',
				'packages/web-ui/src/features/account/components/user-name-setting/user-name-setting.test.tsx':
					"import { render, screen } from '@testing-library/react'\n",
				'packages/web-ui/src/support/test/messages.ts': 'export {}',
				'packages/web-ui/vitest.setup.ts':
					"import '@testing-library/jest-dom'\n",
			}),
		).toEqual([
			'TST-8 packages/web-ui/src/features/account/components/user-name-setting/user-name-setting.test.tsx',
			'TST-8 packages/web-ui/vitest.setup.ts',
		])
	})

	it('passes an app and web-ui that mount through the harness, and reads no other package nor backend app', async () => {
		const result = await harnessFromReactTesting.run(
			contextOf({
				'apps/api/package.json': '{}',
				'apps/api/src/a.test.ts':
					"import { render } from '@testing-library/react'\n",
				'apps/console/package.json': '{}',
				'apps/console/src/features/a/a.test.tsx':
					"import { act, screen, within } from '@testing-library/react'\nimport { renderWithProviders } from '@turystack/react-testing'\n",
				'apps/console/vitest.setup.ts': setup,
				'packages/oauth-clients/package.json': '{}',
				'packages/oauth-clients/src/react/session.test.tsx':
					"import { renderHook } from '@testing-library/react'\n",
				'packages/web-ui/package.json': '{}',
				'packages/web-ui/src/features/account/components/a/a.test.tsx':
					"import { screen } from '@testing-library/react'\n// render from '@testing-library/react' is the harness's job\n",
				'packages/web-ui/vitest.setup.ts': setup,
			}),
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})
})

describe('STR-10 · packages/web-ui fetches nothing', () => {
	const component =
		'packages/web-ui/src/features/account/components/user-name-setting/user-name-setting.tsx'

	it.each([
		[
			"import axios from 'axios'",
			'axios',
		],
		[
			"import '@tanstack/react-query'",
			'@tanstack/react-query',
		],
		[
			"import type { QueryKey } from '@tanstack/query-core'",
			'@tanstack/query-core',
		],
		[
			"export { Link } from '@tanstack/react-router'",
			'@tanstack/react-router',
		],
		[
			"export * from '@tanstack/router-core'",
			'@tanstack/router-core',
		],
		[
			"const router = await import('react-router')",
			'react-router',
		],
		[
			"const dom = require('react-router-dom')",
			'react-router-dom',
		],
		[
			"import { ReactQueryDevtools } from '@tanstack/react-query/devtools'",
			'@tanstack/react-query/devtools',
		],
		[
			"import { useGetConsoleProfile } from '@/~sdk/hooks'",
			'@/~sdk/hooks',
		],
		[
			"import type { Profile } from '../../../~sdk/types'",
			'../../../~sdk/types',
		],
	])('refuses %s', async (source, module) => {
		const result = await webUiNoRequest.run(
			contextOf({
				[component]: source,
			}),
		)

		expect(
			result.violations.map((violation) => [
				violation.rule,
				violation.file,
				violation.line,
			]),
		).toEqual([
			[
				'STR-10',
				component,
				1,
			],
		])
		expect(result.violations[0]?.message).toContain(`\`${module}\``)
		expect(result.violations[0]?.message).toContain(
			'fetches nothing: props in, events out',
		)
		expect(result.violations[0]?.message).toContain(
			'only @<scope>/web-ui/client talks to the API',
		)
		expect(result.state).toBe('fail')
	})

	it.each([
		[
			"import ky from 'ky'",
			'ky',
		],
		[
			"import useSWR from 'swr'",
			'swr',
		],
		[
			"import useSWRMutation from 'swr/mutation'",
			'swr/mutation',
		],
		[
			"import { useQuery } from '@apollo/client'",
			'@apollo/client',
		],
		[
			"import { createQueryClient } from '@/client/query-client.js'",
			'@/client/query-client.js',
		],
		[
			"import { configureSdkClient } from '../../../../client'",
			'../../../../client',
		],
		[
			"import { createQueryClient } from '@acme/web-ui/client'",
			'@acme/web-ui/client',
		],
	])(
		'refuses %s, a door the first pass let through',
		async (source, module) => {
			const result = await webUiNoRequest.run(
				contextOf({
					[component]: source,
				}),
			)

			expect(result.state).toBe('fail')
			expect(result.violations[0]?.message).toContain(`\`${module}\``)
		},
	)

	it("refuses the browser's other doors, bare or through the global object", async () => {
		const result = await webUiNoRequest.run(
			contextOf({
				[component]: [
					'export const a = () => new XMLHttpRequest()',
					"export const b = () => navigator.sendBeacon('/api/v1/x', body)",
					"export const c = () => new WebSocket('wss://x')",
					'export const d = () => new window.EventSource(url)',
				].join('\n'),
			}),
		)

		expect(
			result.violations.map((violation) => [
				violation.line,
				violation.message.startsWith("names the browser's"),
			]),
		).toEqual([
			[
				1,
				true,
			],
			[
				2,
				true,
			],
			[
				3,
				true,
			],
			[
				4,
				true,
			],
		])
	})

	it('knows which specifiers land in src/client', () => {
		expect(reachesWebUiClient(component, '@/client')).toBe(true)
		expect(reachesWebUiClient(component, '@/client/index.js')).toBe(true)
		expect(reachesWebUiClient(component, '@acme/web-ui/client')).toBe(true)
		expect(reachesWebUiClient(component, '../../../../client/sdk-client')).toBe(
			true,
		)
		expect(
			reachesWebUiClient('packages/web-ui/vitest.setup.ts', './src/client'),
		).toBe(true)
		expect(reachesWebUiClient(component, '@/client-labels')).toBe(false)
		expect(reachesWebUiClient(component, './client')).toBe(false)
		expect(reachesWebUiClient(component, '@acme/web-ui')).toBe(false)
		expect(reachesWebUiClient(component, '@/support/client-name')).toBe(false)
	})

	it('refuses a call to the global fetch, bare or through the global object', async () => {
		const result = await webUiNoRequest.run(
			contextOf({
				[component]:
					"export const a = () => fetch('/api/v1/x')\nexport const b = () => window.fetch(url)\nexport const c = () => globalThis.fetch(url)",
			}),
		)

		expect(
			result.violations.map((violation) => [
				violation.line,
				violation.message.startsWith('calls the global `fetch`'),
			]),
		).toEqual([
			[
				1,
				true,
			],
			[
				2,
				true,
			],
			[
				3,
				true,
			],
		])
	})

	it('leaves a method named fetch, refetch, a comment and a string alone', async () => {
		const result = await webUiNoRequest.run(
			contextOf({
				[component]: [
					"// import axios from 'axios' — the app does this",
					"/* const x = await import('@tanstack/react-router') */",
					'const hint = "fetch(\'/api/v1\') belongs to the app"',
					'const copy = \'import { useQuery } from "@tanstack/react-query"\'',
					'export const reload = (query) => query.fetch().then(() => refetch())',
					"import { Card } from '@turystack/react-ui'",
					"import { useForm } from 'react-hook-form'",
					"import { DataQuery } from '@turystack/react-hooks'",
					"import { kyName } from '@/support/ky-name'",
					'const socket = client.WebSocket',
					"// new XMLHttpRequest() is the app's",
				].join('\n'),
			}),
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('exempts src/client alone, and reads tests, the setup and the configuration', async () => {
		expect(
			await findingsOf(webUiNoRequest, {
				'apps/console/src/main.tsx': "import axios from 'axios'",
				'packages/oauth-clients/src/react/session.tsx':
					"import { useQuery } from '@tanstack/react-query'",
				'packages/web-ui/node_modules/axios/index.js':
					"module.exports = require('axios/lib')",
				'packages/web-ui/src/client/index.ts':
					"export * from './sdk-client'\nexport * from './query-client'",
				'packages/web-ui/src/client/query-client/index.ts':
					"export * from '@/client/query-client/query-client.js'",
				'packages/web-ui/src/client/query-client/query-client.ts':
					"import { QueryClient } from '@tanstack/react-query'",
				'packages/web-ui/src/client/sdk-client/sdk-client.ts':
					"import axios from 'axios'",
				'packages/web-ui/src/features/account/components/a/a.test.tsx':
					"import { QueryClient } from '@tanstack/react-query'",
				'packages/web-ui/src/support/test/router.ts':
					"import { createMemoryHistory } from '@tanstack/react-router'",
				'packages/web-ui/vite.config.ts': "import axios from 'axios'",
				'packages/web-ui/vitest.setup.ts':
					"import { configureTestHarness } from '@turystack/react-testing'",
			}),
		).toEqual([
			'STR-10 packages/web-ui/src/features/account/components/a/a.test.tsx',
			'STR-10 packages/web-ui/src/support/test/router.ts',
			'STR-10 packages/web-ui/vite.config.ts',
		])
	})

	it('names what a module is, and only a request door', () => {
		expect(requestDoor('axios')).toBe('the HTTP client')
		expect(requestDoor('@tanstack/query-core')).toBe('the query cache')
		expect(requestDoor('react-router-dom')).toBe('a router')
		expect(requestDoor('~sdk')).toBe('the SDK')
		expect(requestDoor('axios-retry')).toBeUndefined()
		expect(requestDoor('@tanstack/react-query-devtools')).toBeUndefined()
		expect(requestDoor('@tanstack/react-table')).toBeUndefined()
		expect(requestDoor('react-router-native-extra')).toBeUndefined()
	})
})
