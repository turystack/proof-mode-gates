import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { audienceLists, audiencesOf } from '@/checks/audience-lists.js'

type Project = Record<string, string>

function contextOf(files: Project): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

const route = (audience: string) =>
	`export const routes = [\n  defineRoute({\n    audience: '${audience}',\n    method: 'GET',\n    operationId: 'getProfile',\n    path: 'profile',\n  }),\n]`

const project = (edit: (files: Project) => void = () => undefined): Project => {
	const files: Project = {
		'apps/api/e2e/support/harness.ts':
			"const ORIGINS = {\n  checkout: 'CHECKOUT_ORIGIN',\n  console: 'CONSOLE_ORIGIN',\n  // turystack:audience-e2e-origins\n} as const\n",
		'apps/api/src/app.module.ts':
			"OAuthModule.register((config) => ({\n  clients: oauthClients({\n    checkout: config.get('CHECKOUT_ORIGIN'),\n    console: config.get('CONSOLE_ORIGIN'),\n    // turystack:audience-origins\n  }),\n}))\n",
		'apps/api/src/contract/contract.ts':
			"export const contract = defineContract({\n  audiences: [\n    'webhooks',\n  ],\n  routes: [],\n  title: 'Pets',\n})\n",
		'apps/api/src/controllers/checkout/iam/profile/profile.controller.contract.ts':
			route('checkout'),
		'apps/api/src/controllers/console/iam/profile/profile.controller.contract.ts':
			route('console'),
		'apps/api/src/controllers/member/iam/profile/profile.controller.contract.ts':
			route('member'),
		'apps/api/src/main.ts':
			"await Server.create(AppModule, (config) => ({\n  projects: [\n    { name: 'checkout', prefix: 'checkout', title: 'Checkout API' },\n    { name: 'console', prefix: 'console', title: 'Console API' },\n    { name: 'member', prefix: 'member', title: 'Member API' },\n    { name: 'webhooks', prefix: 'webhooks', title: 'Webhooks API' },\n  ],\n}))\n",
		'domains/iam/src/entities/permission/permission.constants.ts':
			"export const CLIENTS_WITHOUT_OAUTH = [\n  'member_app',\n] as const\n\nexport const PERMISSIONS: PermissionSeed[] = [\n  {\n    audience: 'console',\n    key: PERMISSION.console.profile.read,\n  },\n  {\n    audience: 'customer',\n    key: PERMISSION.customer.profile.read,\n  },\n]\n\nexport const AUDIENCE_ACCESS = {\n  checkout: {\n    clients: [\n      'checkout',\n    ],\n    permissions: 'customer',\n  },\n  console: {\n    clients: [\n      'console',\n    ],\n    permissions: 'console',\n  },\n  member: {\n    clients: [\n      'member_app',\n    ],\n    permissions: 'customer',\n  },\n  test: {\n    public: true,\n  },\n  webhooks: {\n    public: true,\n  },\n  // turystack:audience-access\n} as const satisfies Record<string, AudienceAccess>\n",
		'packages/database/src/database.enums.ts':
			"export const SESSION_CLIENTS = [\n  'console',\n  'checkout',\n  // turystack:audience-enum\n] as const\n\nexport const SHARED_PERMISSION_NAMESPACES = [\n  'customer',\n] as const\n\nexport const AUDIENCES = [\n  'auth',\n  ...SESSION_CLIENTS,\n  ...SHARED_PERMISSION_NAMESPACES,\n] as const\n",
		'packages/oauth-clients/src/clients.constants.ts':
			"export const CLIENTS = {\n  checkout: {\n    callbackPath: '/callback',\n    organizationKind: null,\n  },\n  console: {\n    callbackPath: '/callback',\n    organizationKind: 'customer',\n  },\n} satisfies Record<string, OAuthClientConfig>\n",
	}

	edit(files)

	return files
}

async function findings(files: Project): Promise<string[]> {
	const result = await audienceLists.run(contextOf(files))

	return result.violations.map(
		(violation) => `${violation.file}: ${violation.message}`,
	)
}

describe('gate:audience-lists', () => {
	it('passes every list that agrees, an audience declared ahead of its routes and the test audience included', async () => {
		const result = await audienceLists.run(contextOf(project()))

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('reads the origins in the module that registers the OAuth server, wherever it is', async () => {
		const found = await findings(
			project((files) => {
				files['apps/api/src/modules/platform/oauth.module.ts'] = (
					files['apps/api/src/app.module.ts'] ?? ''
				).replace("    checkout: config.get('CHECKOUT_ORIGIN'),\n", '')
				files['apps/api/src/app.module.ts'] =
					'@Module({ imports: [OAuthPlatformModule] })\nexport class AppModule {}\n'
			}),
		)

		expect(found).toEqual([
			'apps/api/src/modules/platform/oauth.module.ts: tells the OAuth server no origin for the `checkout` client the registry holds',
		])
	})

	it('asks no web origin of an installed app, and still asks its session', async () => {
		const found = await findings(
			project((files) => {
				const registry = 'packages/oauth-clients/src/clients.constants.ts'

				files[registry] = (files[registry] ?? '').replace(
					'} satisfies',
					"  courier: {\n    organizationKind: 'customer',\n    platform: 'native',\n  },\n} satisfies",
				)
			}),
		)

		expect(found.some((message) => /no origin for/.test(message))).toBe(false)
		expect(
			found.some((message) =>
				message.includes('records no session for the `courier` client'),
			),
		).toBe(true)
	})

	it('reads the audience of the route, never one a mock answers', async () => {
		expect(
			await findings(
				project((files) => {
					const file =
						'apps/api/src/controllers/console/iam/profile/profile.controller.contract.ts'

					files[file] = (files[file] ?? '').replace(
						"    method: 'GET',",
						"    method: 'GET',\n    mocks: { default: { role: { audience: 'platform' } } },",
					)
				}),
			),
		).toEqual([])
	})

	it('names an audience main.ts publishes no project for, and a project nothing serves', async () => {
		expect(
			await findings(
				project((files) => {
					files['apps/api/src/main.ts'] = (files['apps/api/src/main.ts'] ?? '')
						.replace(
							"    { name: 'member', prefix: 'member', title: 'Member API' },\n",
							'',
						)
						.replace(
							'  ],\n',
							"    { name: 'partner', prefix: 'partner', title: 'Partner API' },\n  ],\n",
						)
				}),
			),
		).toEqual([
			'apps/api/src/main.ts: publishes no project for the `member` audience the contract serves — it would have no OpenAPI document nor reference',
			'apps/api/src/main.ts: publishes a `partner` project the contract does not serve — declare its routes, or the audience ahead of them in defineContract({ audiences })',
		])
	})

	it('names an audience the access declaration forgot, and one it declares that nothing serves', async () => {
		expect(
			await findings(
				project((files) => {
					const path =
						'domains/iam/src/entities/permission/permission.constants.ts'

					files[path] = (files[path] ?? '').replace(
						'  webhooks: {\n    public: true,\n  },\n',
						'  partner: {\n    public: true,\n  },\n',
					)
				}),
			),
		).toEqual([
			'domains/iam/src/entities/permission/permission.constants.ts: AUDIENCE_ACCESS declares nothing for the `webhooks` audience the API serves — AccessModule refuses to boot on it',
			'domains/iam/src/entities/permission/permission.constants.ts: AUDIENCE_ACCESS declares a `partner` audience the API does not serve',
		])
	})

	it('names every list of clients that drifted from the registry', async () => {
		expect(
			await findings(
				project((files) => {
					files['packages/database/src/database.enums.ts'] =
						"export const SESSION_CLIENTS = [\n  'console',\n] as const\n\nexport const AUDIENCES = [\n  'auth',\n  'checkout',\n  'customer',\n  ...SESSION_CLIENTS,\n] as const\n"
					files['apps/api/e2e/support/harness.ts'] =
						"const ORIGINS = {\n  checkout: 'CHECKOUT_ORIGIN',\n  console: 'CONSOLE_ORIGIN',\n  partner: 'PARTNER_ORIGIN',\n} as const\n"
				}),
			),
		).toEqual([
			'packages/database/src/database.enums.ts: records no session for the `checkout` client the registry holds',
			'apps/api/e2e/support/harness.ts: names a `partner` client the registry (packages/oauth-clients/src/clients.constants.ts) does not hold',
		])
	})

	it('names a registered client no audience serves, where audiences name their clients', async () => {
		expect(
			await findings(
				project((files) => {
					const path =
						'domains/iam/src/entities/permission/permission.constants.ts'

					files[path] = (files[path] ?? '').replace(
						"      'checkout',\n",
						"      'checkout_app',\n",
					)
				}),
			),
		).toEqual([
			'domains/iam/src/entities/permission/permission.constants.ts: the `checkout` client is served by no audience in AUDIENCE_ACCESS — its sessions are refused everywhere, or reach more than its app',
			'domains/iam/src/entities/permission/permission.constants.ts: AUDIENCE_ACCESS names a `checkout_app` client the registry does not hold and CLIENTS_WITHOUT_OAUTH does not list — a misspelled client, or one nobody registered',
		])
	})

	it('names a client no registry holds and CLIENTS_WITHOUT_OAUTH does not list, and one the list keeps after it was registered', async () => {
		const path = 'domains/iam/src/entities/permission/permission.constants.ts'

		expect(
			await findings(
				project((files) => {
					files[path] = (files[path] ?? '').replace(
						"  'member_app',\n] as const",
						"  'checkout',\n] as const",
					)
				}),
			),
		).toEqual([
			`${path}: AUDIENCE_ACCESS names a \`member_app\` client the registry does not hold and CLIENTS_WITHOUT_OAUTH does not list — a misspelled client, or one nobody registered`,
			`${path}: CLIENTS_WITHOUT_OAUTH still lists \`checkout\`, which the registry now holds — take it off the list`,
		])
	})

	it('names a namespace PERMISSIONS seeds that the AUDIENCES enum lacks, and a value of it that is neither', async () => {
		const path = 'packages/database/src/database.enums.ts'

		expect(
			await findings(
				project((files) => {
					files[path] = (files[path] ?? '').replace(
						"  'customer',\n] as const",
						"  'partner',\n] as const",
					)
				}),
			),
		).toEqual([
			`${path}: AUDIENCES holds no \`customer\`, the namespace of keys PERMISSIONS seeds — the permission column refuses them`,
			`${path}: AUDIENCES holds \`partner\`, which is no namespace of PERMISSIONS and no client`,
		])
	})

	it('finds each list in the enum file of its domain, and says when one is nowhere', async () => {
		const whole = 'packages/database/src/database.enums.ts'
		const split = (iam: string, edit: (source: string) => string) =>
			project((files) => {
				files['packages/database/src/schema/billing.enums.ts'] =
					"export const INVOICE_STATUSES = [\n  'open',\n] as const\n"
				files['packages/database/src/schema/iam.ts'] = ''
				files[iam] = edit(files[whole] ?? '')
				delete files[whole]
			})
		const iam = 'packages/database/src/schema/iam.enums.ts'

		expect(await findings(split(iam, (source) => source))).toEqual([])
		expect(
			await findings(
				split(iam, (source) => source.replace("  'checkout',\n", '')),
			),
		).toContain(
			`${iam}: records no session for the \`checkout\` client the registry holds`,
		)
		expect(
			(
				await findings(
					split('packages/database/src/lists/iam.ts', (source) => source),
				)
			).join('\n'),
		).toContain('no enum file of the database exports SESSION_CLIENTS')
	})

	it('is skipped, never green, in a repository that keeps none of the lists', async () => {
		const result = await audienceLists.run(contextOf({}))

		expect(result.state).toBe('skipped')
	})

	it('reads one audience per route, and every one of a file that builds its routes another way', () => {
		expect(audiencesOf(`${route('console')}\n${route('member')}`)).toEqual([
			'console',
			'member',
		])
		expect(audiencesOf('defineRoute(options)')).toEqual([])
		expect(
			audiencesOf(
				"routeOf({ audience: 'console' })\nrouteOf({ audience: 'member' })",
			),
		).toEqual([
			'console',
			'member',
		])
	})

	it('names every audience when main.ts publishes no projects at all', async () => {
		const found = await findings(
			project((files) => {
				files['apps/api/src/main.ts'] = 'await Server.create(AppModule)\n'
			}),
		)

		expect(found).toEqual(
			[
				'checkout',
				'console',
				'member',
				'webhooks',
			].map((audience) =>
				expect.stringContaining(
					`publishes no project for the \`${audience}\` audience`,
				),
			),
		)
	})

	it('names a client two audiences serve', async () => {
		const path = 'domains/iam/src/entities/permission/permission.constants.ts'

		expect(
			await findings(
				project((files) => {
					files[path] = (files[path] ?? '').replace(
						"      'member_app',\n    ],",
						"      'console',\n    ],",
					)
				}),
			),
		).toEqual([
			`${path}: the \`console\` client is served by 2 audiences (console, member) in AUDIENCE_ACCESS — its sessions are refused everywhere, or reach more than its app`,
		])
	})

	it('judges no list a project does not keep', async () => {
		const registry = 'packages/oauth-clients/src/clients.constants.ts'
		const alone = await audienceLists.run(
			contextOf({
				[registry]: project()[registry] ?? '',
			}),
		)
		const empty = await findings(
			project((files) => {
				files['apps/api/e2e/support/harness.ts'] = 'export {}'
				files['apps/api/src/app.module.ts'] = 'export class AppModule {}'
				files['packages/database/src/database.enums.ts'] =
					'export const AUDIENCES = [...AUDIENCES, ...UNKNOWN] as const'
				files['domains/iam/src/entities/permission/permission.constants.ts'] =
					'export const PERMISSIONS = []\nexport const AUDIENCE_ACCESS = { checkout: {}, console: {}, member: {}, webhooks: {} }'
			}),
		)

		expect(alone.state).toBe('skipped')
		expect(empty).toEqual([])
	})

	it('asks for the registration of a client even where no list of pending ones is kept', async () => {
		const path = 'domains/iam/src/entities/permission/permission.constants.ts'

		expect(
			await findings(
				project((files) => {
					files[path] = (files[path] ?? '').replace(
						'export const CLIENTS_WITHOUT_OAUTH',
						'const PENDING',
					)
				}),
			),
		).toEqual([
			`${path}: AUDIENCE_ACCESS names a \`member_app\` client the registry does not hold and CLIENTS_WITHOUT_OAUTH does not list — a misspelled client, or one nobody registered`,
		])
	})
})
