import type { Check, CheckContext, Violation } from '@/types.js'

import {
	controllerPathOf,
	joined,
	routesOf,
} from '@/checks/action-permission.js'
import { conclude, lineOf } from '@/checks/conclude.js'
import { resolveImport } from '@/checks/contracts.js'
import { codeOf as nativeCodeOf } from '@/checks/mobile.js'
import { projectDecisions } from '@/checks/project-decisions.js'
import { isTestFile, isTestSupport } from '@/checks/project-source.js'
import {
	closeOf,
	importsOf,
	objectEntries,
	type Scanned,
	scan,
} from '@/checks/source.js'

/**
 * `PRM-8` — a page is offered to whoever holds one of its permissions, so the
 * list of a page holds the permission of every write the page can run.
 *
 * The list is a file of a fixed name, so this check finds it with no
 * configuration:
 *
 * - web: `apps/<app>/src/support/page-permissions/page-permissions.constants.ts`,
 *   `export const PAGE_PERMISSIONS = { '<address>': … }`, every key a literal
 *   `'<audience>:<resource>.<verb>'` of this file, grouped by area or not;
 * - native: `enum AccessPage` (`Support/AccessPage.swift`,
 *   `support/AccessPage.kt`), its keys the generated `PermissionKey`. Beside
 *   it, `ReadAccess.permissions` (`Support/ReadAccess.swift`,
 *   `support/ReadAccess.kt`): the path of each read of the app → the one
 *   permission it asks for, which ends on the device the read a role does not
 *   have.
 *
 * A write is an operation of `apps/api/openapi/<app>.json` that is not a `GET`
 * and does not merely compute (`quote…`, `preview…`, or named in the `reads` of
 * an app's `react-query-sdk.config.ts`). The document says an operation is
 * gated and never by which key, so the key is the `@ACL` of the controller
 * that serves its method and path; an operation whose key is not one readable
 * key is not judged. The person's own profile and sessions
 * (`<audience>:profile.*`, `<audience>:session.*`) are the frame's, in every
 * page, so no page is offered for them and their writes are not judged; nor is
 * the write of a step a person still owes (`x-required-actions` names it),
 * shown before any page; nor one of a namespace every session holds whole
 * (`turystack.selfServiceNamespaces`), where no role grants a piece.
 *
 * The reads of a page are left out of its list on purpose: whether a read is a
 * section of the page or fills the options of a field is not in the code.
 */

const RULE = 'PRM-8'
const LIST_NAME = 'PAGE_PERMISSIONS'
const LIST_FILE = 'support/page-permissions/page-permissions.constants.ts'
const ROUTE_FILE = /^(apps\/[^/]+)\/src\/routes\/(.+)\.tsx$/
const CONTROLLER_FILE = /^apps\/api\/src\/controllers\/.+\.controller\.ts$/
const CONTROLLER_PREFIX =
	/@Controller\s*\(\s*\{[^}]*\bprefix\s*:\s*['"]([^'"]+)['"]/
const SDK_CONFIG = /^apps\/[^/]+\/react-query-sdk\.config\.ts$/
const SDK_MODULE = /(?:^|\/)~sdk\//
const PERMISSION_LITERAL = /^['"`]([\w-]+:[\w-]+\.[\w-]+)['"`]$/
const COMPUTES = /^(?:quote|preview)(?=[A-Z])/
/** The person's own profile and sessions: in every page, so no page is offered for them. */
const SELF_SERVICE = /^[\w-]+:(?:profile|session)\./
const API_VERSION = /^\/?(?:api\/)?v\d+\//

const LAYOUT_FILE = /^(?:apps|packages)\/[^/]+\/src\/layouts\/.+\.tsx$/
const LOCKING_KEY =
	/\b(?:deniedReason|disabledReason|permission)\b(?=\s*[:,}])/g
const PERMISSION_REASON = /denied|denial|permission|access|\bcan\s*\(/i

const NATIVE_FILE = /^apps\/([^/]+)\/(ios|android)\/.+\.(?:swift|kt)$/
const NATIVE_ASIDE =
	/(?:^|\/)(?:\.build|build|DerivedData|[^/]*Tests|test|androidTest)\//
const NATIVE_LIST = /\benum\s+(?:class\s+)?AccessPage\b/
const NATIVE_READS = /\b(?:actor|class|enum|object|struct)\s+ReadAccess\b/
const PLATFORM_NAME: Record<string, string> = {
	android: 'Android',
	ios: 'iOS',
}

type Operation = {
	method: string
	path: string
}

/** A read of the document, by the path it publishes. */
type Read = {
	/** The document says the operation asks for a permission. */
	isGated: boolean
	operationId?: string
	/** What its `@ACL` asks for: one, one of several, or none when it is not readable. */
	permissions: readonly string[]
}

type Audience = {
	/** Every permission the document publishes. */
	catalogue: ReadonlySet<string>
	/** Every `GET`, by its path without the version (`console/invoices/{invoice_id}`). */
	reads: ReadonlyMap<string, Read>
	/** The permission of each write, by its `operationId`. */
	writes: ReadonlyMap<string, string>
}

/** One address and its verb, whoever wrote it: a parameter's name aside. */
function addressOf({ method, path }: Operation): string {
	const shape = path
		.replace(API_VERSION, '')
		.replace(/^\/+/, '')
		.replace(/\{\w+\}/g, '{}')
		.replace(/::/g, '\n')
		.replace(/(^|\/):\w+/g, '$1{}')
		.replaceAll('\n', ':')

	return `${method.toUpperCase()} ${shape}`
}

/**
 * The permissions of every gated address of the API, from its controllers: one,
 * the several of a `{ byQuery, keys }`, or none when a key is not readable.
 */
async function permissionsByAddress(
	context: CheckContext,
): Promise<Map<string, string[]>> {
	const found = new Map<string, string[]>()

	for (const file of context.files) {
		if (!CONTROLLER_FILE.test(file)) {
			continue
		}

		const source = await context.read(file)
		const prefix = joined(
			CONTROLLER_PREFIX.exec(source)?.[1] ?? '',
			controllerPathOf(source),
		)

		for (const { fixed, map, method, path } of routesOf(source)) {
			const keys = map
				? [
						...map.values(),
					]
				: [
						fixed,
					]
			const permissions = keys.flatMap((key) =>
				key ? `${key.namespace}:${key.resource}.${key.action}` : [],
			)
			const isReadable = permissions.length === keys.length

			found.set(
				addressOf({
					method,
					path: joined(prefix, path),
				}),
				isReadable
					? [
							...new Set(permissions),
						]
					: [],
			)
		}
	}

	return found
}

/** The operations a project declares as reads although they are not a `GET`. */
async function declaredReads(context: CheckContext): Promise<Set<string>> {
	const reads = new Set<string>()

	for (const file of context.files.filter((name) => SDK_CONFIG.test(name))) {
		const source = await context.read(file)
		const { code, literals } = scan(source)

		for (const match of code.matchAll(/\breads\s*:\s*\[/g)) {
			const open = match.index + match[0].length - 1
			const close = closeOf(code, open)

			for (const literal of literals) {
				if (literal.start > open && literal.end <= close) {
					reads.add(literal.text.slice(1, -1))
				}
			}
		}
	}

	return reads
}

/** What the document of an audience publishes, or nothing when there is none. */
async function audienceOf(
	context: CheckContext,
	name: string,
	api: {
		computes: ReadonlySet<string>
		permissions: ReadonlyMap<string, string[]>
		selfService: ReadonlySet<string>
	},
): Promise<Audience | undefined> {
	const file = `apps/api/openapi/${name}.json`

	if (!context.files.includes(file)) {
		return undefined
	}

	const document = JSON.parse(await context.read(file)) as {
		components?: {
			schemas?: {
				PermissionKey?: {
					enum?: string[]
				}
			}
		}
		paths?: Record<
			string,
			Record<
				string,
				{
					operationId?: string
					'x-access'?: string
					'x-required-actions'?: string | string[]
				}
			>
		>
	}
	const catalogue = document.components?.schemas?.PermissionKey?.enum

	if (!catalogue) {
		return undefined
	}

	const reads = new Map<string, Read>()
	const writes = new Map<string, string>()

	for (const [path, item] of Object.entries(document.paths ?? {})) {
		for (const [method, operation] of Object.entries(item)) {
			const { operationId } = operation
			// The step a person still owes is shown before any page.
			const isOwedStep = Array.isArray(operation['x-required-actions'])
			const permissions =
				api.permissions.get(
					addressOf({
						method,
						path,
					}),
				) ?? []
			const [permission] = permissions.length === 1 ? permissions : []
			const isEveryones =
				permission !== undefined &&
				(SELF_SERVICE.test(permission) ||
					api.selfService.has(permission.split(':')[0]))
			const isWrite =
				operationId !== undefined &&
				method !== 'get' &&
				!isOwedStep &&
				!COMPUTES.test(operationId) &&
				!api.computes.has(operationId)

			if (method === 'get') {
				reads.set(path.replace(API_VERSION, ''), {
					isGated: operation['x-access'] === 'permission',
					operationId,
					permissions,
				})
			}

			if (isWrite && permission && !isEveryones) {
				writes.set(operationId, permission)
			}
		}
	}

	return {
		catalogue: new Set(catalogue),
		reads,
		writes,
	}
}

type PageList = {
	/** The permissions a page holds, by its address. */
	pages: Map<
		string,
		{
			line: number
			permissions: Set<string>
		}
	>
	/** Every permission the file writes, whichever list it is in. */
	written: Array<{
		line: number
		permission: string
	}>
}

/** The names a list may use although they hold no permission. */
const LITERAL_WORDS = /^(?:as|const)$/

/** What a value of the list holds, another constant of the file included. */
function permissionsIn(
	scanned: Scanned,
	range: readonly [
		number,
		number,
	],
	seen: ReadonlySet<string> = new Set(),
): Set<string> {
	const { code, literals } = scanned
	const [start, end] = range
	const found = new Set<string>()

	for (const literal of literals) {
		const permission = PERMISSION_LITERAL.exec(literal.text)?.[1]

		if (permission && literal.start >= start && literal.end <= end) {
			found.add(permission)
		}
	}

	for (const match of code
		.slice(start, end)
		.matchAll(/(?<![\w$]|(?<!\.\.)\.)[A-Za-z_$][\w$]*(?!\s*:)/g)) {
		const name = match[0]

		if (seen.has(name) || LITERAL_WORDS.test(name)) {
			continue
		}

		const declaration = new RegExp(
			`\\bconst\\s+${name.replaceAll('$', '\\$')}\\b[^=]*=\\s*(?=[[{])`,
		).exec(code)

		if (!declaration) {
			continue
		}

		const open = declaration.index + declaration[0].length

		for (const permission of permissionsIn(
			scanned,
			[
				open,
				closeOf(code, open),
			],
			new Set([
				...seen,
				name,
			]),
		)) {
			found.add(permission)
		}
	}

	return found
}

function pageListOf(source: string): PageList | undefined {
	const scanned = scan(source)
	const { code, literals } = scanned
	const declaration = new RegExp(
		`\\bexport\\s+const\\s+${LIST_NAME}\\b[^=]*=\\s*(?=\\{)`,
	).exec(code)

	if (!declaration) {
		return undefined
	}

	const pages: PageList['pages'] = new Map()
	const open = declaration.index + declaration[0].length

	for (const { key, offset, value } of objectEntries(source, code, open)) {
		if (key?.startsWith('/')) {
			pages.set(key, {
				line: lineOf(source, offset),
				permissions: permissionsIn(scanned, value),
			})
		}
	}

	return {
		pages,
		written: literals.flatMap(({ start, text }) => {
			const permission = PERMISSION_LITERAL.exec(text)?.[1]

			return permission
				? [
						{
							line: lineOf(source, start),
							permission,
						},
					]
				: []
		}),
	}
}

/** `_app/catalog/$productId/edit` → `/catalog/$productId/edit`. */
function addressOfRoute(name: string): string {
	const segments = name
		.split(/[/.]/)
		.filter((segment) => !/^(?:_.*|\(.*\)|index|route)$/.test(segment))
		.map((segment) => segment.replace(/_$/, ''))

	return `/${segments.join('/')}`
}

/** A route file that is a frame around pages (`__root`, `_app`), or no route (`-parts/`). */
function isNoPage(name: string): boolean {
	const segments = name.split(/[/.]/).filter((segment) => segment !== 'route')

	return (
		segments.some((segment) => segment.startsWith('-')) ||
		segments.at(-1)?.startsWith('_') === true
	)
}

/** The page of the list an address belongs to: the longest one it starts with. */
function pageOf(
	address: string,
	pages: ReadonlyMap<string, unknown>,
): string | undefined {
	return [
		...pages.keys(),
	]
		.filter((page) => address === page || address.startsWith(`${page}/`))
		.sort((left, right) => right.length - left.length)[0]
}

const DYNAMIC_IMPORT = /(?<!\btypeof\s+)\bimport\s*\(\s*(?=['"`])/g
const RE_EXPORT = /\bexport\s+(?!type\b)(?:\*|\{)[^;]*?\bfrom\s*(?=['"])/g

/** Every module a file runs, a type-only import aside. */
export function modulesRunBy(scanned: Scanned, source: string): string[] {
	const { code, literals } = scanned
	const modules = importsOf(source, scanned)
		.filter(({ typeOnly }) => !typeOnly)
		.map(({ module }) => module)

	for (const pattern of [
		DYNAMIC_IMPORT,
		RE_EXPORT,
	]) {
		for (const match of code.matchAll(pattern)) {
			const start = match.index + match[0].length
			const literal = literals.find((candidate) => candidate.start === start)

			if (literal) {
				modules.push(literal.text.slice(1, -1))
			}
		}
	}

	return modules
}

type WebModule = {
	/** The files of the app it runs. */
	reaches: string[]
	/** The writes it names, by `operationId`. */
	writes: string[]
}

/** Reads a module of one app once, whichever page asks for it. */
function webReader(
	context: CheckContext,
	app: string,
	writes: ReadonlyMap<string, string>,
) {
	const files = new Set(context.files)
	const known = new Map<string, WebModule>()

	function landingOf(from: string, specifier: string): string | undefined {
		const isOwn = specifier.startsWith('@/') || specifier.startsWith('.')

		if (!isOwn || SDK_MODULE.test(specifier)) {
			return undefined
		}

		const path = (
			specifier.startsWith('@/')
				? `${app}/src/${specifier.slice('@/'.length)}`
				: resolveImport(from, specifier)
		).replace(/\.js$/, '')

		return [
			path,
			`${path}.tsx`,
			`${path}.ts`,
			`${path}/index.ts`,
			`${path}/index.tsx`,
		].find((candidate) => files.has(candidate) && /\.tsx?$/.test(candidate))
	}

	return async function moduleOf(file: string): Promise<WebModule> {
		const read = known.get(file)

		if (read) {
			return read
		}

		const source = await context.read(file)
		const scanned = scan(source)
		const named = importsOf(source, scanned)
			.filter(({ module, typeOnly }) => !typeOnly && SDK_MODULE.test(module))
			.map(({ imported }) =>
				imported.replace(/^use([A-Z])/, (_, letter: string) =>
					letter.toLowerCase(),
				),
			)
		const module = {
			reaches: modulesRunBy(scanned, source).flatMap(
				(specifier) => landingOf(file, specifier) ?? [],
			),
			writes: named.filter((operationId) => writes.has(operationId)),
		}

		known.set(file, module)

		return module
	}
}

/** The writes a route reaches, each with the file that names it. */
async function writesReachedFrom(
	route: string,
	moduleOf: (file: string) => Promise<WebModule>,
): Promise<Map<string, string>> {
	const reached = new Map<string, string>()
	const seen = new Set([
		route,
	])

	for (const file of seen) {
		const { reaches, writes } = await moduleOf(file)

		for (const operationId of writes) {
			if (!reached.has(operationId)) {
				reached.set(operationId, file)
			}
		}

		for (const next of reaches) {
			seen.add(next)
		}
	}

	return reached
}

const unknownPermission = (permission: string, app: string) =>
	`\`${permission}\` is not in the catalogue of ${app} (\`PermissionKey\` of its OpenAPI document) — nobody holds it, so it opens nothing; remove it or name the permission that exists`

async function webAppViolations(
	context: CheckContext,
	app: string,
	audience: Audience,
	routes: ReadonlyArray<{
		address: string
		file: string
		isPage: boolean
	}>,
): Promise<Violation[]> {
	const file = `${app}/src/${LIST_FILE}`
	const moduleOf = webReader(context, app, audience.writes)
	const list = context.files.includes(file)
		? pageListOf(await context.read(file))
		: undefined

	if (!list) {
		for (const route of routes) {
			const [write] = await writesReachedFrom(route.file, moduleOf)

			if (write) {
				return [
					{
						file: route.file,
						message: `${app} has pages that ask for a permission (\`${write[0]}\` asks for \`${audience.writes.get(write[0])}\`) and no list of them — write \`export const ${LIST_NAME}\` in src/${LIST_FILE}: each address with the permission of every section and action of its page; the menu and the route read it`,
						rule: RULE,
					},
				]
			}
		}

		return []
	}

	const violations: Violation[] = list.written
		.filter(({ permission }) => !audience.catalogue.has(permission))
		.map(({ line, permission }) => ({
			file,
			line,
			message: unknownPermission(permission, app),
			rule: RULE,
		}))
	const told = new Set<string>()

	for (const route of routes) {
		// The app's own frame shares the address of the home and is not it.
		if (!route.isPage && route.address === '/') {
			continue
		}

		const page = pageOf(route.address, list.pages)
		const held = page === undefined ? undefined : list.pages.get(page)

		if (page === undefined || !held) {
			const [write] = route.isPage
				? await writesReachedFrom(route.file, moduleOf)
				: []

			if (write && !told.has(route.address)) {
				const [operationId, caller] = write

				told.add(route.address)
				violations.push({
					file: route.file,
					message: `the page \`${route.address}\` runs \`${operationId}\` (${caller}), which asks for \`${audience.writes.get(operationId)}\`, and is not in \`${LIST_NAME}\` — nothing keeps it from whoever holds none of its permissions; add the address to ${file} with the permission of every section and action it shows`,
					rule: RULE,
				})
			}

			continue
		}

		for (const [operationId, caller] of await writesReachedFrom(
			route.file,
			moduleOf,
		)) {
			const permission = audience.writes.get(operationId) ?? ''
			const missing = `${page} ${permission}`

			if (held.permissions.has(permission) || told.has(missing)) {
				continue
			}

			told.add(missing)
			violations.push({
				file,
				line: held.line,
				message: `the page \`${page}\` runs \`${operationId}\` (${caller}, reached from ${route.file}) and its list has no \`${permission}\` — whoever holds only that permission never sees the page; add it`,
				rule: RULE,
			})
		}
	}

	return violations
}

/** The object literal around an offset, or nothing when it is in none. */
function objectAround(code: string, offset: number): number | undefined {
	let depth = 0

	for (let at = offset - 1; at >= 0; at -= 1) {
		const character = code[at]

		if (')]}'.includes(character)) {
			depth += 1
		} else if ('([{'.includes(character)) {
			if (depth === 0) {
				return character === '{' ? at : undefined
			}

			depth -= 1
		}
	}

	return undefined
}

/** The props a component takes apart (`function Page({ label, to }: Props)`), no object. */
function isDestructured(code: string, open: number): boolean {
	const before = code.slice(0, open).trimEnd()
	const after = code.slice(closeOf(code, open) + 1)

	return (
		(before.endsWith('(') && /^\s*:/.test(after)) || /^\s*=(?![=>])/.test(after)
	)
}

/** A menu item that is drawn locked, or tied to one permission of its page. */
function lockedMenuItems(source: string): Array<{
	key: string
	line: number
}> {
	const { code } = scan(source)

	return [
		...code.matchAll(LOCKING_KEY),
	].flatMap((match) => {
		const open = objectAround(code, match.index)

		if (open === undefined || isDestructured(code, open)) {
			return []
		}

		const entries = objectEntries(source, code, open)
		const entry = entries.find(({ offset }) => offset === match.index)
		const isPageItem = [
			'label',
			'to',
		].every((key) => entries.some((candidate) => candidate.key === key))

		if (!entry || !isPageItem) {
			return []
		}

		// A plan that locks an item states its reason; only a permission hides it.
		const isByPermission =
			match[0] !== 'disabledReason' ||
			PERMISSION_REASON.test(source.slice(entry.value[0], entry.value[1]))

		return isByPermission
			? [
					{
						key: match[0],
						line: lineOf(source, match.index),
					},
				]
			: []
	})
}

/** `console:custody_stay.read` and `.consoleCustodyStayRead`, one spelling. */
const flattened = (permission: string) =>
	permission.replace(/[^A-Za-z0-9]/g, '').toLowerCase()

/** The permissions `enum AccessPage` holds, each at its offset. */
function nativeKeysOf(
	file: string,
	code: string,
): Array<{
	key: string
	offset: number
}> {
	const start = NATIVE_LIST.exec(code)?.index ?? 0
	const open = code.indexOf('{', start)
	const isSwift = file.endsWith('.swift')
	const body = code.slice(open, closeOf(code, open))
	const pattern = isSwift
		? /(?<=[[,]\s*)\.([a-z]\w*)/g
		: /\bPermissionKey\s*\.\s*([A-Z]\w*)/g
	// `case .a, .b:` names pages; the keys of a page are in its brackets.
	const keysOnly = isSwift
		? body.replace(/\bcase\b[^:\n]*:/g, (label) => label.replace(/\S/g, ' '))
		: body

	return [
		...keysOnly.matchAll(pattern),
	].map((match) => ({
		key: match[1],
		offset: open + match.index,
	}))
}

const TYPED_ACCESS_PAGE = /\b(?:let|val|var)\s+(\w+)\s*:\s*AccessPage\b/g

/** A row or an entry locked by the list of the page it leads to. */
function lockedNativeEntries(
	code: string,
	pageNames: ReadonlySet<string>,
	cases: ReadonlySet<string>,
): number[] {
	const names = [
		...pageNames,
	].join('|')

	return [
		...code.matchAll(/\bdisabledReason\s*[:=]\s*/g),
	]
		.filter((match) => {
			const start = match.index + match[0].length
			const rest = code.slice(start)
			let end = 0
			let depth = 0

			for (; end < rest.length; end += 1) {
				const character = rest[end]

				if ('([{'.includes(character)) {
					depth += 1
				} else if (')]}'.includes(character)) {
					depth -= 1
				}

				const isOver = depth < 0 || (depth === 0 && ',\n'.includes(character))

				if (isOver) {
					break
				}
			}

			const value = rest.slice(0, end)
			const [, argument] = /\bdenial\s*\(\s*([^()]*?)\s*\)/.exec(value) ?? []

			if (argument === undefined) {
				return false
			}

			const isPage =
				/^AccessPage\b/.test(argument) ||
				cases.has(argument.replace(/^\./, '')) ||
				(names !== '' && new RegExp(`\\.(?:${names})$`).test(argument))
			const isMappedPage =
				/^(?:it|\$0)$/.test(argument) &&
				names !== '' &&
				new RegExp(
					`\\b(?:${names})\\s*\\??\\s*\\.\\s*(?:let|map|flatMap)\\b`,
				).test(value)

			return isPage || isMappedPage
		})
		.map((match) => match.index)
}

/** The pages `enum AccessPage` declares in Swift: `case board, lookup`. */
function swiftCasesOf(code: string): string[] {
	const start = NATIVE_LIST.exec(code)?.index ?? 0
	const open = code.indexOf('{', start)

	return [
		...code
			.slice(open, closeOf(code, open))
			.matchAll(/^[ \t]*case[ \t]+(\w[\w, \t]*)$/gm),
	].flatMap(([, names]) => names.split(',').map((name) => name.trim()))
}

/** What a native source runs: `voidInvoiceMutation(…)`, `api.invoice.voidInvoice(…)`. */
function nativeWritesOf(
	code: string,
	writes: ReadonlyMap<string, string>,
): Array<{
	offset: number
	operationId: string
}> {
	return [
		...code.matchAll(
			/\b([a-z]\w*)Mutation\s*\(|\b(?:\w*Api|api)(?:\s*\.\s*\w+)*\s*\.\s*([a-z]\w*)\s*\(/g,
		),
	].flatMap((match) => {
		const operationId = (match[1] ?? match[2]).replace(/Mutation$/, '')

		return writes.has(operationId)
			? [
					{
						offset: match.index,
						operationId,
					},
				]
			: []
	})
}

type NativeSource = {
	code: string
	file: string
	/** The same code with its strings kept, every offset the same. */
	text: string
}

type ReadRow = {
	key: string
	offset: number
	path: string
}

/** The rows of `ReadAccess.permissions`: `"invoices": .key` and `"invoices" to PermissionKey.Key`. */
function readRowsOf({ code, text }: NativeSource): ReadRow[] {
	const start = NATIVE_READS.exec(code)?.index ?? 0
	const declaration =
		/\b(?:let|val|var)\s+permissions\b[^=]*=\s*(?:mapOf\s*)?(?=[[(])/.exec(
			code.slice(start),
		)

	if (!declaration) {
		return []
	}

	const open = start + declaration.index + declaration[0].length

	return [
		...text
			.slice(open, closeOf(code, open))
			.matchAll(
				/"([^"\n]+)"\s*(?::|\bto\b)\s*(?:PermissionKey)?\s*\.?\s*([A-Za-z]\w*)/g,
			),
	].map((match) => ({
		key: match[2],
		offset: open + match.index,
		path: match[1],
	}))
}

/** What a native source reads: `listInvoicesQuery(…)`, `api.invoice.getInvoice(…)`. */
function nativeReadsOf(
	code: string,
	operations: ReadonlyMap<string, unknown>,
): Array<{
	offset: number
	operationId: string
}> {
	return [
		...code.matchAll(
			/\b([a-z]\w*?)(?:Infinite)?Query\s*\(|\b(?:\w*Api|api)(?:\s*\.\s*\w+)*\s*\.\s*([a-z]\w*)\s*\(/g,
		),
	].flatMap((match) => {
		const operationId = match[1] ?? match[2]
		const open = match.index + match[0].length - 1
		// `getProfileQuery().key` names what the cache holds and asks for nothing.
		const isCacheKey = /^\s*\.\s*key\b/.test(
			code.slice(closeOf(code, open) + 1),
		)

		return operations.has(operationId) && !isCacheKey
			? [
					{
						offset: match.index,
						operationId,
					},
				]
			: []
	})
}

/** What is wrong with one row, or nothing. */
function readRowProblem(
	{ key, path }: ReadRow,
	app: string,
	audience: Audience,
): string | undefined {
	const read = audience.reads.get(`${app}/${path}`)
	const row = `the row \`${path}\` of \`ReadAccess.permissions\``

	if (!read) {
		return `${row} is no \`GET\` of apps/api/openapi/${app}.json — the path is compared as the document writes it, its parameters' names included, so the row stops nothing; fix the path or remove the row`
	}

	if (!read.isGated) {
		return `${row} asks for \`${key}\` and the API asks for no permission there — the app refuses a read everyone has; remove the row`
	}

	if (read.permissions.length > 1) {
		return `${row} asks for \`${key}\` and the API opens that read with one of several permissions (${read.permissions.map((permission) => `\`${permission}\``).join(', ')}) — the app refuses whoever holds another one; remove the row and let the API answer`
	}

	const [permission] = read.permissions

	return permission === undefined || flattened(permission) === flattened(key)
		? undefined
		: `${row} asks for \`${key}\` and the API asks for \`${permission}\` — the app refuses a read the role has and lets through one it does not; name the permission of the route's \`@ACL\``
}

type ReadMap = {
	file: string
	rows: ReadRow[]
	/** The paths one finding already speaks of. */
	told: Set<string>
	violations: Violation[]
}

/** The map of the reads of one native app against the API and against its calls. */
function readMapOf(
	sources: readonly NativeSource[],
	app: string,
	audience: Audience,
): ReadMap | undefined {
	const source = sources.find(({ code }) => NATIVE_READS.test(code))

	if (!source) {
		return undefined
	}

	const { file } = source
	const rows = readRowsOf(source)

	if (rows.length === 0) {
		return {
			file,
			rows,
			told: new Set(),
			violations: [
				{
					file,
					message:
						'`ReadAccess` has no readable `permissions` — write the map as one literal: the path of each read of the app and its `PermissionKey`',
					rule: RULE,
				},
			],
		}
	}

	const told = new Set<string>()
	const violations: Violation[] = []

	for (const row of rows) {
		const message = readRowProblem(row, app, audience)

		if (message) {
			told.add(row.path)
			violations.push({
				file,
				line: lineOf(source.code, row.offset),
				message,
				rule: RULE,
			})
		}
	}

	const mapped = new Set(rows.map(({ path }) => path))
	const gated = new Map<
		string,
		{
			path: string
			permission: string
		}
	>()

	for (const [address, { operationId, permissions }] of audience.reads) {
		const path = address.replace(`${app}/`, '')
		const [permission] = permissions
		const isJudged = permissions.length === 1 && !SELF_SERVICE.test(permission)

		if (operationId && isJudged && !mapped.has(path)) {
			gated.set(operationId, {
				path,
				permission,
			})
		}
	}

	for (const { code, file: caller } of sources) {
		for (const { offset, operationId } of nativeReadsOf(code, gated)) {
			const { path, permission } = gated.get(operationId) ?? {
				path: '',
				permission: '',
			}

			if (told.has(path)) {
				continue
			}

			told.add(path)
			violations.push({
				file: caller,
				line: lineOf(code, offset),
				message: `reads \`${operationId}\`, which asks for \`${permission}\`, and \`ReadAccess.permissions\` has no row for it — a denied section still makes the request; add \`${path}\` to ${file}`,
				rule: RULE,
			})
		}
	}

	return {
		file,
		rows,
		told,
		violations,
	}
}

type NativePlatform = {
	name: string
	sources: NativeSource[]
}

/** The reads of the systems of one app: each map, and one map against the other. */
function nativeReadViolations(
	platforms: readonly NativePlatform[],
	app: string,
	audience: Audience,
): Violation[] {
	const maps = platforms.map(({ name, sources }) => ({
		map: readMapOf(sources, app, audience),
		name,
		sources,
	}))
	const violations = maps.flatMap(({ map }) => map?.violations ?? [])
	// A row already told, in either system, is not told again as a difference.
	const told = new Set(
		maps.flatMap(({ map }) => [
			...(map?.told ?? []),
		]),
	)

	for (const { map, name, sources } of maps) {
		for (const other of maps) {
			if (other.name === name || !other.map) {
				continue
			}

			if (!map) {
				violations.push({
					file: sources[0].file,
					message: `the ${name} app has no \`ReadAccess\` and the ${other.name} one does (${other.map.file}) — the same role is stopped on one phone and asks on the other; write the same map in both`,
					rule: RULE,
				})
				continue
			}

			const held = new Set(map.rows.map(({ path }) => path))

			for (const { path } of map.rows.length > 0 ? other.map.rows : []) {
				if (!held.has(path) && !told.has(path)) {
					violations.push({
						file: map.file,
						message: `\`ReadAccess.permissions\` of the ${name} app has no row \`${path}\` and the ${other.name} one does — the two maps are the same; add it here, or remove it there when no app reads it`,
						rule: RULE,
					})
				}
			}
		}
	}

	return violations
}

async function nativeSourcesOf(
	context: CheckContext,
	files: readonly string[],
): Promise<NativeSource[]> {
	return Promise.all(
		files.map(async (file) => {
			const source = await context.read(file)

			return {
				code: nativeCodeOf(source),
				file,
				text: nativeCodeOf(source, true),
			}
		}),
	)
}

function nativeAppViolations(
	{ name, sources }: NativePlatform,
	audience: Audience,
	app: string,
): Violation[] {
	const list = sources.find(({ code }) => NATIVE_LIST.test(code))

	if (!list) {
		const [write] = audience.writes

		return write
			? [
					{
						file: sources[0].file,
						message: `the ${name} app of apps/${app} has no \`enum AccessPage\` and its audience has writes that ask for a permission (\`${write[0]}\` asks for \`${write[1]}\`) — nothing says who sees each page; declare the pages with the permissions of their sections and actions, the same on both systems`,
						rule: RULE,
					},
				]
			: []
	}

	const violations: Violation[] = []
	const catalogue = new Set(
		[
			...audience.catalogue,
		].map(flattened),
	)
	const keys = nativeKeysOf(list.file, list.code)
	const held = new Set(keys.map(({ key }) => flattened(key)))
	const pageNames = new Set(
		sources.flatMap(({ code }) =>
			[
				...code.matchAll(TYPED_ACCESS_PAGE),
			].map(([, name]) => name),
		),
	)
	const cases = new Set(
		list.file.endsWith('.swift') ? swiftCasesOf(list.code) : [],
	)
	const told = new Set<string>()

	for (const { key, offset } of keys) {
		if (!catalogue.has(flattened(key))) {
			violations.push({
				file: list.file,
				line: lineOf(list.code, offset),
				message: unknownPermission(key, `apps/${app}`),
				rule: RULE,
			})
		}
	}

	for (const { code, file } of sources) {
		for (const offset of lockedNativeEntries(code, pageNames, cases)) {
			violations.push({
				file,
				line: lineOf(code, offset),
				message:
					'an entry locked by the list of the page it leads to — who holds none of its permissions does not see the entry, and who holds one opens it; draw it only when `opens(page)`',
				rule: RULE,
			})
		}

		for (const { offset, operationId } of nativeWritesOf(
			code,
			audience.writes,
		)) {
			const permission = audience.writes.get(operationId) ?? ''

			if (held.has(flattened(permission)) || told.has(permission)) {
				continue
			}

			told.add(permission)
			violations.push({
				file,
				line: lineOf(code, offset),
				message: `runs \`${operationId}\` and no page of \`AccessPage\` lists \`${permission}\` — whoever holds only that permission reaches no page with it; add it to the page that runs it`,
				rule: RULE,
			})
		}
	}

	return violations
}

/**
 * Read, web: the import graph of each route file (`apps/<app>/src/routes/**`),
 * dynamic imports and re-exports included, type-only imports aside. Every write
 * a value import of `~sdk/` names there asks for a permission the page's list
 * must hold; the page is the longest address of the list the route's own starts
 * with. A page under none that runs such a write is a page the list forgot; a
 * frame around pages (`__root`, `_app`) is no page. An app with
 * no list whose routes run a gated write is one finding. Every permission the
 * file writes must be in the document's `PermissionKey`. In `src/layouts/**` of
 * an app or a package, an object with `label` and `to` — a menu item — that
 * carries `deniedReason`, a single `permission`, or a `disabledReason` made of
 * a permission is a locked entry.
 *
 * Read, native, each system that has code: an app with no `AccessPage` whose
 * audience has a gated write; the keys of `AccessPage` against the same
 * catalogue, a write the app runs whose permission no page lists, and
 * `disabledReason` fed by the `denial` of an `AccessPage`. Then the map of
 * `ReadAccess`: each row is a `GET` of the document, spelled as there, with the
 * permission of its `@ACL`; a read several permissions open has no row; every
 * read the app makes that asks for one permission has its row; and iOS and
 * Android hold the same rows. An app with the map in neither system is not
 * judged on it.
 *
 * Not read: which native page runs a write. Swift names no file it uses and
 * both apps hand one environment to every screen, so a graph of names reaches
 * nearly the whole app from any page. Not read either: the lists of a web app
 * that are no page (the sections of a settings window), a write behind a prop
 * a page never passes — it counts as run —, and the reads of a web page, one
 * the list forgot included: the home and the notifications read what is gated
 * and open to everyone, each part answering for its own.
 */
export const pagePermissionsComplete: Check = {
	id: 'page-permissions-complete',
	rules: [
		RULE,
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const { selfServiceNamespaces } = await projectDecisions(context)
		const api = {
			computes: await declaredReads(context),
			permissions: await permissionsByAddress(context),
			selfService: selfServiceNamespaces,
		}
		const audiences = new Map<string, Audience | undefined>()
		let inspected = 0

		const audienceNamed = async (name: string) => {
			if (!audiences.has(name)) {
				audiences.set(name, await audienceOf(context, name, api))
			}

			return audiences.get(name)
		}

		const web = new Map<
			string,
			Array<{
				address: string
				file: string
				isPage: boolean
			}>
		>()
		const native = new Map<string, Map<string, string[]>>()

		for (const file of context.files) {
			const [, app, name] = ROUTE_FILE.exec(file) ?? []

			if (app && !isTestFile(file) && !isTestSupport(file)) {
				web.set(app, [
					...(web.get(app) ?? []),
					{
						address: addressOfRoute(name),
						file,
						isPage: !isNoPage(name),
					},
				])
			}

			const [, nativeApp, platform] = NATIVE_FILE.exec(file) ?? []

			if (nativeApp && !NATIVE_ASIDE.test(file)) {
				const systems = native.get(nativeApp) ?? new Map<string, string[]>()
				const sources = systems.get(platform) ?? []

				sources.push(file)
				systems.set(platform, sources)
				native.set(nativeApp, systems)
			}

			if (LAYOUT_FILE.test(file) && !isTestFile(file)) {
				for (const { key, line } of lockedMenuItems(await context.read(file))) {
					violations.push({
						file,
						line,
						message: `a menu item with \`${key}\` — a page's entry exists for who holds any one of its permissions and for nobody else, never locked and never tied to one of them; hand it the page's list (\`permissions\`)`,
						rule: RULE,
					})
				}
			}
		}

		for (const [app, routes] of web) {
			const audience = await audienceNamed(app.slice('apps/'.length))

			if (audience) {
				inspected += routes.length
				violations.push(
					...(await webAppViolations(context, app, audience, routes)),
				)
			}
		}

		for (const [app, systems] of native) {
			const audience = await audienceNamed(app)

			// Where no role grants a piece, every page is everyone's.
			if (!audience || audience.writes.size === 0) {
				continue
			}

			const platforms: NativePlatform[] = []

			for (const [platform, files] of systems) {
				platforms.push({
					name: PLATFORM_NAME[platform],
					sources: await nativeSourcesOf(context, files),
				})
			}

			inspected += platforms.length
			violations.push(
				...platforms.flatMap((platform) =>
					nativeAppViolations(platform, audience, app),
				),
				...nativeReadViolations(platforms, app, audience),
			)
		}

		return conclude(
			'page-permissions-complete',
			violations,
			Math.max(inspected, violations.length > 0 ? 1 : 0),
			'web route(s) and native app(s)',
		)
	},
}
