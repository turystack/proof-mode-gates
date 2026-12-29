import { isBusinessFile } from '@/business-scope.js'
import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'
import { isBlueprintApp } from '@/checks/project-root.js'
import { ruleFor } from '@/checks/project-source.js'
import { closeOf, codeOf } from '@/checks/source.js'

/** A domain is backend whatever it renders (an email template is `.tsx`). */
export function layerRule(
	context: CheckContext,
	file: string,
	rules: {
		backend: string
		frontend: string
	},
): string {
	return file.startsWith('domains/')
		? rules.backend
		: ruleFor(context, file, rules)
}

/**
 * Where each level of test lives (roadmap 31, items 10, 12 and B.3).
 *
 * A page is proved by its E2E, one file per page route, mirrored outside
 * `src/`; the E2E of every app — the API's included — sits in the app's own
 * `e2e/`, never in what ships; and every business file has exactly one test
 * file of its own beside it — its unit and database cases together, the one
 * run the coverage floor holds on.
 */

const SPA_ROUTE = /^(apps\/[^/]+)\/src\/routes\/(.+)$/
const TEST = /\.(?:test|spec)\.tsx?$/

/**
 * Frontend `TST-9` — a route has no unit test.
 *
 * The route composes the page and holds no logic (`gate:thin-route`), so a
 * unit test of it mounts the providers and the router to prove what the E2E
 * of the page proves against the real API. Whatever logic it would test
 * belongs in a feature, which has its own test.
 */
export const routeNoUnitTest: Check = {
	id: 'route-no-unit-test',
	rules: [
		'TST-9',
	],
	run(context: CheckContext) {
		const violations: Violation[] = []
		const routes = context.files.filter((file) => {
			const route = SPA_ROUTE.test(file)
			const blueprint = isBlueprintApp(context, file)

			return route && !blueprint
		})

		for (const file of routes) {
			const isTest = TEST.test(file)

			if (!isTest) {
				continue
			}

			violations.push({
				file,
				message:
					'a test under src/routes/ — a route is proved by the E2E of its page (`e2e/<route path>.e2e.test.ts`); a logic worth a unit test belongs in a feature, tested there',
				rule: 'TST-9',
			})
		}

		return conclude(
			'route-no-unit-test',
			violations,
			routes.length,
			'route file(s)',
		)
	},
}

/**
 * The route files of TanStack Router that are not a page of their own: the
 * root, a pathless layout (`_app.tsx`, `_auth.tsx`, `__root.tsx`), a folder's
 * `route.tsx`, the OAuth `callback`, and whatever the generator ignores
 * (`-components/`, `-profile.test.tsx`).
 */
export function pageRouteOf(
	inner: string,
	routeFiles: ReadonlySet<string>,
	app: string,
): string | undefined {
	const isComponent = /\.tsx$/.test(inner)

	if (!isComponent || TEST.test(inner)) {
		return undefined
	}

	const segments = inner.split('/')
	const ignored = segments.some((segment) => segment.startsWith('-'))

	if (ignored) {
		return undefined
	}

	const base = (segments.at(-1) ?? '').replace(/(?:\.lazy)?\.tsx$/, '')
	const technical =
		base.startsWith('_') ||
		base === 'route' ||
		base === 'callback' ||
		base.split('.').at(-1) === 'callback'

	if (technical) {
		return undefined
	}

	// A file beside a folder of its own name is that folder's layout.
	const folder = [
		...segments.slice(0, -1),
		base,
	].join('/')
	const prefix = `${app}/src/routes/${folder}/`
	const isLayout = [
		...routeFiles,
	].some((file) => file.startsWith(prefix))

	if (isLayout) {
		return undefined
	}

	// Pathless layouts (`_app`) and groups (`(auth)`) add no segment to the
	// URL; a flat file name (`settings.members`) is the nested path.
	const path = [
		...segments.slice(0, -1),
		...base.split('.'),
	].filter((segment) => {
		const pathless = segment.startsWith('_')
		const group = /^\(.+\)$/.test(segment)

		return !pathless && !group
	})

	return path.length > 0 ? path.join('/') : undefined
}

/**
 * Frontend `TST-9` — every page route has its E2E, at the mirrored path.
 *
 * `routes/_app/settings/members.tsx` → `e2e/settings/members.e2e.test.ts`:
 * the pathless layouts drop out, and the file is found from the route without
 * a search. The technical routes (`__root`, `_app`, `_auth`, `callback`) have
 * no file of their own — signing in to any page goes through them. An E2E
 * under `e2e/` (outside `e2e/support/`) that mirrors no page route is a
 * finding too: one file per route, so a flow file (`members`, `password`)
 * names no page and nothing tells where its cases belong.
 *
 * Two folders hold what is no page's: `e2e/journeys/`, a flow that crosses
 * pages, and `e2e/shell/`, what the layout puts over every one of them (the
 * settings window, the menu, the language, the session).
 */
export const routeEndToEnd: Check = {
	id: 'route-e2e',
	rules: [
		'TST-9',
	],
	run(context: CheckContext) {
		const violations: Violation[] = []
		const routeFiles = new Map<string, Set<string>>()

		for (const file of context.files) {
			const match = SPA_ROUTE.exec(file)
			const blueprint = isBlueprintApp(context, file)

			if (!match?.[1] || blueprint) {
				continue
			}

			const known = routeFiles.get(match[1]) ?? new Set<string>()

			known.add(file)
			routeFiles.set(match[1], known)
		}

		let pages = 0

		for (const [app, files] of routeFiles) {
			const expected = new Map<string, string>()

			for (const file of files) {
				const inner = file.slice(`${app}/src/routes/`.length)
				const path = pageRouteOf(inner, files, app)

				if (path === undefined) {
					continue
				}

				expected.set(`${app}/e2e/${path}.e2e.test.ts`, file)
			}

			pages += expected.size

			for (const [e2e, route] of expected) {
				const present = context.files.includes(e2e)

				if (present) {
					continue
				}

				violations.push({
					file: route,
					message: `no E2E for this page — expected ${e2e}, the route's path mirrored under the app's e2e/ (pathless layouts dropped)`,
					rule: 'TST-9',
				})
			}

			for (const file of context.files) {
				const underE2e = file.startsWith(`${app}/e2e/`)
				const isEndToEnd = /\.e2e\.test\.tsx?$/.test(file)
				const elsewhere = [
					'journeys',
					'shell',
					'support',
				].some((folder) => file.startsWith(`${app}/e2e/${folder}/`))

				if (!underE2e || !isEndToEnd || elsewhere) {
					continue
				}

				const mirrors = expected.has(file.replace(/\.tsx$/, '.ts'))

				if (mirrors) {
					continue
				}

				violations.push({
					file,
					message:
						'an E2E that mirrors no page route — one file per route, at its path (`routes/_app/settings/members.tsx` → `e2e/settings/members.e2e.test.ts`); move its cases to the page they drive, to `e2e/journeys/` when they cross pages, or to `e2e/shell/` when the layout holds what they drive',
					rule: 'TST-9',
				})
			}
		}

		return conclude('route-e2e', violations, pages, 'page route(s)')
	},
}

const PROJECT_TREE = /^(?:apps|domains|packages)\/[^/]+\//
const E2E_UNDER_SOURCE = /(?:^|\/)src\/(?:.+\/)?[^/]+\.e2e\.test\.tsx?$/
const APP_E2E_FOLDER = /^(apps\/[^/]+)\/src\/e2e\//

/**
 * Backend `TST-18` / frontend `TST-17` — the E2E sits outside `src/`.
 *
 * `src/` is what is built and shipped; an E2E and its harness (the database,
 * the local API, the targets) are neither. The API's suite is `apps/api/e2e/`
 * — one file per controller per audience, its helpers in `e2e/support/` — and
 * an SPA's is its `e2e/`. Read in the project's apps, domains and packages: a
 * library repository keeps its own E2E beside its source. A package's E2E
 * helpers are its exports, not a suite (`packages/oauth-clients/src/e2e/`
 * ships the sign-in the apps' suites import): only an app's `src/e2e/` folder
 * is refused, and a test file anywhere under `src/`.
 */
export const e2eOutsideSource: Check = {
	id: 'e2e-outside-src',
	rules: [
		'TST-18',
		'TST-17',
	],
	run(context: CheckContext) {
		const violations: Violation[] = []
		const inProject = context.files.filter((file) => {
			const project = PROJECT_TREE.test(file)
			const blueprint = isBlueprintApp(context, file)
			const dependency = /(?:^|\/)node_modules\//.test(file)

			return project && !blueprint && !dependency
		})
		const endToEnd = inProject.filter((file) => /\.e2e\.test\.tsx?$/.test(file))
		const reported = new Set<string>()

		for (const file of inProject) {
			const testUnderSource = E2E_UNDER_SOURCE.test(file)
			const helperFolder = APP_E2E_FOLDER.test(file)

			if (!testUnderSource && !helperFolder) {
				continue
			}

			reported.add(file)
			violations.push({
				file,
				message: testUnderSource
					? 'an E2E under src/ — src/ is what ships; the suite is the app’s e2e/ (the API’s: e2e/<audience>/<domain>/<resource>.e2e.test.ts)'
					: 'an E2E helper under src/e2e/ — the harness ships with nothing; it is the app’s e2e/support/',
				rule: layerRule(context, file, {
					backend: 'TST-18',
					frontend: 'TST-17',
				}),
			})
		}

		const inspected = new Set([
			...endToEnd,
			...reported,
		])

		return conclude(
			'e2e-outside-src',
			violations,
			inspected.size,
			'E2E file(s)',
		)
	},
}

/** The tests that count as a business file's own, beside it: one of the two. */
export function ownTestsOf(file: string): string[] {
	const stem = file.replace(/\.tsx?$/, '')

	return [
		`${stem}.test.ts`,
		`${stem}.test.tsx`,
	]
}

/**
 * The top-level statements of scanned code. A statement ends at a `;` or at a
 * line that starts in column 0, both outside any bracket — the shape the
 * formatter leaves. Code it does not leave in that shape splits into pieces
 * that read as logic, so a misread only ever asks for a test.
 */
function topLevelStatements(code: string): string[] {
	const statements: string[] = []
	let depth = 0
	let start = 0

	for (let at = 0; at < code.length; at += 1) {
		const character = code[at] ?? ''

		if ('([{'.includes(character)) {
			depth += 1
		} else if (')]}'.includes(character)) {
			depth -= 1
		}

		const semicolon = character === ';' && depth === 0
		const nextLine =
			character === '\n' && depth === 0 && /\S/.test(code[at + 1] ?? '')

		if (semicolon || nextLine) {
			statements.push(code.slice(start, at))
			start = at + 1
		}
	}

	statements.push(code.slice(start))

	return statements.map((statement) => statement.trim()).filter(Boolean)
}

/** The offset of the first `pattern` match outside any bracket, or -1. */
function topLevelIndexOf(text: string, pattern: RegExp): number {
	let depth = 0

	for (let at = 0; at < text.length; at += 1) {
		const character = text[at] ?? ''

		if ('([{'.includes(character)) {
			depth += 1
		} else if (')]}'.includes(character)) {
			depth -= 1
		} else if (depth === 0) {
			const found = pattern.test(text.slice(at))

			if (found) {
				return at
			}
		}
	}

	return -1
}

const REFERENCE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/
const DEFINE_CALLEE = /^(?:[A-Za-z_$][\w$]*\.)*define[A-Z][\w$]*\s*/
/**
 * What makes the arguments of a define call logic rather than data: a
 * function or class with a body, a statement, a branch. Calls that build a
 * value (`mebibytes(5)`, `z.string().optional()`) and a one-expression arrow
 * are data; `?:` and `?.` are not a branch.
 */
const LOGIC_IN_DATA =
	/\bfunction\b|\bclass\b|=>\s*\{|\b(?:if|else|for|while|do|switch|try|catch|throw|return)\b|&&|\|\||\?\?|\?(?![.?:]|\s*:)/

/**
 * A constant's initializer, once `as …`/`satisfies …` are dropped: a define
 * call holding data only (`'define'`), a plain reference to another value
 * (`'alias'` — `PERMISSION`, `PERMISSION.customer`), or anything else
 * (`'logic'`).
 */
function initializerKind(text: string): 'alias' | 'define' | 'logic' {
	let value = text.trim()
	let suffix = topLevelIndexOf(value, /^\s(?:as|satisfies)\s/)

	while (suffix !== -1) {
		value = value.slice(0, suffix).trim()
		suffix = topLevelIndexOf(value, /^\s(?:as|satisfies)\s/)
	}

	const alias = REFERENCE.test(value)

	if (alias) {
		return 'alias'
	}

	const callee = DEFINE_CALLEE.exec(value)

	if (!callee) {
		return 'logic'
	}

	let open = callee[0].length

	if (value[open] === '<') {
		const typeArguments = closeOf(value, open)

		if (typeArguments === -1) {
			return 'logic'
		}

		open = typeArguments + 1

		while (/\s/.test(value[open] ?? '')) {
			open += 1
		}
	}

	if (value[open] !== '(') {
		return 'logic'
	}

	const close = closeOf(value, open)
	const wholeValue = close === value.length - 1
	const data = !LOGIC_IN_DATA.test(value.slice(open + 1, close))

	return wholeValue && data ? 'define' : 'logic'
}

/**
 * Whether a business file is declaration-only, and so owes no test of its own
 * (backend `TST-19`): its top level holds nothing but imports and re-exports,
 * type-only declarations (`type`, `interface`, `declare module` / `declare
 * global` augmentations), constants that alias another value and constants
 * built by a single `define*(…)` call whose arguments are data, with at least
 * one type or one such call — no
 * function or class with a body, no statement, no branch. Read from the code,
 * never from the name: `storage.contexts.ts` over `defineStorageContexts`
 * qualifies; the same file with one helper function, an `enum`, a `let`, a
 * top-level call or a branch in its data owes its test like any other.
 */
export function isDeclarationOnly(source: string): boolean {
	let defines = 0
	let types = 0

	for (const statement of topLevelStatements(codeOf(source))) {
		let declaration = statement.replace(/^export\s+/, '')
		const exported = declaration !== statement

		const isImport = /^import\b/.test(declaration)

		if (isImport) {
			const dynamic = /^import\s*[(.]/.test(declaration)
			const assigned = declaration.includes('=')

			if (dynamic || assigned) {
				return false
			}

			continue
		}

		const reexport = exported && /^(?:\*|\{|type\s*\{)/.test(declaration)
		const typeOnly = /^(?:declare\s|type\s+[A-Za-z_$]|interface\s)/.test(
			declaration,
		)

		if (reexport || typeOnly) {
			types += typeOnly ? 1 : 0
			continue
		}

		let initializer: string
		const defaultExport = exported && /^default\s/.test(declaration)
		const constant =
			/^const\s/.test(declaration) && !/^const\s+enum\b/.test(declaration)

		if (defaultExport) {
			initializer = declaration.replace(/^default\s+/, '')
		} else if (constant) {
			declaration = declaration.replace(/^const\s+/, '')
			const assignment = topLevelIndexOf(declaration, /^=(?![=>])/)

			if (assignment === -1) {
				return false
			}

			initializer = declaration.slice(assignment + 1)
		} else {
			return false
		}

		const kind = initializerKind(initializer)

		if (kind === 'logic') {
			return false
		}

		if (kind === 'define') {
			defines += 1
		}
	}

	return defines + types > 0
}

/** A project primitive: an SPA's `src/ui/`, or `packages/web-ui/src/` (`turystack-frontend-primitives`). */
export function isPrimitiveFile(file: string): boolean {
	return /^(?:apps\/[^/]+\/src\/ui\/|packages\/web-ui\/src\/)/.test(file)
}

/**
 * The law a business file answers to: a primitive's pure util is primitives
 * `TST-5`, any other primitive file primitives `TST-9`; a frontend file is
 * frontend `TST-18`; the rest is the backend's.
 */
function businessRuleOf(context: CheckContext, file: string): string {
	if (isPrimitiveFile(file)) {
		return /\.utils?\.tsx?$/.test(file) ? 'TST-5' : 'TST-9'
	}

	return layerRule(context, file, {
		backend: 'TST-19',
		frontend: 'TST-18',
	})
}

/**
 * Every business file has its own test (`ARC-TST-8`) — backend `TST-19`,
 * frontend `TST-18`, primitives `TST-9` (and `TST-5` for a primitive's util).
 *
 * The coverage floor is per file, on one run of the unit and database cases,
 * so a business file reached only through another file's test is covered by
 * accident — and one reached only by the E2E counts as nothing. What is a
 * business file is `BUSINESS_SCOPE` (`@/business-scope.ts`), the list the
 * coverage config reads too: `domains/*\/src`, `apps/api/src` outside
 * controllers, `apps/workers/src` outside handlers, an SPA's `features/`,
 * `ui/`, `hooks/` and `support/`, `packages/web-ui/src` and every package
 * with logic; never a test, a barrel, a schema, a contract, config,
 * constants, enums, module wiring, a catalogue, a generated file, a route, a
 * controller or a handler. Its test sits beside it: exactly one
 * `<name>.test.ts(x)`, holding its unit and database cases. A backend file
 * that is declaration-only ({@link isDeclarationOnly}) owes none: it has no
 * function or branch of its own, and is counted as exempt.
 */
export const businessFileTested: Check = {
	id: 'business-file-tested',
	rules: [
		'ARC-TST-8',
		'TST-19',
		'TST-18',
		'TST-9',
		'TST-5',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const known = new Set(context.files)
		const business = context.files.filter((file) => {
			const inScope = isBusinessFile(file)
			const dependency = /(?:^|\/)node_modules\//.test(file)

			return inScope && !dependency
		})
		let declarationOnly = 0

		for (const file of business) {
			const tests = ownTestsOf(file)
			const present = tests.filter((test) => known.has(test))

			if (present.length === 1) {
				continue
			}

			const rule = businessRuleOf(context, file)

			// Backend `TST-19`: a declaration-only file has no logic of its own to test.
			if (present.length === 0 && rule === 'TST-19') {
				const exempt = isDeclarationOnly(await context.read(file))

				if (exempt) {
					declarationOnly += 1
					continue
				}
			}

			violations.push({
				file,
				message:
					present.length === 0
						? `a business file with no test of its own — write ${tests[file.endsWith('.tsx') ? 1 : 0]?.split('/').pop()} beside it, its unit and database cases together; the coverage floor is per file`
						: `a business file with two test files (${present.map((test) => test.split('/').pop()).join(', ')}) — one file holds its unit and database cases; merge them`,
				rule,
			})
		}

		return conclude(
			'business-file-tested',
			violations,
			business.length,
			'business file(s)',
			declarationOnly > 0
				? ` · ${declarationOnly} declaration-only, exempt (TST-19)`
				: '',
		)
	},
}

export const TEST_PLACEMENT_CHECKS: Check[] = [
	businessFileTested,
	e2eOutsideSource,
	routeEndToEnd,
	routeNoUnitTest,
]
