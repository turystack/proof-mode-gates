import { posix } from 'node:path'

import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	closeOf,
	type Literal,
	moduleReferences,
	type Scanned,
	scan,
	skipSpace,
} from '@/checks/source.js'

/** A web app: an app folder with a Vite or Next config at its root. */
const FRONTEND_CONFIG = /^(apps\/[^/]+)\/(?:vite|next)\.config\.[cm]?[jt]s$/
const APP_MANIFEST = /^(apps\/[^/]+)\/package\.json$/
const APP_FOLDER = /^(apps\/[^/]+)\//
const SCRIPT = /\.(?:[cm]?[jt]sx?)$/
/** A TypeScript config of the app, the editor's and the build's alike. */
const TSCONFIG = /(?:^|\/)tsconfig(?:\.[\w-]+)?\.json$/
const DEPENDENCY_FIELDS = [
	'dependencies',
	'devDependencies',
	'optionalDependencies',
	'peerDependencies',
] as const
/** A dependency on a path: `workspace:../auth`, `file:../auth`, `link:../auth`. */
const PATH_PROTOCOL = /^(?:file|link|portal|workspace):(?=\.{1,2}\/)/

/** The package name a bare specifier imports: `@acme/auth/e2e` → `@acme/auth`. */
function packageOf(module: string): string {
	const parts = module.split('/')

	return module.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? '')
}

async function appPackages(
	context: CheckContext,
): Promise<Map<string, string>> {
	const names = new Map<string, string>()

	for (const file of context.files) {
		const app = APP_MANIFEST.exec(file)?.[1]

		if (!app) {
			continue
		}

		try {
			const { name } = JSON.parse(await context.read(file)) as {
				name?: unknown
			}

			if (typeof name === 'string') {
				names.set(name, app)
			}
		} catch {}
	}

	return names
}

/**
 * The app a path lands in, written relative to `file`'s folder
 * (`../auth/src`, `./src`); a bare or an absolute path lands in none.
 */
function appOfPath(file: string, path: string): string | undefined {
	const isRelative = path.startsWith('./') || path.startsWith('../')

	return isRelative
		? APP_FOLDER.exec(`${posix.join(posix.dirname(file), path)}/`)?.[1]
		: undefined
}

type Reference = {
	/** How the file reaches it, for the finding's sentence. */
	door: 'aliases a module to' | 'depends on' | 'imports' | 'maps a module to'
	/** What the app reaches, as written. */
	module: string
	offset: number
	/** The app it lands in. */
	landsIn: string | undefined
}

/** Every string literal inside the bracket opening at `open`, in scanned code. */
function literalsInside(scanned: Scanned, open: number): Literal[] {
	const close = closeOf(scanned.code, open)

	return scanned.literals.filter(
		(literal) =>
			literal.kind === 'string' &&
			literal.start > open &&
			literal.start < close,
	)
}

/**
 * The bracket a key's value opens with (`"paths": {`, `alias: [`), if it is
 * one: the key quoted — a literal of the scan — or bare, in the code.
 */
function valueBrackets(scanned: Scanned, key: string): number[] {
	const { code } = scanned
	const quoted = scanned.literals
		.filter((literal) => literal.kind === 'string' && textOf(literal) === key)
		.map((literal) => literal.end)
	const bare = [
		...code.matchAll(new RegExp(`(?<![\\w$])${key}(?![\\w$])`, 'g')),
	].map((match) => match.index + key.length)
	const opens: number[] = []

	for (const keyEnd of [
		...quoted,
		...bare,
	]) {
		const colon = skipSpace(code, keyEnd)

		if (code[colon] !== ':') {
			continue
		}

		const open = skipSpace(code, colon + 1)
		const isBracket = '{['.includes(code[open] ?? '')

		if (isBracket) {
			opens.push(open)
		}
	}

	return opens
}

/** The text of a literal without its quotes. */
function textOf(literal: Literal): string {
	return literal.text.slice(1, -1)
}

/**
 * The other apps a manifest depends on: by package name, in any dependency
 * field, or by a path protocol that lands in another app's folder.
 */
function manifestReferences(
	file: string,
	source: string,
	packages: Map<string, string>,
): Reference[] {
	let manifest: Partial<
		Record<(typeof DEPENDENCY_FIELDS)[number], Record<string, unknown>>
	>

	try {
		manifest = JSON.parse(source) as typeof manifest
	} catch {
		return []
	}

	const references: Reference[] = []

	for (const field of DEPENDENCY_FIELDS) {
		for (const [name, version] of Object.entries(manifest[field] ?? {})) {
			const path =
				typeof version === 'string' && PATH_PROTOCOL.test(version)
					? version.replace(PATH_PROTOCOL, '')
					: undefined
			const landsIn =
				packages.get(name) ??
				(path === undefined ? undefined : appOfPath(file, path))
			const offset = source.indexOf(`"${name}"`)

			references.push({
				door: 'depends on',
				landsIn,
				module: name,
				offset: Math.max(offset, 0),
			})
		}
	}

	return references
}

/**
 * The paths a TypeScript config maps a module to (`compilerOptions.paths`,
 * resolved against `baseUrl` when there is one) and the projects it
 * references (`references[].path`).
 */
function tsconfigReferences(file: string, source: string): Reference[] {
	const scanned = scan(source)
	const baseUrlKey = scanned.literals.findIndex(
		(literal) => textOf(literal) === 'baseUrl',
	)
	const baseUrl = baseUrlKey < 0 ? undefined : scanned.literals[baseUrlKey + 1]
	const base = baseUrl ? textOf(baseUrl) : '.'
	const references: Reference[] = []

	for (const open of valueBrackets(scanned, 'paths')) {
		for (const literal of literalsInside(scanned, open)) {
			const target = textOf(literal)
			const fromConfig = posix.join(base, target)

			references.push({
				door: 'maps a module to',
				landsIn: fromConfig.startsWith('/')
					? undefined
					: appOfPath(file, `./${fromConfig}`),
				module: target,
				offset: literal.start,
			})
		}
	}

	for (const open of valueBrackets(scanned, 'references')) {
		for (const literal of literalsInside(scanned, open)) {
			references.push({
				door: 'maps a module to',
				landsIn: appOfPath(file, textOf(literal)),
				module: textOf(literal),
				offset: literal.start,
			})
		}
	}

	return references
}

/**
 * The folders a bundler config aliases a module to — `resolve.alias` of
 * Vite, an object or a `[{ find, replacement }]` list — by each relative
 * path written inside it (`path.resolve(__dirname, '../auth/src')`,
 * `new URL('../auth/src', import.meta.url)`).
 */
function aliasReferences(file: string, source: string): Reference[] {
	const scanned = scan(source)
	const references: Reference[] = []

	for (const open of valueBrackets(scanned, 'alias')) {
		for (const literal of literalsInside(scanned, open)) {
			references.push({
				door: 'aliases a module to',
				landsIn: appOfPath(file, textOf(literal)),
				module: textOf(literal),
				offset: literal.start,
			})
		}
	}

	return references
}

/**
 * `STR-11` — a web app imports no other app.
 *
 * An app is a delivery — its own build, its own site, its own deploy. What
 * one app reads from another (its catalogue, a helper of its E2E suite, a
 * component) couples the two builds through a path nobody declared, and the
 * second app's copy of the truth is the one that breaks first. What two apps
 * need has one owner: a package of the project (`packages/web-ui`,
 * `packages/oauth-clients`) or a Turystack library.
 *
 * Every door of a web app is read. Its scripts — `src/`, `e2e/`, its
 * configs — for `import`, `export … from`, a dynamic `import()` and
 * `require()`, and its Vite config for `resolve.alias`: a relative path that
 * lands in another `apps/<name>/`, or the package name of another app. Its
 * `package.json`, for another app's package name in any dependency field or
 * a `workspace:`/`file:`/`link:` path into another app. Its `tsconfig*.json`,
 * for a `compilerOptions.paths` target (against `baseUrl`) or a project
 * reference in another app. The API's contract, which a frontend reaches
 * neither way, is `ARC-CTR-9`'s finding as well; the OpenAPI document Kubb
 * reads (`kubb.config.ts`) is a file, not a module, and stays out of it.
 */
export const noCrossAppImport: Check = {
	id: 'no-cross-app-import',
	rules: [
		'STR-11',
	],
	async run(context: CheckContext) {
		const frontends = new Set(
			context.files.flatMap((file) => {
				const app = FRONTEND_CONFIG.exec(file)?.[1]

				return app
					? [
							app,
						]
					: []
			}),
		)
		const packages = await appPackages(context)
		const files = context.files.filter((file) => {
			const app = APP_FOLDER.exec(file)?.[1]
			const isScript = SCRIPT.test(file) && !file.endsWith('.d.ts')
			const isConfig = APP_MANIFEST.test(file) || TSCONFIG.test(file)
			const dependency = /(?:^|\/)node_modules\//.test(file)

			return (
				app !== undefined &&
				frontends.has(app) &&
				(isScript || isConfig) &&
				!dependency
			)
		})
		const violations: Violation[] = []

		for (const file of files) {
			const app = APP_FOLDER.exec(file)?.[1] ?? ''
			const source = await context.read(file)
			const references = referencesOf(file, source, packages)

			for (const { door, landsIn, module, offset } of references) {
				const otherApp = landsIn !== undefined && landsIn !== app

				if (!otherApp) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, offset),
					message: `${app} ${door} ${module}, a module of ${landsIn} — an app imports no other app: what two apps need has one owner, a package of the project (packages/web-ui, packages/oauth-clients) or a Turystack library`,
					rule: 'STR-11',
				})
			}
		}

		return conclude(
			'no-cross-app-import',
			violations,
			files.length,
			'web app file(s)',
		)
	},
}

/** Every door a file of an app opens: its imports, its manifest's dependencies, its config's paths and aliases. */
function referencesOf(
	file: string,
	source: string,
	packages: Map<string, string>,
): Reference[] {
	if (APP_MANIFEST.test(file)) {
		return manifestReferences(file, source, packages)
	}

	if (TSCONFIG.test(file)) {
		return tsconfigReferences(file, source)
	}

	const imports = moduleReferences(source, scan(source)).map(
		({ module, offset }): Reference => ({
			door: 'imports',
			landsIn: module.startsWith('.')
				? APP_FOLDER.exec(posix.join(posix.dirname(file), module))?.[1]
				: packages.get(packageOf(module)),
			module,
			offset,
		}),
	)
	const aliases = FRONTEND_CONFIG.test(file)
		? aliasReferences(file, source)
		: []

	return [
		...imports,
		...aliases,
	].sort((left, right) => left.offset - right.offset)
}
