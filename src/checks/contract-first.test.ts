import { existsSync, readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import type { Check, CheckContext, CheckResult } from '@/types.js'

import { fileRoles, schemaMetadata } from '@/checks/backend-structure.js'
import {
	BLACKLISTED_FIELDS,
	contractClientBoundary,
	contractDerivedMocks,
	contractDrift,
	contractResponsePick,
	contractRouteExceptions,
	contractSchemaPlacement,
} from '@/checks/contract-first.js'
import { contractDelta } from '@/checks/contracts.js'
import { domainAnatomy } from '@/checks/domain-anatomy.js'
import { generatedUntouched } from '@/checks/generated-untouched.js'
import { modelFieldOrder } from '@/checks/model-field-order.js'
import {
	modelEnumCase,
	modelFieldCase,
	modelKeyNaming,
} from '@/checks/model-naming.js'
import { isContractSchema, isSchemaSource } from '@/checks/project-root.js'
import { schemaStrict } from '@/checks/security.js'

function run(
	check: Check,
	files: Record<string, string>,
): Promise<CheckResult> | CheckResult {
	const context: CheckContext = {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}

	return check.run(context)
}

/** The API's local E2E config, holding the API it starts to the contract. */
const LOCAL_CONFIG =
	"export default mergeConfig(e2eConfig({ contract: './src/contract.ts', localSetup: './vitest.e2e.local.ts', suite: 'full', target: 'local' }), {})"

const PROOF = {
	'apps/api/src/contract.ts':
		"export const contract = defineContract({ routes: [], title: 'Acme' })",
	'apps/api/vitest.e2e.config.ts': LOCAL_CONFIG,
}

const ROUTE = (audience: string, method: string, path: string) =>
	`defineRoute({ audience: '${audience}', method: '${method}', mocks: { default: {} }, path: '${path}', summary: 'x', tag: 'X' })`

const CONTROLLER = (options: string, method: string, path: string) =>
	`@Controller({ ${options}, tag: 'Order' })\nexport class C {\n  @Route({ method: '${method}', path: '${path}', summary: 'x' })\n  run() {}\n}`

describe('PRJ-6 · only the edges have schemas', () => {
	it('refuses a schema in an operation, in a support folder and in a wire file', async () => {
		const result = await run(contractSchemaPlacement, {
			'domains/order/src/order.schema.ts': '',
			'domains/order/src/order.wire.schemas.ts': '',
			'domains/order/src/support/order.schema.ts': '',
			'domains/order/src/use-cases/cancel/cancel.schema.ts': '',
		})

		expect(result.state).toBe('fail')
		expect(result.violations.map((violation) => violation.file)).toEqual([
			'domains/order/src/order.wire.schemas.ts',
			'domains/order/src/support/order.schema.ts',
			'domains/order/src/use-cases/cancel/cancel.schema.ts',
		])
	})

	it('refuses every file a packages/contract left behind', async () => {
		const result = await run(contractSchemaPlacement, {
			'packages/contract/package.json': '{ "name": "@acme/contract" }',
			'packages/contract/src/order/order.schema.ts':
				'export const orderSchema = z.object({})',
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'packages/contract/package.json',
				message: expect.stringContaining('the package is gone'),
				rule: 'PRJ-6',
			}),
			expect.objectContaining({
				file: 'packages/contract/src/order/order.schema.ts',
				rule: 'PRJ-6',
			}),
		])
	})

	it('refuses a domain importing the API, its route contracts or the old package', async () => {
		const result = await run(contractSchemaPlacement, {
			'domains/order/src/use-cases/a/a.ts':
				"import type { CancelOrderBody } from '../../../../../apps/api/src/controllers/console/order/order/order.controller.contract.js'",
			'domains/order/src/use-cases/b/b.ts':
				"import type { Order } from '@acme/contract'",
			'domains/order/src/use-cases/c/c.ts':
				"import { contract } from '@acme/api/contract'",
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'domains/order/src/use-cases/a/a.ts',
				line: 1,
				message: expect.stringContaining('never the reverse'),
			}),
			expect.objectContaining({
				file: 'domains/order/src/use-cases/b/b.ts',
			}),
			expect.objectContaining({
				file: 'domains/order/src/use-cases/c/c.ts',
			}),
		])
	})

	// M8: the file's name was the whole check.
	it('refuses a schema built under another name', async () => {
		const result = await run(contractSchemaPlacement, {
			'domains/sales/src/use-cases/a/a.types.ts':
				"import { z } from 'zod'\nexport const input = z.object({ a: z.string() })",
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				line: 2,
				message: expect.stringContaining('a schema built inside a domain'),
				rule: 'PRJ-6',
			}),
		])
	})

	it('refuses a value import of zod, and accepts a type import', async () => {
		expect(
			(
				await run(contractSchemaPlacement, {
					'domains/sales/src/order.entity.ts':
						"import { z } from 'zod'\nexport type A = z.infer<typeof a>",
				})
			).violations,
		).toEqual([
			expect.objectContaining({
				message: expect.stringContaining('value import of zod'),
			}),
		])
		expect(
			(
				await run(contractSchemaPlacement, {
					'domains/sales/src/order.entity.ts':
						"import type { z } from 'zod'\n\n// z.object( in a comment\nexport type A = z.infer<typeof a>",
				})
			).violations,
		).toEqual([])
	})

	it('reads only a top-level domain, never a feature called domains', async () => {
		for (const file of [
			'apps/console/src/features/domains/add-domain/add-domain.form.ts',
			'apps/api/src/controllers/console/domains/domain/domain.controller.contract.ts',
			'apps/api/src/controllers/console/domains/domain.helper.ts',
		]) {
			expect(
				(
					await run(contractSchemaPlacement, {
						[file]: "import { z } from 'zod'\nexport const a = z.object({})",
					})
				).violations,
			).toEqual([])
		}
	})

	it("accepts the domain's entity schemas, at its root or in an aggregate, and the rest of the domain", async () => {
		const result = await run(contractSchemaPlacement, {
			'domains/iam/src/entities/user/user.schema.ts':
				"import { z } from 'zod'\nexport const userSchema = z.object({ user_id: PrefixedIdSchema('usr') })",
			'domains/iam/src/entities/user/user.types.ts':
				"import type { z } from 'zod'\nexport type User = z.infer<typeof userSchema>",
			'domains/order/src/order.schema.ts':
				"import { z } from 'zod'\nexport const orderSchema = z.object({ order_id: PrefixedIdSchema('ord') })",
			'domains/order/src/order.types.ts': '',
		})

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('leaves a config schema alone, it is not the data model', async () => {
		const result = await run(contractSchemaPlacement, {
			'domains/order/src/config.schema.ts': '',
		})

		expect(result.violations).toEqual([])
	})

	it('a repository with no domain is skipped, not passed', async () => {
		expect((await run(contractSchemaPlacement, {})).state).toBe('skipped')
	})
})

describe('ARC-CTR-9 · a frontend never imports the contract', () => {
	const config = {
		'apps/console/vite.config.ts': 'export default {}',
	}

	it('refuses a type, a value and a relative path, each with its line', async () => {
		const result = await run(contractClientBoundary, {
			...config,
			'apps/console/src/a.tsx':
				"const x = 1\nimport type { P } from '@acme/contract'",
			'apps/console/src/b.ts': "import '../../../packages/contract/src/index'",
			'apps/console/src/c.ts':
				"const load = () => import('@acme/contract/iam')",
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'apps/console/src/a.tsx',
				line: 2,
				rule: 'ARC-CTR-9',
			}),
			expect.objectContaining({
				file: 'apps/console/src/b.ts',
			}),
			expect.objectContaining({
				file: 'apps/console/src/c.ts',
			}),
		])
	})

	it("refuses a route contract of the API, its contract.ts and the API's package", async () => {
		const result = await run(contractClientBoundary, {
			...config,
			'apps/console/src/a.ts':
				"import type { MemberResponse } from '../../api/src/controllers/console/iam/member/member.controller.contract'",
			'apps/console/src/b.ts':
				"import { contract } from '../../../apps/api/src/contract.js'",
			'apps/console/src/c.ts': "import type { X } from '@acme/api/contract'",
		})

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'apps/console/src/a.ts',
			'apps/console/src/b.ts',
			'apps/console/src/c.ts',
		])
	})

	it('reads a Next app too', async () => {
		const result = await run(contractClientBoundary, {
			'apps/blueprint/next.config.mjs': 'export default {}',
			'apps/blueprint/src/page.tsx': "import { x } from '@acme/contract'",
		})

		expect(result.state).toBe('fail')
	})

	it('leaves the API, the runtime, a comment and a test alone', async () => {
		const result = await run(contractClientBoundary, {
			...config,
			'apps/api/src/a.ts': "import { contract } from './contract.js'",
			'apps/api/src/controllers/console/iam/member/member.controller.ts':
				"import { listMembersRoute } from './member.controller.contract.js'",
			'apps/console/src/a.test.ts':
				"import { contract } from '../../api/src/contract.js'",
			'apps/console/src/a.ts':
				"// import x from '@acme/contract'\nimport { y } from '@turystack/nestjs-server/contract'",
		})

		expect(result.state).toBe('pass')
	})
})

describe('PRJ-6 · an adapter keeps types', () => {
	it('refuses a schema in an adapter', async () => {
		const result = await run(contractSchemaPlacement, {
			'domains/billing/src/support/stripe.adapter.ts':
				"import { z } from 'zod'\nexport const a = z.object({ id: z.string() })",
		})

		expect(result.state).toBe('fail')
	})
})

describe('API-2 · a committed SDK is regenerated, never edited', () => {
	it('accepts ~sdk beside its OpenAPI, and refuses it alone', async () => {
		const sdk = 'apps/console/src/~sdk/client.ts'
		const openapi = 'apps/api/openapi/console.json'

		expect(
			(
				await run(generatedUntouched, {
					[openapi]: '{}',
					[sdk]: '',
				})
			).state,
		).toBe('pass')
		expect(
			(
				await run(generatedUntouched, {
					[sdk]: '',
				})
			).state,
		).toBe('fail')
	})

	const changes = async (changed: string[], other: string[] = []) => {
		const files = Object.fromEntries(
			[
				...changed,
				...other,
			].map((file) => [
				file,
				'',
			]),
		)
		const result = await generatedUntouched.run({
			changed,
			files: Object.keys(files),
			read: async () => '',
			workingDirectory: '/virtual',
		})

		return result.violations.map((violation) => violation.file)
	}

	it('ties each generated file to its own source', async () => {
		expect(
			await changes([
				'apps/console/src/routes/x.tsx',
				'apps/console/src/routeTree.gen.ts',
			]),
		).toEqual([])
		expect(
			await changes([
				'packages/database/drizzle/0001_x.sql',
				'packages/database/src/x.ts',
			]),
		).toEqual([])
		expect(
			await changes([
				'apps/console/src/~sdk/index.ts',
				'apps/console/kubb.config.ts',
			]),
		).toEqual([])
		expect(
			await changes([
				'apps/console/src/~sdk/index.ts',
				'apps/console/package.json',
			]),
		).toEqual([])
	})

	it("ties the API suite's client to its own document and generator", async () => {
		const sdk = 'apps/api/e2e/~sdk/console/schemas.ts'

		for (const source of [
			'apps/api/openapi/console.json',
			'apps/api/openapi-sdk.config.ts',
			'apps/api/package.json',
		]) {
			expect(
				await changes([
					sdk,
					source,
				]),
			).toEqual([])
		}

		for (const source of [
			'apps/api/openapi/backoffice.json',
			'apps/console/package.json',
			'apps/api/src/contract.ts',
		]) {
			expect(
				await changes([
					sdk,
					source,
				]),
			).toEqual([
				sdk,
			])
		}
	})

	it("reads the web client's own generator config as its source", async () => {
		expect(
			await changes([
				'apps/console/src/~sdk/index.ts',
				'apps/console/react-query-sdk.config.ts',
			]),
		).toEqual([])
	})

	it('refuses a source that is not its own', async () => {
		expect(
			await changes([
				'apps/console/src/~sdk/index.ts',
				'apps/api/openapi/backoffice.json',
			]),
		).toEqual([
			'apps/console/src/~sdk/index.ts',
		])
		expect(
			await changes([
				'apps/console/src/routeTree.gen.ts',
				'apps/backoffice/src/routes/x.tsx',
			]),
		).toEqual([
			'apps/console/src/routeTree.gen.ts',
		])
		expect(
			await changes([
				'packages/database/drizzle/0001_x.sql',
				'apps/api/src/x.ts',
			]),
		).toEqual([
			'packages/database/drizzle/0001_x.sql',
		])
	})

	it('refuses a changed document whose app left its SDK behind', async () => {
		const document = 'apps/api/openapi/console.json'
		const sdk = 'apps/console/src/~sdk/index.ts'

		expect(
			await changes(
				[
					document,
				],
				[
					sdk,
				],
			),
		).toEqual([
			document,
		])
		expect(
			await changes([
				document,
				sdk,
			]),
		).toEqual([])
		// No app holds a committed SDK for this one.
		expect(
			await changes([
				'apps/api/openapi/partner.json',
			]),
		).toEqual([])
	})

	it('says so outside git, where nothing can be compared', async () => {
		const result = await generatedUntouched.run({
			changed: [],
			files: [
				'apps/console/src/~sdk/index.ts',
			],
			read: async () => '',
			workingDirectory: '/virtual',
		})

		expect(result.state).toBe('skipped')
	})

	it('still refuses a generated file that is not the SDK', async () => {
		const result = await run(generatedUntouched, {
			'apps/api/openapi/console.json': '{}',
			'src/routeTree.gen.ts': '',
		})

		expect(result.state).toBe('fail')
	})
})

describe('ARC-CTR-10 · a response picks, it never omits', () => {
	it('refuses .omit( and names its line', async () => {
		const result = await run(contractResponsePick, {
			'apps/api/src/controllers/console/user/user/user.controller.contract.ts':
				'const a = 1\nexport const userResponse = userSchema.omit({ password_hash: true })',
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				line: 2,
				rule: 'ARC-CTR-10',
			}),
		])
	})

	it('accepts .pick, a comment that mentions .omit( and a test', async () => {
		const result = await run(contractResponsePick, {
			'apps/api/src/controllers/console/user/user/user.controller.contract.test.ts':
				'schema.omit({ a: true })',
			'apps/api/src/controllers/console/user/user/user.controller.contract.ts':
				'// never .omit(\nexport const userResponse = userSchema.pick({ user_id: true })',
		})

		expect(result.state).toBe('pass')
	})

	it('reads the response of a route written out, and nothing of one built elsewhere or with none', async () => {
		const result = await run(contractResponsePick, {
			'apps/api/src/controllers/console/user/user/user.controller.contract.ts':
				"defineRoute(options)\ndefineRoute({ method: 'DELETE' })\ndefineRoute( { method: 'GET', response: userSchema })",
			'domains/iam/src/entities/user/user.schema.ts':
				'export const userSchema = z.object({ user_id: z.string() })',
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				line: 3,
				message: expect.stringContaining('publishes all of userSchema'),
			}),
		])
	})

	it('reads only the contract, the entity schemas and the controllers', async () => {
		const result = await run(contractResponsePick, {
			'domains/order/src/order.entity.ts': 'schema.omit({ a: true })',
		})

		expect(result.state).toBe('skipped')
	})

	// M1: three more spellings of the same removal.
	describe('and the other spellings', () => {
		const ENTITY = {
			'domains/iam/src/user.schema.ts': [
				"export const userStatusSchema = z.enum(['active'])",
				"export const userSchema = z.object({ user_id: PrefixedIdSchema('usr') })",
				'export const userIdentitySchema = userSchema.pick({ user_id: true })',
			].join('\n'),
		}
		const route = (response: string) =>
			`export const a = defineRoute({ audience: 'console', method: 'GET', mocks: { default: {} }, path: 'users', response: ${response}, summary: 's', tag: 'User' })`
		const findings = async (source: string) =>
			(
				await run(contractResponsePick, {
					...ENTITY,
					'apps/api/src/controllers/console/iam/user/user.controller.contract.ts':
						source,
				})
			).violations

		for (const response of [
			'userSchema',
			'z.array(userSchema)',
			'PaginatedResponseSchema(userSchema)',
			'userSchema.extend({ a: z.string() })',
			'z.object({ ...userSchema.shape })',
			'z.object({ user: userSchema })',
		]) {
			it(`refuses response: ${response}`, async () => {
				expect(await findings(route(response))).toEqual([
					expect.objectContaining({
						message: expect.stringContaining('publishes all of userSchema'),
						rule: 'ARC-CTR-10',
					}),
				])
			})
		}

		it('follows a constant of the contract', async () => {
			expect(
				await findings(
					`export const userResponse = userSchema\n\n${route('userResponse')}`,
				),
			).toHaveLength(1)
		})

		for (const response of [
			'userSchema.pick({ user_id: true })',
			'z.array(userSchema.pick({ user_id: true }))',
			'z.object({ id: userSchema.shape.user_id })',
			'userIdentitySchema',
			'z.object({ status: userStatusSchema })',
		]) {
			it(`accepts response: ${response}`, async () => {
				expect(await findings(route(response))).toEqual([])
			})
		}

		it('accepts a constant that picks', async () => {
			expect(
				await findings(
					`export const userResponse = userSchema.pick({ user_id: true })\n\n${route('userResponse')}`,
				),
			).toEqual([])
		})

		it('refuses a schema rebuilt from the rest of its shape', async () => {
			expect(
				await findings(
					'const { password_hash, ...safe } = userSchema.shape\nexport const r = z.object(safe)',
				),
			).toEqual([
				expect.objectContaining({
					line: 1,
					message: expect.stringContaining('`.omit()` by another name'),
				}),
			])
		})

		// The real API strips these at any depth: a promise it cannot keep.
		for (const response of [
			'z.object({ id: z.string(), token: z.string() })',
			'z.object({ webhook: z.object({ secret: z.string() }) })',
			'userSchema.pick({ api_key: true })',
			'z.array(z.object({ password: z.string() }))',
		]) {
			it(`refuses a blacklisted field: ${response}`, async () => {
				expect(await findings(route(response))).toEqual([
					expect.objectContaining({
						message: expect.stringContaining('the real API strips'),
					}),
				])
			})
		}

		it('follows constants to a blacklisted field, however deep', async () => {
			expect(
				await findings(
					[
						'const inner = z.object({ secret: z.string() })',
						'',
						'export const outer = z.object({ webhook: inner })',
						'',
						route('outer'),
					].join('\n'),
				),
			).toHaveLength(1)
		})

		it('accepts a field that only contains such a word', async () => {
			expect(
				await findings(
					route(
						'z.object({ token_count: z.number(), has_secret: z.boolean() })',
					),
				),
			).toEqual([])
		})

		it('keeps its copy of the blacklist equal to the runtime', () => {
			const runtime = new URL(
				'../../../nestjs-server/src/transforms/response-blacklist.transform.ts',
				import.meta.url,
			)

			// The two packages sit side by side only in the monorepo.
			const runtimeExists = existsSync(runtime)

			if (!runtimeExists) {
				return
			}

			const list = /RESPONSE_BLACKLIST_FIELDS[^=]*=\s*\[([^\]]*)\]/.exec(
				readFileSync(runtime, 'utf8'),
			)?.[1]

			expect(
				[
					...(list ?? '').matchAll(/'([^']+)'/g),
				].map((match) => match[1]),
			).toEqual([
				...BLACKLISTED_FIELDS,
			])
		})

		it('reads .omit( in a controller', async () => {
			const result = await run(contractResponsePick, {
				'apps/api/src/controllers/console/x/x.controller.ts':
					'responses: { 200: userSchema.omit({ password_hash: true }) }',
			})

			expect(result.violations).toHaveLength(1)
		})
	})
})

describe('ARC-CTR-11 · the API is held to its contract where it runs', () => {
	it('refuses an API that assembles a contract and has no local E2E config', async () => {
		const result = await run(contractDrift, {
			'apps/api/src/contract.ts': PROOF['apps/api/src/contract.ts'],
		})

		expect(result.state).toBe('fail')
		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'apps/api/vitest.e2e.config.ts',
				message: expect.stringContaining('has no E2E config'),
				rule: 'ARC-CTR-11',
			}),
		])
	})

	// The negative control of the next one: the same configs, the contract left out of one.
	it('refuses an E2E config that does not pass the contract to e2eConfig', async () => {
		const result = await run(contractDrift, {
			...PROOF,
			'apps/api/vitest.smoke.config.ts':
				"export default e2eConfig({ suite: 'smoke', target: 'stage' })",
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'apps/api/vitest.smoke.config.ts',
				message: expect.stringContaining(
					"does not pass contract: './src/contract.ts'",
				),
			}),
		])
	})

	it('accepts every E2E config of the API holding it to the contract', async () => {
		const result = await run(contractDrift, {
			...PROOF,
			'apps/api/vitest.e2e.full.config.ts':
				"export default e2eConfig({ contract: './src/contract.ts', suite: 'full', target: 'stage' })",
			'apps/api/vitest.smoke.config.ts':
				"export default e2eConfig({\n  contract: './src/contract.ts',\n  suite: 'smoke',\n  target: 'stage',\n})",
		})

		expect(result.violations).toEqual([])
		expect(result.summary).toContain('1 route(s) and API(s)')
	})

	it('reads a contract laid out by role, and asks the configs for that path', async () => {
		const byRole = {
			'apps/api/src/contract/contract.ts':
				"export const contract = defineContract({ routes: [], title: 'Acme' })",
			'apps/api/vitest.e2e.config.ts': LOCAL_CONFIG.replace(
				'./src/contract.ts',
				'./src/contract/contract.ts',
			),
		}

		const held = await run(contractDrift, byRole)
		const stale = await run(contractDrift, {
			...byRole,
			'apps/api/vitest.e2e.config.ts': LOCAL_CONFIG,
		})

		expect(held.violations).toEqual([])
		expect(stale.violations).toEqual([
			expect.objectContaining({
				message: expect.stringContaining(
					"does not pass contract: './src/contract/contract.ts'",
				),
			}),
		])
	})

	it('refuses a @Route the contract does not declare', async () => {
		const result = await run(contractDrift, {
			...PROOF,
			'apps/api/src/controllers/console/order/order.controller.ts': CONTROLLER(
				"path: 'orders', prefix: 'console'",
				'DELETE',
				':order_id',
			),
			'apps/api/src/controllers/console/order/order/order.controller.contract.ts':
				ROUTE('console', 'GET', 'orders'),
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				line: 3,
				message: expect.stringContaining('DELETE console/orders/{order_id}'),
			}),
		])
	})

	it('refuses a whole audience the contract never names', async () => {
		const result = await run(contractDrift, {
			...PROOF,
			'apps/api/src/controllers/console/order/order/order.controller.contract.ts':
				ROUTE('console', 'GET', 'orders'),
			'apps/api/src/controllers/partner/order/order.controller.ts': CONTROLLER(
				"path: 'orders', prefix: 'partner'",
				'GET',
				'',
			),
		})

		expect(result.violations).toHaveLength(1)
	})

	it('reads a route every audience serves, whose audience is a variable', async () => {
		const result = await run(contractDrift, {
			...PROOF,
			'apps/api/src/controllers/console/iam/session.controller.ts': CONTROLLER(
				"prefix: 'console'",
				'POST',
				'session::sign-out',
			),
			'apps/api/src/controllers/console/iam/session/session.controller.contract.ts':
				"export function signOutRoute(audience: string) {\n  return defineRoute({ audience, method: 'POST', mocks: { default: undefined }, path: 'session:sign-out', summary: 'x', tag: 'Session' })\n}",
		})

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('counts a @Route it cannot read, and judges one on a controller with no prefix or on none', async () => {
		const contractRoute =
			'apps/api/src/controllers/console/order/order/order.controller.contract.ts'
		const controller = 'apps/api/src/controllers/order.controller.ts'
		const drift = (source: string) =>
			run(contractDrift, {
				...PROOF,
				[contractRoute]: ROUTE('console', 'GET', 'orders'),
				[controller]: source,
			})
		const unread = await drift(
			"@Controller({ prefix: 'console' })\nexport class C {\n  @Route({ method: 'GET', path: ORDERS })\n  run() {}\n}",
		)
		const noPrefix = await drift(
			"export class Base {\n  @Route({ method: 'GET', path: 'orders' })\n  list() {}\n}\n@Controller({ tag: 'Order' })\nexport class C {\n  @Route({ method: 'POST', path: 'orders' })\n  run() {}\n}",
		)

		expect(unread.violations).toEqual([])
		expect(unread.summary).toContain('1 route(s) not literal')
		expect(noPrefix.violations).toEqual([
			expect.objectContaining({
				file: controller,
				line: 7,
				message: expect.stringMatching(/^POST orders is served by the API/),
			}),
		])
	})

	it('refuses a defineRoute whose path it cannot read', async () => {
		const result = await run(contractDrift, {
			...PROOF,
			'apps/api/src/controllers/console/order/order/order.controller.contract.ts':
				"defineRoute({ audience: 'console', method: 'GET', mocks: {}, path: ORDERS })",
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				message: expect.stringContaining('as literals'),
			}),
		])
	})

	it('accepts a route the contract declares, in the same spelling', async () => {
		const result = await run(contractDrift, {
			...PROOF,
			'apps/api/src/controllers/console/invoice/invoice.controller.ts':
				CONTROLLER(
					"path: 'invoices', prefix: 'console'",
					'POST',
					':invoice_id::pay',
				),
			'apps/api/src/controllers/console/invoice/invoice/invoice.controller.contract.ts':
				ROUTE('console', 'POST', 'invoices/{invoice_id}:pay'),
		})

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
		expect(result.summary).toContain(
			'the OpenAPI comparison runs in the E2E setup',
		)
	})

	it('accepts a route the Design declared and the API has not built', async () => {
		const result = await run(contractDrift, {
			...PROOF,
			'apps/api/src/controllers/console/order/order/order.controller.contract.ts':
				ROUTE('console', 'GET', 'orders'),
		})

		expect(result.state).toBe('pass')
	})

	it('leaves a provider webhook on its own surface out of it', async () => {
		const result = await run(contractDrift, {
			...PROOF,
			'apps/api/src/controllers/console/order/order/order.controller.contract.ts':
				ROUTE('console', 'GET', 'orders'),
			'apps/api/src/controllers/webhooks/stripe/stripe.controller.ts':
				CONTROLLER("path: 'stripe', prefix: 'webhooks'", 'POST', ''),
		})

		expect(result.violations).toEqual([])
	})

	// M7: the contract is permanent (HRN-42).
	it('refuses controllers with no contract, a leftover packages/contract included', async () => {
		const result = await run(contractDrift, {
			'apps/api/src/controllers/order/order.controller.ts': CONTROLLER(
				"path: 'orders'",
				'GET',
				'',
			),
			'packages/contract/src/order/order.contract.ts': ROUTE(
				'console',
				'GET',
				'orders',
			),
		})

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.message).toContain(
			'the repository has no contract',
		)
	})

	it('skips a repository with neither', async () => {
		expect(
			(
				await run(contractDrift, {
					'README.md': '',
				})
			).state,
		).toBe('skipped')
	})

	// M3
	it('refuses a controller whose prefix is a variable', async () => {
		const result = await run(contractDrift, {
			...PROOF,
			'apps/api/src/controllers/console/order/order/order.controller.contract.ts':
				ROUTE('console', 'GET', 'orders'),
			'apps/api/src/controllers/secret/x/x.controller.ts': `const P = 'secret'\n${CONTROLLER(
				'prefix: P',
				'GET',
				'orders',
			)}`,
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				line: 2,
				message: expect.stringContaining('prefix is not a literal'),
			}),
		])
	})

	it('reads a controller outside src/controllers/', async () => {
		const result = await run(contractDrift, {
			...PROOF,
			'apps/api/src/controllers/console/order/order/order.controller.contract.ts':
				ROUTE('console', 'GET', 'orders'),
			'apps/api/src/secret/x.controller.ts': CONTROLLER(
				"prefix: 'secret'",
				'GET',
				'x',
			),
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'apps/api/src/secret/x.controller.ts',
			}),
		])
	})
})

describe('the gates that read schemas read them in the domains and beside the controllers', () => {
	const ENTITY = 'domains/order/src/order.schema.ts'
	const IN_AGGREGATE = 'domains/iam/src/entities/role/role.schema.ts'
	const TRANSPORT =
		'apps/api/src/controllers/console/order/order/order.controller.contract.ts'

	it('tells a schema of the contract from everything else', () => {
		for (const file of [
			ENTITY,
			IN_AGGREGATE,
			TRANSPORT,
		]) {
			expect(isContractSchema(file)).toBe(true)
			expect(isSchemaSource(file)).toBe(true)
		}

		for (const file of [
			'apps/api/src/contract.ts',
			'apps/api/src/design.ts',
			'apps/api/src/openapi.ts',
			'apps/api/src/controllers/console/order/order/order.controller.ts',
			'domains/order/src/order.mock.ts',
			'domains/order/src/config.schema.ts',
			'domains/order/src/use-cases/cancel/cancel.schema.ts',
			'packages/contract/src/order/order.schema.ts',
			'packages/contract/package.json',
		]) {
			expect(isContractSchema(file)).toBe(false)
		}
	})

	const firing: {
		check: Check
		rule: string
		source: string
	}[] = [
		{
			check: modelFieldCase,
			rule: 'TAB-5',
			source:
				"export const orderSchema = z.object({\n  orderId: PrefixedIdSchema('ord'),\n})",
		},
		{
			check: modelEnumCase,
			rule: 'TAB-10',
			source: "export const orderStatusSchema = z.enum(['ACTIVE'])",
		},
		{
			check: modelKeyNaming,
			rule: 'TAB-12',
			source:
				"export const orderSchema = z.object({\n  order_id: PrefixedIdSchema('ord'),\n  external_id: z.string(),\n})",
		},
		{
			check: modelFieldOrder,
			rule: 'SCH-8',
			source:
				"export const orderSchema = z.object({\n  status: z.string(),\n  order_id: PrefixedIdSchema('ord'),\n})",
		},
		{
			check: schemaMetadata,
			rule: 'SCH-4',
			source: 'export const orderSchema = z.object({\n  name: z.string(),\n})',
		},
		{
			check: fileRoles,
			rule: 'SCH-2',
			source:
				'export const orderSchema = z.object({})\nexport const orderResponse = orderSchema',
		},
		{
			check: schemaStrict,
			rule: 'ARC-SEC-4',
			source: 'export const createOrderRequest = z.object({\n})',
		},
		{
			check: contractDelta,
			rule: 'ARC-CTR-6',
			source: 'export const orderSchema = z.object({})',
		},
	]

	for (const { check, rule, source } of firing) {
		for (const file of [
			ENTITY,
			IN_AGGREGATE,
		]) {
			it(`${check.id} fires ${rule} on ${file}`, async () => {
				const result = await run(check, {
					[file]: source,
				})

				expect(result.state).toBe('fail')
				expect(result.violations.map((violation) => violation.rule)).toContain(
					rule,
				)
			})
		}
	}

	it('schema-metadata and the model gates read the transport file too', async () => {
		const file = TRANSPORT

		for (const name of [
			'cancelOrderBody',
			'listOrdersQuery',
			'orderParams',
			'redirectResponse',
		]) {
			expect(
				(
					await run(schemaMetadata, {
						[file]: `export const ${name} = z\n  .object({\n    reason: z.string(),\n  })\n  .strict()`,
					})
				).state,
			).toBe('fail')
		}

		expect(
			(
				await run(modelFieldCase, {
					[file]:
						'export const cancelOrderBody = z.object({\n  cancelReason: z.string(),\n})',
				})
			).state,
		).toBe('fail')
	})

	it('schema-strict reads a body, the name a request carries in the contract', async () => {
		const result = await run(schemaStrict, {
			[TRANSPORT]:
				'export const cancelOrderBody = z.object({\n  reason: z.string(),\n})',
		})

		expect(result.violations.map((violation) => violation.rule)).toEqual([
			'ARC-SEC-4',
		])
	})

	it('schema-strict reads the chain however the formatter broke it', async () => {
		const strict = await run(schemaStrict, {
			[TRANSPORT]: [
				'export const signOutBody = z.object({}).strict().optional()',
				'export const signInBody = z',
				'  .object({ email: z.string() })',
				'  .strict()',
				'  .extend(withTransaction.shape)',
			].join('\n'),
		})
		const loose = await run(schemaStrict, {
			[TRANSPORT]: [
				'export const signInBody = z',
				'  .object({ email: z.string() })',
				'  .extend(withTransaction.shape)',
				'',
				'export const other = z.object({}).strict()',
			].join('\n'),
		})

		expect(strict.violations).toEqual([])
		expect(loose.violations.map((violation) => violation.line)).toEqual([
			1,
		])
	})

	it("a response picked from an entity carries the entity's metadata", async () => {
		const result = await run(schemaMetadata, {
			[TRANSPORT]: [
				'export const profileResponse = z.object({',
				'  user: userSchema.pick({ user_id: true }).extend({ extra: z.boolean() }),',
				'  role: roleSchema.pick({ key: true }).nullable(),',
				'  workspaces: z.array(\n    workspaceSchema.pick({ name: true }),\n  ),',
				'  zone: timeZoneSchema.optional().catch(undefined),',
				'  loose: z.array(z.string()),',
				'  trimmed: nameSchema.min(3),',
				'})',
			].join('\n'),
		})

		expect(
			result.violations.map((violation) => violation.message.split(' ')[0]),
		).toEqual([
			'profileResponse.loose',
			'profileResponse.trimmed',
		])
	})

	it('file-roles lets the transport file hold its DTOs: that is its role', async () => {
		const result = await run(fileRoles, {
			[TRANSPORT]:
				'export const orderQuerySchema = z.object({})\nexport const orderResponse = orderSchema.pick({})',
		})

		expect(result.violations).toEqual([])
	})
})

describe('PRJ-4 · an aggregate is five files', () => {
	const FIVE = {
		'domains/iam/src/entities/user/index.ts': '',
		'domains/iam/src/entities/user/user.entity.ts': '',
		'domains/iam/src/entities/user/user.mock.ts': '',
		'domains/iam/src/entities/user/user.schema.ts': '',
		'domains/iam/src/entities/user/user.types.ts': '',
	}

	it('asks for the entity schema again, now that the domain owns it', async () => {
		expect((await run(domainAnatomy, FIVE)).violations).toEqual([])

		const { 'domains/iam/src/entities/user/user.schema.ts': _, ...four } = FIVE

		expect(
			(await run(domainAnatomy, four)).violations.map(
				(violation) => violation.message,
			),
		).toEqual([
			expect.stringContaining('no user.schema.ts'),
		])
	})

	it('refuses the only aggregate of a domain at the root of src, schema and constants included', async () => {
		const result = await run(domainAnatomy, {
			'domains/billing/src/index.ts': '',
			'domains/billing/src/subscription.constants.ts': '',
			'domains/billing/src/subscription.entity.ts': '',
			'domains/billing/src/subscription.mock.ts': '',
			'domains/billing/src/subscription.schema.ts': '',
			'domains/billing/src/subscription.types.ts': '',
		})

		expect(
			result.violations.map(
				(violation) => `${violation.rule} ${violation.file}`,
			),
		).toEqual([
			'PRJ-4 domains/billing/src/subscription.constants.ts',
			'PRJ-4 domains/billing/src/subscription.entity.ts',
			'PRJ-4 domains/billing/src/subscription.mock.ts',
			'PRJ-4 domains/billing/src/subscription.schema.ts',
			'PRJ-4 domains/billing/src/subscription.types.ts',
		])
		expect(result.violations[0]?.message).toContain(
			'this belongs in `entities/subscription/`',
		)
	})

	it("takes the only aggregate of a domain in its folder, and an integration's types beside it", async () => {
		const result = await run(domainAnatomy, {
			...FIVE,
			'domains/iam/src/adapters/payment/payment.types.ts': '',
			'domains/iam/src/ports/payment/payment.types.ts': '',
			'domains/iam/src/support/iam.exceptions.ts': '',
		})

		expect(result.violations).toEqual([])
	})

	it('names the five in its message', async () => {
		const { 'domains/iam/src/entities/user/user.mock.ts': _, ...four } = FIVE
		const result = await run(domainAnatomy, four)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining(
				'the same five files (schema, types, entity, mock, barrel)',
			),
		])
	})
})

describe('ARC-CTR-9 · a frontend consumes only the SDK', () => {
	const VITE = {
		'apps/console/vite.config.ts': '',
	}
	const findings = async (file: string, source: string) =>
		(
			await run(contractClientBoundary, {
				...VITE,
				'domains/iam/package.json': '{ "name": "@acme/iam" }',
				[file]: source,
			})
		).violations.map((violation) => violation.message.slice(0, 30))

	it('refuses a domain package, even a type', async () => {
		expect(
			await findings(
				'apps/console/src/api/x.ts',
				"import type { SignUpInput } from '@acme/iam'",
			),
		).toHaveLength(1)
		expect(
			await findings(
				'apps/console/src/api/x.ts',
				"import { a } from '@acme/iam/entities'",
			),
		).toHaveLength(1)
		expect(
			await findings(
				'apps/console/src/api/x.ts',
				"import { a } from '../../../../domains/iam/src'",
			),
		).toHaveLength(1)
	})

	it('accepts a package that is no domain', async () => {
		expect(
			await findings(
				'apps/console/src/api/x.ts',
				"import { a } from '@acme/web-ui'\nimport { b } from '@turystack/react-ui'",
			),
		).toEqual([])
	})

	it('refuses a raw fetch to the API, literal or held in a constant', async () => {
		for (const source of [
			"await fetch('/api/v1/console/profile')",
			"await fetch(base + '/api/v1/console/profile')",
			"await window.fetch('/api/v1/console/profile')",
			"const url = new URL('api/v1/console/session:sign-out', base)\nawait fetch(url)",
		]) {
			expect(await findings('apps/console/src/api/x.ts', source)).toHaveLength(
				1,
			)
		}
	})

	it('reads require(), and a call by another name', async () => {
		expect(
			await findings(
				'apps/console/src/a.ts',
				"const contract = require('@acme/contract')",
			),
		).toHaveLength(1)

		for (const source of [
			"import axios from 'axios'\naxios.get('/api/v1/console/x')",
			"const x = new XMLHttpRequest()\nx.open('GET', '/api/v1/console/x')",
			`fetch(\`/api/v\${version}/console/x\`)`,
		]) {
			expect(await findings('apps/console/src/a.ts', source)).toHaveLength(1)
		}
	})

	describe('in the packages a frontend depends on', () => {
		const project = {
			'apps/console/package.json':
				'{ "dependencies": { "@acme/oauth-clients": "workspace:*", "@acme/web-ui": "workspace:*" } }',
			'apps/console/vite.config.ts': '',
			'packages/billing-ui/package.json': '{ "name": "@acme/billing-ui" }',
			'packages/oauth-clients/package.json':
				'{ "name": "@acme/oauth-clients" }',
			'packages/web-ui/package.json': '{ "name": "@acme/web-ui" }',
		}
		const inPackage = async (file: string, source: string) =>
			(
				await run(contractClientBoundary, {
					...project,
					[file]: source,
				})
			).violations

		it('refuses the contract, and a raw call, in packages/web-ui', async () => {
			expect(
				await inPackage(
					'packages/web-ui/src/x.ts',
					"import { a } from '@acme/contract'",
				),
			).toHaveLength(1)
			expect(
				await inPackage(
					'packages/web-ui/src/x.ts',
					"await fetch('/api/v1/console/x')",
				),
			).toHaveLength(1)
		})

		it('follows no dependency from outside the workspace, nor a package with no name', async () => {
			const result = await run(contractClientBoundary, {
				'apps/console/package.json': '{ "dependencies": { "react": "19" } }',
				'apps/console/vite.config.ts': '',
				'domains/iam/package.json': '{ "private": true }',
				'packages/billing-ui/package.json': '{ "private": true }',
				'packages/billing-ui/src/x.ts': "await fetch('/api/v1/console/x')",
				'packages/web-ui/src/x.ts': "import { useState } from 'react'",
			})

			expect(result.violations).toEqual([])
			expect(result.state).toBe('pass')
		})

		it('leaves a package no frontend depends on alone', async () => {
			expect(
				await inPackage(
					'packages/billing-ui/src/x.ts',
					"await fetch('/api/v1/console/x')",
				),
			).toEqual([])
		})

		it('lets packages/oauth-clients run the OAuth flow, and only that', async () => {
			expect(
				await inPackage(
					'packages/oauth-clients/src/auth.client.ts',
					"const url = new URL('api/v1/auth/token', base)\nawait fetch(url)",
				),
			).toEqual([])
			expect(
				await inPackage(
					'packages/oauth-clients/src/auth.client.ts',
					"await fetch('/api/v1/console/profile')",
				),
			).toHaveLength(1)
		})
	})

	it('accepts ~sdk, the configured client, a redirect and another host', async () => {
		expect(
			await findings(
				'apps/console/src/~sdk/users/use-users.ts',
				"await fetch('/api/v1/console/users')",
			),
		).toEqual([])
		expect(
			await findings(
				'apps/console/src/api/http-client.ts',
				"const response = await fetch(resolveUrl(config.url ?? '', base))",
			),
		).toEqual([])
		expect(
			await findings(
				'apps/console/src/api/start.ts',
				"window.location.assign('/api/v1/auth/authorize')",
			),
		).toEqual([])
		expect(
			await findings(
				'apps/console/src/api/x.ts',
				"await fetch('https://cdn.acme.test/flags.json')",
			),
		).toEqual([])
		expect(
			await findings(
				'apps/console/src/api/x.ts',
				"// fetch('/api/v1/console')\nexport const a = 1",
			),
		).toEqual([])
	})
})

describe("ARC-CTR-12 · a route that fails declares its domain's catalogue errors", () => {
	const FILE =
		'apps/api/src/controllers/console/iam/role/role.controller.contract.ts'
	const DOMAIN = {
		'domains/iam/package.json': '{ "name": "@acme/iam" }',
	}
	const CATALOGUE = "import { iamExceptions } from '@acme/iam'\n"
	const route = (options: string) =>
		`export const deleteRole = defineRoute({ audience: 'console', method: 'DELETE', ${options}, path: 'roles/{role_id}', summary: 'x', tag: 'Role' })`
	const findings = async (source: string) =>
		(
			await run(contractRouteExceptions, {
				...DOMAIN,
				[FILE]: source,
			})
		).violations

	it('refuses a failure mock on a route with no exceptions', async () => {
		expect(
			await findings(
				route(
					"mocks: { default: undefined, in_use: failure(409, 'iam.role_in_use') }",
				),
			),
		).toEqual([
			expect.objectContaining({
				line: 1,
				message: expect.stringContaining('declares no exceptions'),
				rule: 'ARC-CTR-12',
			}),
		])
	})

	it('follows the mocks through a constant of a route contract', async () => {
		expect(
			await findings(
				"const roleMocks = { default: undefined, in_use: failure(409, 'iam.role_in_use') }\n" +
					route('mocks: roleMocks'),
			),
		).toEqual([
			expect.objectContaining({
				rule: 'ARC-CTR-12',
			}),
		])
	})

	it("refuses an entry that is not a class of a domain's catalogue", async () => {
		expect(
			(
				await findings(
					`${CATALOGUE}import { localExceptions } from './local.js'\n${route(
						"exceptions: [iamExceptions.roleInUse, localExceptions.x, 'iam.role_in_use'], mocks: { default: undefined, in_use: failure(409, 'iam.role_in_use') }",
					)}`,
				)
			).map((violation) => violation.message),
		).toEqual([
			expect.stringContaining('`localExceptions.x`'),
			expect.stringContaining("`'iam.role_in_use'`"),
		])
	})

	it('refuses exceptions it cannot read', async () => {
		expect(
			await findings(
				`${CATALOGUE}${route(
					"exceptions: roleErrors, mocks: { default: undefined, in_use: failure(409, 'iam.role_in_use') }",
				)}`,
			),
		).toEqual([
			expect.objectContaining({
				message: expect.stringContaining('not an array written in place'),
			}),
		])
	})

	it('accepts the catalogue, an empty decision, and a route that never fails', async () => {
		const result = await run(contractRouteExceptions, {
			...DOMAIN,
			[FILE]: `${CATALOGUE}${route(
				"exceptions: [iamExceptions.roleInUse], mocks: { default: undefined, in_use: failure(409, 'iam.role_in_use') }",
			)}\nexport const listRoles = defineRoute({ audience: 'console', exceptions: [], method: 'GET', mocks: { default: [], invalid: failure(400, 'validation.invalid_payload') }, path: 'roles', summary: 'x', tag: 'Role' })\nexport const getRole = defineRoute({ audience: 'console', method: 'GET', mocks: { default: {} }, path: 'roles/{role_id}', summary: 'x', tag: 'Role' })`,
		})

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('takes any package but the libraries for a domain, where no domain has a manifest', async () => {
		const source = `import { iamExceptions } from '@acme/iam'\nimport { fieldExceptions } from '@turystack/fields'\n${route(
			"exceptions: [iamExceptions.roleInUse, fieldExceptions.invalid], mocks: { in_use: failure(409, 'iam.role_in_use') }",
		)}`
		const result = await run(contractRouteExceptions, {
			[FILE]: source,
		})

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining('`fieldExceptions.invalid`'),
		])
	})

	it('leaves a route built elsewhere, and one with no mocks, to the gate that runs the contract', async () => {
		const result = await run(contractRouteExceptions, {
			...DOMAIN,
			[FILE]: `defineRoute(options)\n${route("can: 'none'")}`,
		})

		expect(result.state).toBe('skipped')
	})

	it('reads only the route contracts beside the controllers', async () => {
		const result = await run(contractRouteExceptions, {
			'packages/contract/src/iam/role.contract.ts': route(
				"mocks: { default: undefined, in_use: failure(409, 'iam.role_in_use') }",
			),
		})

		expect(result.state).toBe('skipped')
	})
})

describe('contract-derived-mocks', () => {
	const FILE =
		'apps/api/src/controllers/console/iam/role/role.controller.contract.ts'

	it('flags a declared exception spelled as failure(), a derived denied and an undefined default', async () => {
		const result = await run(contractDerivedMocks, {
			[FILE]:
				"export const deleteRole = defineRoute({ audience: 'console', can: 'guarded', exceptions: [iamExceptions.roleInUse], impact: 'none', kind: 'delete', method: 'DELETE', mocks: { default: undefined, denied: failure(403, 'access.forbidden', 'No.'), in_use: failure(409, 'iam.role_in_use', 'In use.') }, path: 'roles/{role_id}', summary: 'Delete', tag: 'Role' })",
		})

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining('the kind derives denied'),
			expect.stringContaining('spells a declared exception'),
			expect.stringContaining(
				'default: undefined on a route without a response',
			),
		])
	})

	it('keeps what departs: a 403 without a kind, the auth audience, a code no exception declares, a response route', async () => {
		const result = await run(contractDerivedMocks, {
			[FILE]: [
				"export const listRoles = defineRoute({ audience: 'console', method: 'GET', mocks: { denied: failure(403, 'access.forbidden', 'No.') }, path: 'roles', response: roleListResponse, summary: 'x', tag: 'Role' })",
				"export const signIn = defineRoute({ audience: 'auth', exceptions: [iamExceptions.invalidCredentials], kind: 'create', method: 'POST', mocks: { denied: iamExceptions.invalidCredentials, expired: failure(401, 'oauth.invalid_grant', 'Expired.') }, path: 'sign-in', response: redirect, summary: 'x', tag: 'Session' })",
				"export const getRole = defineRoute({ audience: 'console', exceptions: [iamExceptions.roleUnavailable], kind: 'read', method: 'GET', mocks: { default: undefined, wrong: failure(409, 'iam.role_in_use', 'x') }, path: 'roles/{role_id}', response: roleItem, summary: 'x', tag: 'Role' })",
			].join('\n'),
		})

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('reads nothing of a route built elsewhere, one with no mocks, or exceptions held in a name', async () => {
		const result = await run(contractDerivedMocks, {
			[FILE]: [
				'defineRoute(options)',
				"defineRoute({ method: 'GET', response: roleItem })",
				"defineRoute({ exceptions: roleErrors, method: 'DELETE', mocks: { in_use: failure(409, 'iam.role_in_use', 'x') } })",
				"defineRoute({ exceptions: ['iam.role_in_use'], method: 'DELETE', mocks: { in_use: failure(409, 'iam.role_in_use', 'x') } })",
			].join('\n'),
		})

		expect(result.violations).toEqual([])
		expect(result.summary).toBe('3 route(s) inspected')
	})
})
