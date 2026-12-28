import { describe, expect, it } from 'vitest'

import { pagePermissionsComplete } from '@/checks/page-permissions.js'

type Files = Record<string, string>

const KEYS = [
	'console:invoice.read',
	'console:invoice.void',
	'console:invoice.mark_paid',
	'console:invoice.counter_sale',
	'console:member.invite',
	'console:member.remove',
	'console:profile.read',
	'console:organization.complete_setup',
	'console:session.switch',
]

const route = (key: string, method: string, path: string, name: string) =>
	`  @ACL(PERMISSION.console.${key}, {\n    requireOrganization: true,\n  })\n  @Route({\n    method: '${method}',\n    path: '${path}',\n  })\n  async ${name}() {}`

const CONTROLLER = `@Controller({
  prefix: 'console',
  tag: 'Invoice',
})
export class InvoiceController {
${[
	route('invoice.read', 'GET', 'invoices', 'list'),
	route('invoice.void', 'POST', 'invoices/:id::void', 'void'),
	route('invoice.mark_paid', 'POST', 'invoices/:id::mark-paid', 'markPaid'),
	route('invoice.counter_sale', 'POST', 'invoices::price', 'price'),
	route('member.invite', 'POST', 'members', 'invite'),
	route(
		'organization.complete_setup',
		'POST',
		'organizations/:id::complete-setup',
		'completeSetup',
	),
	route('session.switch', 'POST', 'sessions::switch', 'switch'),
	route('invoice.read', 'GET', 'invoices/:id', 'get'),
	route('profile.read', 'GET', 'profile', 'profile'),
	"  @ACL({\n    byQuery: 'action',\n    keys: {\n      invite: PERMISSION.console.member.invite,\n      remove: PERMISSION.console.member.remove,\n    },\n  })\n  @Route({\n    method: 'GET',\n    path: 'members/impact',\n  })\n  async impact() {}",
].join('\n\n')}
}`

const documentOf = (audience: string) => {
	const at = `/api/v1/${audience}`

	return JSON.stringify({
		components: {
			schemas: {
				PermissionKey: {
					enum: KEYS,
				},
			},
		},
		paths: {
			[`${at}/invoices`]: {
				get: {
					operationId: 'listInvoices',
					'x-access': 'permission',
				},
			},
			[`${at}/invoices/{invoice_id}`]: {
				get: {
					operationId: 'getInvoice',
					'x-access': 'permission',
				},
			},
			[`${at}/invoices/{invoice_id}:mark-paid`]: {
				post: {
					operationId: 'markInvoicePaid',
				},
			},
			[`${at}/invoices/{invoice_id}:void`]: {
				post: {
					operationId: 'voidInvoice',
				},
			},
			[`${at}/invoices:price`]: {
				post: {
					operationId: 'priceSale',
				},
			},
			[`${at}/members`]: {
				post: {
					operationId: 'inviteMember',
				},
			},
			[`${at}/members/impact`]: {
				get: {
					operationId: 'getMemberImpact',
					'x-access': 'permission',
				},
			},
			[`${at}/profile`]: {
				get: {
					operationId: 'getProfile',
					'x-access': 'permission',
				},
			},
			[`${at}/terms`]: {
				get: {
					operationId: 'listTerms',
					'x-access': 'public',
				},
			},
			[`${at}/organizations/{organization_id}:complete-setup`]: {
				post: {
					operationId: 'completeOrganizationSetup',
					'x-required-actions': [
						'organization_setup',
					],
				},
			},
			[`${at}/sessions:switch`]: {
				post: {
					operationId: 'switchSession',
				},
			},
		},
	})
}

const LIST =
	'apps/console/src/support/page-permissions/page-permissions.constants.ts'
const ROUTE = 'apps/console/src/routes/_app/finance/index.tsx'
const DESK = 'apps/console/src/features/finance/desk/desk.tsx'

const API: Files = {
	'apps/api/openapi/console.json': documentOf('console'),
	'apps/api/openapi/management.json': documentOf('management'),
	'apps/api/src/controllers/console/invoice.controller.ts': CONTROLLER,
	'apps/api/src/controllers/management/invoice.controller.ts':
		CONTROLLER.replace("prefix: 'console'", "prefix: 'management'"),
}

const listOf = (entries: string, before = '') =>
	`${before}export const PAGE_PERMISSIONS = {\n${entries}\n} as const satisfies Record<string, PagePermissionAreas>\n`

const sdk = (name: string, file: string) =>
	`import { ${name} } from '@/~sdk/invoice/${file}'\n`

const VOID = sdk('useVoidInvoice', 'void-invoice')

const FINANCE = listOf(
	"  '/finance': { entries: ['console:invoice.read', 'console:invoice.void'] },",
)

async function run(files: Files) {
	const project = {
		...API,
		...files,
	}

	return pagePermissionsComplete.run({
		changed: [],
		files: Object.keys(project),
		async read(file) {
			return project[file] ?? ''
		},
		workingDirectory: '/virtual',
	})
}

async function messages(files: Files) {
	const { violations } = await run(files)

	return violations.map(({ message }) => message)
}

describe('page-permissions-complete (PRM-8) — the writes of a web page', () => {
	const desk = (source: string, list = FINANCE): Files => ({
		[DESK]: source,
		[LIST]: list,
		[ROUTE]: "import { Desk } from '@/features/finance/desk/desk'\n",
	})

	it('passes when the list holds the key of every write the route reaches', async () => {
		const result = await run(desk(VOID))

		expect(result.state).toBe('pass')
	})

	it('names the page, the operation, its caller and the missing key', async () => {
		const result = await run(
			desk(`${VOID}${sdk('useMarkInvoicePaid', 'mark-invoice-paid')}`),
		)

		expect(result.violations).toHaveLength(1)
		expect(result.violations[0]).toMatchObject({
			file: LIST,
			line: 2,
			rule: 'PRM-8',
		})
		expect(result.violations[0]?.message).toContain('`markInvoicePaid`')
		expect(result.violations[0]?.message).toContain(DESK)
		expect(result.violations[0]?.message).toContain('console:invoice.mark_paid')
	})

	it('reads the operation itself as it reads its hook', async () => {
		expect(
			await messages(desk(sdk('markInvoicePaid', 'mark-invoice-paid'))),
		).toHaveLength(1)
	})

	it('follows a dynamic import, a relative one and a re-export', async () => {
		const files = desk(
			"const Paid = lazy(() =>\n  import(\n    './paid'\n  ),\n)\n",
		)

		expect(
			await messages({
				...files,
				'apps/console/src/features/finance/desk/paid.ts':
					"export { Pay } from './pay.js'\n",
				'apps/console/src/features/finance/desk/pay.tsx': sdk(
					'useMarkInvoicePaid',
					'mark-invoice-paid',
				),
			}),
		).toHaveLength(1)
	})

	it('tells one key of one page once, however many routes reach it', async () => {
		expect(
			await messages({
				...desk(sdk('useMarkInvoicePaid', 'mark-invoice-paid')),
				'apps/console/src/routes/_app/finance/$invoiceId.tsx':
					"import { Desk } from '@/features/finance/desk/desk'\n",
			}),
		).toHaveLength(1)
	})

	it('leaves out a type, a test, a read, a session write and an owed step', async () => {
		expect(
			await messages({
				...desk(
					[
						"import type { MarkInvoicePaidBody, markInvoicePaid } from '@/~sdk/invoice/mark-invoice-paid'\n",
						"import type { Paid } from './paid'\n",
						"type Module = typeof import('./paid')\n",
						sdk('useListInvoices', 'list-invoices'),
						sdk('useSwitchSession', 'switch-session'),
						sdk('useCompleteOrganizationSetup', 'complete-setup'),
					].join(''),
				),
				'apps/console/src/features/finance/desk/paid.tsx': sdk(
					'useMarkInvoicePaid',
					'mark-invoice-paid',
				),
				'apps/console/src/routes/_app/finance/index.test.tsx': sdk(
					'useMarkInvoicePaid',
					'mark-invoice-paid',
				),
			}),
		).toEqual([])
	})

	it('leaves out an operation the SDK config declares as a read', async () => {
		const files = desk(sdk('priceSale', 'price-sale'))

		expect(await messages(files)).toHaveLength(1)
		expect(
			await messages({
				...files,
				'apps/console/react-query-sdk.config.ts':
					"export default {\n  reads: [\n    'priceSale',\n  ],\n}\n",
			}),
		).toEqual([])
	})

	it('judges a route by the longest address of the list', async () => {
		const list = listOf(
			"  '/finance': ['console:invoice.void'],\n  '/finance/$invoiceId': ['console:invoice.read'],",
		)
		const calls = {
			'apps/console/src/routes/_app/finance/$invoiceId.edit.tsx': VOID,
			[LIST]: list,
			[ROUTE]: VOID,
		}

		const found = await messages(calls)

		expect(found).toHaveLength(1)
		expect(found[0]).toContain('`/finance/$invoiceId`')
	})

	it('names the page the list forgot, once per address', async () => {
		const result = await run({
			...desk(VOID),
			'apps/console/src/routes/_app/(sale)/orders.index.tsx': VOID,
			'apps/console/src/routes/_app/orders.tsx': `${VOID}${sdk('useMarkInvoicePaid', 'mark-invoice-paid')}`,
		})

		expect(result.violations).toHaveLength(1)
		expect(result.violations[0]).toMatchObject({
			file: 'apps/console/src/routes/_app/(sale)/orders.index.tsx',
			rule: 'PRM-8',
		})
		expect(result.violations[0]?.message).toContain('`/orders`')
		expect(result.violations[0]?.message).toContain('console:invoice.void')
	})

	it('names the home when it writes, and accepts it in the list', async () => {
		const home = {
			...desk(VOID),
			'apps/console/src/routes/_app/index.tsx': VOID,
		}

		expect(await messages(home)).toHaveLength(1)
		expect(
			await messages({
				...home,
				[LIST]: listOf(
					"  '/': ['console:invoice.void'],\n  '/finance': ['console:invoice.void'],",
				),
			}),
		).toEqual([])
	})

	it('does not take the frame of the app for the home the list holds', async () => {
		expect(
			await messages({
				...API,
				[LIST]: listOf("  '/': ['console:invoice.read'],"),
				'apps/console/src/routes/_app.tsx': VOID,
				'apps/console/src/routes/_app/index.tsx': '',
			}),
		).toEqual([])
	})

	it('leaves out of the list a frame, a session, an owed step, a read and a part', async () => {
		expect(
			await messages({
				...desk(VOID),
				'apps/console/src/routes/__root.tsx': VOID,
				'apps/console/src/routes/_app.tsx': VOID,
				'apps/console/src/routes/_app/-parts/pay.tsx': VOID,
				'apps/console/src/routes/_app/notifications.tsx': sdk(
					'useListInvoices',
					'list-invoices',
				),
				'apps/console/src/routes/callback.tsx': sdk(
					'useSwitchSession',
					'switch-session',
				),
				'apps/console/src/routes/organization-setup.tsx': sdk(
					'useCompleteOrganizationSetup',
					'complete-setup',
				),
			}),
		).toEqual([])
	})

	it('reads a list built from another constant of its file', async () => {
		expect(
			await messages(
				desk(
					VOID,
					listOf(
						"  '/finance': [...INVOICE],",
						"const INVOICE = ['console:invoice.void'] as const\n",
					),
				),
			),
		).toEqual([])
	})

	it('refuses a key the catalogue does not have, in any list of the file', async () => {
		const found = await messages(
			desk(
				VOID,
				`${FINANCE}export const SETTINGS_PERMISSIONS = {\n  plan: ['console:plan.fly'],\n}\n`,
			),
		)

		expect(found).toHaveLength(1)
		expect(found[0]).toContain('console:plan.fly')
	})

	it('asks for the list once, only when a page runs a gated write', async () => {
		const [file, source] = [
			ROUTE,
			VOID,
		]
		const found = await messages({
			'apps/console/src/routes/_app/orders.tsx': VOID,
			[file]: source,
		})

		expect(found).toHaveLength(1)
		expect(found[0]).toContain('no list of them')
		expect(
			await messages({
				[file]: sdk('useListInvoices', 'list-invoices'),
			}),
		).toEqual([])
	})

	it('has nothing to inspect without an app', async () => {
		expect((await run({})).state).toBe('skipped')
	})
})

describe('page-permissions-complete (PRM-8) — the menu', () => {
	const LAYOUT = 'apps/console/src/layouts/app-layout/app-layout.tsx'
	const item = (body: string) =>
		messages({
			[LAYOUT]: `const page = () => ({\n  icon,\n  label,\n  ${body}\n  to: '/finance',\n})\n`,
		})

	it.each([
		"deniedReason: t('nav.denied'),",
		'deniedReason,',
		"permission: 'console:invoice.read',",
		'disabledReason: access.reason,',
	])('refuses an item with %s', async (body) => {
		expect(await item(body)).toHaveLength(1)
	})

	it.each([
		"permissions: permissionsOf('/finance'),",
		'disabledReason: plan.reason,',
		'badge: { deniedReason },',
	])('accepts an item with %s', async (body) => {
		expect(await item(body)).toEqual([])
	})

	it('leaves alone the props a component takes apart', async () => {
		expect(
			await messages({
				[LAYOUT]:
					'function Item({ label, permission, to }: ItemProps) {\n  const { label, deniedReason, to } = page\n}\n',
			}),
		).toEqual([])
	})

	it('leaves alone an object that is no menu item', async () => {
		expect(
			await messages({
				[LAYOUT]:
					"const action = { label, permission: 'console:invoice.read' }\n",
			}),
		).toEqual([])
	})
})

describe('page-permissions-complete (PRM-8) — the native pages', () => {
	const IOS = 'apps/management/ios/App'
	const ANDROID = 'apps/management/android/src/main/kotlin/com/acme'
	const swiftList = (keys: string) =>
		`enum AccessPage: CaseIterable {\n    case invoices, team\n\n    var permissions: Set<PermissionKey> {\n        switch self {\n        case .invoices: [${keys}]\n        case .team: [\n            .consoleMemberInvite,\n        ]\n        }\n    }\n}\n`
	const kotlinList = (keys: string) =>
		`enum class AccessPage(vararg permissions: PermissionKey) {\n    Invoices(${keys}),\n    Team(PermissionKey.ConsoleMemberInvite);\n}\n`

	const app = (keys: { kotlin: string; swift: string }): Files => ({
		[`${ANDROID}/InvoiceRequests.kt`]:
			'suspend fun send() = client.mutation(api.invoice.voidInvoiceMutation(id))\n',
		[`${ANDROID}/support/AccessPage.kt`]: kotlinList(keys.kotlin),
		[`${IOS}/InvoiceRequests.swift`]:
			'func send() async throws { _ = try await environment.api.invoice.voidInvoice(id: id) }\n',
		[`${IOS}/Support/AccessPage.swift`]: swiftList(keys.swift),
	})

	const COMPLETE = app({
		kotlin:
			'PermissionKey.ConsoleInvoiceRead, PermissionKey.ConsoleInvoiceVoid',
		swift: '.consoleInvoiceRead, .consoleInvoiceVoid',
	})

	it('passes when a page lists every write the app runs', async () => {
		const result = await run(COMPLETE)

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('2 ')
	})

	it('names the write no page lists, on each platform', async () => {
		const found = await messages(
			app({
				kotlin: 'PermissionKey.ConsoleInvoiceRead',
				swift: '.consoleInvoiceRead',
			}),
		)

		expect(found).toHaveLength(2)
		expect(found.every((text) => text.includes('console:invoice.void'))).toBe(
			true,
		)
	})

	it('refuses a key the catalogue does not have', async () => {
		const found = await messages(
			app({
				kotlin: 'PermissionKey.ConsoleInvoiceVoid, PermissionKey.ConsoleFly',
				swift: '.consoleInvoiceVoid, .consoleFly',
			}),
		)

		expect(found).toHaveLength(2)
		expect(found[0]).toContain('catalogue')
	})

	it('leaves out a build output, a test and a comment', async () => {
		const call = 'api.invoice.markInvoicePaid(id)\n'

		expect(
			await messages({
				...COMPLETE,
				'apps/management/android/src/test/kotlin/PaidTest.kt': call,
				'apps/management/ios/AppTests/PaidTests.swift': call,
				'apps/management/ios/build/Paid.swift': call,
				[`${IOS}/Note.swift`]: `// ${call}`,
			}),
		).toEqual([])
	})

	it.each([
		[
			'iOS',
			[
				'ios',
			],
		],
		[
			'Android',
			[
				'android',
			],
		],
		[
			'both systems',
			[
				'ios',
				'android',
			],
		],
	])('names the app with no AccessPage: %s', async (_, missing) => {
		const files = Object.fromEntries(
			Object.entries(COMPLETE).filter(
				([file]) =>
					!(
						file.includes('AccessPage') &&
						missing.some((system) => file.includes(`/${system}/`))
					),
			),
		)
		const found = await messages(files)

		expect(found).toHaveLength(missing.length)
		expect(
			found.every((text) => text.includes('has no `enum AccessPage`')),
		).toBe(true)
	})

	it('asks for no AccessPage where every session holds the whole namespace', async () => {
		const files = {
			[`${ANDROID}/Paid.kt`]: 'api.invoice.voidInvoice(id)\n',
			[`${IOS}/Paid.swift`]: 'api.invoice.voidInvoice(id)\n',
		}

		expect(await messages(files)).toHaveLength(2)
		expect(
			(
				await run({
					...files,
					'package.json': JSON.stringify({
						turystack: {
							selfServiceNamespaces: [
								'console',
							],
						},
					}),
				})
			).state,
		).toBe('skipped')
	})

	it('asks for no AccessPage of an app the project does not have yet', async () => {
		expect(
			(
				await run({
					'apps/management/android/.gitkeep': '',
					'apps/management/ios/.gitkeep': '',
				})
			).state,
		).toBe('skipped')
	})

	it.each([
		[
			`${IOS}/Row.swift`,
			'let access: AccessPage?\nRow(title: a, disabledReason: route.access.flatMap { access.denial($0) }, id: b)\n',
		],
		[
			`${IOS}/Row.swift`,
			'Row(disabledReason: environment.access.denial(.team), id: b)\n',
		],
		[
			`${IOS}/Row.swift`,
			'var page: AccessPage { .team }\nRow(disabledReason: access.denial(subject.page))\n',
		],
		[
			`${ANDROID}/Row.kt`,
			'enum class R(val access: AccessPage? = null)\nRow(disabledReason = route.access?.let { environment.access.denial(it) }, id = b)\n',
		],
		[
			`${ANDROID}/Row.kt`,
			'Row(disabledReason = access.denial(AccessPage.Team))\n',
		],
	])('refuses an entry of %s locked by its page: %s', async (file, source) => {
		const found = await run({
			...COMPLETE,
			[file]: source,
		})

		expect(found.violations).toHaveLength(1)
		expect(found.violations[0]).toMatchObject({
			file,
			rule: 'PRM-8',
		})
	})

	it.each([
		[
			`${IOS}/Row.swift`,
			'let access: AccessPage?\nButton(disabledReason: environment.access.denial(.consoleInvoiceVoid) ?? reason(can.void), id: b)\n',
		],
		[
			`${IOS}/Row.swift`,
			'let access: AccessPage?\nif let denial = route.access.flatMap({ access.denial($0) }) { show(denial) }\n',
		],
		[
			`${ANDROID}/Row.kt`,
			'enum class R(val access: AccessPage? = null)\nButton(disabledReason = environment.access.denial(permission), id = b)\n',
		],
		[
			`${ANDROID}/Row.kt`,
			'Button(disabledReason = plan.reason)\n',
		],
	])('accepts %s: %s', async (file, source) => {
		expect(
			await messages({
				...COMPLETE,
				[file]: source,
			}),
		).toEqual([])
	})
})

describe('page-permissions-complete (PRM-8) — the reads a native app stops', () => {
	const IOS = 'apps/management/ios/App'
	const ANDROID = 'apps/management/android/src/main/kotlin/com/acme'
	const SWIFT_MAP = `${IOS}/Support/ReadAccess.swift`
	const KOTLIN_MAP = `${ANDROID}/support/ReadAccess.kt`

	const ROWS = {
		invoices: 'ConsoleInvoiceRead',
		'invoices/{invoice_id}': 'ConsoleInvoiceRead',
	}
	const swiftMap = (rows: Record<string, string>) =>
		`struct ReadAccess: Middleware {\n    private static let root = "/api/v1/management/"\n    static let permissions: [String: PermissionKey] = [\n        // "gone": .consoleGone,\n${Object.entries(
			rows,
		)
			.map(
				([path, key]) =>
					`        "${path}": .${key.charAt(0).toLowerCase()}${key.slice(1)},\n`,
			)
			.join(
				'',
			)}    ]\n\n    let headers = ["content-type": "application/json"]\n}\n`
	const kotlinMap = (rows: Record<string, string>) =>
		`class ReadAccess(private val access: TeamAccess) : Middleware {\n    companion object {\n        val permissions: Map<String, PermissionKey> = mapOf(\n${Object.entries(
			rows,
		)
			.map(([path, key]) => `            "${path}" to PermissionKey.${key},\n`)
			.join('')}        )\n    }\n}\n`

	const app = (
		swift: Record<string, string> = ROWS,
		kotlin: Record<string, string> = swift,
	): Files => ({
		[`${ANDROID}/Invoices.kt`]:
			'val list = client.infiniteQuery(environment.api.invoice.listInvoicesInfiniteQuery(limit = 20))\nval one = environment.api.invoice.getInvoice(id)\n',
		[`${ANDROID}/support/AccessPage.kt`]:
			'enum class AccessPage(vararg permissions: PermissionKey) {\n    Invoices(PermissionKey.ConsoleInvoiceRead);\n}\n',
		[`${IOS}/Invoices.swift`]:
			'let list = client.query(environment.api.invoice.listInvoicesQuery(limit: 20))\nlet one = try await environment.api\n    .invoice\n    .getInvoice(invoiceId: id)\n',
		[`${IOS}/Support/AccessPage.swift`]:
			'enum AccessPage {\n    case invoices\n\n    var permissions: Set<PermissionKey> {\n        switch self {\n        case .invoices: [.consoleInvoiceRead]\n        }\n    }\n}\n',
		[KOTLIN_MAP]: kotlinMap(kotlin),
		[SWIFT_MAP]: swiftMap(swift),
	})

	it('passes when every row is a read of the API with its permission', async () => {
		expect((await run(app())).violations).toEqual([])
	})

	it.each([
		[
			'a path the document does not have',
			'invoice',
			'ConsoleInvoiceRead',
			'is no `GET`',
		],
		[
			'a parameter by another name',
			'invoices/{id}',
			'ConsoleInvoiceRead',
			'is no `GET`',
		],
		[
			'a read the API opens to everyone',
			'terms',
			'ConsoleInvoiceRead',
			'asks for no permission',
		],
		[
			'a read several permissions open',
			'members/impact',
			'ConsoleMemberInvite',
			'one of several permissions',
		],
		[
			'another permission',
			'profile',
			'ConsoleInvoiceVoid',
			'console:profile.read',
		],
	])('refuses %s, on each system', async (_, path, key, text) => {
		const { violations } = await run(
			app({
				...ROWS,
				[path]: key,
			}),
		)

		expect(violations.map(({ file, line }) => `${file}:${line}`)).toEqual([
			`${KOTLIN_MAP}:6`,
			`${SWIFT_MAP}:7`,
		])
		expect(violations.every(({ message }) => message.includes(text))).toBe(true)
	})

	it('names the read with no row, where the app makes it', async () => {
		const { violations } = await run(
			app({
				invoices: 'ConsoleInvoiceRead',
			}),
		)

		expect(violations).toHaveLength(2)
		expect(violations.map(({ file }) => file).sort()).toEqual([
			`${ANDROID}/Invoices.kt`,
			`${IOS}/Invoices.swift`,
		])
		expect(violations[0]?.message).toContain('`getInvoice`')
		expect(violations[0]?.message).toContain('`invoices/{invoice_id}`')
	})

	it('asks for no row of a cache key, the own profile or a read several open', async () => {
		expect(
			await messages({
				...app({
					invoices: 'ConsoleInvoiceRead',
				}),
				[`${ANDROID}/Invoices.kt`]:
					'client.set(api.invoice.getInvoiceQuery(id).key, invoice)\n',
				[`${IOS}/Invoices.swift`]:
					'client.set(api.invoice.getInvoiceQuery(id: id).key, invoice)\napi.profile.getProfileQuery()\napi.member.getMemberImpactQuery()\n',
			}),
		).toEqual([])
	})

	it('names the row one system has and the other does not', async () => {
		const files = app(ROWS, {
			invoices: 'ConsoleInvoiceRead',
		})
		const { violations } = await run({
			...files,
			[`${ANDROID}/Invoices.kt`]: 'val nothing = 1\n',
		})

		expect(violations).toHaveLength(1)
		expect(violations[0]?.file).toBe(KOTLIN_MAP)
		expect(violations[0]?.message).toContain('Android')
	})

	it('names the system with no map, and judges none when neither has it', async () => {
		const { [KOTLIN_MAP]: _kotlin, ...swiftOnly } = app()
		const { [SWIFT_MAP]: _swift, ...none } = swiftOnly
		const found = await messages(swiftOnly)

		expect(found).toHaveLength(1)
		expect(found[0]).toContain('the Android app has no `ReadAccess`')
		expect(await messages(none)).toEqual([])
	})

	it('refuses a map it cannot read', async () => {
		const found = await messages({
			...app(),
			[SWIFT_MAP]:
				'struct ReadAccess {\n    static let permissions = Generated.reads\n}\n',
		})

		expect(found).toHaveLength(1)
		expect(found[0]).toContain('no readable `permissions`')
	})
})
