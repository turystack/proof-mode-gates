import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { resolveImport } from '@/checks/contracts.js'
import {
	isBlueprintApp,
	isReactUiProject,
	manifestOf,
	packageDirs,
	packageOf,
} from '@/checks/project-root.js'
import {
	closeOf,
	codeOf,
	importsOf,
	objectEntries,
	type Scanned,
	scan,
} from '@/checks/source.js'

/**
 * Placement and wiring laws for the application layer.
 *
 * The theme running through them: a decision that belongs to the route tree —
 * who may enter, what the address carries, what happens when it throws — must
 * be visible *in* the route tree. Pushed down into a component it becomes a
 * decision you can only find by rendering the screen.
 */

const isRoute = (file: string) => /(?:^|\/)routes?\/.+\.tsx$/.test(file)

/**
 * `RTE-7` / `PRM-3` — authorization is declared on the route, not inside the
 * screen.
 *
 * A screen that checks permission has already mounted, already fetched, and
 * already told the user this page exists. The route is the only place where
 * "no" costs nothing. A screen that checks the session (`RTE-7`) is the same
 * mistake one step earlier: the gate belongs in the pathless layout's
 * `beforeLoad`. A permission check is `PRM-3`'s finding.
 */
const AUTHENTICATION_IN_SCREEN =
	/\b(?:useSession|isAuthenticated|isSignedIn)\b|!\s*session\b/
const PERMISSION_IN_SCREEN =
	/\b(?:if\s*\(\s*)?(?:!?\s*(?:can|hasPermission|isAllowed|useCan)\s*\()/

export const authGatePlacement: Check = {
	id: 'auth-gate-placement',
	rules: [
		'RTE-7',
		'PRM-3',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const screens = context.files.filter((file) => {
			const isScreenFile = /\.(?:page|screen)\.tsx$/.test(file)

			if (!isScreenFile) {
				return false
			}

			const isRouteFile = isRoute(file)

			return !isRouteFile
		})

		for (const file of screens) {
			const source = await context.read(file)
			const session = AUTHENTICATION_IN_SCREEN.exec(source)

			if (session) {
				violations.push({
					file,
					line: lineOf(source, session.index),
					message:
						"decides authentication inside the screen — by then it has mounted; the session gate is the pathless layout's beforeLoad",
					rule: 'RTE-7',
				})
			}

			const match = PERMISSION_IN_SCREEN.exec(source)

			if (!match) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, match.index),
				message:
					'decides access inside the screen — by then it has mounted, fetched and told the user the page exists; declare it on the route',
				rule: 'PRM-3',
			})
		}

		return conclude(
			'auth-gate-placement',
			violations,
			screens.length,
			'screen(s)',
		)
	},
}

/**
 * `ARC-DEL-9` — a screen is reachable by its address alone.
 *
 * A route that only works when you arrive from somewhere else cannot be
 * bookmarked, shared or reloaded, which is three quarters of how people
 * actually use a URL.
 */
export const deepLink: Check = {
	id: 'deep-link',
	rules: [
		'ARC-DEL-9',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const routes = context.files.filter(isRoute)

		for (const file of routes) {
			const source = await context.read(file)
			const match = /\b(?:location|useLocation\(\))\.state\b/.exec(source)

			if (!match) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, match.index),
				message:
					'reads router state the address does not carry — the screen then cannot be bookmarked, shared or reloaded, which is most of what a URL is for',
				rule: 'ARC-DEL-9',
			})
		}

		return conclude('deep-link', violations, routes.length, 'route(s)')
	},
}

/**
 * `RTE-3` — the search params a route accepts are declared and validated.
 *
 * Undeclared, a hand-edited URL reaches the screen as whatever the user typed,
 * and the first thing that treats it as a number gets a string.
 */
export const searchSchema: Check = {
	id: 'search-schema',
	rules: [
		'RTE-3',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const routes = context.files.filter(isRoute)
		let usingSearch = 0

		for (const file of routes) {
			const source = await context.read(file)

			const readsSearch = /\buseSearch\b|\bsearchParams\b/.test(source)

			if (!readsSearch) {
				continue
			}

			usingSearch += 1

			const declaresSearch = /validateSearch|searchSchema|\.parse\(/.test(
				source,
			)

			if (declaresSearch) {
				continue
			}

			violations.push({
				file,
				message:
					'reads search params it never declared — a hand-edited URL then arrives as whatever was typed, and the first thing treating it as a number gets a string',
				rule: 'RTE-3',
			})
		}

		return conclude(
			'search-schema',
			violations,
			usingSearch,
			'route(s) reading search',
		)
	},
}

/**
 * The search keys that make a route's search a list's search: pagination and
 * sorting. Read from the *keys* of the `validateSearch` schema — never from the
 * file's words, which is how "Open this page…" made the sign-in route a list.
 * A filter key alone (`status`) is not evidence: a settings tab is a key too.
 */
const LIST_KEY =
	/^(?:page|limit|offset|per_page|page_size|pageSize|perPage|cursor|next_cursor|previous_cursor|pagination|sort|sort_by|sortBy|order_by|orderBy|sort_order|sortOrder|direction)$/

/** A query-dsl schema constructor: the declaration is a list's by construction. */
const QUERY_DSL_SCHEMA =
	/^(?:QuerySchema|PaginationSchema|PagePaginationSchema|CursorPaginationSchema|SortSchema|ListSchema|RangeSchema|MoneyRangeSchema|DateRangeSchema|SearchSchema|IdsSchema|TagsSchema|BooleanSchema|TimezoneSchema)$/

/** The SDK's generated list params (`listOrdersQueryParamsSchema`). */
const SDK_LIST = /^list\w*QueryParams(?:Schema)?$/

/** A list-query module: the feature's `<feature>.query.ts`, or query-dsl itself. */
const LIST_MODULE =
	/(?:^|\/)[\w-]+\.query(?:\.[jt]sx?)?$|^@turystack\/query-dsl(?:\/|$)/

/** Where a product writes screens: routes, features, layouts, its own ui. */
const SCREEN_CODE = /(?:^|\/)src\/(?:routes|features|layouts|ui)\/.+\.tsx?$/

const isTest = (file: string) => /\.(?:test|spec|stories)\.tsx?$/.test(file)

type SearchEvidence = {
	/** Why this is a list route; undefined when it is not one. */
	list?: string
	/** The codec is applied somewhere the schema reaches. */
	codec: boolean
}

/** A line that opens the next statement: code here carries no semicolons. */
const NEXT_STATEMENT =
	/^\n\s*(?:export|import|const|let|var|function|async\s+function|type|interface|class|enum|declare)\s/

/** The end of the expression starting at `from`: a top-level `,`, a closer or the next statement. */
function expressionEnd(code: string, from: number): number {
	let depth = 0

	for (let at = from; at < code.length; at += 1) {
		const character = code[at]

		if (character === '=' && code[at + 1] === '>') {
			at += 1
			continue
		}

		if (character === '\n' && depth === 0) {
			const statementStarts = NEXT_STATEMENT.test(code.slice(at, at + 80))

			if (statementStarts) {
				return at
			}
		}

		const openingBracket = '([{'.includes(character)
		const closingBracket = ')]}'.includes(character)

		if (openingBracket) {
			depth += 1
		} else if (closingBracket) {
			if (depth === 0) {
				return at
			}

			depth -= 1
		} else if (character === ',' && depth === 0) {
			return at
		}
	}

	return code.length
}

/** The `[start, end)` a top-level `const|let|function NAME` defines, if any. */
function definitionOf(
	code: string,
	name: string,
):
	| [
			number,
			number,
	  ]
	| undefined {
	const escaped = name.replace(/\$/g, '\\$')
	const constant = new RegExp(
		`(?:^|[;\\n])\\s*(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\b[^=\\n]*=`,
	).exec(code)

	if (constant) {
		const start = (constant.index ?? 0) + constant[0].length

		return [
			start,
			expressionEnd(code, start),
		]
	}

	const functionDeclaration = new RegExp(
		`(?:^|[;\\n])\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\b`,
	).exec(code)

	if (functionDeclaration) {
		const start =
			(functionDeclaration.index ?? 0) + functionDeclaration[0].length
		const body = code.indexOf('{', code.indexOf(')', start))

		return [
			start,
			body === -1 ? code.length : closeOf(code, body) + 1,
		]
	}

	return undefined
}

/** Candidate files for a local import: relative, or `@/` from the package's `src/`. */
function localTargets(file: string, module: string): string[] {
	let base: string | undefined

	const isRelative = module.startsWith('.')
	const isSourceAlias = module.startsWith('@/')

	if (isRelative) {
		base = resolveImport(file, module)
	} else if (isSourceAlias) {
		const root = /^(.*?(?:^|\/)src\/)/.exec(file)?.[1]

		base = root === undefined ? undefined : `${root}${module.slice(2)}`
	}

	if (base === undefined) {
		return []
	}

	const stem = base.replace(/\.[cm]?jsx?$/, '')

	return [
		base,
		`${stem}.ts`,
		`${stem}.tsx`,
		`${stem}/index.ts`,
		`${stem}/index.tsx`,
	]
}

/** The entry of a package of the workspace, by the name it is imported with. */
async function packageTargets(
	context: CheckContext,
	module: string,
): Promise<string[]> {
	if (!module.startsWith('@')) {
		return []
	}

	for (const dir of packageDirs(context)) {
		const manifest = await manifestOf(context, dir)

		if (manifest?.name === module) {
			return [
				`${dir}/src/index.ts`,
				`${dir}/src/index.tsx`,
			]
		}
	}

	return []
}

const STAR_BARREL_DEPTH = 4

/**
 * Where `name` is defined behind a barrel's `export * from` lines, followed
 * through nested barrels (a feature's `index.ts` re-exporting a
 * `support/<concern>/index.ts`), with the module that re-exported it last.
 */
async function starDefinition(
	context: CheckContext,
	file: string,
	scanned: Scanned,
	name: string,
	depth = 0,
): Promise<
	| {
			definition: [
				number,
				number,
			]
			file: string
			module: string
			scanned: Scanned
			source: string
	  }
	| undefined
> {
	if (depth > STAR_BARREL_DEPTH) {
		return undefined
	}

	for (const star of scanned.code.matchAll(/export\s*\*\s*from\s*(['"])/g)) {
		const module = scanned.literals
			.find((item) => item.start === (star.index ?? 0) + star[0].length - 1)
			?.text.slice(1, -1)

		if (!module) {
			continue
		}

		const next = localTargets(file, module).find((candidate) =>
			context.files.includes(candidate),
		)

		if (!next) {
			continue
		}

		const source = await context.read(next)
		const nextScanned = scan(source)
		const definition = definitionOf(nextScanned.code, name)

		if (definition) {
			return {
				definition,
				file: next,
				module,
				scanned: nextScanned,
				source,
			}
		}

		const deeper = await starDefinition(
			context,
			next,
			nextScanned,
			name,
			depth + 1,
		)

		if (deeper) {
			return deeper
		}
	}

	return undefined
}

/**
 * What a `validateSearch` (or a definition it reaches) says about its search:
 * whether its keys or its schema make it a list, and whether the codec runs.
 *
 * Followed through the same file's top-level constants and functions, and
 * through local imports — a re-exporting barrel included — a few hops deep.
 * An import from a list-query module, or a query-dsl schema, is a list by
 * construction; an import from a package this cannot read is not guessed at.
 */
async function searchEvidence(
	context: CheckContext,
	file: string,
	source: string,
	scanned: Scanned,
	range: [
		number,
		number,
	],
	seen: Set<string>,
	depth = 0,
): Promise<SearchEvidence> {
	const { code } = scanned
	const slice = code.slice(range[0], range[1])
	const evidence: SearchEvidence = {
		codec: /\bfromSearchParameters\s*\(/.test(slice),
	}

	for (
		let at = slice.indexOf('{');
		at !== -1;
		at = slice.indexOf('{', at + 1)
	) {
		for (const entry of objectEntries(source, code, range[0] + at)) {
			if (!entry.key) {
				continue
			}

			const isListKey = LIST_KEY.test(entry.key)

			if (isListKey) {
				evidence.list ??= `its search declares \`${entry.key}\``
			}
		}
	}

	if (depth > 3) {
		return evidence
	}

	const imports = importsOf(source, scanned)
	const names = new Set(
		[
			// A member (`shape.sort`) is no name of its own; one spread (`...read(…)`) is.
			...slice.matchAll(/(?<![\w$])(?<!(?<!\.\.)\.)([A-Za-z_$][\w$]*)/g),
		].map((match) => match[1]),
	)

	for (const name of names) {
		let isListSchema = QUERY_DSL_SCHEMA.test(name)

		if (!isListSchema) {
			isListSchema = SDK_LIST.test(name)
		}

		if (isListSchema) {
			evidence.list ??= `its schema is \`${name}\``
			continue
		}

		const binding = imports.find((item) => item.local === name)

		if (binding) {
			const fromListModule = LIST_MODULE.test(binding.module)
			const isCodec =
				binding.imported === 'fromSearchParameters' ||
				binding.imported === 'toSearchParameters'

			if (fromListModule && !isCodec) {
				evidence.list ??= `its schema comes from the list-query module '${binding.module}'`
			}

			const targets = binding.module.startsWith('@/')
				? localTargets(file, binding.module)
				: [
						...localTargets(file, binding.module),
						...(await packageTargets(context, binding.module)),
					]

			for (const target of targets) {
				const isProjectFile = context.files.includes(target)

				if (!isProjectFile) {
					continue
				}

				const alreadySeen = seen.has(`${target}#${binding.imported}`)

				if (alreadySeen) {
					continue
				}

				seen.add(`${target}#${binding.imported}`)

				const other = await context.read(target)
				const otherScanned = scan(other)
				const reexport = importsOf(other, otherScanned).find(
					(item) => item.local === binding.imported,
				)
				const reexported = new RegExp(
					`export\\s*\\{[^}]*\\b${binding.imported}\\b[^}]*\\}\\s*from\\s*(['"])`,
				).exec(otherScanned.code)
				const defined = definitionOf(otherScanned.code, binding.imported)

				if (defined) {
					const found = await searchEvidence(
						context,
						target,
						other,
						otherScanned,
						defined,
						seen,
						depth + 1,
					)

					evidence.list ??= found.list
					evidence.codec ||= found.codec
				} else if (reexport || reexported) {
					const module =
						reexport?.module ??
						otherScanned.literals
							.find(
								(item) =>
									item.start ===
									(reexported?.index ?? 0) + (reexported?.[0].length ?? 1) - 1,
							)
							?.text.slice(1, -1)

					let fromListModule = false

					if (module) {
						fromListModule = LIST_MODULE.test(module)
					}

					if (fromListModule) {
						evidence.list ??= `its schema comes from the list-query module '${module}'`
					}

					for (const next of module ? localTargets(target, module) : []) {
						const isProjectFile = context.files.includes(next)

						if (!isProjectFile) {
							continue
						}

						const third = await context.read(next)
						const thirdScanned = scan(third)
						const inner = definitionOf(thirdScanned.code, binding.imported)

						if (inner) {
							const found = await searchEvidence(
								context,
								next,
								third,
								thirdScanned,
								inner,
								seen,
								depth + 2,
							)

							evidence.list ??= found.list
							evidence.codec ||= found.codec
						}

						break
					}
				} else {
					// A barrel that re-exports everything — `export * from
					// '@/features/members/support/members'` — names no binding; the
					// module that defines it is the one to read, through as many
					// barrels as stand in between.
					const starred = await starDefinition(
						context,
						target,
						otherScanned,
						binding.imported,
					)

					if (starred) {
						if (LIST_MODULE.test(starred.module)) {
							evidence.list ??= `its schema comes from the list-query module '${starred.module}'`
						}

						const found = await searchEvidence(
							context,
							starred.file,
							starred.source,
							starred.scanned,
							starred.definition,
							seen,
							depth + 2,
						)

						evidence.list ??= found.list
						evidence.codec ||= found.codec
					}
				}

				break
			}

			continue
		}

		const local = definitionOf(code, name)

		if (!local) {
			continue
		}

		const alreadySeen = seen.has(`${file}#${name}`)
		const outsideRange = local[0] < range[0] || local[0] >= range[1]

		if (!alreadySeen && outsideRange) {
			seen.add(`${file}#${name}`)

			const found = await searchEvidence(
				context,
				file,
				source,
				scanned,
				local,
				seen,
				depth + 1,
			)

			evidence.list ??= found.list
			evidence.codec ||= found.codec
		}
	}

	return evidence
}

/**
 * Text that only a filter grammar writes: an operator prefix (`!x`, `>=10`,
 * `<3`, `-created_at`), a list (`a,b`), a range (`1..5`), a relative date.
 */
const GRAMMAR = /^(?:!|<=?|>=?|~|\*|-[A-Za-z_])|,|\.\.|^now[+-]|;/

/** A URL with a query string assembled from values. */
const QUERY_IN_URL = /\?[\w-]+=|&[\w-]+=/
/** An address of somebody else (`https://www.google.com/maps?q=…`): its grammar is theirs. */
const FOREIGN_URL = /^['"`]https?:\/\/(?!localhost)/

/**
 * `new URLSearchParams(…)` that *reads* — `.get`/`.getAll`/`.has` straight
 * off it, or a variable only ever read that way — is not a builder: reading a
 * `tab` off the address declares no grammar.
 */
function readsOnly(code: string, at: number, end: number): boolean {
	const after = code.slice(end).trimStart()

	const readsDirectly = /^\.\s*(?:get|getAll|has)\s*\(/.test(after)

	if (readsDirectly) {
		return true
	}

	const assigned = /(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*$/.exec(
		code.slice(Math.max(0, at - 120), at),
	)

	if (!assigned) {
		return false
	}

	const uses = [
		...code
			.slice(end)
			.matchAll(
				new RegExp(
					`(?<![\\w$.])${assigned[1]}(?![\\w$])(\\s*\\.\\s*(\\w+))?`,
					'g',
				),
			),
	]

	if (uses.length === 0) {
		return false
	}

	return uses.every((use) =>
		/^(?:get|getAll|has|keys|entries|forEach|size)$/.test(use[2] ?? ''),
	)
}

type Build = {
	at: number
	what: string
}

/** Every place screen code writes search params itself. */
function handBuilds(source: string, scanned: Scanned): Build[] {
	const { code, literals } = scanned
	const builds: Build[] = []

	for (const match of code.matchAll(/\bnew\s+URLSearchParams\s*\(/g)) {
		const at = match.index ?? 0
		const open = at + match[0].length - 1
		const end = closeOf(code, open) + 1

		if (end > 0) {
			const onlyReads = readsOnly(code, at, end)

			if (onlyReads) {
				continue
			}
		}

		builds.push({
			at,
			what: 'a URLSearchParams assembled by hand',
		})
	}

	for (const match of code.matchAll(
		/\.searchParams\s*\.\s*(?:set|append)\s*\(/g,
	)) {
		builds.push({
			at: match.index ?? 0,
			what: 'searchParams.set/append',
		})
	}

	// `navigate({ search: … })` / `<Link search={…}>`: a value written as
	// grammar text, or interpolated into it, is a filter nobody serialized.
	for (const match of code.matchAll(/\bsearch\s*[:=]\s*\{?/g)) {
		const from = (match.index ?? 0) + match[0].length
		const end = expressionEnd(code, from)
		const objects: number[] = []

		for (
			let at = code.indexOf('{', from - 1);
			at !== -1 && at < end;
			at = code.indexOf('{', at + 1)
		) {
			objects.push(at)
		}

		for (const open of objects) {
			for (const entry of objectEntries(source, code, open)) {
				if (!entry.key) {
					continue
				}

				const value = literals.find((literal) => {
					const insideValue =
						literal.start >= entry.value[0] && literal.start < entry.value[1]

					if (!insideValue) {
						return false
					}

					const leading = code.slice(entry.value[0], literal.start).trim()

					return leading === ''
				})

				if (!value || value.kind === 'regex') {
					continue
				}

				const text = value.text.slice(1, -1)

				let writtenAsFilter = value.interpolated

				if (!writtenAsFilter) {
					writtenAsFilter = GRAMMAR.test(text)
				}

				if (!writtenAsFilter) {
					writtenAsFilter = /\+/.test(code.slice(value.end, entry.value[1]))
				}

				if (writtenAsFilter) {
					builds.push({
						at: entry.offset,
						what: `\`${entry.key}: ${value.text}\` written as filter text`,
					})
				}
			}
		}
	}

	// A URL whose query is a template or a concatenation: `/orders?status=${x}`.
	for (const literal of literals) {
		if (literal.kind === 'regex') {
			continue
		}

		const holdsQuery =
			QUERY_IN_URL.test(literal.text) && !FOREIGN_URL.test(literal.text)

		if (!holdsQuery) {
			continue
		}

		const concatenated = /^\s*\+/.test(
			code.slice(literal.end, literal.end + 40),
		)

		if (literal.interpolated || concatenated) {
			builds.push({
				at: literal.start,
				what: `a query string built into a URL (${literal.text.slice(0, 40)})`,
			})
		}
	}

	return builds.sort((left, right) => left.at - right.at)
}

/**
 * `LST-1`, `LST-2` (`ARC-CTR-8`, `RTE-3`) — a list's address goes through the
 * query-dsl codec, at both ends.
 *
 * The SDK carries the transport and none of the rules: Kubb does not generate
 * the `refine`/`transform` that reject `>5;<3`, dedupe a list or read
 * `now-30d`, so a `validateSearch` built on the SDK schema accepts URLs the API
 * refuses, and the screen and the server disagree about what the filter means.
 * `fromSearchParameters` parses with the API's own rules; `toSearchParameters` and the
 * per-type serializers write the wire back. A query string assembled by hand
 * in screen code is the same disagreement on the way out — it writes a grammar
 * nobody declared. `src/api/` (the one transport) and `src/auth/` (the PKCE
 * redirect) are not screen code and are not read.
 *
 * Read from code, never from comments or copy text: a list route is one whose
 * `validateSearch` schema has pagination or sort keys, or is built from a
 * list-query module (followed through local imports); the codec counts only
 * when `fromSearchParameters(` is code the schema reaches.
 *
 * Path-scoped on purpose, which is why this is a runner gate and not a Grit
 * pattern: "a list route" and "screen code" are claims about where a file
 * sits, and a Biome plugin sees one syntax tree with no path.
 */
export const listSearchCodec: Check = {
	id: 'list-search-codec',
	rules: [
		'LST-1',
		'LST-2',
		'RTE-3',
		'ARC-CTR-8',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const screens = context.files.filter((file) => {
			const isScreenCode = SCREEN_CODE.test(file)

			if (!isScreenCode) {
				return false
			}

			const isTestFile = isTest(file)

			return !isTestFile
		})
		let inspected = 0

		for (const file of screens) {
			const source = await context.read(file)
			const scanned = scan(source)
			const isRouteFile = isRoute(file)
			let validates: RegExpExecArray | null = null

			if (isRouteFile) {
				validates = /\bvalidateSearch\s*:/.exec(scanned.code)
			}
			let list: SearchEvidence | undefined

			if (validates) {
				const from = validates.index + validates[0].length

				list = await searchEvidence(
					context,
					file,
					source,
					scanned,
					[
						from,
						expressionEnd(scanned.code, from),
					],
					new Set(),
				)
			}

			const builds = handBuilds(source, scanned)

			if (!list?.list && builds.length === 0) {
				continue
			}

			inspected += 1

			if (list?.list && !list.codec && validates) {
				violations.push({
					file,
					line: lineOf(source, validates.index),
					message: `a list route's validateSearch without the query-dsl codec (${list.list}) — parse with fromSearchParameters(shape, raw) so the URL obeys the API's own rules; the SDK schema carries the shape, not the rules`,
					rule: 'LST-1',
				})
			}

			for (const build of builds) {
				violations.push({
					file,
					line: lineOf(source, build.at),
					message: `search params built by hand in screen code (${build.what}) — write a list filter with toSearchParameters(shape, value) or the per-type serializers from @turystack/query-dsl, never a grammar of your own`,
					rule: 'LST-2',
				})
			}
		}

		return conclude(
			'list-search-codec',
			violations,
			inspected,
			'list route(s) or param builder(s)',
		)
	},
}

/**
 * `ERR-6` — a route subtree has an error boundary.
 *
 * Without one, a throw anywhere below unmounts the whole application and the
 * user gets a blank page, which is the one state no design ever specified.
 */
export const errorBoundary: Check = {
	id: 'error-boundary',
	rules: [
		'ERR-6',
	],
	async run(context: CheckContext) {
		const routes = context.files.filter(isRoute)

		if (routes.length === 0) {
			return {
				id: errorBoundary.id,
				state: 'skipped',
				summary: 'no route to inspect',
				violations: [],
			}
		}

		let boundaries = 0

		for (const file of routes) {
			const source = await context.read(file)

			const declaresBoundary =
				/errorComponent|ErrorBoundary|componentDidCatch/.test(source)

			if (declaresBoundary) {
				boundaries += 1
			}
		}

		return boundaries > 0
			? {
					id: errorBoundary.id,
					state: 'pass',
					summary: `${boundaries} of ${routes.length} route(s) declare a boundary`,
					violations: [],
				}
			: {
					id: errorBoundary.id,
					state: 'fail',
					summary: `${routes.length} route(s), no error boundary anywhere`,
					violations: [
						{
							file: routes[0],
							message:
								'no error boundary in the route tree — a throw below then unmounts the application and the user gets a blank page, the one state no design specified',
							rule: 'ERR-6',
						},
					],
				}
	},
}

/**
 * `PRF-1` — a route is split from the shell.
 *
 * Without splitting, opening the login page downloads the admin area, and the
 * first paint waits on code the visitor will never run.
 *
 * Judged per app — the nearest folder above the route holding a
 * `vite.config.*` (else the folder before `src/routes/` or `routes/`). An app is
 * split when its `vite.config.*` turns on the router plugin's
 * `autoCodeSplitting: true` (which splits every route file, and after which a
 * hand-written `lazy()` is the thing the router's docs say not to add) or when
 * a route of its own loads lazily. One app's flag says nothing about another's.
 */
export function appOfRoute(file: string): string | undefined {
	const match = /^(.*?)(?:^|\/)(?:src\/)?routes?\//.exec(file)

	return match ? match[1] : undefined
}

const VITE_CONFIG = /(?:^|\/)vite\.config\.[cm]?[jt]s$/

function appDir(file: string): string {
	const parts = file.split('/')

	return parts.slice(0, -1).join('/')
}

/**
 * The app a route belongs to: the nearest ancestor folder holding a
 * `vite.config.*`, so `apps/w/src/app/routes/x.tsx` belongs to `apps/w`.
 */
export function nearestViteDir(
	viteDirs: Set<string>,
	file: string,
): string | undefined {
	const parts = file.split('/').slice(0, -1)

	for (let depth = parts.length; depth >= 0; depth -= 1) {
		const dir = parts.slice(0, depth).join('/')

		const holdsViteConfig = viteDirs.has(dir)

		if (holdsViteConfig) {
			return dir
		}
	}

	return undefined
}

export const routeSplitting: Check = {
	id: 'route-splitting',
	rules: [
		'PRF-1',
	],
	async run(context: CheckContext) {
		const apps = new Map<string, string[]>()
		const viteDirs = new Set(
			context.files.filter((file) => VITE_CONFIG.test(file)).map(appDir),
		)

		for (const file of context.files.filter(isRoute)) {
			const app = nearestViteDir(viteDirs, file) ?? appOfRoute(file) ?? ''
			apps.set(app, [
				...(apps.get(app) ?? []),
				file,
			])
		}

		const violations: Violation[] = []
		const judged: string[] = []
		const notes: string[] = []

		for (const [app, routes] of [
			...apps,
		].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
			const configs = context.files.filter((file) => {
				const isViteConfig = VITE_CONFIG.test(file)

				if (!isViteConfig) {
					return false
				}

				return appDir(file) === app
			})
			let auto = false

			for (const config of configs) {
				const configCode = scan(await context.read(config)).code
				const splitsAutomatically = /autoCodeSplitting\s*:\s*true/.test(
					configCode,
				)

				if (splitsAutomatically) {
					auto = true
				}
			}

			let lazy = 0

			for (const file of routes) {
				const routeCode = scan(await context.read(file)).code
				const loadsLazily = /\blazy\b|React\.lazy|import\(/.test(routeCode)

				if (loadsLazily) {
					lazy += 1
				}
			}

			const name = app === '' ? '.' : app

			if (auto || lazy > 0) {
				judged.push(name)
				notes.push(
					auto
						? `${name}: autoCodeSplitting`
						: `${name}: ${lazy} of ${routes.length} route(s) lazy`,
				)
				continue
			}

			if (routes.length < 3) {
				continue
			}

			judged.push(name)
			violations.push({
				file: routes[0],
				message: `${name}: ${routes.length} route(s), none split and no autoCodeSplitting in its vite.config — opening the login page then downloads the admin area, and the first paint waits on code the visitor never runs`,
				rule: 'PRF-1',
			})
		}

		if (judged.length === 0) {
			return {
				id: routeSplitting.id,
				state: 'skipped',
				summary:
					'no app with three or more routes — splitting is not yet a decision',
				violations: [],
			}
		}

		return violations.length > 0
			? {
					id: routeSplitting.id,
					state: 'fail',
					summary: `${violations.length} of ${judged.length} app(s) not split`,
					violations,
				}
			: {
					id: routeSplitting.id,
					state: 'pass',
					summary: notes.join(' · '),
					violations: [],
				}
	},
}

/**
 * `PRF-4` — the bundle is measured against a budget it declares.
 *
 * A budget that lives in someone's head is a budget that is exceeded gradually
 * and noticed once, by a user on a slow connection.
 *
 * Per app: every folder with a `vite.config.*` builds a bundle of its own, so
 * each needs its own budget: `webBuild({ budget })` of
 * `@turystack/frontend-config/vite` in that config, which measures the first
 * load and each page and fails the build, or a size-limit/bundlesize file
 * beside it. One app's budget measures nothing about its neighbour's entry.
 *
 * Once one app of the project builds with `webBuild`, every app does: a
 * neighbour measured by the sum of its files is split and refused another way,
 * and the two numbers cannot be compared.
 */
const WEB_BUILD = /\bwebBuild\s*\(\s*\{[^)]*?\bbudget\b/
const BUDGET_FILE =
	/(?:^|\/)(?:(?:bundlesize|size-limit)\.(?:json|jsonc|config\.[cm]?[jt]s)|\.size-limit\.(?:json|[cm]?[jt]s))$/

export const bundleBudget: Check = {
	id: 'bundle-budget',
	rules: [
		'PRF-4',
	],
	async run(context: CheckContext) {
		const apps = [
			...new Set(
				context.files.filter((file) => VITE_CONFIG.test(file)).map(appDir),
			),
		].sort()

		if (apps.length === 0) {
			return {
				id: bundleBudget.id,
				state: 'skipped',
				summary: 'no bundled application here',
				violations: [],
			}
		}

		const budgets = new Set(
			context.files.filter((file) => BUDGET_FILE.test(file)).map(appDir),
		)
		// size-limit also reads a `"size-limit"` array in the app's package.json.
		for (const app of apps) {
			const hasManifest = context.files.includes(
				app === '' ? 'package.json' : `${app}/package.json`,
			)
			let manifest: Awaited<ReturnType<typeof manifestOf>> | undefined

			if (hasManifest) {
				manifest = await manifestOf(context, app)
			}

			const declared = manifest?.['size-limit']
			const declaresList = Array.isArray(declared)

			if (declaresList && declared.length > 0) {
				budgets.add(app)
			}
		}

		const shared = new Set<string>()

		for (const file of context.files.filter((path) => VITE_CONFIG.test(path))) {
			const declaresBudget = WEB_BUILD.test(codeOf(await context.read(file)))

			if (declaresBudget) {
				shared.add(appDir(file))
			}
		}

		const violations: Violation[] = apps
			.filter((app) => (shared.size > 0 ? !shared.has(app) : !budgets.has(app)))
			.map((app) => ({
				file: app === '' ? 'package.json' : `${app}/package.json`,
				message:
					shared.size > 0
						? `${app === '' ? '.' : app} does not build with webBuild({ budget }) of @turystack/frontend-config/vite, and another app of the project does — every web app is split, measured and refused the same way`
						: `${app === '' ? '.' : app} bundles with vite and declares no budget (webBuild({ budget }) of @turystack/frontend-config/vite, or a size-limit/bundlesize file) — an undeclared budget is exceeded gradually and noticed once, by a user on a slow connection`,
				rule: 'PRF-4',
			}))

		return violations.length > 0
			? {
					id: bundleBudget.id,
					state: 'fail',
					summary: `${violations.length} of ${apps.length} bundled app(s) without a budget`,
					violations,
				}
			: {
					id: bundleBudget.id,
					state: 'pass',
					summary: `${apps.length} bundled app(s), each with its budget`,
					violations: [],
				}
	},
}

/**
 * `USO-5` — a primitive that exists is not built a second time.
 *
 * Two buttons is not twice the work; it is a permanent question about which one
 * a new screen should use, answered differently every time.
 *
 * The catalogue is what `@turystack/react-ui` actually publishes — the
 * `export * from './components/<name>'` lines of its `dist/index.d.ts`, read
 * from the package that holds the local component (falling back to the root's
 * `node_modules`). A local `X/X.tsx` is a duplicate when `X` is in it. Importing
 * react-ui is not the signal: composing it is what USO-3 asks a screen to do.
 *
 * An app's `features/…/components/` and `src/ui/` are read; `packages/web-ui`
 * — the apps' tree, shared by every app — is read whole, `layouts/` included,
 * because a copy of a primitive there is a copy every app inherits.
 */
const LOCAL_COMPONENT = [
	/(?:^|\/)components\/(?:ui\/)?([^/]+)\/\1\.tsx$/,
	/(?:^|\/)src\/ui\/([^/]+)\/\1\.tsx$/,
	/(?:^|\/)packages\/web-ui\/(?:.+\/)?([^/]+)\/\1\.tsx$/,
]

const REACT_UI_INDEX = 'node_modules/@turystack/react-ui/dist/index.d.ts'

export function reactUiCatalogue(index: string): Set<string> {
	return new Set(
		[
			...index.matchAll(
				/^\s*export\s+\*\s+from\s+['"]\.\/components\/([^'"/]+)['"]/gm,
			),
		].map((match) => match[1]),
	)
}

export const noDuplicatePrimitive: Check = {
	id: 'no-duplicate-primitive',
	rules: [
		'USO-5',
	],
	async run(context: CheckContext) {
		const isReactUi = await isReactUiProject(context)

		if (isReactUi) {
			return {
				id: noDuplicatePrimitive.id,
				state: 'skipped',
				summary:
					'this is @turystack/react-ui — its components are the catalogue, not copies of it',
				violations: [],
			}
		}

		const violations: Violation[] = []
		const installed = new Map<string, Set<string> | undefined>()
		const installedIn = async (dir: string) => {
			const alreadyRead = installed.has(dir)

			if (!alreadyRead) {
				const names = reactUiCatalogue(
					await context.read(
						dir === '' ? REACT_UI_INDEX : `${dir}/${REACT_UI_INDEX}`,
					),
				)
				installed.set(dir, names.size > 0 ? names : undefined)
			}

			return installed.get(dir)
		}
		// In a pnpm workspace react-ui is installed only where it is a
		// dependency (`apps/*/node_modules`), so `packages/web-ui` and the root
		// may see nothing of their own. The last resort is any package of the
		// workspace that has it installed: the catalogue is the library's, not
		// the app's.
		let workspace: Set<string> | undefined | null = null
		const anyInstalled = async () => {
			if (workspace === null) {
				workspace = undefined

				for (const dir of packageDirs(context)) {
					const names = await installedIn(dir)

					if (names) {
						workspace = names
						break
					}
				}
			}

			return workspace
		}
		const catalogueFor = async (dir: string | undefined) =>
			(dir ? await installedIn(dir) : undefined) ??
			(await installedIn('')) ??
			(await anyInstalled())
		const local = context.files.filter((file) => {
			const inBlueprint = isBlueprintApp(context, file)

			if (inBlueprint) {
				return false
			}

			return LOCAL_COMPONENT.some((pattern) => pattern.test(file))
		})
		let uncatalogued = 0

		for (const file of local) {
			const name =
				LOCAL_COMPONENT.map((pattern) => pattern.exec(file)?.[1]).find(
					Boolean,
				) ?? ''
			const catalogue = await catalogueFor(packageOf(context, file))

			if (!catalogue) {
				uncatalogued += 1
				continue
			}

			const shipped = catalogue.has(name)

			if (!shipped) {
				continue
			}

			violations.push({
				file,
				message: `'${name}' is a component @turystack/react-ui already ships — two of them is a permanent question about which one a new screen should use`,
				rule: 'USO-5',
			})
		}

		if (violations.length === 0 && uncatalogued > 0) {
			return {
				id: noDuplicatePrimitive.id,
				state: 'skipped',
				summary: `${uncatalogued} local component(s), but the @turystack/react-ui catalogue is not installed (node_modules/@turystack/react-ui/dist/index.d.ts) — install and build before this can be judged`,
				violations: [],
			}
		}

		return conclude(
			'no-duplicate-primitive',
			violations,
			local.length,
			'local component(s)',
			uncatalogued > 0
				? ` · ${uncatalogued} without an installed react-ui catalogue`
				: '',
		)
	},
}

/**
 * `CMP-1` — component files are kebab-case.
 *
 * The reason is not taste. Two casings on a case-insensitive filesystem is an
 * import that resolves locally and fails in CI, and the diff shows nothing.
 */
export function isKebab(name: string): boolean {
	return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
}

/**
 * Under a `routes/` folder the file name is TanStack Router's file-route
 * grammar, not a component name: `__root.tsx` is mandated by the router, and a
 * name is `.`-separated tokens. Each token must still be one the grammar
 * defines — `__root`, `index`, `route`, `$` / `$param`, `_layout`, `(group)` —
 * or kebab-case, so `routes/UserList.tsx` fails exactly as it would elsewhere.
 *
 * A leading `-` is the router's ignore prefix: `routes/_app/-profile.test.tsx`
 * is the page's test beside its route, never a route itself (`CMP-4`). What
 * follows the `-` is the route's own name (`TST-9`: `-<route>.test.tsx`), so
 * the test of `organizations/$organizationId.tsx` is
 * `-$organizationId.test.tsx` — the same tokens, held to the same grammar.
 */
export function isRouteFileName(base: string): boolean {
	const stem = base.replace(/\.tsx$/, '')
	const ignoredByRouter = stem.startsWith('-')
	const route = ignoredByRouter ? stem.slice(1) : stem

	return route.split('.').every((token) => {
		if (token === '__root' || token === '$') {
			return true
		}

		const isParameter = /^\$[a-z][a-zA-Z0-9]*$/.test(token)

		if (isParameter) {
			return true
		}

		const isPathless = /^_[a-z0-9]+(?:-[a-z0-9]+)*$/.test(token)

		if (isPathless) {
			return true
		}

		const isGroup = /^\([a-z0-9]+(?:-[a-z0-9]+)*\)$/.test(token)

		if (isGroup) {
			return true
		}

		return isKebab(token)
	})
}

export const kebabCase: Check = {
	id: 'kebab-case',
	rules: [
		'CMP-4',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const isComponentFile = /\.tsx$/.test(file)

			if (!isComponentFile) {
				return false
			}

			const inBlueprint = isBlueprintApp(context, file)

			return !inBlueprint
		})

		for (const file of files) {
			const base = file.split('/').pop() ?? ''
			const stem = base.split('.')[0]
			const isRouteFile = /(?:^|\/)routes\//.test(file)
			let wellNamed: boolean

			if (isRouteFile) {
				wellNamed = isRouteFileName(base)
			} else {
				wellNamed = isKebab(stem)
			}

			if (wellNamed) {
				continue
			}

			violations.push({
				file,
				message: `'${base}' is not kebab-case — two casings on a case-insensitive filesystem is an import that resolves locally and fails in CI, with nothing in the diff`,
				rule: 'CMP-4',
			})
		}

		return conclude('kebab-case', violations, files.length, 'component file(s)')
	},
}

/** A generated read hook, `useListOrders(` / `useGetOrder(`. */
const GENERATED_READ_HOOK = /\buse(?:List|Get)[A-Z]\w*\s*\(/g

/** React Query's read hooks, called with a type argument or without. */
const QUERY_HOOK =
	/\buse(?:Suspense|Infinite|SuspenseInfinite)?Query\s*(?:<[^()]*>)?\s*\(/g

/** The generated options of a read, `getConsoleRolesQueryOptions(`. */
const QUERY_OPTIONS_CALL = /\b\w+QueryOptions\s*\(/

/**
 * The first remote read of a source, by its offset: a generated read hook, or
 * a React Query read hook whose argument holds the generated options
 * (`useQuery(getConsoleRolesQueryOptions())`,
 * `useQuery({ ...getOrderQueryOptions(id), enabled })`) or any name the file
 * imports from the SDK (`useQuery(queryOptions({ queryFn: () =>
 * getAuthInvitations(…) }))`).
 */
export function remoteReadOf(source: string):
	| {
			index: number
	  }
	| undefined {
	const code = codeOf(source)
	const offsets: number[] = []
	const sdkNames = importsOf(source)
		.filter((binding) => binding.module.includes('~sdk') && !binding.typeOnly)
		.map((binding) => binding.local)
	const namesSdk = (argument: string) =>
		sdkNames.some((name) =>
			new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(
				argument,
			),
		)

	for (const match of code.matchAll(GENERATED_READ_HOOK)) {
		offsets.push(match.index ?? 0)
	}

	for (const match of code.matchAll(QUERY_HOOK)) {
		const start = match.index ?? 0
		const open = start + match[0].length - 1
		const close = closeOf(code, open)
		const argument = code.slice(open + 1, close === -1 ? code.length : close)

		if (QUERY_OPTIONS_CALL.test(argument) || namesSdk(argument)) {
			offsets.push(start)
		}
	}

	if (offsets.length === 0) {
		return undefined
	}

	return {
		index: Math.min(...offsets),
	}
}

/** What a query says of its own state, or a list read page after page: reading it is deciding the outcome. */
const QUERY_STATE =
	/\buse(?:Suspense)?InfiniteQuery\b|\bis(?:Pending|Loading|Error|Success|Fetched)\b|(?<![\w$.])(?:query|\w+Query)\.(?:error|status)\b/

/** A file whose name is a data surface's: what it shows is the read. */
const SURFACE_FILE =
	/-(?:board|calendar|card|chart|details|grid|list|overview|sheet|summary|table)\.tsx$/

/**
 * `UST-10` — the five outcomes come from one derivation, not from five `if`s.
 *
 * A remote read has pending, denied, error, empty and success, and the order
 * between them is law: a denial decided after the generic error branch is
 * swallowed by it, and the user is offered a retry that can never work.
 * Restating that order per surface means restating it wrongly somewhere, and
 * the wrong one is invisible until a customer hits it.
 *
 * A file under `features/` that imports the SDK (`~sdk`, either quote) and
 * reads through it — a generated `useList…(`/`useGet…(` hook, or
 * `useQuery`/`useSuspenseQuery`/`useInfiniteQuery` over generated
 * `…QueryOptions(` or over options built by hand around a name imported from
 * the SDK — calls `useDataOutcome` (`useInfiniteDataOutcome` for a list read
 * page after page). Read from code, so a comment
 * names neither a read nor the derivation.
 *
 * A side read decides nothing: the count beside a tab, the holder of an
 * e-mail already in use, a hook that hands the record on. It takes `data`
 * and the screen stands without it. It is judged when it reads the query's
 * state (`isPending`, `query.error`) or when the file is the surface itself.
 */
export const dataOutcome: Check = {
	id: 'data-outcome',
	rules: [
		'UST-10',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const inFeatures = /(?:^|\/)features\/.+\.tsx?$/.test(file)

			if (!inFeatures) {
				return false
			}

			const isAuxiliary = /\.(?:test|spec|stories)\.tsx?$/.test(file)

			return !isAuxiliary
		})
		let readers = 0

		for (const file of files) {
			const source = await context.read(file)
			const importsSdk = /from\s+(['"])[^'"]*~sdk[^'"]*\1/.test(source)

			if (!importsSdk) {
				continue
			}

			const match = remoteReadOf(source)

			if (!match) {
				continue
			}

			readers += 1

			const decides =
				QUERY_STATE.test(codeOf(source)) || SURFACE_FILE.test(file)

			if (!decides) {
				continue
			}

			const derivesOutcome =
				/\buse(?:Infinite)?DataOutcome\s*(?:<[^()]*>)?\s*\(/.test(
					codeOf(source),
				)

			if (derivesOutcome) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, match.index),
				message:
					'reads from the SDK and decides the outcome by hand — derive it once with useDataOutcome, so pending, denied, error, empty and success keep the order the law gives them',
				rule: 'UST-10',
			})
		}

		return conclude('data-outcome', violations, readers, 'remote read(s)')
	},
}

/**
 * `PRF-1` — a page does not pay for the parts of a shared package it never draws.
 *
 * A bundler drops what nobody uses from a package only when the package says
 * its modules do nothing on import: `sideEffects: false`, or the list of files
 * that do (its stylesheets). Without the field, one import from
 * `packages/web-ui` brings the whole package into the first load of every app,
 * and nothing looks wrong in the code that imports it.
 *
 * Read: the packages of the workspace a web app depends on, by name, that hold
 * TypeScript of their own.
 */
export const packageTreeShaking: Check = {
	id: 'package-tree-shaking',
	rules: [
		'PRF-1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const used = new Set<string>()
		const apps = new Set(
			context.files.filter((file) => VITE_CONFIG.test(file)).map(appDir),
		)

		for (const app of apps) {
			const manifest = await manifestOf(context, app)

			for (const name of Object.keys(manifest?.dependencies ?? {})) {
				used.add(name)
			}
		}

		const packages = packageDirs(context).filter((dir) => !apps.has(dir))
		let inspected = 0

		for (const dir of packages) {
			const manifest = await manifestOf(context, dir)
			const name = String(manifest?.name ?? '')
			const holdsCode = context.files.some((file) => {
				const isInside = file.startsWith(`${dir}/src/`)

				return isInside && /\.tsx?$/.test(file)
			})

			if (!used.has(name) || !holdsCode) {
				continue
			}

			inspected += 1

			if (manifest?.sideEffects === undefined) {
				violations.push({
					file: `${dir}/package.json`,
					message: `${name} declares no "sideEffects" — one import from it brings the whole package into the first load of every app; declare false, or the list of files that do something on import (its stylesheets)`,
					rule: 'PRF-1',
				})
			}
		}

		return conclude(
			'package-tree-shaking',
			violations,
			inspected,
			'package(s) of the web apps',
		)
	},
}

export const FRONTEND_STRUCTURE_CHECKS: Check[] = [
	authGatePlacement,
	bundleBudget,
	dataOutcome,
	deepLink,
	errorBoundary,
	kebabCase,
	listSearchCodec,
	noDuplicatePrimitive,
	packageTreeShaking,
	routeSplitting,
	searchSchema,
]
