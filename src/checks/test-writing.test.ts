import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	e2eNoDirectCall,
	e2eNoSleep,
	noStructureTest,
	testNameBehaviour,
} from '@/checks/test-writing.js'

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

function findingsOf(result: {
	violations: {
		file: string
		line?: number
		rule: string
	}[]
}): string[] {
	return result.violations.map(
		(violation) => `${violation.rule} ${violation.file}:${violation.line}`,
	)
}

describe('TST-16 · a test waits for the effect, never for a time', () => {
	it('refuses a sleep called as a member, a promise timer and a sleep in a helper the tests call', async () => {
		const result = await e2eNoSleep.run(
			contextOf({
				'apps/api/src/e2e/e2e.harness.ts':
					'export async function settle() {\n  await new Promise((resolve) => setTimeout(resolve, 500))\n}',
				'apps/console/e2e/e2e.sign-in.ts':
					'export async function signIn(page) {\n  await page.waitForTimeout(2000)\n}',
				'apps/console/e2e/users.e2e.test.ts':
					"import { setTimeout as wait } from 'node:timers/promises'\ntest('lists the people', async () => {\n  await wait(500)\n})",
				'apps/console/src/features/users/user-list/user-list.test.tsx':
					"it('shows the new row', async () => {\n  await timers.setTimeout(500)\n  await window.setTimeout(() => {}, 10)\n})",
				'packages/oauth-clients/src/e2e/sign-in.ts':
					'export const pause = () => sleep(100)',
				'packages/web-ui/src/support/test/fixtures.ts':
					'export const later = () => delay(30)',
			}),
		)

		expect(findingsOf(result)).toEqual([
			'TST-16 apps/api/src/e2e/e2e.harness.ts:2',
			'TST-16 apps/console/e2e/e2e.sign-in.ts:2',
			'TST-16 apps/console/e2e/users.e2e.test.ts:1',
			'TST-16 apps/console/src/features/users/user-list/user-list.test.tsx:2',
			'TST-16 apps/console/src/features/users/user-list/user-list.test.tsx:3',
			'TST-16 packages/oauth-clients/src/e2e/sign-in.ts:1',
			'TST-16 packages/web-ui/src/support/test/fixtures.ts:1',
		])
		expect(result.violations[1]?.message).toContain(
			'page.waitForTimeout in test code',
		)
	})

	it('refuses a faked clock in an E2E suite and its helpers, and leaves it to a unit test', async () => {
		const result = await e2eNoSleep.run(
			contextOf({
				'apps/api/src/controllers/console/iam/invitation/invitation.controller.e2e.test.ts':
					"it('expires the invitation', async () => {\n  vi.useFakeTimers()\n  vi.advanceTimersByTime(60_000)\n})",
				'apps/api/src/e2e/e2e.harness.ts': 'vi . runAllTimers()',
				'packages/oauth-clients/src/react/provider/auth-provider.test.tsx':
					"it('renews a session about to end', async () => {\n  vi.useFakeTimers()\n  await vi.advanceTimersByTimeAsync(1000)\n})",
			}),
		)

		expect(findingsOf(result)).toEqual([
			'TST-16 apps/api/src/controllers/console/iam/invitation/invitation.controller.e2e.test.ts:2',
			'TST-16 apps/api/src/controllers/console/iam/invitation/invitation.controller.e2e.test.ts:3',
			'TST-16 apps/api/src/e2e/e2e.harness.ts:1',
		])
		expect(result.violations[1]?.message).toContain(
			'vi.advanceTimersByTime in an E2E suite',
		)
	})

	it('leaves alone a wait on the effect, a word in a comment or a string, the code under test and a dependency', async () => {
		const result = await e2eNoSleep.run(
			contextOf({
				'apps/api/src/controllers/console/iam/invitation/invitation.controller.e2e.test.ts':
					"it('sends the invitation', async () => {\n  // never setTimeout(resolve, 2000) here\n  const label = 'sleep(1)'\n  await eventually(() => run.lastMessage(email, 'invitation'), (sent) => sent !== undefined)\n})",
				'apps/console/e2e/users.e2e.test.ts':
					"test('lists the people', async ({ page }) => {\n  test.setTimeout(120_000)\n  await expect(page.getByRole('row')).toBeVisible()\n})",
				'apps/console/src/features/users/user-list/user-list.test.tsx':
					"it('shows the new row', async () => {\n  expect(await screen.findByRole('row')).toBeDefined()\n  vi.spyOn(window, 'setTimeout')\n})",
				'packages/oauth-clients/src/react/provider/auth-provider.tsx':
					'const timer = window.setTimeout(renew, delay)',
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toBe('3 test or test helper file(s) inspected')
	})
})

describe('TST-15 · a test is named for a behaviour of the product', () => {
	it('reads the title behind a modifier whose arguments nest, and a plain one', async () => {
		const result = await testNameBehaviour.run(
			contextOf({
				'apps/api/src/controllers/console/iam/role/role.controller.e2e.test.ts':
					"smoke.runIf(outsideProduction())('should create a role', async () => {})\nit.runIf(outsideProduction())('should rename a role', async () => {})\nit.each([['a', fn(1)]])('calls %s', () => {})\nit('should delete a role', async () => {})",
				'apps/console/e2e/roles.e2e.test.ts':
					"test('should list the roles', { tag: '@smoke' }, async () => {})",
			}),
		)

		expect(findingsOf(result)).toEqual([
			'TST-15 apps/api/src/controllers/console/iam/role/role.controller.e2e.test.ts:1',
			'TST-15 apps/api/src/controllers/console/iam/role/role.controller.e2e.test.ts:2',
			'TST-15 apps/api/src/controllers/console/iam/role/role.controller.e2e.test.ts:3',
			'TST-15 apps/api/src/controllers/console/iam/role/role.controller.e2e.test.ts:4',
			'TST-15 apps/console/e2e/roles.e2e.test.ts:1',
		])
		expect(result.violations[0]?.message).toContain('"should create a role"')
	})

	it('leaves alone a behaviour behind the same modifiers, a regex test, a title built at run time and a word in a string', async () => {
		const result = await testNameBehaviour.run(
			contextOf({
				'apps/api/src/controllers/console/iam/role/role.controller.e2e.test.ts':
					"smoke.runIf(outsideProduction())('a member creates a role', async () => {})\nit.each(locales)('%s holds every key', () => {})\nconst matches = /should/.test('should x')\nit(title, () => {})\nconst text = \"it('should x')\"",
			}),
		)

		expect(result.state).toBe('pass')
	})
})

describe('TST-14 · a check of structure is a gate, never a test', () => {
	it('refuses one in a package, a spec, a component test and a workers app with no app module', async () => {
		const result = await noStructureTest.run(
			contextOf({
				'apps/workers/src/support/workers.providers.test.ts':
					"it('registers the handlers', () => {})",
				'domains/iam/src/support/iam.module.test.ts':
					"it('wires the module', () => {})",
				'domains/iam/src/support/iam.permissions.spec.ts':
					"it('lists the permissions', () => {})",
				'packages/oauth-clients/src/config.test.ts': "it('parses', () => {})",
				'packages/web-ui/src/features/users/user-form/user-form.schema.test.tsx':
					"it('accepts a user', () => {})",
				'packages/web-ui/src/features/users/user.types.test.ts':
					"it('is a user', () => {})",
				'packages/web-ui/src/i18n/messages.spec.ts':
					"it('matches the base', () => {})",
			}),
		)

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'apps/workers/src/support/workers.providers.test.ts',
			'domains/iam/src/support/iam.module.test.ts',
			'domains/iam/src/support/iam.permissions.spec.ts',
			'packages/oauth-clients/src/config.test.ts',
			'packages/web-ui/src/features/users/user-form/user-form.schema.test.tsx',
			'packages/web-ui/src/features/users/user.types.test.ts',
			'packages/web-ui/src/i18n/messages.spec.ts',
		])
	})

	it('leaves alone the tests of code that decides, anywhere in the project', async () => {
		const result = await noStructureTest.run(
			contextOf({
				'apps/console/src/features/users/user-list/user-list.test.tsx':
					"it('shows the people of the organization', () => {})",
				'apps/workers/src/handlers/mark-overdue/mark-overdue.handler.e2e.test.ts':
					"it('marks the invoice overdue', () => {})",
				'packages/oauth-clients/src/oauth-clients.test.ts':
					"it('leaves out every client with no origin configured', () => {})",
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toBe('3 test file(s) inspected')
	})
})

const SDK = {
	'apps/api/e2e/~sdk/member/index.ts':
		"export const get = () => client.get('/api/v1/member/gears').expect(200)",
}
const HARNESS = {
	'apps/api/e2e/support/harness.ts': `import { apiClient } from '@turystack/nestjs-testing/e2e'\n\nexport function requestAs(session: Session | undefined, audience: string, method: 'GET' | 'POST', path: string) {\n  return apiClient().request(method, \`/api/v1/\${audience}/\${path}\`)\n}`,
}
const SUITE = 'apps/api/e2e/member/gear.e2e.test.ts'

/** The suite with its SDK, one test file and the ceiling the project declares. */
function suiteOf(
	test: string,
	{
		ceiling,
		committed,
		files,
	}: {
		ceiling?: unknown
		committed?: number
		files?: Record<string, string>
	} = {},
): CheckContext {
	const manifestOf = (value: unknown) =>
		JSON.stringify({
			turystack: {
				e2eDirectCallCeiling: value,
			},
		})

	return {
		...contextOf({
			...SDK,
			...files,
			'package.json': manifestOf(ceiling),
			[SUITE]: test,
		}),
		atHead: async () => manifestOf(committed),
	}
}

/** The lines of the suite's file the gate reports. */
async function linesOf(
	test: string,
	files?: Record<string, string>,
): Promise<(number | undefined)[]> {
	const result = await e2eNoDirectCall.run(
		suiteOf(test, {
			files,
		}),
	)

	return result.violations
		.filter(({ file }) => file === SUITE)
		.map(({ line }) => line)
}

const CLIENT = "import { apiClient } from '@turystack/nestjs-testing/e2e'\n"

describe('TST-20 · an E2E calls the API through the SDK of its audience', () => {
	it.each([
		[
			'the client called where it is made',
			"await apiClient()\n  .get('/api/v1/member/gears')\n  .expect(200)",
		],
		[
			'the client called with a method of its own',
			"await apiClient().request('POST', '/api/v1/member/gears')",
		],
		[
			'the fetch of the client',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the fixture's own template
			'await apiClient().fetch(`${url}/api/v1/member/gears`)',
		],
		[
			'the global fetch on an address of the API',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the fixture's own template
			'await fetch(`${target.apiUrl}/api/v1/member/gears`)',
		],
		[
			'a client taken out of what a helper returned',
			"await context.member.get('gears').expect(200)",
		],
	])('refuses %s', async (_form, call) => {
		expect(await linesOf(`${CLIENT}${call}`)).toEqual([
			2,
		])
	})

	it('refuses every method of a client kept in a variable, the computed one and one given a constant', async () => {
		expect(
			await linesOf(
				`${CLIENT}const PATH = '/api/v1/member/session:sign-out'\nconst api = apiClient()\nawait api.get('/api/v1/member/gears')\nawait api.post(PATH)\nawait api.patch('/api/v1/member/gears/1')\nawait api.put('/api/v1/member/gears/1')\nawait api.delete('/api/v1/member/gears/1')\nawait api[method]('/api/v1/member/gears')`,
			),
		).toEqual([
			4,
			5,
			6,
			7,
			8,
			9,
		])
	})

	it('refuses requestAs in the test, and the request of the helper itself', async () => {
		const result = await e2eNoDirectCall.run(
			suiteOf(
				"import { requestAs } from '../support/harness.js'\nawait requestAs(\n  session,\n  'member',\n  'POST',\n  'partner-members/link-proposals:confirm',\n)",
				{
					files: HARNESS,
				},
			),
		)

		expect(findingsOf(result)).toEqual([
			'TST-20 apps/api/e2e/support/harness.ts:4',
			`TST-20 ${SUITE}:2`,
		])
		expect(result.violations[1]?.message).toContain(
			"requestAs(… 'partner-members/link-proposals:confirm' …) calls the API directly",
		)
		expect(result.violations[1]?.message).toContain(
			'createMember(e2eSdk(session))',
		)
	})

	it("refuses the client a helper of the file returns, over apiClient or over another file's helper", async () => {
		expect(
			await linesOf(
				`${CLIENT}const api = apiClient()\nfunction as(session: Session): { get: (path: string) => ApiRequest } {\n  const bearer = \`Bearer \${session.access_token}\`\n\n  return {\n    get: (path: string) =>\n      api.get(\`/api/v1/member/\${path}\`).set('Authorization', bearer),\n  }\n}\nconst gears = as(staff).get('gears')\nawait (await as(staff)).get(path)`,
			),
		).toEqual([
			8,
			11,
			12,
		])
		expect(
			await linesOf(
				"import { requestAs } from '../support/harness.js'\nconst as = (session: Session) => ({\n  get: (path: string) => requestAs(session, 'member', 'GET', path),\n})\nconst member = as(person)\nconst read = member.get(path)",
				HARNESS,
			),
		).toEqual([
			3,
			6,
		])
	})

	it('counts a helper that writes its own path once, where the path is', async () => {
		expect(
			await linesOf(
				`${CLIENT}function gearOf(gear_id: string) {\n  return apiClient().get(\`/api/v1/member/gears/\${gear_id}\`)\n}\nawait gearOf('gear_1')\nawait gearOf('gear_2')`,
			),
		).toEqual([
			3,
		])
	})

	it('lets the test audience, the webhooks, the bytes and what is not the API through', async () => {
		const result = await e2eNoDirectCall.run(
			suiteOf(
				`${CLIENT}import { requestAs } from '../support/harness.js'
const api = apiClient()
await api.post('/api/v1/test/runs').expect(201)
await requestAs(undefined, 'test', 'GET', 'runs')
await api.post('/api/v1/webhooks/stripe').set('signature', signature)
await api.post('/api/v1/member/gears/1/photo').set('content-type', 'image/png').sendRaw(bytes)
const upload = api.put('/api/v1/member/gears/1/photo')
await upload.sendRaw(bytes).expect(200)
await fetch(signed.body.download_url)
new URL(link).searchParams.get('token')
// await api.get('/api/v1/member/gears')`,
				{
					ceiling: 1,
					files: HARNESS,
				},
			),
		)

		// The one left is the helper's own request.
		expect(result.state).toBe('pass')
	})

	it('refuses a route of an audience that only looks like an exempt one', async () => {
		expect(
			await linesOf(
				`${CLIENT}await apiClient().get('/api/v1/testimonials')\nawait apiClient().get('/api/v1/console/webhooks')`,
			),
		).toEqual([
			2,
			3,
		])
	})

	it('lets the generated SDK through, called and defined', async () => {
		const result = await e2eNoDirectCall.run(
			suiteOf(
				"import { e2eSdk } from '@turystack/nestjs-testing/e2e'\nimport { createMember } from '../~sdk/member/index.js'\nconst member = createMember(e2eSdk(session))\nawait member.partnerMember.confirmLinks({ body: { ids } })\nconst read = await member.gear.get({ path: { gear_id } })\nawait member.gear.delete({ path: { gear_id } })",
			),
		)

		expect(result).toMatchObject({
			state: 'pass',
			violations: [],
		})
	})
})

describe('TST-20 · the ceiling of direct calls only goes down', () => {
	const TWO = `${CLIENT}const api = apiClient()\nawait api.get('/api/v1/member/gears')\nawait api.get('/api/v1/member/profile')`

	it('fails over the ceiling, with each call and the changed files first', async () => {
		const context = suiteOf(TWO, {
			ceiling: 2,
			files: {
				'apps/api/e2e/auth/session.e2e.test.ts': `${CLIENT}await apiClient().get('/api/v1/auth/session')`,
			},
		})
		const result = await e2eNoDirectCall.run({
			...context,
			changed: [
				SUITE,
			],
		})

		expect(result.state).toBe('fail')
		expect(result.violations[0]).toMatchObject({
			file: 'package.json',
			message: expect.stringContaining('1 to move to the SDK'),
		})
		expect(findingsOf(result).slice(1)).toEqual([
			`TST-20 ${SUITE}:3`,
			`TST-20 ${SUITE}:4`,
			'TST-20 apps/api/e2e/auth/session.e2e.test.ts:2',
		])
	})

	it('passes at the ceiling and says how many are left', async () => {
		expect(
			await e2eNoDirectCall.run(
				suiteOf(TWO, {
					ceiling: 2,
					committed: 2,
				}),
			),
		).toEqual({
			id: 'e2e-no-direct-call',
			state: 'pass',
			summary: '2 direct call(s) left, at the ceiling: 2 by apiClient()',
			violations: [],
		})
	})

	it('warns under the ceiling, naming the number to write', async () => {
		const result = await e2eNoDirectCall.run(
			suiteOf(TWO, {
				ceiling: 5,
				committed: 5,
			}),
		)

		expect(result.state).toBe('warn')
		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'package.json',
				message: expect.stringContaining(
					'lower turystack.e2eDirectCallCeiling to 2',
				),
			}),
		])
	})

	it('asks for the ceiling to be removed when no call is left', async () => {
		const result = await e2eNoDirectCall.run(
			suiteOf('', {
				ceiling: 5,
			}),
		)

		expect(result.state).toBe('warn')
		expect(result.violations[0]?.message).toContain(
			'remove turystack.e2eDirectCallCeiling',
		)
	})

	it("fails a ceiling raised over the last commit's, and one that is no number", async () => {
		const raised = await e2eNoDirectCall.run(
			suiteOf(TWO, {
				ceiling: 2,
				committed: 1,
			}),
		)
		const unreadable = await e2eNoDirectCall.run(
			suiteOf('', {
				ceiling: '2',
			}),
		)

		expect(raised.state).toBe('fail')
		expect(raised.violations[0]?.message).toContain('went from 1 to 2')
		expect(unreadable.state).toBe('fail')
		expect(unreadable.violations[0]?.message).toContain('"2" is no ceiling')
	})

	it('does not apply to a suite with no SDK of its own', async () => {
		const result = await e2eNoDirectCall.run(
			contextOf({
				'apps/console/e2e/members.e2e.test.ts':
					"import type { Member } from '@/~sdk/types'\nawait page.request.get('/api/v1/console/members')",
				'apps/console/src/~sdk/index.ts': 'export {}',
				[SUITE]: TWO,
			}),
		)

		expect(result.state).toBe('skipped')
		expect(result.summary).toContain('not applicable')
	})

	it('applies when git ignores the SDK and a test imports it', async () => {
		const result = await e2eNoDirectCall.run(
			contextOf({
				[SUITE]: `import { createMember } from '../~sdk/member/index.js'\n${TWO}`,
			}),
		)

		expect(result.violations).toHaveLength(2)
	})
})

describe('TST-20 · where the client comes from', () => {
	it('refuses the client a parameter is typed with, or typed as what a helper returns', async () => {
		expect(
			await linesOf(
				"async function readGears(api: ApiClient) {\n  return api.get('gears')\n}",
			),
		).toEqual([
			2,
		])
		expect(
			await linesOf(
				`${CLIENT}const as = (session: Session) => apiClient()\nasync function readGears(member: ReturnType<typeof as>) {\n  return member.get('gears')\n}`,
			),
		).toEqual([
			4,
		])
	})

	it('refuses testFetch of the testing lib, never one of another module', async () => {
		const call = "await testFetch('/api/v1/member/gears')"

		expect(
			await linesOf(
				`import { testFetch } from '@turystack/nestjs-testing/e2e'\n${call}`,
			),
		).toEqual([
			2,
		])
		expect(
			await linesOf(`import { testFetch } from '@acme/other'\n${call}`),
		).toEqual([])
	})

	it('refuses the client made with a type argument', async () => {
		expect(
			await linesOf(
				`${CLIENT}await apiClient<Gear>().get('/api/v1/member/gears')`,
			),
		).toEqual([
			2,
		])
	})

	it('reads no call in a file that is cut short', async () => {
		expect(await linesOf(`${CLIENT}await apiClient().get('gears'`)).toEqual([])
		expect(await linesOf(`${CLIENT}function as(session: Session`)).toEqual([])
	})
})
