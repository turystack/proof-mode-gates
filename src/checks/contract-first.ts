import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { controllerDeclarations } from '@/checks/controller-tag.js'
import { isConfigSchema } from '@/checks/model-naming.js'
import {
	isBlueprintApp,
	isContractFile,
	isEntitySchema,
	isRouteContract,
	LEGACY_CONTRACT,
} from '@/checks/project-root.js'
import { isTestFile, isTestSupport } from '@/checks/project-source.js'
import { routeDeclarations, stringOption } from '@/checks/route-shape.js'
import {
	closeOf,
	importsOf,
	moduleReferences,
	objectEntries,
	type Scanned,
	scan,
	splitTopLevel,
} from '@/checks/source.js'

/**
 * The contract, read statically (`turystack-harness` › `03-design.md`).
 *
 * The Design writes the API before the API exists: the entity schemas in their
 * domain, and each route — its `defineRoute`, request, response and mocks — in
 * the `<name>.controller.contract.ts` beside the controller that serves it,
 * assembled by `apps/api/src/contract.ts`. Four things can be told without
 * running anything: a schema outside an edge, a response built by removal, a
 * failure mock whose route declares no catalogue error, and a repository that
 * has no proof wired up or serves a route nobody declared.
 *
 * What these gates do **not** prove is that the real API equals the contract.
 * That takes the real OpenAPI, so it runs in the `e2e` rung, in the test
 * `contract-drift` requires. A green gate here says the proof exists.
 */

/** A domain package: a top-level `domains/<name>/`, never a feature so named. */
const IN_DOMAIN = /^domains\/[^/]+\//
const TEST = /\.(?:test|spec|d)\.ts$/

/** A schema built here, whatever the file is called. */
const ZOD_OBJECT = /\bz\s*\.\s*(?:looseObject|object|strictObject)\s*\(/

/** A module of the API, or the contract package a project no longer has. */
const API_MODULE =
	/^(?:@[^/]+\/(?:api|contract)(?:\/.*)?|(?:\.\.\/)+(?:apps\/api|packages\/contract)(?:\/.*)?)$/

/**
 * `PRJ-6` — only the edges have schemas.
 *
 * Two edges: the entity, in its domain's `<entity>.schema.ts` (at the domain's
 * root, or in its aggregate's folder under `entities/`), and the route, in the
 * `<name>.controller.contract.ts` beside its controller. A use-case takes an
 * internal type. A schema anywhere else in a domain is a second declaration the
 * frontend and the mock never see, so it drifts from the contract with nothing
 * to catch it. Renaming the file does not change that, so the source is read
 * too: outside an entity schema, a domain needs zod only to infer, and
 * `import type` is enough for that.
 *
 * The API depends on the domains, never the reverse: a domain that imports the
 * API — its route contracts included — is the cycle the move out of
 * `packages/contract` removed. And a `packages/contract` left in the repository
 * is a second contract nobody assembles: every file of it is reported.
 *
 * A `*.adapter.ts` is no exception: a provider's real payload is rarely as
 * faithful as its docs, so a schema there fails on what works. It keeps types.
 */
export const contractSchemaPlacement: Check = {
	id: 'contract-schema-placement',
	rules: [
		'PRJ-6',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const leftovers = context.files.filter((file) => LEGACY_CONTRACT.test(file))

		for (const file of leftovers) {
			violations.push({
				file,
				message:
					'a file of packages/contract — the package is gone: an entity schema lives in its domain, a route with its request, response and mocks in the <name>.controller.contract.ts beside its controller',
				rule: 'PRJ-6',
			})
		}

		const inDomains = context.files.filter((file) => {
			const inDomain = IN_DOMAIN.test(file)

			if (!inDomain) {
				return false
			}

			const isTypeScript = /\.ts$/.test(file)

			if (!isTypeScript) {
				return false
			}

			const isTest = TEST.test(file)

			if (isTest) {
				return false
			}

			const blueprint = isBlueprintApp(context, file)

			if (blueprint) {
				return false
			}

			const configSchema = isConfigSchema(file)

			return !configSchema
		})

		for (const file of inDomains) {
			const source = await context.read(file)
			const scanned = scan(source)
			const bindings = importsOf(source, scanned)
			const fromApi = bindings.find((binding) =>
				API_MODULE.test(binding.module),
			)

			if (fromApi) {
				violations.push({
					file,
					line: lineOf(source, fromApi.offset),
					message: `a domain importing ${fromApi.module} — the API depends on the domains, never the reverse; a domain holds its entity schemas and imports nothing from the API`,
					rule: 'PRJ-6',
				})
			}

			const entitySchema = isEntitySchema(file)

			if (entitySchema) {
				continue
			}

			const isSchemaFile = /\.schemas?\.ts$/.test(file)

			if (isSchemaFile) {
				violations.push({
					file,
					message:
						"a schema inside a domain outside an entity schema — a domain declares only its entities' `<entity>.schema.ts`; requests and responses live in the controller's .controller.contract.ts, and a use-case takes an internal type",
					rule: 'PRJ-6',
				})
				continue
			}

			const value = bindings.find(
				(binding) => binding.module === 'zod' && !binding.typeOnly,
			)
			const built = ZOD_OBJECT.exec(scanned.code)

			if (value || built) {
				violations.push({
					file,
					line: lineOf(source, built?.index ?? value?.offset ?? 0),
					message: built
						? "a schema built inside a domain outside its entity schema — an entity belongs to its `<entity>.schema.ts`, a request or response to the controller's .controller.contract.ts; a use-case takes an internal type"
						: "a value import of zod inside a domain outside an entity schema — infer from the entity's schema with `import type { z } from 'zod'`",
					rule: 'PRJ-6',
				})
			}
		}

		return conclude(
			'contract-schema-placement',
			violations,
			inDomains.length + leftovers.length,
			'domain file(s)',
		)
	},
}

const CONTROLLER_FILE = /^apps\/[^/]+\/src\/.+\.controller\.ts$/

/** An object schema of a domain's entity files: what a table holds. */
const ENTITY_DECLARATION =
	/export\s+const\s+(\w+)\s*=\s*z\s*\.\s*(?:looseObject|object|strictObject)\s*\(/g

/** `const { password_hash, ...safe } = userSchema.shape`: removal by another name. */
const SHAPE_REST = /\{[^{}]*\.\.\.\s*\w+\s*,?\s*\}\s*=\s*[\w$.]*\.\s*shape\b/g

/**
 * What the real API strips from every response, at any depth: a copy of
 * `RESPONSE_BLACKLIST_FIELDS` in `@turystack/nestjs-server`. A contract that
 * promises one validates a screen the real API cannot serve. The two lists are
 * compared by a test of this package.
 */
export const BLACKLISTED_FIELDS: readonly string[] = [
	'password',
	'passwordHash',
	'password_hash',
	'otpHash',
	'otp_hash',
	'refreshTokenHash',
	'refresh_token_hash',
	'token',
	'secret',
	'apiKey',
	'api_key',
]

/** The first blacklisted key a response expression declares. */
export function blacklistedFieldIn(expression: string): string | undefined {
	return BLACKLISTED_FIELDS.find((name) =>
		new RegExp(`(?<![\\w$.])${name}\\s*:`).test(expression),
	)
}

/** An expression with the constants it names written out, however deep. */
function expanded(
	expression: string,
	declared: ReadonlyMap<string, string>,
	seen: ReadonlySet<string> = new Set(),
): string {
	return expression.replace(/[A-Za-z_$][\w$]*/g, (name) => {
		const value = declared.get(name)

		if (value === undefined) {
			return name
		}

		const alreadySeen = seen.has(name)

		if (alreadySeen) {
			return name
		}

		return `(${expanded(
			value,
			declared,
			new Set([
				...seen,
				name,
			]),
		)})`
	})
}

/** Where a whole entity reaches a response, or nothing. */
export function wholeEntityIn(
	expression: string,
	entities: ReadonlySet<string>,
): string | undefined {
	const code = expression.replaceAll('...', ' ')

	return [
		...entities,
	].find((name) =>
		new RegExp(
			`(?<![\\w$.])${name}\\b(?!\\s*\\.\\s*(?:pick\\s*\\(|shape\\s*\\.\\s*\\w))`,
		).test(code),
	)
}

/** The `response:` value of every `defineRoute`, as code, with its line. */
function routeResponses(
	source: string,
	scanned: Scanned,
): {
	expression: string
	line: number
}[] {
	const { code } = scanned
	const responses: {
		expression: string
		line: number
	}[] = []

	for (const match of code.matchAll(/\bdefineRoute\s*(?:<[^(]*>)?\s*\(/g)) {
		const brace = (match.index ?? 0) + match[0].length

		if (code[brace] !== '{') {
			const firstCharacter = code.slice(brace).trimStart()[0]

			if (firstCharacter !== '{') {
				continue
			}
		}

		const open = code.indexOf('{', brace)
		const entry = objectEntries(source, code, open).find(
			(candidate) => candidate.key === 'response',
		)

		if (entry) {
			responses.push({
				expression: code.slice(entry.value[0], entry.value[1]),
				line: lineOf(source, entry.value[0]),
			})
		}
	}

	return responses
}

/** `export const x = …` of a file, each to the end of its statement, as code. */
function constants(code: string): Map<string, string> {
	const found = new Map<string, string>()

	for (const match of code.matchAll(
		/(?:^|\n)(?:export\s+)?const\s+(\w+)\s*(?::[^=\n]+)?=/g,
	)) {
		const start = (match.index ?? 0) + match[0].length
		const end = code
			.slice(start)
			.search(/\n(?:export\s|const\s|\/\*\*|function\s)/)

		found.set(
			match[1] as string,
			code.slice(start, end === -1 ? undefined : start + end),
		)
	}

	return found
}

/**
 * `ARC-CTR-10` — a response is composed with `.pick()`, never `.omit()`.
 *
 * `.omit()` publishes by default: the field someone adds to the entity tomorrow
 * goes out in every response that removed something today, a password hash
 * included. `.pick()` makes crossing the wire a decision somebody wrote down.
 *
 * Removal has other spellings, all read here: `.omit(` in the contract, in an
 * entity schema or in a controller; a `{ secret, ...safe } = schema.shape`; and
 * no removal at all, a `response:` that is a whole entity of a domain's
 * `<entity>.schema.ts`, directly or through a constant of the contract. A response may hold a whole entity's `.pick()` and
 * one of its `.shape.field`, never the entity. Enums and Identities are not
 * entities: they are declared to be published.
 */
export const contractResponsePick: Check = {
	id: 'contract-response-pick',
	rules: [
		'ARC-CTR-10',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			let inScope = isContractFile(file)

			if (!inScope) {
				inScope = CONTROLLER_FILE.test(file)
			}

			if (!inScope) {
				inScope = isEntitySchema(file)
			}

			if (!inScope) {
				return false
			}

			const isTest = TEST.test(file)

			return !isTest
		})
		const read = new Map<
			string,
			{
				scanned: Scanned
				source: string
			}
		>()
		const entities = new Set<string>()
		const declared = new Map<string, string>()

		for (const file of files) {
			const source = await context.read(file)
			const scanned = scan(source)

			read.set(file, {
				scanned,
				source,
			})

			const entitySchema = isEntitySchema(file)

			if (entitySchema) {
				for (const match of scanned.code.matchAll(ENTITY_DECLARATION)) {
					entities.add(match[1] as string)
				}
			}

			const contractFile = isContractFile(file)

			if (contractFile) {
				for (const [name, value] of constants(scanned.code)) {
					declared.set(name, value)
				}
			}
		}

		for (const [file, { scanned, source }] of read) {
			const flag = (offset: number, message: string) =>
				violations.push({
					file,
					line: lineOf(source, offset),
					message,
					rule: 'ARC-CTR-10',
				})

			for (const match of scanned.code.matchAll(/\.omit\s*\(/g)) {
				flag(
					match.index ?? 0,
					'`.omit()` on a response — a field added to the entity would go out by default; choose what crosses with `.pick()`',
				)
			}

			for (const match of scanned.code.matchAll(SHAPE_REST)) {
				flag(
					match.index ?? 0,
					'a schema rebuilt from the rest of its `.shape` — that is `.omit()` by another name, and a new field goes out by default; choose what crosses with `.pick()`',
				)
			}

			const contractFile = isContractFile(file)

			if (!contractFile) {
				continue
			}

			for (const { expression, line } of routeResponses(source, scanned)) {
				const value = expanded(expression.trim(), declared)
				const entity = wholeEntityIn(value, entities)
				const blacklisted = blacklistedFieldIn(value)

				if (blacklisted) {
					violations.push({
						file,
						line,
						message: `this response promises \`${blacklisted}\`, and the real API strips that field from every response — the screen validated on it could never run`,
						rule: 'ARC-CTR-10',
					})
				}

				if (entity) {
					violations.push({
						file,
						line,
						message: `this response publishes all of ${entity}, so a column added tomorrow goes out with it — choose what crosses with \`${entity}.pick()\``,
						rule: 'ARC-CTR-10',
					})
				}
			}
		}

		return conclude(
			'contract-response-pick',
			violations,
			files.length,
			'contract, entity schema or controller file(s)',
		)
	},
}

const FRONTEND_CONFIG = /^(apps\/[^/]+\/)(?:vite|next)\.config\.[cm]?[jt]s$/
/**
 * The contract, however a frontend would reach it: a module of the API — a
 * route contract beside a controller, `contract.ts` — or a `packages/contract`
 * a project still keeps.
 */
const CONTRACT_MODULE =
	/^(?:@[^/]+\/(?:api|contract)(?:\/.*)?|(?:\.\.\/)+(?:packages\/contract|(?:apps\/)?api\/src)(?:\/.*)?)$/
const RELATIVE_DOMAIN = /^(?:\.\.\/)+domains\//
const DOMAIN_MANIFEST = /^domains\/([^/]+)\/package\.json$/
const SDK_FOLDER = /(?:^|\/)~sdk\//
const WORKSPACE_MANIFEST = /^packages\/([^/]+)\/package\.json$/
const RAW_CALL =
	/(?<![\w$])(?:(?:window|globalThis|self)\s*\.\s*)?fetch\s*\(|\baxios\s*[.(]|\bnew\s+XMLHttpRequest\b/g
const API_PATH = /\bapi\/v(?:\d+|\$\{)/
/** The OAuth flow of the sign-in: `token` and `refresh` come before any session. */
const OAUTH_CLIENT = /^packages\/oauth-clients\//
const OAUTH_PATH = /\bapi\/v(?:\d+|\$\{[^}]*\})\/auth\b/

async function manifestOf(
	context: CheckContext,
	file: string,
): Promise<Record<string, unknown>> {
	try {
		return JSON.parse(await context.read(file)) as Record<string, unknown>
	} catch {
		return {}
	}
}

/**
 * The roots a frontend's code lives under: the app, and each workspace package
 * its manifest depends on. `packages/web-ui` always, since a frontend reaches
 * it by convention. A leftover `packages/contract` is never one: it is what
 * they may not import.
 */
async function frontendRoots(
	context: CheckContext,
	apps: readonly string[],
): Promise<string[]> {
	const packages = new Map<string, string>()

	for (const file of context.files) {
		const folder = WORKSPACE_MANIFEST.exec(file)?.[1]

		if (folder && folder !== 'contract') {
			const { name } = await manifestOf(context, file)

			if (typeof name === 'string') {
				packages.set(name, `packages/${folder}/`)
			}
		}
	}

	const roots = new Set([
		...apps,
		'packages/web-ui/',
	])

	for (const app of apps) {
		const { dependencies, devDependencies } = await manifestOf(
			context,
			`${app}package.json`,
		)

		for (const name of Object.keys({
			...(dependencies as object | undefined),
			...(devDependencies as object | undefined),
		})) {
			const root = packages.get(name)

			if (root) {
				roots.add(root)
			}
		}
	}

	return [
		...roots,
	]
}

/** The package names of `domains/*`, read from their manifests. */
async function domainPackages(context: CheckContext): Promise<Set<string>> {
	const names = new Set<string>()

	for (const file of context.files) {
		const folder = DOMAIN_MANIFEST.exec(file)?.[1]

		if (!folder) {
			continue
		}

		const { name } = await manifestOf(context, file)

		if (typeof name === 'string') {
			names.add(name)
		}
	}

	return names
}

/**
 * `ARC-CTR-9` — a frontend consumes only the SDK.
 *
 * What a screen sees is what the OpenAPI published, so the mock and the real API
 * are interchangeable behind one variable. Three ways around that door:
 *
 * - importing the contract, not even a type: a module of the API (a route
 *   contract beside a controller, `contract.ts`) or a leftover
 *   `packages/contract`. A schema imported directly keeps compiling after the
 *   wire changed. `@turystack/nestjs-server/contract` is the runtime, not the
 *   contract;
 * - importing a package of `domains/*`, whose entity schemas and types are the
 *   API's insides;
 * - a raw `fetch`, `axios` or `XMLHttpRequest` to `/api/v1`, a call the Design's
 *   SDK never saw. The file is read whole, so a URL held in a constant counts.
 *   The configured client that `~sdk` calls names no path, so it passes; a call
 *   through it needs no `fetch`.
 *
 * Read in the app and in the workspace packages it depends on, because a shared
 * package is the same frontend under another path; `import` and `require()`
 * alike. One exception: `packages/oauth-clients` runs the OAuth flow, whose
 * `token` and `refresh` exist before there is a session or an SDK client, so its
 * raw calls to `/api/v1/auth` pass, and only those.
 */
export const contractClientBoundary: Check = {
	id: 'contract-client-boundary',
	rules: [
		'ARC-CTR-9',
	],
	async run(context: CheckContext) {
		const roots = context.files.flatMap((file) => {
			const root = FRONTEND_CONFIG.exec(file)?.[1]

			return root
				? [
						root,
					]
				: []
		})
		const scanned = await frontendRoots(context, roots)
		const files = context.files.filter((file) => {
			const isScript = /\.tsx?$/.test(file)

			if (!isScript) {
				return false
			}

			// The runner of the E2E suite prepares the data with the stage's key,
			// before there is a session the SDK could speak for.
			const isTest = isTestFile(file) || isTestSupport(file)

			if (isTest) {
				return false
			}

			return scanned.some((root) => file.startsWith(root))
		})
		const domains = await domainPackages(context)
		const violations: Violation[] = []

		for (const file of files) {
			const source = await context.read(file)
			const sourceScan = scan(source)
			const { code, literals } = sourceScan

			for (const { module, offset } of moduleReferences(source, sourceScan)) {
				const root = module.split('/').slice(0, 2).join('/')

				const importsContract = CONTRACT_MODULE.test(module)

				if (importsContract) {
					violations.push({
						file,
						line: lineOf(source, offset),
						message: `a frontend importing ${module} — it consumes only the SDK generated from the OpenAPI, so the mock and the real API stay interchangeable`,
						rule: 'ARC-CTR-9',
					})
					continue
				}

				let importsDomain = domains.has(root)

				if (!importsDomain) {
					importsDomain = RELATIVE_DOMAIN.test(module)
				}

				if (importsDomain) {
					violations.push({
						file,
						line: lineOf(source, offset),
						message: `a frontend importing ${module}, a domain package — it knows the API only through the SDK generated from the OpenAPI`,
						rule: 'ARC-CTR-9',
					})
				}
			}

			const paths = literals.filter((literal) => API_PATH.test(literal.text))
			const oauthClient = OAUTH_CLIENT.test(file)
			let oauthFlow = false

			if (oauthClient) {
				oauthFlow = paths.every((literal) => OAUTH_PATH.test(literal.text))
			}

			const blueprint = isBlueprintApp(context, file)

			if (blueprint) {
				continue
			}

			const inSdkFolder = SDK_FOLDER.test(file)

			if (inSdkFolder || paths.length === 0 || oauthFlow) {
				continue
			}

			for (const match of code.matchAll(RAW_CALL)) {
				violations.push({
					file,
					line: lineOf(source, match.index ?? 0),
					message:
						'a raw call to the API — the call goes through the generated SDK, or through its configured client; a call the SDK never saw is one the Design never validated',
					rule: 'ARC-CTR-9',
				})
			}
		}

		return conclude(
			'contract-client-boundary',
			violations,
			files.length,
			'frontend file(s)',
		)
	},
}

/** A route of the contract as `defineRoute` declares it, when it is literal. */
export type DeclaredRoute = {
	audience: string | null
	line: number
	method: string | null
	path: string | null
}

/** Every `defineRoute({ … })` of a file, with its literal options. */
export function contractRoutes(source: string): DeclaredRoute[] {
	const { code } = scan(source)
	const routes: DeclaredRoute[] = []

	for (const match of code.matchAll(/\bdefineRoute\s*(?:<[^(]*>)?\s*\(/g)) {
		const open = (match.index ?? 0) + match[0].length - 1
		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		const call = source.slice(open, close + 1)

		routes.push({
			audience: stringOption(call, 'audience', ''),
			line: lineOf(source, match.index ?? 0),
			method: stringOption(call, 'method', ''),
			path: stringOption(call, 'path', ''),
		})
	}

	return routes
}

/**
 * A controller's `path` and a route's, as the browser calls them and as the
 * contract spells them: `invoices` + `:invoice_id::pay` → `invoices/{invoice_id}:pay`.
 */
export function contractPath(controller: string, route: string): string {
	return [
		controller,
		route,
	]
		.flatMap((part) => part.split('/'))
		.filter((segment) => segment !== '')
		.map((segment) => {
			const [resource = '', verb] = segment.split('::')
			const named = resource.replace(/^:(\w+)$/, '{$1}')

			return verb === undefined ? named : `${named}:${verb}`
		})
		.join('/')
}

/** A provider calls these, on a surface of their own (`CTL-2`): no screen, no mock. */
const WEBHOOK_AUDIENCE = /^webhooks?$/

/**
 * A test that never runs proves nothing, whatever it asserts. A `skipIf` or a
 * `runIf` runs only on a condition, and a condition is not a proof: under one,
 * nothing counts, whatever the condition reads.
 */
/** The E2E configs of an API, and which one must exist. */
const E2E_CONFIGS = [
	{
		file: 'vitest.e2e.config.ts',
		required: true,
	},
	{
		file: 'vitest.e2e.smoke.config.ts',
		required: false,
	},
	{
		file: 'vitest.smoke.config.ts',
		required: false,
	},
	{
		file: 'vitest.e2e.full.config.ts',
		required: false,
	},
] as const

/**
 * `e2eConfig({ … contract: './src/contract.ts' … })`, written out — or
 * `'./src/contract/contract.ts'` where the API is laid out by role (item 14);
 * the path named is the one the API holds.
 */
function holdsContract(source: string, contractPath: string): boolean {
	const escaped = contractPath.replace(/[./]/g, '\\$&')

	return new RegExp(
		`\\be2eConfig\\s*\\(\\s*\\{[\\s\\S]*?\\bcontract\\s*:\\s*['"]\\.\\/${escaped}['"]`,
	).test(source)
}

/**
 * Each API that assembles a contract (`apps/<api>/src/contract.ts`): its E2E
 * configs hold the API they reach to it, so a suite never runs green against
 * an API that drifted.
 */
async function e2eConfigProblems(
	context: CheckContext,
	contractFiles: string[],
): Promise<{
	/** The APIs read: each with its configs. */
	read: number
	violations: Violation[]
}> {
	const violations: Violation[] = []
	let read = 0
	const apis = [
		...new Set(
			contractFiles
				.map(
					(file) =>
						/^(apps\/[^/]+)\/src\/(?:contract\/)?contract\.ts$/.exec(file)?.[1],
				)
				.filter((api): api is string => api !== undefined),
		),
	]

	for (const api of apis) {
		read += 1

		const contractPath = contractFiles.includes(
			`${api}/src/contract/contract.ts`,
		)
			? 'src/contract/contract.ts'
			: 'src/contract.ts'

		for (const config of E2E_CONFIGS) {
			const file = `${api}/${config.file}`
			const present = context.files.includes(file)

			if (!present) {
				if (config.required) {
					violations.push({
						file,
						message:
							"this API assembles a contract and has no E2E config — the local target's e2eConfig({ contract: './src/contract.ts', … }) is what holds the API a pull request starts to the contract",
						rule: 'ARC-CTR-11',
					})
				}

				continue
			}

			const holds = holdsContract(await context.read(file), contractPath)

			if (!holds) {
				violations.push({
					file,
					message: `this E2E config does not pass contract: './${contractPath}' to e2eConfig — its setup would run the suite against an API nobody compared with the contract the frontend was validated on`,
					rule: 'ARC-CTR-11',
				})
			}
		}
	}

	return {
		read,
		violations,
	}
}

/**
 * `ARC-CTR-11` — the real API equals its contract, and that is checked where
 * the real API exists.
 *
 * The comparison runs the E2E suite's own setup: before the run opens, it
 * reads the OpenAPI the API under test publishes for each audience and
 * refuses to start when `diffContract` finds anything — on the local target
 * a pull request starts, and on every stage after a deploy. What is read
 * here, statically, in a repository with a contract — a
 * `<name>.controller.contract.ts` beside a controller, or the API's
 * `contract.ts`:
 *
 * - every E2E config of the API (`vitest.e2e.config.ts`,
 *   `vitest.e2e.smoke.config.ts`, `vitest.smoke.config.ts`,
 *   `vitest.e2e.full.config.ts`) passes
 *   `contract: './src/contract.ts'` to `e2eConfig` — the local one exists;
 * - a `defineRoute` states its method and path as literals, so this reading can
 *   see it. Its audience may be a variable, for the routes every audience
 *   serves: such a route is compared by method and path alone;
 * - every `@Route` of a `*.controller.ts` under `apps/<app>/src/` is a route the
 *   contract declares, by method and path, in its audience. `diffContract` only
 *   compares audiences the contract names, so a whole audience left out of it
 *   would never show up in the comparison; this is what catches that;
 * - a controller's `prefix` is a literal, because that is the audience: a
 *   variable would hide the route from this reading and from the comparison.
 *
 * An app with controllers and no contract at all fails: the contract is
 * permanent (`turystack-harness` › `HRN-42`). A leftover `packages/contract` is
 * not read as one (`gate:contract-schema-placement` reports it).
 *
 * Bodies, params and responses are not read, and neither is a contract route
 * with no controller — the Design declares routes before they exist, and
 * `diffContract` reports it as `missing-in-api`. A `@Route` whose path is not
 * literal is `gate:route-shape`'s finding and is only counted here.
 */
export const contractDrift: Check = {
	id: 'contract-drift',
	rules: [
		'ARC-CTR-11',
	],
	async run(context: CheckContext) {
		const contractFiles = context.files.filter((file) => {
			const contractFile = isContractFile(file)

			if (!contractFile) {
				return false
			}

			const isTest = TEST.test(file)

			return !isTest
		})

		const controllers = context.files.filter((file) => {
			const controllerFile = CONTROLLER_FILE.test(file)

			if (!controllerFile) {
				return false
			}

			const isTest = TEST.test(file)

			return !isTest
		})

		if (contractFiles.length === 0) {
			return conclude(
				'contract-drift',
				controllers.slice(0, 1).map((file) => ({
					file,
					message:
						'this app serves routes and the repository has no contract — every route has its defineRoute and mocks in the <name>.controller.contract.ts beside its controller, so the app stays navigable without the real API',
					rule: 'ARC-CTR-11',
				})),
				controllers.length,
				'controller(s), and no contract',
			)
		}

		const violations: Violation[] = []
		/** `POST console/orders`: routes declared for one audience. */
		const declared = new Set<string>()
		/** `POST orders`, whatever the audience. */
		const anyAudience = new Set<string>()
		/** The ones a variable audience declares: every audience serves them. */
		const everyAudience = new Set<string>()
		let routes = 0
		let unread = 0

		for (const file of contractFiles) {
			const source = await context.read(file)

			for (const route of contractRoutes(source)) {
				routes += 1

				if (route.method === null || route.path === null) {
					violations.push({
						file,
						line: route.line,
						message:
							'this defineRoute does not state its method and path as literals, so nothing can compare it with the controllers — write them out',
						rule: 'ARC-CTR-11',
					})
					continue
				}

				anyAudience.add(`${route.method} ${route.path}`)

				if (route.audience === null) {
					everyAudience.add(`${route.method} ${route.path}`)
				} else {
					declared.add(`${route.method} ${route.audience}/${route.path}`)
				}
			}
		}

		const configs = await e2eConfigProblems(context, contractFiles)

		violations.push(...configs.violations)

		for (const file of controllers) {
			const source = await context.read(file)
			const declarations = controllerDeclarations(source)

			for (const declaration of declarations) {
				if (declaration.prefix === null) {
					violations.push({
						file,
						line: lineOf(source, declaration.offset),
						message:
							"this controller's prefix is not a literal, and the prefix is its audience — written out, nothing can compare its routes with the contract",
						rule: 'ARC-CTR-11',
					})
				}
			}

			for (const route of routeDeclarations(source)) {
				routes += 1

				const owner = declarations
					.filter((declaration) => declaration.offset < route.offset)
					.pop()
				const prefix = owner?.prefix
				const base = owner
					? stringOption(source.slice(owner.offset), 'path', '')
					: ''

				if (prefix === null) {
					continue
				}

				if (route.method === null || route.path === null || base === null) {
					unread += 1
					continue
				}

				if (prefix !== undefined) {
					const webhook = WEBHOOK_AUDIENCE.test(prefix)

					if (webhook) {
						continue
					}
				}

				const path = contractPath(base, route.path)
				let known: boolean

				if (prefix === undefined) {
					known = anyAudience.has(`${route.method} ${path}`)
				} else {
					known = declared.has(`${route.method} ${prefix}/${path}`)

					if (!known) {
						known = everyAudience.has(`${route.method} ${path}`)
					}
				}

				if (!known) {
					violations.push({
						file,
						line: lineOf(source, route.offset),
						message: `${route.method} ${prefix === undefined ? '' : `${prefix}/`}${path} is served by the API and the contract does not declare it — the frontend was validated without it; a new route goes back through the Design`,
						rule: 'ARC-CTR-11',
					})
				}
			}
		}

		return conclude(
			'contract-drift',
			violations,
			routes + configs.read,
			'route(s) and API(s)',
			` · static only, the OpenAPI comparison runs in the E2E setup${unread > 0 ? ` · ${unread} route(s) not literal` : ''}`,
		)
	},
}

const FAILURE_CALL = /\bfailure\s*\(/
/** `iamExceptions.roleInUse`: a class of a catalogue, named through it. */
const CATALOGUE_ENTRY = /^([A-Za-z_$][\w$]*)\s*\.\s*[A-Za-z_$][\w$]*$/

/**
 * `ARC-CTR-12` — a route whose mocks fail declares the catalogue errors it
 * answers.
 *
 * A mock that answers `failure(…)` shows the Design an error, and a person
 * validates the screen on it. Without `exceptions` on the route, the document
 * publishes no business code for that operation, so the SDK (Kubb on the web,
 * native-molda on native) cannot type it, and nothing ties the mock's code to one the
 * domain throws. With the route beside its controller, in the API that depends
 * on the domains, the route imports the catalogue directly (`ARC-ERR-1`):
 * `exceptions: [iamExceptions.roleInUse]`.
 *
 * Read in every `<name>.controller.contract.ts`: a `defineRoute` whose `mocks`
 * hold a `failure(` — written in place, or through a constant of a route
 * contract — states `exceptions`, an array of `<catalogue>.<class>`, each
 * catalogue a value imported from a package of `domains/*` (any package when
 * the repository has no domain manifest to read). `[]` is a decision: the route
 * answers only the 400 every route can. A mock built by a function is not read;
 * `defineRoute` refuses an undeclared code when the contract loads.
 */
export const contractRouteExceptions: Check = {
	id: 'contract-route-exceptions',
	rules: [
		'ARC-CTR-12',
	],
	async run(context: CheckContext) {
		const files = context.files.filter((file) => {
			const routeContract = isRouteContract(file)

			if (!routeContract) {
				return false
			}

			const isTest = TEST.test(file)

			return !isTest
		})
		const read = new Map<
			string,
			{
				scanned: Scanned
				source: string
			}
		>()
		const declared = new Map<string, string>()

		for (const file of files) {
			const source = await context.read(file)
			const scanned = scan(source)

			read.set(file, {
				scanned,
				source,
			})

			for (const [name, value] of constants(scanned.code)) {
				declared.set(name, value)
			}
		}

		const domains = await domainPackages(context)
		const violations: Violation[] = []
		let failing = 0

		for (const [file, { scanned, source }] of read) {
			const { code } = scanned
			const catalogues = new Map(
				importsOf(source, scanned)
					.filter((binding) => !binding.typeOnly)
					.map((binding) => [
						binding.local,
						binding.module,
					]),
			)
			const fromDomain = (module: string) => {
				const relative = module.startsWith('.')

				if (relative) {
					return false
				}

				if (domains.size === 0) {
					return !module.startsWith('@turystack/')
				}

				const root = module.split('/').slice(0, 2).join('/')

				return domains.has(root)
			}

			for (const match of code.matchAll(/\bdefineRoute\s*(?:<[^(]*>)?\s*\(/g)) {
				const open = code.indexOf('{', (match.index ?? 0) + match[0].length)
				const between = code.slice((match.index ?? 0) + match[0].length, open)

				if (open === -1 || between.trim() !== '') {
					continue
				}

				const entries = objectEntries(source, code, open)
				const mocks = entries.find((entry) => entry.key === 'mocks')
				const exceptions = entries.find((entry) => entry.key === 'exceptions')

				if (!mocks) {
					continue
				}

				const answers = expanded(code.slice(...mocks.value), declared)
				const fails = FAILURE_CALL.test(answers)

				if (!fails) {
					continue
				}

				failing += 1

				if (!exceptions) {
					violations.push({
						file,
						line: lineOf(source, match.index ?? 0),
						message:
							"this route's mocks answer a failure() and the route declares no exceptions — list the classes of the domain's catalogue it answers (exceptions: [iamExceptions.roleInUse]), so the document publishes each code and the Design shows only errors the API sends",
						rule: 'ARC-CTR-12',
					})
					continue
				}

				const value = code.slice(...exceptions.value).trim()
				const isArray = value.startsWith('[') && value.endsWith(']')

				if (!isArray) {
					violations.push({
						file,
						line: lineOf(source, exceptions.value[0]),
						message:
							"this route's exceptions are not an array written in place — list the catalogue classes (exceptions: [iamExceptions.roleInUse]), so a reader sees which codes the route answers",
						rule: 'ARC-CTR-12',
					})
					continue
				}

				const arrayOpen = code.indexOf('[', exceptions.value[0])

				for (const [start, end] of splitTopLevel(
					code,
					arrayOpen + 1,
					closeOf(code, arrayOpen),
				)) {
					const entry = code.slice(start, end).trim()

					if (entry === '') {
						continue
					}

					const catalogue = CATALOGUE_ENTRY.exec(entry)?.[1]
					const module = catalogue ? catalogues.get(catalogue) : undefined
					const ofDomain = module !== undefined && fromDomain(module)

					if (!ofDomain) {
						violations.push({
							file,
							line: lineOf(source, start),
							message: `\`${source.slice(start, end).trim()}\` in exceptions is not a class of a domain's catalogue — name it through the catalogue the domain exports (iamExceptions.roleInUse, imported from the domain's package)`,
							rule: 'ARC-CTR-12',
						})
					}
				}
			}
		}

		return conclude(
			'contract-route-exceptions',
			violations,
			failing,
			'route(s) with a failure mock',
		)
	},
}

/** `failure(409, 'iam.slug_taken'`: the status and the code a written failure answers. */
const WRITTEN_FAILURE = /\bfailure\s*\(\s*(\d+)\s*,\s*(['"`])([^'"`]+)\2/g
/** `iamExceptions.slugTaken`: the catalogue's module and the class's name. */
const NAMED_EXCEPTION =
	/^([a-z][A-Za-z0-9]*)Exceptions\s*\.\s*([A-Za-z_$][\w$]*)$/
/** `default: undefined` written in a route's mocks. */
const WRITTEN_UNDEFINED_DEFAULT = /(?:^|[{,\s])default\s*:\s*undefined\b/

function snakeOf(name: string): string {
	return name.replaceAll(/([A-Z])/g, '_$1').toLowerCase()
}

/**
 * `ARC-CTR-14` — a route writes only the mocks that depart from what its
 * declaration derives. `defineRoute` refuses the repetition when the contract
 * loads; this reads, in the text of every `<name>.controller.contract.ts`, the
 * three forms a person writes by hand:
 *
 * - a `failure(<status>, '<code>', …)` whose code is one of the route's
 *   declared exceptions (`exceptions: [iamExceptions.slugTaken]` declares
 *   `iam.slug_taken`) — the class written as the mock answers it, with the
 *   message the real API sends;
 * - a `failure(403, 'access.forbidden', …)` on a route that declares a
 *   `kind`, outside the `auth` audience — the kind derives `denied`;
 * - `default: undefined` on a route without a `response` — that is the
 *   default every such route answers.
 *
 * Only what is written in place in the route's `mocks` is read: a constant, a
 * mock built by a function and a `default` equal to the one the examples
 * build are left to `defineRoute`, which `gate:contract-mocks` runs.
 */
export const contractDerivedMocks: Check = {
	id: 'contract-derived-mocks',
	rules: [
		'ARC-CTR-14',
	],
	async run(context: CheckContext) {
		const files = context.files.filter((file) => {
			const routeContract = isRouteContract(file)

			if (!routeContract) {
				return false
			}

			const isTest = TEST.test(file)

			return !isTest
		})
		const violations: Violation[] = []
		let routes = 0

		for (const file of files) {
			const source = await context.read(file)
			const scanned = scan(source)
			const { code } = scanned

			for (const match of code.matchAll(/\bdefineRoute\s*(?:<[^(]*>)?\s*\(/g)) {
				const open = code.indexOf('{', (match.index ?? 0) + match[0].length)
				const between = code.slice((match.index ?? 0) + match[0].length, open)

				if (open === -1 || between.trim() !== '') {
					continue
				}

				routes += 1

				const entries = objectEntries(source, code, open)
				const entryOf = (key: string) =>
					entries.find((entry) => entry.key === key)
				const mocks = entryOf('mocks')

				if (!mocks) {
					continue
				}

				const written = source.slice(...mocks.value)
				const exceptions = entryOf('exceptions')
				const declaredCodes = new Set<string>()

				if (exceptions) {
					const arrayOpen = code.indexOf('[', exceptions.value[0])
					const arrayClose = arrayOpen === -1 ? -1 : closeOf(code, arrayOpen)

					if (arrayOpen !== -1 && arrayClose !== -1) {
						for (const [start, end] of splitTopLevel(
							code,
							arrayOpen + 1,
							arrayClose,
						)) {
							const named = NAMED_EXCEPTION.exec(code.slice(start, end).trim())

							if (named) {
								declaredCodes.add(
									`${snakeOf(named[1] ?? '')}.${snakeOf(named[2] ?? '')}`,
								)
							}
						}
					}
				}

				const audience = entryOf('audience')
				const isPublic =
					audience !== undefined &&
					/^\s*['"`]auth['"`]\s*$/.test(source.slice(...audience.value))
				const declaresKind = entryOf('kind') !== undefined

				for (const failure of written.matchAll(WRITTEN_FAILURE)) {
					const status = Number(failure[1])
					const failureCode = failure[3] ?? ''
					const line = lineOf(source, mocks.value[0] + (failure.index ?? 0))

					if (declaredCodes.has(failureCode)) {
						violations.push({
							file,
							line,
							message: `failure(${status}, '${failureCode}', …) spells a declared exception — write its catalogue class as the mock, which answers the status, code and message the real API sends`,
							rule: 'ARC-CTR-14',
						})
						continue
					}

					const derivedDenied =
						declaresKind &&
						!isPublic &&
						status === 403 &&
						failureCode === 'access.forbidden'

					if (derivedDenied) {
						violations.push({
							file,
							line,
							message:
								"failure(403, 'access.forbidden', …) on a route that declares a kind — the kind derives denied; delete it",
							rule: 'ARC-CTR-14',
						})
					}
				}

				const answersNothing = entryOf('response') === undefined
				const writesUndefinedDefault = WRITTEN_UNDEFINED_DEFAULT.test(written)

				if (answersNothing && writesUndefinedDefault) {
					violations.push({
						file,
						line: lineOf(source, mocks.value[0]),
						message:
							'default: undefined on a route without a response — that is the default it answers already; delete it',
						rule: 'ARC-CTR-14',
					})
				}
			}
		}

		return conclude('contract-derived-mocks', violations, routes, 'route(s)')
	},
}

export const CONTRACT_FIRST_CHECKS: Check[] = [
	contractClientBoundary,
	contractDerivedMocks,
	contractDrift,
	contractResponsePick,
	contractRouteExceptions,
	contractSchemaPlacement,
]
