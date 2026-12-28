/**
 * What a "business file" is: the files that carry the product's logic, each of
 * which owes a test file of its own and 85% coverage per file, from its unit
 * and database cases alone (roadmap 31, decision 3, item B.2; roadmap 33 H).
 *
 * The list lives here once. `gate:business-file-tested` reads it to ask every
 * file in scope for its one `*.test.ts(x)`, and
 * `@turystack/config/vitest` reads the same list for `coverage.include` and
 * `coverage.exclude` — two lists would drift, and the file one of them forgot
 * would be the file nobody measured.
 *
 * The module is pure data and one matcher, with no import, so a config file
 * can load it without loading the runner:
 *
 * ```js
 * import { coverageScopeOf } from '@turystack/proof-mode-gates/business-scope'
 *
 * // the package's folder relative to the workspace root: 'domains/iam'
 * const scope = coverageScopeOf(packagePath)
 * ```
 *
 * Every glob is relative to the package root, as Vitest reads
 * `coverage.include` from the package it runs in. Only `**`, `*` and `{a,b}`
 * are used, so picomatch (Vitest) and `matchesGlob` (the gate) read them alike.
 */

export type BusinessScopeEntry = {
	/** The packages the entry is for, relative to the workspace root. */
	packages: string
	/** What is business inside such a package. */
	include: string[]
	/** What is not, on top of `NOT_BUSINESS`. */
	exclude: string[]
	/** Why the entry reads as it does. */
	reason: string
}

/**
 * What is never a business file, wherever it sits: tests, declarations and
 * barrels; what a gate proves instead of a test (schema, contract, config,
 * constants, a port's interface and token, enums, the module wiring, the
 * catalogues — `TST-14` refuses a test named for any of them); what a
 * generator writes; what an E2E proves
 * (controllers, handlers, routes); the app's seed script, a composition
 * root like `main.ts` (the domain's seed it runs keeps its test); and the
 * shared test harness.
 */
export const NOT_BUSINESS = [
	'**/*.test.{ts,tsx}',
	'**/*.spec.{ts,tsx}',
	'**/*.d.ts',
	'**/index.{ts,tsx}',
	'**/*.mock.ts',
	'**/*.types.ts',
	'**/*.schema.ts',
	'**/*.schemas.ts',
	'**/*.event.ts',
	'**/*.contract.ts',
	'**/*.constants.ts',
	'**/*.port.ts',
	'**/*.enums.ts',
	'**/*.tables.ts',
	'**/*.migration.ts',
	'**/*.module.ts',
	'**/*.config.ts',
	'**/*.exceptions.ts',
	'**/*.permissions.ts',
	'**/*.providers.ts',
	'**/*.gen.ts',
	'**/*.controller.ts',
	'**/*.handler.ts',
	'src/main.{ts,tsx}',
	'src/seed.ts',
	'src/database/seed.ts',
	'src/config/**',
	'src/contract/**',
	'src/{contract,design,openapi}.ts',
	'src/e2e/**',
	'src/i18n/**',
	'src/~sdk/**',
	'src/routes/**',
	'src/controllers/**',
	'src/handlers/**',
	'src/support/test/**',
]

/**
 * The scope, package by package. The first entry whose `packages` matches a
 * package decides; a package no entry matches has no business files.
 */
export const BUSINESS_SCOPE: readonly BusinessScopeEntry[] = [
	{
		exclude: [],
		include: [
			'src/**/*.{ts,tsx}',
		],
		packages: 'domains/*',
		reason:
			'entities, use-cases, repositories, orchestrators and helpers — the whole domain',
	},
	{
		exclude: [],
		include: [
			'src/**/*.ts',
		],
		packages: 'apps/api',
		reason:
			'the API outside its controllers, which the E2E proves and which do not count toward the floor',
	},
	{
		exclude: [],
		include: [
			'src/**/*.ts',
		],
		packages: 'apps/workers',
		reason: 'the workers outside their handlers, which the E2E proves',
	},
	{
		exclude: [],
		include: [],
		packages: 'blueprint',
		reason: 'the docs site describes the product; it is not the product',
	},
	{
		exclude: [],
		include: [],
		packages: 'apps/blueprint',
		reason:
			'the docs site where a project made before the blueprint moved to the root keeps it',
	},
	{
		exclude: [],
		include: [
			'src/features/**/*.{ts,tsx}',
			'src/ui/**/*.{ts,tsx}',
			'src/hooks/**/*.{ts,tsx}',
			'src/support/**/*.{ts,tsx}',
		],
		packages: 'apps/*',
		reason:
			'an SPA: its features (components, hooks, helpers), its primitives (ui/), its hooks and support; a route holds no logic (gate:thin-route) and is proved by its E2E',
	},
	{
		exclude: [],
		include: [
			'src/**/*.{ts,tsx}',
		],
		packages: 'packages/web-ui',
		reason: 'the screens and pieces every SPA shares',
	},
	{
		exclude: [],
		include: [
			'src/**/*.{ts,tsx}',
		],
		packages: 'packages/*',
		reason:
			'a package with logic; one that is only schema, theme or enums has nothing left once NOT_BUSINESS is applied',
	},
]

const REGEX_CACHE = new Map<string, RegExp>()

function escaped(text: string): string {
	return text.replace(/[.+^$()|[\]\\]/g, '\\$&')
}

/** A glob of `**`, `*`, `?` and `{a,b}` as an anchored regular expression. */
export function globToRegExp(glob: string): RegExp {
	const known = REGEX_CACHE.get(glob)

	if (known) {
		return known
	}

	let pattern = ''
	let index = 0

	while (index < glob.length) {
		const character = glob[index] ?? ''

		if (glob.startsWith('**/', index)) {
			pattern += '(?:.*/)?'
			index += 3
			continue
		}

		if (glob.startsWith('/**', index) && index + 3 === glob.length) {
			pattern += '(?:/.*)?'
			index += 3
			continue
		}

		if (glob.startsWith('**', index)) {
			pattern += '.*'
			index += 2
			continue
		}

		if (character === '*') {
			pattern += '[^/]*'
			index += 1
			continue
		}

		if (character === '?') {
			pattern += '[^/]'
			index += 1
			continue
		}

		if (character === '{') {
			const close = glob.indexOf('}', index)

			if (close !== -1) {
				const options = glob
					.slice(index + 1, close)
					.split(',')
					.map(escaped)
				pattern += `(?:${options.join('|')})`
				index = close + 1
				continue
			}
		}

		pattern += escaped(character)
		index += 1
	}

	const expression = new RegExp(`^${pattern}$`)

	REGEX_CACHE.set(glob, expression)

	return expression
}

export function matchesGlob(path: string, glob: string): boolean {
	return globToRegExp(glob).test(path)
}

/** The entry that decides for a package (`'domains/iam'`), if any. */
export function scopeEntryOf(
	packagePath: string,
): BusinessScopeEntry | undefined {
	return BUSINESS_SCOPE.find((entry) =>
		matchesGlob(packagePath, entry.packages),
	)
}

/**
 * `coverage.include` and `coverage.exclude` for one package, relative to its
 * root — what `@turystack/config/vitest` hands Vitest. A package the scope
 * does not name gets an empty `include`: nothing of it is business.
 */
export function coverageScopeOf(packagePath: string): {
	exclude: string[]
	include: string[]
} {
	const entry = scopeEntryOf(packagePath)

	return {
		exclude: [
			...NOT_BUSINESS,
			...(entry?.exclude ?? []),
		],
		include: [
			...(entry?.include ?? []),
		],
	}
}

/**
 * The folders the scope names outside the `apps/`, `domains/` and `packages/`
 * groups — the blueprint at the root — read as packages of their own.
 */
const ROOT_PACKAGES = BUSINESS_SCOPE.map((entry) => entry.packages).filter(
	(packages) =>
		!packages.includes('*') &&
		!/^(?:apps|domains|packages)\/[^/]+$/.test(packages),
)

/**
 * `apps/console/src/x.ts` → `['apps/console', 'src/x.ts']`, and
 * `blueprint/src/x.ts` → `['blueprint', 'src/x.ts']`; `undefined` outside a
 * workspace package.
 */
export function splitPackagePath(file: string):
	| [
			string,
			string,
	  ]
	| undefined {
	const atRoot = ROOT_PACKAGES.find((packages) =>
		file.startsWith(`${packages}/`),
	)

	if (atRoot) {
		return [
			atRoot,
			file.slice(atRoot.length + 1),
		]
	}

	const match = /^((?:apps|domains|packages)\/[^/]+)\/(.+)$/.exec(file)

	if (!match?.[1] || !match[2]) {
		return undefined
	}

	return [
		match[1],
		match[2],
	]
}

/** Whether a workspace-relative file is a business file. */
export function isBusinessFile(file: string): boolean {
	const split = splitPackagePath(file)

	if (!split) {
		return false
	}

	const [packagePath, inner] = split
	const { exclude, include } = coverageScopeOf(packagePath)
	const included = include.some((glob) => matchesGlob(inner, glob))

	if (!included) {
		return false
	}

	return !exclude.some((glob) => matchesGlob(inner, glob))
}
