import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	type Call,
	callsOn,
	classAliases,
	receiversOf,
} from '@/checks/receivers.js'
import {
	classesOf,
	closeOf,
	readDecorators,
	type Scanned,
	scan,
	splitTopLevel,
} from '@/checks/source.js'

/**
 * The three gates of `@turystack/nestjs-search`'s laws
 * (`turystack-backend-pattern` › `16-search.md`).
 *
 * All three read source, not types, so each one documents what it sees and
 * what it does not. The library's own repository is exempt from all three:
 * it is where the adapters live, and where the engine clients and the
 * full-text SQL are supposed to be.
 *
 * `SearchService` is found however it arrives (`receivers.ts`): a typed
 * field, an import alias, `@Inject(SearchService)` untyped, `inject(…)`, a
 * local copy, a destructured method or a bracket call.
 */

const LIB = '@turystack/nestjs-search'
const LIB_MODULE = /^@turystack\/nestjs-search(?:\/|$)/

const SOURCE_FILE = /\.(?:[cm]?js|[cm]?tsx?)$/
const NOT_SOURCE = /\.(?:test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/

function isSource(file: string): boolean {
	const hasSourceExtension = SOURCE_FILE.test(file)

	if (!hasSourceExtension) {
		return false
	}

	const isTestOrDeclaration = NOT_SOURCE.test(file)

	if (isTestOrDeclaration) {
		return false
	}

	const isDependency = /(?:^|\/)node_modules\//.test(file)

	return !isDependency
}

/** True when the gated project is the search library itself. */
async function isTheLibrary(context: CheckContext): Promise<boolean> {
	const hasPackageJson = context.files.includes('package.json')

	if (!hasPackageJson) {
		return false
	}

	try {
		return (
			(
				JSON.parse(await context.read('package.json')) as {
					name?: string
				}
			).name === LIB
		)
	} catch {
		return false
	}
}

/** Every call of `methods` on whatever holds a `SearchService` in the file. */
function searchCalls(
	source: string,
	scanned: Scanned,
	methods: string[],
): Call[] {
	const receivers = receiversOf(
		scanned.code,
		classAliases(source, scanned, 'SearchService', LIB_MODULE),
	)

	return callsOn(scanned, receivers, methods)
}

// ---------------------------------------------------------------------------
// search-tenant — SRC-1
// ---------------------------------------------------------------------------

/** Where a value comes from: the client's input, or the request object. */
type Taint = Map<string, 'input' | 'request'>

const INPUT_DECORATORS = /^@(?:Body|Query|Param|Params|Headers)\b/
const REQUEST_DECORATORS = /^@(?:Req|Request)\b/
const REQUEST_PARTS = new Set([
	'body',
	'headers',
	'params',
	// `@Request(schema)` from `@turystack/nestjs-server` names the path
	// parameters it validated `pathParameters`; `params` is the raw request's.
	'pathParameters',
	'query',
])

/** Names a binding pattern introduces: `{ a, b: c, ...d }` → a, c, d. */
function patternNames(pattern: string): Array<{
	key: string
	local: string
}> {
	return pattern
		.replace(/^\s*\{|\}\s*$/g, '')
		.split(',')
		.map((entry) => {
			const rest = /^\s*\.\.\.\s*([\w$]+)/.exec(entry)

			if (rest) {
				return {
					key: '...',
					local: rest[1],
				}
			}

			const parts = /^\s*([\w$]+)\s*(?::\s*([\w$]+))?\s*(?:=.*)?$/.exec(entry)

			return {
				key: parts?.[1] ?? '',
				local: parts?.[2] ?? parts?.[1] ?? '',
			}
		})
		.filter((name) => name.local !== '')
}

/**
 * Where an expression starting at `at` ends: a top-level `;`, `,` or closing
 * bracket, or a line break that neither ends in an operator nor is continued
 * by one.
 */
function expressionEnd(code: string, at: number): number {
	let depth = 0

	for (; at < code.length; at += 1) {
		const character = code[at]

		if (character === '=' && code[at + 1] === '>') {
			at += 1
			continue
		}

		const openingBracket = '([{'.includes(character)
		const closingBracket = ')]}'.includes(character)

		if (openingBracket) {
			depth += 1
			continue
		}

		if (closingBracket) {
			if (depth === 0) {
				return at
			}

			depth -= 1
			continue
		}

		if (depth !== 0) {
			continue
		}

		if (character === ';' || character === ',') {
			return at
		}

		if (character === '\n') {
			const before = code.slice(0, at).trimEnd()
			const after = code.slice(at).trimStart()

			const beforeContinues = /[=,([{:?|&+\-*/.<>!]$/.test(before)
			const afterContinues = /^(?:[.?:|&+\-*/=,)\]}]|=>|as\b)/.test(after)
			const statementEnds = !beforeContinues && !afterContinues

			if (statementEnds) {
				return at
			}
		}
	}

	return code.length
}

/**
 * Does the expression read client input? Casts (`as X`, `satisfies X`,
 * `<X>`), non-null `!`, `await` and parentheses are looked through; every
 * member path in it is judged, so `String(body.org)` and
 * `profile.org ?? body.org` both trace to the body.
 */
function traces(expression: string, taint: Taint): boolean {
	const plain = expression
		.replace(/\b(?:as|satisfies)\s+[\w$.]+(?:\s*<[^>]*>)?(?:\[\])*/g, ' ')
		.replace(/<[\w$.]+(?:<[^>]*>)?>(?=\s*[\w$(])/g, ' ')
		.replace(/!(?=\s*[.[)\],;]|\s*$)/g, '')
		.replace(/\?\./g, '.')
		.replace(/[()]/g, ' ')
		.replace(/\s*\.\s*/g, '.')

	for (const match of plain.matchAll(
		/(?<![\w$.])([A-Za-z_$][\w$]*)((?:\.[\w$]+|\[[^\]]*\])*)/g,
	)) {
		const root = match[1]
		const segments = [
			...match[2].matchAll(/\.([\w$]+)|\[[^\]]*\]/g),
		].map((segment) => segment[1] ?? '[]')
		const origin = taint.get(root)

		if (origin === 'input') {
			return true
		}

		if (origin === 'request') {
			const readsRequestPart = REQUEST_PARTS.has(segments[0] ?? '')

			if (readsRequestPart) {
				return true
			}
		}

		// A request-shaped path read further: `query.org`, `input.body.org`.
		const path = [
			root,
			...segments,
		]

		const readsRequestPath = path.some((segment, index) => {
			const isLast = index >= path.length - 1

			if (isLast) {
				return false
			}

			return REQUEST_PARTS.has(segment)
		})

		if (readsRequestPath) {
			return true
		}
	}

	return false
}

/** The client input a file's handlers receive, followed through its aliases. */
function clientInputs(source: string, scanned: Scanned): Taint {
	const { code } = scanned
	const taint: Taint = new Map()

	for (const info of classesOf(source, scanned)) {
		for (const member of info.members) {
			if (!member.parameters) {
				continue
			}

			for (const [start, end] of splitTopLevel(
				code,
				member.parameters[0],
				member.parameters[1],
			)) {
				const [decorators, at] = readDecorators(source, code, start)
				const rest = code.slice(at, end)
				const pattern =
					/^\s*(?:(?:public|private|protected|readonly)\s+)*(\{[^}]*\}|[\w$]+)\s*(?:\??\s*:\s*([\w$.]+))?/.exec(
						rest,
					)
				const binding = pattern?.[1] ?? ''
				const type = pattern?.[2] ?? ''
				let origin: 'input' | 'request' | undefined
				const readsInput = decorators.some((decorator) =>
					INPUT_DECORATORS.test(decorator),
				)

				if (readsInput) {
					origin = 'input'
				} else {
					const readsRequest = decorators.some((decorator) =>
						REQUEST_DECORATORS.test(decorator),
					)

					if (readsRequest) {
						origin = 'request'
					} else {
						const isDto = /Dto$/.test(type)

						if (isDto) {
							origin = 'input'
						}
					}
				}

				if (!origin) {
					continue
				}

				const destructures = binding.startsWith('{')

				if (destructures) {
					for (const name of patternNames(binding)) {
						let nameOrigin: 'input' | 'request' = 'input'

						if (origin === 'request') {
							const isRequestPart = REQUEST_PARTS.has(name.key)

							if (!isRequestPart) {
								nameOrigin = 'request'
							}
						}

						taint.set(name.local, nameOrigin)
					}
					continue
				}

				taint.set(binding, origin)
			}
		}
	}

	// Aliases, destructurings and casts, to a fixpoint.
	const declarations = [
		...code.matchAll(
			/\b(?:const|let|var)\s+(\{[^}]*\}|[\w$]+)\s*(?::[^=;\n]+)?=(?!=)/g,
		),
	].map((match) => {
		const from = match.index + match[0].length

		return {
			binding: match[1],
			expression: code.slice(from, expressionEnd(code, from)),
		}
	})
	let grew = true

	while (grew) {
		grew = false

		for (const { binding, expression } of declarations) {
			const bare = expression
				.replace(/\b(?:as|satisfies)\s+[\w$.]+(?:\s*<[^>]*>)?/g, '')
				.replace(/[()!\s]|\bawait\b/g, '')
			const requestRoot = taint.get(bare) === 'request'
			const tainted = traces(expression, taint)

			const destructures = binding.startsWith('{')
			let names: Array<{
				key: string
				local: string
			}> = [
				{
					key: '',
					local: binding,
				},
			]

			if (destructures) {
				names = patternNames(binding)
			}

			for (const name of names) {
				let origin: 'input' | 'request' | undefined

				if (requestRoot && !destructures) {
					origin = 'request'
				} else if (tainted) {
					origin = 'input'
				} else if (requestRoot) {
					const isRequestPart = REQUEST_PARTS.has(name.key)

					if (isRequestPart) {
						origin = 'input'
					}
				}

				if (!origin) {
					continue
				}

				const alreadyTainted = taint.has(name.local)

				if (!alreadyTainted) {
					taint.set(name.local, origin)
					grew = true
				}
			}
		}
	}

	return taint
}

type Tenant =
	| {
			kind: 'value'
			/** `[start, end)` of the value expression; the entry's offset. */
			start: number
			end: number
			index: number
	  }
	| {
			kind: 'missing'
	  }
	| {
			/** Something the gate cannot read: a parameter, a call, a spread of one. */
			kind: 'opaque'
	  }

/** The `tenant` entry of the object literal whose `{` is at `open`. */
function tenantIn(
	code: string,
	open: number,
	depth: number,
	resolve: (name: string, depth: number) => Tenant,
): Tenant {
	const close = closeOf(code, open)
	let opaque = false

	for (const [start, end] of splitTopLevel(
		code,
		open + 1,
		close === -1 ? code.length : close,
	)) {
		const entry = code.slice(start, end)
		const spread = /^\s*\.\.\.\s*([\w$]+)\s*$/.exec(entry)

		if (spread) {
			const inner = resolve(spread[1], depth + 1)

			if (inner.kind === 'value') {
				return inner
			}

			opaque ||= inner.kind === 'opaque'
			continue
		}

		const spreads = /^\s*\.\.\./.test(entry)

		if (spreads) {
			opaque = true
			continue
		}

		const key = /^\s*tenant\s*(:)?/.exec(entry)

		if (!key) {
			continue
		}

		const keyAt = start + entry.indexOf('tenant')

		return key[1]
			? {
					end,
					index: keyAt,
					kind: 'value',
					start: code.indexOf(':', keyAt) + 1,
				}
			: {
					end: keyAt + 'tenant'.length,
					index: keyAt,
					kind: 'value',
					start: keyAt,
				}
	}

	return opaque
		? {
				kind: 'opaque',
			}
		: {
				kind: 'missing',
			}
}

/**
 * The tenant an options expression carries: an object literal, or a variable
 * holding one (`const options = { tenant, … }`), followed through spreads and
 * `options.tenant = …` assignments.
 */
function tenantOfArgument(code: string, from: number, to: number): Tenant {
	const resolve = (name: string, depth: number): Tenant => {
		if (depth > 4) {
			return {
				kind: 'opaque',
			}
		}

		const assignment = new RegExp(
			`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*\\.\\s*tenant\\s*=(?!=)`,
		).exec(code)

		if (assignment) {
			const start = assignment.index + assignment[0].length

			return {
				end: expressionEnd(code, start),
				index: assignment.index + assignment[0].indexOf('tenant'),
				kind: 'value',
				start,
			}
		}

		const declaration = new RegExp(
			`\\b(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\s*(?::[^=;\\n]+)?=\\s*(?:\\{|([\\w$]+)\\s*(?=[;\\n]|$))`,
		).exec(code)

		if (!declaration) {
			return {
				kind: 'opaque',
			}
		}

		if (declaration[1]) {
			return resolve(declaration[1], depth + 1)
		}

		return tenantIn(
			code,
			declaration.index + declaration[0].length - 1,
			depth,
			resolve,
		)
	}

	const text = code.slice(from, to)
	const lead = text.length - text.trimStart().length
	const trimmed = text.trim()

	const isObjectLiteral = trimmed.startsWith('{')

	if (isObjectLiteral) {
		return tenantIn(code, from + lead, 0, resolve)
	}

	const identifier = /^([\w$]+)$/.exec(trimmed)

	return identifier
		? resolve(identifier[1], 0)
		: {
				kind: 'opaque',
			}
}

/**
 * `SRC-1` — every index declares its tenant, and every query takes it from
 * the token's scope.
 *
 * The heuristic, per source file (tests and `.d.ts` skipped):
 * - each `defineIndex(…)` whose definition has no `tenant` entry is a
 *   finding. The definition may be a literal or a variable holding one, and
 *   spreads of such variables are followed; anything else (a parameter, a
 *   call) cannot be read and passes — the library refuses a missing tenant at
 *   boot anyway;
 * - each `query(…)` / `queryMany(…)` on a `SearchService` is a finding when
 *   its options carry no `tenant`, read the same way (literal, variable,
 *   spread, `options.tenant = …`), or when the tenant **traces to client
 *   input**. Client input is a parameter decorated `@Body`, `@Query`,
 *   `@Param`, `@Headers` (or typed `…Dto`), and the `body`, `query`, `params`
 *   and `headers` of a `@Req`/`@Request` parameter — followed through
 *   aliases (`const b = body`), destructurings (`const { org } = body`),
 *   casts (`(body as X).org`, `dto!.org`) and calls wrapping them. A path
 *   that reads a request part further (`input.query.org`) traces too. The
 *   token's scope (`@AuthenticatedProfile() profile`, `req.user`) does not.
 *
 * Limits: names are followed per file, not per scope — a `body` alias in one
 * method taints a `body` of the same name in another (over-reports). A tenant
 * that reached a use-case's input from the body upstream —
 * `tenant: input.organization_id` — passes; whether the controller filled it
 * from the token is `ARC-SEC-1`'s (`grit:no-scope-from-input`).
 */
export const searchTenant: Check = {
	id: 'search-tenant',
	rules: [
		'SRC-1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let inspected = 0

		const isSearchLibrary = await isTheLibrary(context)

		if (isSearchLibrary) {
			return conclude(
				'search-tenant',
				[],
				0,
				'index or query',
				' (the search library itself)',
			)
		}

		for (const file of context.files) {
			const isSourceFile = isSource(file)

			if (!isSourceFile) {
				continue
			}

			const source = await context.read(file)

			const usesSearch = /\bdefineIndex\b|SearchService/.test(source)

			if (!usesSearch) {
				continue
			}

			const scanned = scan(source)
			const { code, literals } = scanned

			for (const match of code.matchAll(/\bdefineIndex\s*(?:<[^>]*>)?\s*\(/g)) {
				const open = match.index + match[0].length - 1
				const close = closeOf(code, open)
				const args = splitTopLevel(
					code,
					open + 1,
					close === -1 ? code.length : close,
				)
				const name =
					literals.find((literal) => literal.start > open)?.text.slice(1, -1) ??
					'?'

				inspected += 1

				const definition = args[1]
				const tenant = definition
					? tenantOfArgument(code, definition[0], definition[1])
					: {
							kind: 'missing' as const,
						}

				if (tenant.kind === 'missing') {
					violations.push({
						file,
						line: lineOf(source, match.index),
						message: `defineIndex('${name}') declares no \`tenant\` — every index is scoped by one field, and the query filters by it from the token`,
						rule: 'SRC-1',
					})
				}
			}

			const calls = searchCalls(source, scanned, [
				'query',
				'queryMany',
			])

			if (calls.length === 0) {
				continue
			}

			const taint = clientInputs(source, scanned)

			for (const call of calls) {
				const options = splitTopLevel(code, call.open + 1, call.close)[1]
				const tenant = options
					? tenantOfArgument(code, options[0], options[1])
					: {
							kind: 'missing' as const,
						}

				inspected += 1

				if (tenant.kind === 'missing') {
					violations.push({
						file,
						line: lineOf(source, call.index),
						message: `SearchService.${call.method} passes no \`tenant\` — take it from the authenticated scope (\`profile.organization_id\`)`,
						rule: 'SRC-1',
					})
					continue
				}

				if (tenant.kind !== 'value') {
					continue
				}

				const value = code.slice(tenant.start, tenant.end).trim()

				const fromClientInput = traces(value, taint)

				if (fromClientInput) {
					violations.push({
						file,
						line: lineOf(source, tenant.index),
						message: `SearchService.${call.method} takes its tenant from client input (\`${source
							.slice(tenant.start, tenant.end)
							.trim()}\`) — the tenant comes from the token's scope, never from the body, a DTO, the query, the params or the headers`,
						rule: 'SRC-1',
					})
				}
			}
		}

		return conclude('search-tenant', violations, inspected, 'index or query')
	},
}

// ---------------------------------------------------------------------------
// search-client-boundary — SRC-2
// ---------------------------------------------------------------------------

const ENGINE_CLIENTS =
	/^(?:@opensearch-project\/opensearch|@elastic\/elasticsearch)(?:\/|$)/

const ENDPOINTS =
	'_(?:search|msearch|bulk|doc|count|update_by_query|delete_by_query|mget)'

/**
 * An engine endpoint in a URL or a template, after a `/` or a `${…}`:
 * `/_search`, `${index}/_doc`, `${base}${index}_bulk`. A bare `'_count'` is a
 * word, not a path — see `ENGINE_PART`.
 */
const ENGINE_ENDPOINT = new RegExp(`[/}]${ENDPOINTS}(?![\\w])`)

/** An endpoint as a bare path part, joined later: `[node, '_search'].join('/')`. */
const ENGINE_PART = new RegExp(`^/?${ENDPOINTS}/?$`)

/** Full-text and trigram SQL: what `@turystack/nestjs-search/postgres` generates. */
const FULL_TEXT_SQL =
	/\b(?:to_tsvector|(?:websearch_to_|plainto_|phraseto_|to_)tsquery|ts_rank(?:_cd)?|(?:strict_)?(?:word_)?similarity)\s*\(|@@|::\s*ts(?:query|vector)\b/

/**
 * `SRC-2` — the index is read only through `SearchService`.
 *
 * The heuristic, per JS/TS source file outside `node_modules` (tests and
 * `.d.ts` skipped), each a finding:
 * - a module specifier naming `@opensearch-project/opensearch` or
 *   `@elastic/elasticsearch` (any subpath): an import, a bare side-effect
 *   `import '…'`, a re-export (`export … from '…'`), `import('…')` or
 *   `require('…')`;
 * - a literal naming an engine endpoint — `_search`, `_msearch`, `_bulk`,
 *   `_doc`, `_count`, `_update_by_query`, `_delete_by_query`, `_mget` — after
 *   a `/` or a template's `${…}`, or as a whole path part when the file joins
 *   parts (`.join(`);
 * - a literal holding full-text or trigram SQL: `to_tsvector(`, the
 *   `to_tsquery(` family, `ts_rank(`/`ts_rank_cd(`, `similarity(`,
 *   `word_similarity(`, the `@@` match operator, a `::tsquery`/`::tsvector`
 *   cast.
 *
 * Only literals are read for the last two, so the words in a comment or an
 * identifier are not findings. `.sql` migrations are not source: the one
 * `searchIndexSql` generated holds `to_tsvector` by design. What it does not
 * see: SQL or a path assembled from fragments smaller than one of those
 * tokens (`'to_' + 'tsvector('`), or an engine reached through a client
 * other than the two named.
 */
export const searchClientBoundary: Check = {
	id: 'search-client-boundary',
	rules: [
		'SRC-2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let inspected = 0

		const isSearchLibrary = await isTheLibrary(context)

		if (isSearchLibrary) {
			return conclude(
				'search-client-boundary',
				[],
				0,
				'source file',
				' (the search library itself)',
			)
		}

		for (const file of context.files) {
			const isSourceFile = isSource(file)

			if (!isSourceFile) {
				continue
			}

			const source = await context.read(file)
			const scanned = scan(source)
			const joins = /\.\s*join\s*\(/.test(scanned.code)

			inspected += 1

			const flag = (index: number, message: string) => {
				violations.push({
					file,
					line: lineOf(source, index),
					message,
					rule: 'SRC-2',
				})
			}

			for (const literal of scanned.literals) {
				if (literal.kind === 'regex') {
					continue
				}

				const body = literal.text.slice(1, -1)
				const before = scanned.code.slice(0, literal.start)

				const namesEngineClient = ENGINE_CLIENTS.test(body)

				if (namesEngineClient) {
					const statement = [
						...before.matchAll(/\b(import|export)\b/g),
					].at(-1)?.[1]
					let verb: string | undefined
					const afterFrom = /\bfrom\s*$/.test(before)

					if (afterFrom) {
						verb = statement === 'export' ? 're-exports' : 'imports'
					} else {
						const sideEffectImport = /(?:^|[;\n}])\s*import\s*$/.test(before)

						if (sideEffectImport) {
							verb = 'imports (for its side effects)'
						} else {
							const dynamicLoad = /\b(?:require|import)\s*\(\s*$/.test(before)

							if (dynamicLoad) {
								verb = 'loads'
							}
						}
					}

					if (verb) {
						flag(
							literal.start,
							`${verb} ${body} — an engine client outside @turystack/nestjs-search's adapters; query through SearchService`,
						)
					}

					continue
				}

				const endpoint =
					ENGINE_ENDPOINT.exec(body) ?? (joins ? ENGINE_PART.exec(body) : null)

				if (endpoint) {
					flag(
						literal.start,
						`calls the engine's /${/_[a-z_]+/.exec(endpoint[0])?.[0]} endpoint by hand — the engine REST API belongs to @turystack/nestjs-search's adapters; query through SearchService`,
					)
					continue
				}

				const sql = FULL_TEXT_SQL.exec(body)

				if (sql) {
					flag(
						literal.start,
						`writes full-text SQL (${sql[0].replace(/\s*\($/, '').trim()}) — the tsvector query, the trigram match and the migration come from @turystack/nestjs-search (SearchService, searchIndexSql)`,
					)
				}
			}
		}

		return conclude(
			'search-client-boundary',
			violations,
			inspected,
			'source file',
		)
	},
}

// ---------------------------------------------------------------------------
// search-write-in-worker — SRC-3
// ---------------------------------------------------------------------------

const WRITES = [
	'bulk',
	'index',
	'reindex',
	'remove',
]

const CONTROLLER = /(?:^|\/)controllers\/|\.controller\.[cm]?[jt]sx?$/
const HANDLER_FILE = /(?:^|\/)handlers\/|\.handler\.[cm]?[jt]sx?$/

/** Names a file declares that another file can reach it by. */
function declaredNames(code: string): string[] {
	return [
		...code.matchAll(
			/\bclass\s+([A-Z][\w$]*)|\bexport\s+(?:async\s+)?function\s+([\w$]+)|\bexport\s+const\s+([\w$]+)\s*=/g,
		),
	].map((match) => match[1] ?? match[2] ?? match[3])
}

/**
 * `SRC-3` — an external index is written by a worker, never the request.
 *
 * A write is `index`, `remove`, `bulk` or `reindex` on a `SearchService`,
 * however it is reached (`receivers.ts`). It is a finding when its file is on
 * a request path:
 * - the file is a controller — under `controllers/` or named
 *   `*.controller.ts`;
 * - or a controller reaches it: from every controller, the check walks the
 *   names each file references to the files that declare them (a class, an
 *   exported function or const), breadth-first, and never walks into a
 *   handler (under `handlers/`, `*.handler.ts`, or holding `@Handler(`). A
 *   use-case both a handler and a controller reach is on the request path,
 *   and is a finding. The message names the chain it walked.
 *
 * Limits: the walk is by name, not by type — two files declaring the same
 * name are both reached (over-reports, never under-reports, on a collision);
 * a provider resolved by a string token is not followed (under-reports). A
 * PostgreSQL project is held to the same rule even though its writes are
 * no-ops: it needs none.
 */
export const searchWriteInWorker: Check = {
	id: 'search-write-in-worker',
	rules: [
		'SRC-3',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []

		const isSearchLibrary = await isTheLibrary(context)

		if (isSearchLibrary) {
			return conclude(
				'search-write-in-worker',
				[],
				0,
				'search write',
				' (the search library itself)',
			)
		}

		const files = context.files.filter(isSource)
		const read = new Map<
			string,
			{
				scanned: Scanned
				source: string
			}
		>()

		for (const file of files) {
			const source = await context.read(file)

			read.set(file, {
				scanned: scan(source),
				source,
			})
		}

		// Who declares what: a name can be declared twice (two domains with a
		// `toDocument`); both files are then reachable through it.
		const declaredIn = new Map<string, string[]>()

		for (const [file, { scanned }] of read) {
			for (const name of declaredNames(scanned.code)) {
				declaredIn.set(name, [
					...(declaredIn.get(name) ?? []),
					file,
				])
			}
		}

		const isHandler = (file: string, code: string) => {
			const handlerFile = HANDLER_FILE.test(file)

			if (handlerFile) {
				return true
			}

			return /@Handler\s*\(/.test(code)
		}

		// Breadth-first from every controller, through the names each file
		// references, stopping at handlers: a file a controller reaches is on the
		// request path, whoever else also calls it.
		const reachedFrom = new Map<string, string>()
		const queue: string[] = []

		for (const file of files) {
			const isController = CONTROLLER.test(file)

			if (isController) {
				reachedFrom.set(file, file)
				queue.push(file)
			}
		}

		while (queue.length > 0) {
			const file = queue.shift() as string
			const code = read.get(file)?.scanned.code ?? ''
			const own = new Set(declaredNames(code))

			for (const [token] of code.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) {
				const declaredHere = own.has(token)

				if (declaredHere) {
					continue
				}

				for (const target of declaredIn.get(token) ?? []) {
					const entry = read.get(target)
					const alreadyReached = reachedFrom.has(target)

					if (alreadyReached || !entry) {
						continue
					}

					const handler = isHandler(target, entry.scanned.code)

					if (handler) {
						continue
					}

					reachedFrom.set(target, file)
					queue.push(target)
				}
			}
		}

		const pathTo = (file: string): string[] => {
			const chain = [
				file,
			]
			let at = file
			let parent = reachedFrom.get(at)

			while (parent !== at) {
				at = parent as string
				chain.unshift(at)
				parent = reachedFrom.get(at)
			}

			return chain
		}

		let inspected = 0

		for (const [file, { scanned, source }] of read) {
			const writes = searchCalls(source, scanned, WRITES)

			inspected += writes.length

			const hasWrites = writes.length > 0

			if (!hasWrites) {
				continue
			}

			const onRequestPath = reachedFrom.has(file)

			if (!onRequestPath) {
				continue
			}

			const chain = pathTo(file)
			const where =
				chain.length === 1
					? 'in a controller'
					: `on a request path (${chain.join(' → ')})`

			for (const write of writes) {
				violations.push({
					file,
					line: lineOf(source, write.index),
					message: `SearchService.${write.method} runs ${where} — an external index is written by a worker (an eventbridge-sqs handler of the domain event, or dynamodb-stream), never by the request; a PostgreSQL index is a generated column and needs no write`,
					rule: 'SRC-3',
				})
			}
		}

		return conclude(
			'search-write-in-worker',
			violations,
			inspected,
			'search write',
		)
	},
}

export const SEARCH_CHECKS: Check[] = [
	searchClientBoundary,
	searchTenant,
	searchWriteInWorker,
]
