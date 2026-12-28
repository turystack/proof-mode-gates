import { describe, expect, it } from 'vitest'

import { routeAccess } from '@/checks/route-access.js'

const FOLDER = 'apps/api/src/controllers/console/iam/thing'
const CONTRACT = `${FOLDER}/thing.controller.contract.ts`
const ASSEMBLY = 'apps/api/src/contract/contract.ts'

type Options = {
	/** The options of `defineContract`, as written. */
	assembly?: string
	audience?: string
	/** The decorators of the class. */
	owner?: string
	/** What is written on the `defineRoute`. */
	declared?: string
	/** The decorators of the handler. */
	guards?: string
	register?: string
	rest?: Record<string, string>
}

async function violationsOf({
	assembly = 'access: AUDIENCE_ACCESS, routes: [...routes]',
	audience = 'console',
	declared = '',
	guards = '@ACL(PERMISSION.console.thing.read)',
	owner = '',
	register = 'AccessModule.register({ audiences: AUDIENCE_ACCESS })',
	rest = {},
}: Options = {}) {
	const files: Record<string, string> = {
		[`${FOLDER}/thing.controller.ts`]: `${owner}\n@Controller({ path: 'things', prefix: '${audience}', tag: 'Thing' })\nexport class ThingController {\n  ${guards}\n  @Route({ method: 'GET', path: ':thing_id' })\n  async get() {}\n}`,
		[ASSEMBLY]: `export const contract = defineContract({ ${assembly} })`,
		[CONTRACT]: `export const routes = [\n  defineRoute({ ${declared} audience: '${audience}', method: 'GET', path: 'things/{thing_id}' }),\n]`,
		'apps/api/src/app.module.ts': `const imports = [${register}]`,
		'domains/iam/src/permission.constants.ts':
			"export const AUDIENCE_ACCESS = {\n  auth: { public: true },\n  console: { permissions: 'console' },\n} as const",
		...rest,
	}

	return routeAccess.run({
		files: Object.keys(files),
		read: async (file: string) => files[file] ?? '',
		root: '/repo',
	} as never)
}

const messages = async (options: Options) =>
	(await violationsOf(options)).violations.map(({ message }) => message)

describe('route-access (CTL-20)', () => {
	it.each<
		[
			string,
			Options,
		]
	>([
		[
			'a permission on a signed-in audience',
			{},
		],
		[
			'a permission on the class',
			{
				guards: '',
				owner: '@ACL(PERMISSION.console.thing.read)',
			},
		],
		[
			'a public route that says so',
			{
				declared: "access: 'public',",
				guards: '@Public()',
			},
		],
		[
			'a session that says so',
			{
				declared: "access: 'session',",
				guards: '@Public()\n  @Auth()',
			},
		],
		[
			'a public route of a public audience',
			{
				audience: 'auth',
				guards: '@Public()',
			},
		],
		[
			'a permission on the class under an @Auth() of the method',
			{
				guards: '@Auth()',
				owner: '@ACL(PERMISSION.console.thing.read)',
			},
		],
		[
			'the same path guarded differently in another version',
			{
				rest: {
					[`${FOLDER}/other.controller.ts`]:
						"@Controller({ path: 'others', prefix: 'console', tag: 'Other' })\nexport class OtherController {\n  @ACL(KEY)\n  @Route({ method: 'GET' })\n  async one() {}\n\n  @Public()\n  @Route({ method: 'GET', version: 2 })\n  async two() {}\n}",
					[`${FOLDER}/other.controller.contract.ts`]:
						"export const others = [\n  defineRoute({ audience: 'console', method: 'GET', path: 'others' }),\n  defineRoute({ access: 'public', audience: 'console', method: 'GET', path: 'others', version: 2 }),\n]",
				},
			},
		],
		[
			'the audiences under another name of the file',
			{
				register:
					'0]\nconst audiences = AUDIENCE_ACCESS\nconst more = [AccessModule.register({ audiences })',
			},
		],
		[
			'an access it cannot read',
			{
				declared: 'access: ACCESS,',
				guards: '@Public()',
			},
		],
		[
			'audiences written in place, the way it cannot compare',
			{
				register: 'AccessModule.register((config) => createOptions(config))',
			},
		],
	])('passes %s', async (_case, options) => {
		expect(await violationsOf(options)).toMatchObject({
			state: 'pass',
			violations: [],
		})
	})

	it('reports a contract nobody told who may call its audiences', async () => {
		const { violations } = await violationsOf({
			assembly: 'routes: [...routes]',
		})

		expect(violations).toMatchObject([
			{
				file: ASSEMBLY,
				line: 1,
				rule: 'CTL-20',
			},
		])
		expect(violations[0]?.message).toContain('without its 401')
		expect(violations[0]?.message).toContain('access: AUDIENCE_ACCESS')
	})

	it('reads the audiences of a constant with a type written out', async () => {
		expect(
			await messages({
				guards: '@Public()',
				rest: {
					'domains/iam/src/permission.constants.ts':
						'export const AUDIENCE_ACCESS: Record<string, { public?: true }> = { auth: { public: true }, console: {} }',
				},
			}),
		).toHaveLength(1)
	})

	it('reports a contract told of other audiences than the guards', async () => {
		expect(
			await messages({
				assembly: 'access: MY_AUDIENCES, routes: [...routes]',
				rest: {
					'domains/iam/src/other.ts':
						"export const MY_AUDIENCES = { console: { permissions: 'console' } }",
				},
			}),
		).toEqual([
			expect.stringContaining('(AUDIENCE_ACCESS)'),
		])
	})

	it.each<
		[
			string,
			Options,
			string,
		]
	>([
		[
			'a session with no 401',
			{
				declared: "access: 'public',",
				guards: '@Public()\n  @Auth()',
			},
			'a session and no 401',
		],
		[
			'a permission with no 403',
			{
				declared: "access: 'session',",
			},
			'a permission and no 403',
		],
		[
			'a permission with neither',
			{
				declared: "access: 'public',",
			},
			'neither its 401 nor its 403',
		],
		[
			'a session promising a 403',
			{
				guards: '@Public()\n  @Auth()',
			},
			"write `access: 'session'`",
		],
		[
			'a public route promising both',
			{
				guards: '@Public()',
			},
			"write `access: 'public'`",
		],
		[
			'a guarded route on a public audience',
			{
				audience: 'auth',
			},
			"'auth' is a public audience",
		],
	])('reports %s, at its defineRoute', async (_case, options, text) => {
		const { violations } = await violationsOf(options)

		expect(violations).toHaveLength(1)
		expect(violations[0]).toMatchObject({
			file: CONTRACT,
			line: 2,
		})
		expect(violations[0]?.message).toContain(text)
	})

	it('has nothing to read in an API nobody signs in to', async () => {
		expect(
			await violationsOf({
				assembly: 'routes: [...routes]',
				guards: '',
				register: '',
			}),
		).toMatchObject({
			state: 'skipped',
		})
	})

	it('asks for the audiences by their usual name when no module registers them', async () => {
		expect(
			await messages({
				assembly: 'routes: [...routes]',
				register: '',
			}),
		).toEqual([
			expect.stringContaining('pass `access: AUDIENCE_ACCESS`'),
		])
	})

	it('reads no contract, no option and no audience it cannot see written', async () => {
		expect(
			await messages({
				assembly: '...options',
				declared: "access: 'public',",
				register: '',
			}),
		).toEqual([])
		expect(
			await messages({
				declared: "access: 'public',",
				rest: {
					'domains/iam/src/permission.constants.ts': '',
				},
			}),
		).toEqual([])
	})

	it('judges no route whose path, method or version is not a literal', async () => {
		const controller = (route: string, prefix = "{ path: 'things' }") =>
			`@Controller(${prefix})\nexport class ThingController {\n  @ACL(PERMISSION.console.thing.read)\n  @Route(${route})\n  async get() {}\n}`

		for (const source of [
			controller("{ method: 'GET', path: PATH }"),
			controller("{ method: METHOD, path: ':thing_id' }"),
			controller("{ method: 'GET', path: ':thing_id', version: VERSION }"),
			controller("{ method: 'GET', path: ':thing_id' }", '{ path: PATH }'),
		]) {
			expect(
				await messages({
					declared: "access: 'public',",
					rest: {
						[`${FOLDER}/thing.controller.ts`]: source,
					},
				}),
			).toEqual([])
		}
	})

	it('compares a route with the defineRoute of its own version', async () => {
		const versioned = (version: string) => ({
			[`${FOLDER}/thing.controller.ts`]:
				"@Controller({ path: 'things', prefix: 'console', version: '2' })\nexport class ThingController {\n  @ACL(PERMISSION.console.thing.read)\n  @Route({ method: 'GET', path: ':thing_id' })\n  async get() {}\n}",
			[CONTRACT]: `defineRoute({ access: 'public', audience: 'console', method: 'GET', path: 'things/{thing_id}'${version} })`,
		})

		expect(
			await messages({
				rest: versioned(', version: 2'),
			}),
		).toEqual([
			expect.stringContaining('GET v2 things/{thing_id}: '),
		])
		expect(
			await messages({
				rest: versioned(''),
			}),
		).toEqual([])
	})
})
