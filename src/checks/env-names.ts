import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'

/**
 * `ARC-TOP-8` — every environment variable is spelled as the catalog spells it.
 *
 * The catalog is `@turystack/nestjs-config/env`: one entry per name a lib, the
 * CLI, the infra or the pipeline reads (`ENV`), two pattern-named families —
 * `<APP>_ORIGIN` (`originEnvName`) and `STREAM_<TABLE>` (`streamEnvName`) — and
 * the old spellings (`ENV_ALIASES`) that used to mean the same thing. It is
 * read from the PROJECT's installed copy, never bundled here, so the gate
 * judges a project against the catalog that project actually runs with. A
 * project without it is `skipped` with a note — not checked, which is not a
 * pass.
 *
 * Findings:
 *
 * 1. a catalogued alias anywhere it scans (`STORAGE_BUCKET → use BUCKET_NAME`);
 * 2. a `.env.example` key (root, `apps/*`, `packages/*`) that is neither
 *    catalogued nor declared — by any `config.schema.ts`, or, for an app or
 *    package, by its own `src/env.d.ts` / `src/vite-env.d.ts` `ImportMetaEnv`
 *    or its zod env file `src/env.ts` / `src/lib/env.ts`; or by the
 *    `publicKeys` of a site in the infra (see {@link publicKeyNames}); or, for
 *    the root's, read by a script of the root (see {@link scriptReads}) or
 *    listed by `native.config.ts` (see {@link nativeVariableNames});
 * 3. a `config.schema.ts` key that is catalogued and written by hand instead
 *    of taken through `envSchema(...)` (an origin: through `ORIGIN_SCHEMA`);
 * 4. an uncatalogued name where infra or the pipeline names a variable — they
 *    own no keys (see {@link infraNames} and {@link workflowNames} for what
 *    counts as naming one);
 * 5. an `<X>_ORIGIN` that is `originEnvName` of no folder in `apps/` — a typo
 *    such as `CONSOL_ORIGIN`, or a generic `CORS_ORIGIN`;
 * 6. a `STREAM_<X>` that is `streamEnvName` of no DynamoDB table, when the
 *    project's tables can be read (`<name> = <builder>.table({` in a file that
 *    mentions DynamoDB); with no table found, any `STREAM_*` is accepted.
 */

const CATALOG = '@turystack/nestjs-config/env'
const PACKAGE = '@turystack/nestjs-config'
const UPPER_SNAKE = /^[A-Z][A-Z0-9_]*$/
const ORIGIN = /^[A-Z][A-Z0-9_]*_ORIGIN$/
const STREAM = /^STREAM_[A-Z][A-Z0-9_]*$/
const RULE = 'ARC-TOP-8'

/** How the two pattern-named families are spelled. */
export type EnvNaming = {
	origin(audience: string): string
	stream(table: string): string
}

/** The catalog's own rules, used when it does not export its functions. */
export const LOCAL_NAMING: EnvNaming = {
	origin: (audience) => `${audience.replaceAll('-', '_').toUpperCase()}_ORIGIN`,
	stream: (table) =>
		`STREAM_${table
			.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
			.replaceAll('-', '_')
			.toUpperCase()}`,
}

/** What the gate needs from the catalog module. */
export type EnvCatalog = {
	aliases: Readonly<Record<string, string>>
	isCatalogued(name: string): boolean
	/** The keys of `ENV` — the names `envSchema` can take. */
	names: ReadonlySet<string>
	naming: EnvNaming
}

type Loaded =
	| {
			catalog: EnvCatalog
			from: string
	  }
	| {
			reason: string
	  }

/** The catalog file inside an installed nestjs-config, without `require` conditions. */
function manualResolve(start: string): string | undefined {
	let directory = start

	for (;;) {
		const root = join(directory, 'node_modules', PACKAGE)
		const manifest = join(root, 'package.json')

		const hasManifest = existsSync(manifest)

		if (hasManifest) {
			try {
				const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as {
					exports?: Record<string, unknown>
				}
				const entry = parsed.exports?.['./env']
				const target =
					typeof entry === 'string'
						? entry
						: entry && typeof entry === 'object'
							? ((entry as Record<string, unknown>).import ??
								(entry as Record<string, unknown>).default)
							: undefined

				if (typeof target === 'string') {
					const targetExists = existsSync(join(root, target))

					if (targetExists) {
						return join(root, target)
					}
				}
			} catch {
				// An unreadable manifest is the same as no catalog: fall through.
			}

			const conventional = join(root, 'dist', 'env', 'index.js')

			const conventionalExists = existsSync(conventional)

			return conventionalExists ? conventional : undefined
		}

		const parent = dirname(directory)

		if (parent === directory) {
			return undefined
		}

		directory = parent
	}
}

function resolveCatalog(directory: string): string | undefined {
	try {
		return createRequire(join(directory, 'package.json')).resolve(CATALOG)
	} catch {
		return manualResolve(directory)
	}
}

const asFunction = <T>(value: unknown, fallback: T): T =>
	typeof value === 'function' ? (value as T) : fallback

/**
 * The catalog the project has installed: at the root first, then beside each
 * app or package that carries its own `node_modules`.
 */
export async function loadEnvCatalog(
	workingDirectory: string,
	files: string[] = [],
): Promise<Loaded> {
	const roots = [
		workingDirectory,
		...files
			.filter((file) => /^[^/]+\/[^/]+\/package\.json$/.test(file))
			.map((file) => join(workingDirectory, dirname(file))),
	]

	for (const root of roots) {
		const file = resolveCatalog(root)

		if (!file) {
			continue
		}

		let module: Record<string, unknown>

		try {
			module = (await import(pathToFileURL(file).href)) as Record<
				string,
				unknown
			>
		} catch (error) {
			return {
				reason: `${CATALOG} is installed but could not be loaded (${error instanceof Error ? error.message : String(error)})`,
			}
		}

		const env = module.ENV
		const aliases = module.ENV_ALIASES

		if (
			!env ||
			typeof env !== 'object' ||
			!aliases ||
			typeof aliases !== 'object'
		) {
			return {
				reason: `${file} does not export ENV and ENV_ALIASES`,
			}
		}

		const names = new Set(Object.keys(env))
		const own = asFunction<((name: string) => unknown) | undefined>(
			module.isCatalogued,
			undefined,
		)

		return {
			catalog: {
				aliases: aliases as Record<string, string>,
				isCatalogued: own
					? (name) => Boolean(own(name))
					: (name) => {
							const listed = names.has(name)

							if (listed) {
								return true
							}

							const isOrigin = ORIGIN.test(name)

							if (isOrigin) {
								return true
							}

							const isStream = STREAM.test(name)

							return isStream
						},
				names,
				naming: {
					origin: asFunction(module.originEnvName, LOCAL_NAMING.origin),
					stream: asFunction(module.streamEnvName, LOCAL_NAMING.stream),
				},
			},
			from: file,
		}
	}

	return {
		reason: `nestjs-config without the env catalog (${CATALOG} is not installed in the project)`,
	}
}

type Name = {
	line: number
	name: string
}

// ── A small TypeScript reader ───────────────────────────────────────────────
// Not a parser: enough to find object keys, call arguments and string
// literals without being fooled by a comment, a URL in a string or a regex.

/** The index of the quote that closes the string opening at `start`. */
function stringEnd(source: string, start: number): number {
	const quote = source[start]

	for (let index = start + 1; index < source.length; index++) {
		if (source[index] === '\\') {
			index++
		} else if (source[index] === quote) {
			return index
		}
	}

	return source.length - 1
}

/** The index of the `/` closing a regex literal at `start`, or -1 when it is not one. */
function regexEnd(source: string, start: number): number {
	let inClass = false

	for (let index = start + 1; index < source.length; index++) {
		const character = source[index]

		if (character === '\n') {
			return -1
		}

		if (character === '\\') {
			index++
		} else if (character === '[') {
			inClass = true
		} else if (character === ']') {
			inClass = false
		} else if (character === '/' && !inClass) {
			return index
		}
	}

	return -1
}

const blank = (text: string) => text.replace(/[^\n]/g, ' ')
const BEFORE_REGEX =
	/(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|in|of|void|delete|throw|new|yield|await))$/

/**
 * The source with comments and regex bodies blanked, offsets and newlines
 * kept, strings left intact. A `//` inside a string or a regex is not a
 * comment, and a bracket inside a regex is not a bracket.
 */
export function mask(source: string): string {
	let out = ''
	let index = 0

	while (index < source.length) {
		const character = source[index]
		const next = source[index + 1]

		if (character === "'" || character === '"' || character === '`') {
			const end = stringEnd(source, index)

			out += source.slice(index, end + 1)
			index = end + 1
			continue
		}

		if (character === '/' && next === '/') {
			const newline = source.indexOf('\n', index)
			const stop = newline === -1 ? source.length : newline

			out += blank(source.slice(index, stop))
			index = stop
			continue
		}

		if (character === '/' && next === '*') {
			const close = source.indexOf('*/', index + 2)
			const stop = close === -1 ? source.length : close + 2

			out += blank(source.slice(index, stop))
			index = stop
			continue
		}

		let opensRegex = false

		if (character === '/') {
			opensRegex = BEFORE_REGEX.test(out.trimEnd())
		}

		if (opensRegex) {
			const end = regexEnd(source, index)

			if (end !== -1) {
				out += `/${' '.repeat(end - index - 1)}/`
				index = end + 1
				continue
			}
		}

		out += character
		index++
	}

	return out
}

/** The index of the bracket closing the one at `open`, in masked source. */
function closing(source: string, open: number): number {
	let depth = 0

	for (let index = open; index < source.length; index++) {
		const character = source[index]

		if (character === "'" || character === '"' || character === '`') {
			index = stringEnd(source, index)
			continue
		}

		if (character === '(' || character === '{' || character === '[') {
			depth++
		} else if (character === ')' || character === '}' || character === ']') {
			depth--

			if (depth === 0) {
				return index
			}
		}
	}

	return source.length
}

/** The comma-separated entries directly inside the bracket at `open`. */
function entries(
	source: string,
	open: number,
): {
	from: number
	text: string
}[] {
	const end = closing(source, open)
	const found: {
		from: number
		text: string
	}[] = []
	let depth = 0
	let start = open + 1

	const push = (to: number) => {
		const raw = source.slice(start, to)
		const lead = raw.length - raw.trimStart().length

		found.push({
			from: start + lead,
			text: raw.trim(),
		})
	}

	for (let index = open + 1; index < end; index++) {
		const character = source[index]

		if (character === "'" || character === '"' || character === '`') {
			index = stringEnd(source, index)
			continue
		}

		if (character === '(' || character === '{' || character === '[') {
			depth++
		} else if (character === ')' || character === '}' || character === ']') {
			depth--
		} else if (character === ',' && depth === 0) {
			push(index)
			start = index + 1
		}
	}

	push(end)

	return found.filter((entry) => entry.text !== '')
}

const PLAIN_KEY = /^(['"]?)([A-Za-z_$][\w$]*)\1\s*:/
const COMPUTED_KEY = /^\[\s*(['"`])([^'"`$]*)\1\s*\]\s*:/
const NAMED_KEY =
	/^\[\s*(originEnvName|streamEnvName)\s*\(\s*(['"`])([^'"`$]*)\2\s*\)\s*\]\s*:/

/** An object entry's key — plain, quoted, `['NAME']` or `[originEnvName('x')]` — and its value. */
export function entryKey(
	text: string,
	naming: EnvNaming = LOCAL_NAMING,
):
	| {
			name: string
			value: string
	  }
	| undefined {
	const named = NAMED_KEY.exec(text)

	if (named) {
		return {
			name:
				named[1] === 'originEnvName'
					? naming.origin(named[3])
					: naming.stream(named[3]),
			value: text.slice(named[0].length).trim(),
		}
	}

	const match = COMPUTED_KEY.exec(text) ?? PLAIN_KEY.exec(text)

	return match
		? {
				name: match[2],
				value: text.slice(match[0].length).trim(),
			}
		: undefined
}

const STRING = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g

/** The string literals in a slice of masked source, with their offsets. */
function strings(
	source: string,
	from: number,
	to: number,
): {
	at: number
	text: string
}[] {
	return [
		...source.slice(from, to).matchAll(STRING),
	].map((match) => ({
		at: from + (match.index ?? 0),
		text: match[2],
	}))
}

type SchemaKeys = {
	/** Keys taken through `envSchema(...)`. */
	fromCatalog: Name[]
	/** Keys written as `NAME: <validator>`, with the validator's text. */
	byHand: (Name & {
		value: string
	})[]
}

const SCHEMA_CALL =
	/\b(?:defineConfigSchema|z\.object)\s*\(\s*(?:(\{)|([A-Za-z_$][\w$]*)\s*[,)])/g
const ENV_SCHEMA = /\benvSchema\s*\(/g

/** Where `const <name> = {` opens its object, if the file has one. */
function constObject(source: string, name: string): number | undefined {
	const match = new RegExp(
		`\\b(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\b[^=]*=\\s*\\{`,
	).exec(source)

	return match ? match.index + match[0].length - 1 : undefined
}

/** The keys a `config.schema.ts` declares, split by where their validator comes from. */
export function schemaKeys(
	raw: string,
	naming: EnvNaming = LOCAL_NAMING,
): SchemaKeys {
	const source = mask(raw)
	const fromCatalog: SchemaKeys['fromCatalog'] = []
	const byHand: SchemaKeys['byHand'] = []

	for (const call of source.matchAll(ENV_SCHEMA)) {
		const open = (call.index ?? 0) + call[0].length - 1

		for (const literal of strings(source, open, closing(source, open))) {
			fromCatalog.push({
				line: lineOf(raw, literal.at),
				name: literal.text,
			})
		}
	}

	const seen = new Set<number>()

	for (const call of source.matchAll(SCHEMA_CALL)) {
		const open = call[1]
			? (call.index ?? 0) + call[0].lastIndexOf('{')
			: constObject(source, call[2] ?? '')

		if (open === undefined) {
			continue
		}

		const alreadySeen = seen.has(open)

		if (alreadySeen) {
			continue
		}

		seen.add(open)

		for (const entry of entries(source, open)) {
			const key = entryKey(entry.text, naming)

			if (!key) {
				continue
			}

			const isUpperSnake = UPPER_SNAKE.test(key.name)

			if (isUpperSnake) {
				byHand.push({
					line: lineOf(raw, entry.from),
					...key,
				})
			}
		}
	}

	return {
		byHand,
		fromCatalog,
	}
}

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/

/** The keys a dotenv file assigns. */
export function dotenvKeys(source: string): Name[] {
	return source.split('\n').flatMap((text, index) => {
		const match = ENV_LINE.exec(text)

		return match
			? [
					{
						line: index + 1,
						name: match[1],
					},
				]
			: []
	})
}

const IMPORT_META_ENV = /\binterface\s+ImportMetaEnv\b[^{]*\{/g
const META_KEY = /(?:^|[;{,\s])(?:readonly\s+)?([A-Z][A-Z0-9_]*)\??\s*:/g
const ANY_KEY = /(?:^|[{,\s])(['"]?)([A-Z][A-Z0-9_]*)\1\s*:/g

/**
 * The names an app's own env files declare: the keys of `ImportMetaEnv` in an
 * `env.d.ts`, or every UPPER_SNAKE object key in a zod env file.
 */
export function appEnvKeys(raw: string, dts: boolean): string[] {
	const source = mask(raw)

	if (!dts) {
		return [
			...source.matchAll(ANY_KEY),
		].map((match) => match[2])
	}

	return [
		...source.matchAll(IMPORT_META_ENV),
	].flatMap((match) => {
		const open = (match.index ?? 0) + match[0].length - 1

		return [
			...source.slice(open, closing(source, open)).matchAll(META_KEY),
		].map((key) => key[1])
	})
}

const PUBLIC_KEYS = /\bpublicKeys\s*:\s*\{([^{}]*)\}/g
const PUBLIC_KEY_VALUE = /:\s*(['"`])([A-Z][A-Z0-9_]*)\1/g

/**
 * The names a site's declaration serves on `/config.json`
 * (`publicKeys: { mapsKey: 'MAPS_BROWSER_KEY' }`): the declaration is where
 * such a name is born, since the browser reads the field and never the name.
 */
export function publicKeyNames(source: string): string[] {
	return [
		...source.matchAll(PUBLIC_KEYS),
	].flatMap(([, body]) =>
		[
			...body.matchAll(PUBLIC_KEY_VALUE),
		].map((match) => match[2]),
	)
}

/** Where `@turystack/native-config` reads what the native apps take from the root's `.env`. */
const NATIVE_CONFIG = 'native.config.ts'
const VARIABLES = /\bvariables\s*:\s*\[/g
const VARIABLE_NAME = /^(['"]?)name\1\s*:\s*(['"`])([A-Z][A-Z0-9_]*)\2$/

/**
 * The variables a `native.config.ts` lists — `variables: [{ name: 'API_URL', … }]`,
 * the project's and each app's. The `setting` beside the name is the app's own
 * word, not a variable.
 */
export function nativeVariableNames(raw: string): string[] {
	const source = mask(raw)

	return [
		...source.matchAll(VARIABLES),
	].flatMap((list) =>
		entries(source, (list.index ?? 0) + list[0].length - 1)
			.filter((declaration) => declaration.text.startsWith('{'))
			.flatMap((declaration) => entries(source, declaration.from))
			.flatMap(({ text }) => VARIABLE_NAME.exec(text)?.[3] ?? []),
	)
}

const LITERAL = /(['"`])([A-Z][A-Z0-9_]*)\1/g

/** Every UPPER_SNAKE string literal — checked for aliases only. */
export function literalNames(source: string): Name[] {
	return [
		...mask(source).matchAll(LITERAL),
	].map((match) => ({
		line: lineOf(source, match.index ?? 0),
		name: match[2],
	}))
}

const ENV_HOLDER = /^(?:environment|env|secrets|variables)$|ssm/i
const HOLDER_OBJECT = /\b([A-Za-z_$][\w$]*)\s*(?::\s*[^=;{}()]+)?[:=]\s*\{/g
const HOLDER_ARRAY = /\b(secrets|[A-Za-z_$]*ssm[\w$]*)\s*[:=]\s*\[/gi
const CALLEE = /([A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g
const PROCESS_ENV =
	/\bprocess\.env(?:\.([A-Za-z_][\w]*)|\[\s*(['"`])([^'"`]+)\2\s*\])/g

/** A string in an env position names the variable itself, or ends an SSM path with it. */
function nameIn(text: string): string | undefined {
	const last = text.slice(text.lastIndexOf('/') + 1)

	const isUpperSnake = UPPER_SNAKE.test(last)

	return isUpperSnake ? last : undefined
}

/**
 * The names an infra or pipeline program uses as environment variables.
 *
 * Only env positions count, so a constant such as `'NEW_AND_OLD_IMAGES'` is not
 * read as a variable:
 *
 * - UPPER_SNAKE keys (plain, quoted or `['X']`) of an object held by a key or
 *   const named `environment`, `env`, `secrets`, `variables` or anything with
 *   `ssm` in it;
 * - string literals inside the arguments of a call whose callee mentions
 *   `secret` or `ssm` (`new sst.Secret('X')`, `aws.ssm.getParameterOutput(…)`)
 *   or ends in `env` (`env('X')`, `getEnv('X')`), and inside an array held by
 *   `secrets` or an `ssm…` name — the literal itself, or the last segment of an
 *   SSM path (`${prefix}/STREAM_ORDER`);
 * - `process.env.X` and `process.env['X']`.
 */
export function infraNames(raw: string, naming = LOCAL_NAMING): Name[] {
	const source = mask(raw)
	const names: Name[] = []
	const add = (at: number, name: string | undefined) => {
		if (!name) {
			return
		}

		const isUpperSnake = UPPER_SNAKE.test(name)

		if (isUpperSnake) {
			names.push({
				line: lineOf(raw, at),
				name,
			})
		}
	}

	for (const match of source.matchAll(HOLDER_OBJECT)) {
		const holdsEnvironment = ENV_HOLDER.test(match[1])

		if (!holdsEnvironment) {
			continue
		}

		const open = (match.index ?? 0) + match[0].length - 1

		for (const entry of entries(source, open)) {
			add(entry.from, entryKey(entry.text, naming)?.name)
		}
	}

	for (const match of source.matchAll(HOLDER_ARRAY)) {
		const open = (match.index ?? 0) + match[0].length - 1

		for (const literal of strings(source, open, closing(source, open))) {
			add(literal.at, nameIn(literal.text))
		}
	}

	for (const match of source.matchAll(CALLEE)) {
		const callee = match[1].replace(/\s/g, '')
		const last = callee.slice(callee.lastIndexOf('.') + 1)

		const namesSecretStore = /secret|ssm/i.test(callee)

		if (!namesSecretStore) {
			const endsInEnv = /env$/i.test(last)

			if (!endsInEnv) {
				continue
			}
		}

		const open = (match.index ?? 0) + match[0].length - 1

		for (const literal of strings(source, open, closing(source, open))) {
			add(literal.at, nameIn(literal.text))
		}
	}

	for (const match of source.matchAll(PROCESS_ENV)) {
		add(match.index ?? 0, match[1] ?? match[3])
	}

	return names
}

/** Where a workflow names a variable. */
export type WorkflowName = Name & {
	/** `env` — a key of an `env:` map; `secrets` / `vars` — a `${{ … }}` reference; `alias` — anything else, checked for aliases only. */
	kind: 'env' | 'secrets' | 'vars' | 'alias'
}

const EXPRESSION = /\$\{\{([^}]*)\}\}/g
const CONTEXT_REF = /\b(secrets|vars|env)\.([A-Za-z_][A-Za-z0-9_]*)/g
const YAML_KEY = /^\s*(?:-\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:/
const ENV_MAP = /^(\s*)(?:-\s+)?env:\s*(?:#.*)?$/
const ASSIGNMENT = /(?:^|[\s;&|(])(?:export\s+)?([A-Z][A-Z0-9_]*)=/g
const SHELL_REF = /\$\{?([A-Z][A-Z0-9_]*)/g

const SERVICES_MAP = /^(\s*)services:\s*(?:#.*)?$/

/**
 * The names a GitHub workflow uses: keys under an `env:` map, `secrets.X` and
 * `vars.X` in `${{ … }}`; and, for aliases only, `env.X` references, every
 * UPPER_SNAKE YAML key, and `export KEY=` / `KEY=value cmd` / `$KEY` in
 * `run:` scripts. The `env:` of a service container (`services.<name>.env`)
 * is the image's own contract — `POSTGRES_PASSWORD` is Postgres's spelling,
 * not the project's — so its keys are checked for aliases only.
 */
export function workflowNames(source: string): WorkflowName[] {
	const names: WorkflowName[] = []
	let envIndent: number | undefined
	let servicesIndent: number | undefined

	source.split('\n').forEach((text, index) => {
		const line = index + 1
		const trimmed = text.trimStart()

		if (trimmed === '') {
			return
		}

		const isComment = trimmed.startsWith('#')

		if (isComment) {
			return
		}

		const indent = text.length - trimmed.length

		if (envIndent !== undefined && indent <= envIndent) {
			envIndent = undefined
		}

		if (servicesIndent !== undefined && indent <= servicesIndent) {
			servicesIndent = undefined
		}

		const services = SERVICES_MAP.exec(text)

		if (services) {
			servicesIndent = services[1].length
		}

		const key = YAML_KEY.exec(text)

		if (envIndent !== undefined && key) {
			names.push({
				kind: servicesIndent === undefined ? 'env' : 'alias',
				line,
				name: key[1],
			})
		} else if (key) {
			const isUpperSnake = UPPER_SNAKE.test(key[1])

			if (isUpperSnake) {
				names.push({
					kind: 'alias',
					line,
					name: key[1],
				})
			}
		}

		const map = ENV_MAP.exec(text)

		if (map) {
			const isListItem = trimmed.startsWith('-')

			envIndent = map[1].length + (isListItem ? 2 : 0)
		}

		for (const expression of text.matchAll(EXPRESSION)) {
			for (const ref of expression[1].matchAll(CONTEXT_REF)) {
				names.push({
					kind: ref[1] === 'env' ? 'alias' : (ref[1] as 'secrets' | 'vars'),
					line,
					name: ref[2],
				})
			}
		}

		const script = text.replace(EXPRESSION, ' ')

		for (const match of [
			...script.matchAll(ASSIGNMENT),
			...script.matchAll(SHELL_REF),
		]) {
			names.push({
				kind: 'alias',
				line,
				name: match[1],
			})
		}
	})

	return names
}

/**
 * GitHub's own names and the ones its actions read, which no catalog spells:
 * `GITHUB_*`, `RUNNER_*`, `ACTIONS_*`, `CI`, `NODE_AUTH_TOKEN` (what
 * `actions/setup-node` hands npm), `GH_TOKEN` as a step's variable (what the
 * `gh` command reads), and the `NPM_TOKEN` / `GITHUB_TOKEN` secrets. And
 * `NOTICE_*` as a step's variable: what `@turystack/pipeline` hands its own
 * `notify` command, which no app reads.
 */
function isGithubOwn(found: WorkflowName): boolean {
	const runnerVariable = /^(?:GITHUB|RUNNER|ACTIONS)_/.test(found.name)

	return (
		runnerVariable ||
		found.name === 'CI' ||
		found.name === 'NODE_AUTH_TOKEN' ||
		(found.kind === 'env' &&
			(found.name === 'GH_TOKEN' || found.name.startsWith('NOTICE_'))) ||
		(found.kind === 'secrets' &&
			(found.name === 'NPM_TOKEN' || found.name === 'GITHUB_TOKEN'))
	)
}

const TABLE =
	/(?:\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=|(['"]?)([A-Za-z_$][\w$-]*)\2\s*:)\s*[A-Za-z_$][\w$.]*\.table\s*\(\s*\{/g

/** The DynamoDB tables a file declares through a schema builder's `.table({`. */
export function dynamoTables(raw: string): string[] {
	const mentionsDynamo = /dynamo/i.test(raw)

	if (!mentionsDynamo) {
		return []
	}

	return [
		...mask(raw).matchAll(TABLE),
	].map((match) => match[1] ?? match[3])
}

const base = (file: string) => file.slice(file.lastIndexOf('/') + 1)
const isSource = (file: string) => {
	const isTypeScript = file.endsWith('.ts')

	if (!isTypeScript) {
		return false
	}

	const isTestOrDeclaration = /\.(?:test|spec|d)\.ts$/.test(file)

	return !isTestOrDeclaration
}

function isSchema(file: string): boolean {
	const fileName = base(file)

	if (fileName !== 'config.schema.ts') {
		return false
	}

	const isTest = file.includes('.test.')

	return !isTest
}

/** `.env` and `.env.*` at the root, in an app or package, or in `infra/`. */
function isDotenv(file: string): boolean {
	return /^(?:(?:apps|packages)\/[^/]+\/|infra\/)?\.env(?:\.[^/]*)?$/.test(file)
}

function isWorkflow(file: string): boolean {
	return /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file)
}

function isProgram(file: string): boolean {
	const underProgramFolder = /^(?:infra|pipeline)\/.+$/.test(file)

	if (!underProgramFolder) {
		return false
	}

	return isSource(file)
}

/** A program of the repository itself: `scripts/mobile/generate.ts`, `scripts/setup.sh`. */
function isRootScript(file: string): boolean {
	return /^scripts\/.+\.(?:[cm]?[jt]s|sh)$/.test(file)
}

/**
 * Whether a root script reads a variable: `process.env.X`, `env.X`,
 * `env['X']`, `const { X } = process.env`, and `$X` / `${X}` in a shell
 * script. A name in a comment or in a message reads nothing.
 */
export function scriptReads(
	file: string,
	source: string,
	name: string,
): boolean {
	if (file.endsWith('.sh')) {
		return new RegExp(`\\$\\{?${name}\\b`).test(
			source.replace(/^\s*#.*$/gm, ''),
		)
	}

	const code = mask(source)

	return (
		new RegExp(
			`\\benv\\s*(?:\\?\\.)?\\s*(?:\\.\\s*${name}\\b|\\[\\s*['"]${name}['"]\\s*\\])`,
		).test(code) ||
		new RegExp(
			`\\{[^{}]*\\b${name}\\b[^{}]*\\}\\s*=\\s*(?:process\\s*\\.\\s*)?env\\b`,
		).test(code)
	)
}

/**
 * The properties a script keeps a variable's name in: `variable` of
 * `{ variable: 'GOOGLE_CLIENT_ID' }`. A table of apps names each app's variable
 * that way, and the script that reads it takes the name from the table.
 */
export function namedByProperty(source: string, name: string): string[] {
	const code = mask(source)

	return [
		...code.matchAll(
			new RegExp(`([A-Za-z_$][\\w$]*)['"]?\\s*:\\s*(['"\`])${name}\\2`, 'g'),
		),
	].map((match) => match[1])
}

/** Whether a script takes the value of a property: `app.variable`. */
export function takesProperty(source: string, property: string): boolean {
	return new RegExp(
		`\\.\\s*${property.replaceAll('$', '\\$')}(?![\\w$])(?!\\s*=[^=])`,
	).test(mask(source))
}

/** `apps/<x>` or `packages/<x>`, for a file inside one. */
const ownerOf = (file: string) =>
	/^((?:apps|packages)\/[^/]+)\//.exec(file)?.[1]

const OWNER_ENV_FILES: [
	string,
	boolean,
][] = [
	[
		'src/env.d.ts',
		true,
	],
	[
		'src/vite-env.d.ts',
		true,
	],
	[
		'src/env.ts',
		false,
	],
	[
		'src/lib/env.ts',
		false,
	],
]

const sample = (values: Iterable<string>) => {
	const list = [
		...values,
	].sort()

	return list.length > 4 ? `${list.slice(0, 4).join(', ')}, …` : list.join(', ')
}

export const envNames: Check = {
	id: 'env-names',
	rules: [
		RULE,
	],
	async run(context: CheckContext) {
		const schemas = context.files.filter(isSchema)
		const dotenvs = context.files.filter(isDotenv)
		const programs = context.files.filter(isProgram)
		const workflows = context.files.filter(isWorkflow)
		const scanned = [
			...schemas,
			...dotenvs,
			...programs,
			...workflows,
		]

		if (scanned.length === 0) {
			return conclude('env-names', [], 0, 'config schema, .env or workflow')
		}

		const loaded = await loadEnvCatalog(context.workingDirectory, context.files)

		if (!('catalog' in loaded)) {
			return {
				id: 'env-names',
				state: 'skipped',
				summary: `skipped: ${loaded.reason} — the names were not checked`,
				violations: [],
			}
		}

		const { aliases, isCatalogued, names, naming } = loaded.catalog
		const violations: Violation[] = []
		const reported = new Set<string>()
		const flag = (file: string, found: Name, kind: string, message: string) => {
			const key = `${file}:${found.line}:${found.name}:${kind}`

			const alreadyReported = reported.has(key)

			if (!alreadyReported) {
				reported.add(key)
				violations.push({
					file,
					line: found.line,
					message,
					rule: RULE,
				})
			}
		}

		const apps = new Set(
			context.files.flatMap((file) => {
				const app = /^apps\/([^/]+)\//.exec(file)?.[1]

				return app
					? [
							app,
						]
					: []
			}),
		)
		const origins = new Map(
			[
				...apps,
			].map((app) => [
				naming.origin(app),
				app,
			]),
		)
		let streams: Set<string> | undefined

		const streamNames = async () => {
			if (!streams) {
				streams = new Set()

				for (const file of context.files.filter(isSource)) {
					const source = await context.read(file)

					const declaresTables = source.includes('.table')

					for (const table of declaresTables ? dynamoTables(source) : []) {
						streams.add(naming.stream(table))
					}
				}
			}

			return streams
		}

		/** Finding 1. True when the name is an alias, so nothing else is said of it. */
		const aliased = (file: string, found: Name) => {
			const canonical = aliases[found.name]

			if (canonical) {
				flag(
					file,
					found,
					'alias',
					`${found.name} → use ${canonical} — the catalog ${CATALOG} spells this variable ${canonical}`,
				)
			}

			return Boolean(canonical)
		}

		/** Findings 5 and 6. True when the name belongs to a pattern family, judged here. */
		const patterned = async (file: string, found: Name) => {
			const listed = names.has(found.name)

			if (listed) {
				return false
			}

			const isOrigin = ORIGIN.test(found.name)

			if (isOrigin) {
				if (origins.size > 0) {
					const knownOrigin = origins.has(found.name)

					if (!knownOrigin) {
						flag(
							file,
							found,
							'origin',
							`${found.name} names no app — an origin is originEnvName(<app>) for a folder in apps/ (${sample(origins.keys())}) → fix the spelling, or add the app`,
						)
					}
				}

				return true
			}

			const isStream = STREAM.test(found.name)

			if (isStream) {
				const tables = await streamNames()

				if (tables.size > 0) {
					const knownStream = tables.has(found.name)

					if (!knownStream) {
						flag(
							file,
							found,
							'stream',
							`${found.name} names no DynamoDB table — a stream variable is streamEnvName(<table>) (${sample(tables)}) → fix the spelling`,
						)
					}
				}

				return true
			}

			return false
		}

		/** Finding 4: infra and the pipeline own no keys. */
		const strict = async (file: string, found: Name, allowed = false) => {
			const isAlias = aliased(file, found)

			if (isAlias) {
				return
			}

			const inFamily = await patterned(file, found)

			if (inFamily || allowed) {
				return
			}

			const catalogued = isCatalogued(found.name)

			if (catalogued) {
				return
			}

			flag(
				file,
				found,
				'uncatalogued',
				`${found.name} is not in ${CATALOG} — infra and pipeline only use catalogued names`,
			)
		}

		const declared = new Set<string>()

		for (const file of schemas) {
			const keys = schemaKeys(await context.read(file), naming)

			for (const found of [
				...keys.fromCatalog,
				...keys.byHand,
			]) {
				declared.add(found.name)
			}

			for (const found of keys.fromCatalog) {
				aliased(file, found)
			}

			for (const found of keys.byHand) {
				const isAlias = aliased(file, found)

				if (isAlias) {
					continue
				}

				const family = await patterned(file, found)

				// An origin is catalogued by pattern, so `envSchema` cannot name it:
				// its validator comes from the catalog as `ORIGIN_SCHEMA`.
				let cataloguedOrigin = false

				if (family) {
					cataloguedOrigin = ORIGIN.test(found.name)
				}

				if (cataloguedOrigin) {
					const usesOriginSchema = /^ORIGIN_SCHEMA\b/.test(found.value)

					if (!usesOriginSchema) {
						flag(
							file,
							found,
							'by-hand',
							`${found.name} is a catalogued origin but its validator is written by hand → use ORIGIN_SCHEMA from ${CATALOG} (or [originEnvName('<audience>')]: ORIGIN_SCHEMA)`,
						)
					}

					continue
				}

				if (family) {
					continue
				}

				const catalogued = isCatalogued(found.name)

				if (!catalogued) {
					continue
				}

				flag(
					file,
					found,
					'by-hand',
					`${found.name} is catalogued but its validator is written by hand → take it with ...envSchema('${found.name}') so spelling and validation come from ${CATALOG}`,
				)
			}
		}

		for (const file of programs) {
			for (const name of publicKeyNames(await context.read(file))) {
				declared.add(name)
			}
		}

		const hasNativeConfig = context.files.includes(NATIVE_CONFIG)
		const nativeVariables = new Set(
			hasNativeConfig
				? nativeVariableNames(await context.read(NATIVE_CONFIG))
				: [],
		)

		const ownerDeclared = new Map<string, Set<string>>()

		const declaredBy = async (owner: string) => {
			let keys = ownerDeclared.get(owner)

			if (!keys) {
				keys = new Set()

				for (const [path, dts] of OWNER_ENV_FILES) {
					const file = `${owner}/${path}`

					const present = context.files.includes(file)

					if (present) {
						for (const name of appEnvKeys(await context.read(file), dts)) {
							keys.add(name)
						}
					}
				}

				ownerDeclared.set(owner, keys)
			}

			return keys
		}

		const readByRootScript = async (name: string) => {
			for (const file of context.files.filter(isRootScript)) {
				const reads = scriptReads(file, await context.read(file), name)

				if (reads) {
					return true
				}
			}

			const programs = context.files.filter((file) => {
				const isScript = isRootScript(file)

				return isScript && isSource(file)
			})
			const properties = new Set<string>()

			for (const file of programs) {
				for (const property of namedByProperty(
					await context.read(file),
					name,
				)) {
					properties.add(property)
				}
			}

			for (const property of properties) {
				for (const file of programs) {
					const takes = takesProperty(await context.read(file), property)

					if (takes) {
						return true
					}
				}
			}

			return false
		}

		for (const file of dotenvs) {
			const example = base(file) === '.env.example'
			const owner = ownerOf(file)

			for (const found of dotenvKeys(await context.read(file))) {
				const isInfra = file.startsWith('infra/')

				if (isInfra) {
					await strict(file, found)
					continue
				}

				const isAlias = aliased(file, found)

				if (isAlias) {
					continue
				}

				const inFamily = await patterned(file, found)

				if (inFamily || !example) {
					continue
				}

				const catalogued = isCatalogued(found.name)

				if (catalogued) {
					continue
				}

				const declaredInSchema = declared.has(found.name)

				if (declaredInSchema) {
					continue
				}

				if (file === '.env.example') {
					const listed = nativeVariables.has(found.name)

					if (listed) {
						continue
					}

					const read = await readByRootScript(found.name)

					if (read) {
						continue
					}
				}

				if (owner) {
					const ownerKeys = await declaredBy(owner)
					const declaredByOwner = ownerKeys.has(found.name)

					if (declaredByOwner) {
						continue
					}
				}

				flag(
					file,
					found,
					'undeclared',
					`${found.name} is not in ${CATALOG} and nothing in the project declares it (a config.schema.ts, or this app's ImportMetaEnv / src/env.ts) → use the catalog's name, or declare it where the app reads its env`,
				)
			}
		}

		for (const file of programs) {
			const source = await context.read(file)

			for (const found of literalNames(source)) {
				aliased(file, found)
			}

			for (const found of infraNames(source, naming)) {
				await strict(file, found)
			}
		}

		for (const file of workflows) {
			for (const found of workflowNames(await context.read(file))) {
				if (found.kind === 'alias') {
					aliased(file, found)
				} else {
					await strict(file, found, isGithubOwn(found))
				}
			}
		}

		return conclude(
			'env-names',
			violations,
			scanned.length,
			'file(s) naming environment variables',
		)
	},
}
