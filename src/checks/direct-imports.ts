import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { resolveImport } from '@/checks/contracts.js'
import { isTestFile } from '@/checks/project-source.js'
import { moduleReferences, type Scanned, scan } from '@/checks/source.js'

/**
 * `STR-2` / `STR-3` — an app has no index file: every import names the file
 * that defines what it takes.
 *
 * An index makes one name cost a module's worth of files: the dev server
 * serves every file it re-exports, and the bundler has to prove the rest is
 * dead. An app has no consumer to publish a surface to, so it keeps none; a
 * package does, and its entry stays with `gate:barrel-shape`.
 *
 * The index used to say what a feature offers. Its folders say it now: another
 * feature takes a component or a hook, by the file that carries the folder's
 * name, and never a `support/` file. Routes and layouts compose the features,
 * so they also read a list's shape or a search type from `support/`.
 *
 * Read in every web app — an `apps/<name>/` with a Vite or Next config — its
 * `src/`, its `e2e/` and its configs. Two things named `index` are no index:
 * a file route (`src/routes/`, the name is the URL) and the message catalogue
 * (`src/i18n/`, `TXT-1`), which declares and is written there by the CLI. The
 * generated SDK is its generator's.
 */

const WEB_CONFIG = /^(apps\/[^/]+)\/(?:vite|next)\.config\.[cm]?[jt]s$/
const APP_FOLDER = /^(apps\/[^/]+)\//
const SCRIPT = /\.(?:[cm]?[jt]sx?)$/
const OUTSIDE = /(?:^|\/)(?:node_modules|dist|build|coverage|~sdk)\//
const GENERATED = /\.gen\.tsx?$|\.d\.ts$/
const INDEX = /\/index\.tsx?$/
const NAMED_BY_LAW = /^apps\/[^/]+\/src\/(?:i18n|routes)\//
const FEATURE = /^apps\/[^/]+\/src\/features\/([^/]+)\//
/** What another feature may take: the component's or the hook's own file, or its types. */
const OFFERED = /^(?:components|hooks)\/([^/]+)\/\1(?:\.types)?$/
/** A module named to a test double: `vi.mock('…')`, `vi.importActual('…')`. */
const MOCKED =
	/\bvi\s*\.\s*(?:mock|doMock|unmock|importActual|importMock)\s*(?:<[^(]*>)?\s*\(\s*['"]([^'"]+)['"]/g
/** `export … from '…'` and `export * from '…'`, wherever it sits. */
const RE_EXPORT =
	/(?:^|[;\n])\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*['"]/g

type Reference = {
	module: string
	offset: number
}

/** The web apps of the workspace (`apps/console`), by their bundler's config. */
export function webApps(context: CheckContext): Set<string> {
	return new Set(
		context.files.flatMap((file) => {
			const app = WEB_CONFIG.exec(file)?.[1]

			return app
				? [
						app,
					]
				: []
		}),
	)
}

/** Whether a file is the source of a web app, where no index file is kept. */
export function inWebApp(apps: Set<string>, file: string): boolean {
	const app = APP_FOLDER.exec(file)?.[1]
	const inside = app !== undefined && apps.has(app)

	return inside
}

/** Every module a file names, the ones a test replaces included. */
function referencesOf(source: string, scanned: Scanned): Reference[] {
	const references: Reference[] = moduleReferences(source, scanned)

	for (const match of source.matchAll(MOCKED)) {
		const offset = match.index ?? 0
		const blanked = scanned.code[offset] !== source[offset]

		if (blanked) {
			continue
		}

		references.push({
			module: match[1] ?? '',
			offset,
		})
	}

	return references
}

/** Where a local import lands, without its extension; undefined for a package. */
function landing(file: string, module: string): string | undefined {
	const app = APP_FOLDER.exec(file)?.[1]
	const relative = module.startsWith('.')
	const aliased = module.startsWith('@/')

	if (relative) {
		return resolveImport(file, module).replace(/\.[cm]?jsx?$/, '')
	}

	return aliased
		? `${app}/src/${module.slice(2)}`.replace(/\.[cm]?jsx?$/, '')
		: undefined
}

export const directImports: Check = {
	id: 'direct-imports',
	rules: [
		'ARC-LAY-5',
		'COM-1',
		'STR-2',
		'STR-3',
	],
	async run(context: CheckContext) {
		const apps = webApps(context)
		const known = new Set(context.files)
		const folders = new Set<string>()

		for (const file of context.files) {
			const inside = inWebApp(apps, file)

			if (!inside) {
				continue
			}

			const parts = file.split('/')

			for (let depth = parts.length - 1; depth > 1; depth -= 1) {
				folders.add(parts.slice(0, depth).join('/'))
			}
		}

		const files = context.files.filter((file) => {
			const inside = inWebApp(apps, file)
			const script = SCRIPT.test(file)
			const outside = OUTSIDE.test(file) || GENERATED.test(file)

			return inside && script && !outside
		})
		const violations: Violation[] = []

		for (const file of files) {
			const namedByLaw = NAMED_BY_LAW.test(file)
			const index = INDEX.test(file) && file.includes('/src/') && !namedByLaw

			if (index) {
				violations.push({
					file,
					message:
						'an index file in an app — import each name from the file that defines it and delete this one; code of its own goes to a file with a name',
					rule: 'STR-3',
				})

				continue
			}

			const source = await context.read(file)
			const scanned = scan(source)

			for (const match of scanned.code.matchAll(RE_EXPORT)) {
				violations.push({
					file,
					line: lineOf(source, (match.index ?? 0) + match[0].indexOf('export')),
					message:
						'a re-export in an app — whoever needs the name imports it from the file that defines it',
					rule: 'STR-3',
				})
			}

			const feature = FEATURE.exec(file)?.[1]
			const test = isTestFile(file)

			for (const { module, offset } of referencesOf(source, scanned)) {
				const target = landing(file, module)

				if (target === undefined) {
					continue
				}

				const isFile = [
					target,
					`${target}.ts`,
					`${target}.tsx`,
				].some((candidate) => known.has(candidate))
				const folder = !isFile && folders.has(target)

				if (folder) {
					violations.push({
						file,
						line: lineOf(source, offset),
						message: `'${module}' names a folder — name the file inside it that defines what is imported`,
						rule: 'STR-2',
					})

					continue
				}

				const other = FEATURE.exec(target)
				const crosses =
					feature !== undefined && other !== null && other[1] !== feature

				// A test stands in for the outside world wherever it lives, so it may
				// replace a module its own code would not import.
				if (!crosses || test) {
					continue
				}

				const offered = OFFERED.test(target.slice(other[0].length))

				if (offered) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, offset),
					message: `'${module}' is private to the feature ${other[1]} — another feature takes only components/<name>/<name> and hooks/<name>/<name>; what two features share goes to the app's support/`,
					rule: 'STR-2',
				})
			}
		}

		return conclude(
			'direct-imports',
			violations,
			files.length,
			'web app file(s)',
		)
	},
}
