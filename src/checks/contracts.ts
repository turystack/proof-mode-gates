import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { currentReport } from '@/checks/harness.js'
import {
	isBlueprintApp,
	isGeneratedSdk,
	isSchemaSource,
} from '@/checks/project-root.js'
import { isTestFile, isTestSupport } from '@/checks/project-source.js'
import { aside, scannable } from '@/checks/scope.js'
import {
	closeOf,
	importsOf,
	objectEntries,
	scan,
	splitTopLevel,
} from '@/checks/source.js'

/**
 * The contract is the only thing the two sides share.
 *
 * Every law here protects the same property: there is exactly one description
 * of the wire, it is generated, and neither side keeps a private copy. A second
 * copy is not a duplicate — it is a second contract that nobody will remember
 * to change.
 */

const isGenerated = (file: string) =>
	/(?:^|\/)(?:generated|__generated__|sdk)\//.test(file)

/**
 * Where an import actually lands, as a repository-relative path.
 *
 * Matching the specifier as written only catches absolute imports, and the
 * imports that cross a boundary are almost always relative — `../billing/…` is
 * the exact shape these two laws exist to catch. A check that reads the string
 * instead of resolving it passes the violation it was written for.
 */
export function resolveImport(from: string, specifier: string): string {
	const isRelative = specifier.startsWith('.')

	if (!isRelative) {
		return specifier
	}

	const segments = from.split('/').slice(0, -1)

	for (const part of specifier.split('/')) {
		if (part === '..') {
			segments.pop()
		} else if (part !== '.') {
			segments.push(part)
		}
	}

	return segments.join('/')
}

/** A file that changes the stored shape: a migration. */
const isMigration = (file: string) => /(?:^|\/)migrations?\//.test(file)

/** The tables, not the wire: no published contract is generated from them. */
const isTableSource = (file: string) =>
	/(?:^|\/)packages\/database\//.test(file)

/** What the database's generator writes when the tables change shape. */
const isDatabaseMigration = (file: string) => {
	const generated = /(?:^|\/)packages\/database\/drizzle\//.test(file)

	return generated || (isTableSource(file) && isMigration(file))
}

type DeltaEntry = {
	breaking?: unknown
	kind?: unknown
	name?: unknown
}

/**
 * `ARC-CTR-6`, `DLV-15` — a contract change is visible as a contract change.
 *
 * A task that edits a schema and does not regenerate leaves the published
 * contract describing the previous shape, which is worse than no contract:
 * the consumer trusts it, and a change the consumer cannot see is a change
 * nobody can roll out compatibly (`ARC-CTR-6`).
 *
 * And the change has to reach the report (`DLV-15`): when a schema or a
 * migration changed and the task's report exists, its `contractDelta` lists
 * the changes, each with a kind, a name and whether it breaks. A delta nobody
 * wrote down is the silent breakage the report exists to prevent. Before the
 * report is written there is nothing to read, and the summary says so.
 *
 * A file of tables in `packages/database` is not the wire, so it never asks for
 * a regenerated contract. It counts as a change only with its migration: tables
 * moved between files store the same shape.
 */
export const contractDelta: Check = {
	id: 'contract-delta',
	rules: [
		'ARC-CTR-6',
		'DLV-15',
	],
	async run(context: CheckContext) {
		const migrated = context.changed.some(isDatabaseMigration)
		const touchedSchemas = context.changed.filter((file) => {
			const isSchema = isSchemaSource(file)

			if (!isSchema) {
				return false
			}

			return migrated || !isTableSource(file)
		})
		const wireSchemas = touchedSchemas.filter((file) => !isTableSource(file))
		const touchedMigrations = context.changed.filter(isMigration)
		const touchedContract = context.changed.some((file) => {
			const generated = isGenerated(file)

			if (generated) {
				return true
			}

			return /openapi|contract\.json/.test(file)
		})

		if (touchedSchemas.length === 0 && touchedMigrations.length === 0) {
			return {
				id: contractDelta.id,
				state: 'skipped',
				summary: 'no schema or migration changed in this task',
				violations: [],
			}
		}

		const violations: Violation[] = []

		if (wireSchemas.length > 0 && !touchedContract) {
			violations.push(
				...wireSchemas.map((file) => ({
					file,
					message:
						'the schema changed and the generated contract did not — the published contract now describes the previous shape, and the consumer trusts it',
					rule: 'ARC-CTR-6',
				})),
			)
		}

		const report = currentReport(context.files)
		let note =
			' — no report yet, so whether it lists the delta is read once it exists'

		if (report) {
			note = ''

			let delta: unknown

			try {
				delta = (
					JSON.parse(await context.read(report)) as {
						contractDelta?: unknown
					}
				).contractDelta
			} catch {
				delta = undefined
			}

			const changed = [
				...touchedSchemas,
				...touchedMigrations,
			]

			const deltaIsList = Array.isArray(delta)

			if (!deltaIsList || (delta as DeltaEntry[]).length === 0) {
				violations.push({
					file: report,
					message: `${changed.length} schema/migration file(s) changed (${changed.slice(0, 3).join(', ')}${changed.length > 3 ? ', …' : ''}) and the report's contractDelta is empty — what others depend on is never delivered silently`,
					rule: 'DLV-15',
				})
			} else {
				for (const [index, entry] of (delta as DeltaEntry[]).entries()) {
					let named = false

					if (
						entry !== null &&
						typeof entry === 'object' &&
						typeof entry.kind === 'string' &&
						typeof entry.name === 'string'
					) {
						const kind = entry.kind.trim()

						if (kind !== '') {
							const name = entry.name.trim()

							named = name !== ''
						}
					}

					if (!named || typeof entry.breaking !== 'boolean') {
						violations.push({
							file: report,
							message: `contractDelta entry ${index + 1} needs a kind, a name and \`breaking\` as true or false — an unmarked change reads as a safe one`,
							rule: 'DLV-15',
						})
					}
				}
			}
		}

		const count = touchedSchemas.length + touchedMigrations.length

		return {
			id: contractDelta.id,
			onlyRead: [
				...context.changed,
				...(report
					? [
							report,
						]
					: []),
			],
			state: violations.length > 0 ? 'fail' : 'pass',
			summary:
				violations.length > 0
					? `${violations.length} finding(s) across ${count} changed schema/migration file(s)${note}`
					: `${count} schema/migration file(s) changed${wireSchemas.length > 0 ? ', contract regenerated' : ''}${note}`,
			violations,
		}
	},
}

/**
 * `ARC-CTR-1` — the frontend consumes the generated SDK, never a hand-written
 * twin of it.
 *
 * The twin compiles. That is the problem: it keeps compiling after the contract
 * moves, and the mismatch surfaces as a runtime undefined in the one
 * environment with real data.
 */
export const sdkShadow: Check = {
	id: 'sdk-shadow',
	rules: [
		'ARC-CTR-1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const isTypeScript = /\.(?:ts|tsx)$/.test(file)

			if (!isTypeScript) {
				return false
			}

			const generated = isGenerated(file)

			if (generated) {
				return false
			}

			const blueprint = isBlueprintApp(context, file)

			if (blueprint) {
				return false
			}

			const isTest = /\.test\./.test(file)

			return !isTest
		})

		for (const file of files) {
			const source = await context.read(file).catch(() => '')

			for (const match of source.matchAll(
				/\b(?:fetch|axios)\s*(?:\.\w+)?\(\s*[`'"]\/api\//g,
			)) {
				violations.push({
					file,
					line: lineOf(source, match.index ?? 0),
					message:
						'calls /api directly — a hand-written client keeps compiling after the contract moves, and the mismatch surfaces as undefined in production',
					rule: 'ARC-CTR-1',
				})
			}
		}

		return conclude('sdk-shadow', violations, files.length, 'source file(s)')
	},
}

/**
 * `CMP-2` — a type is imported from the package's root barrel, never deep.
 *
 * A consumer that imports the type from anywhere but the primitive's own
 * barrel is importing a copy, and a copy is a contract with a second author.
 */
export const contractSync: Check = {
	id: 'contract-sync',
	rules: [
		'CMP-2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => /\.tsx$/.test(file))

		for (const file of files) {
			const source = await context.read(file).catch(() => '')

			for (const match of source.matchAll(
				/import\s+type\s*\{[^}]*\}\s*from\s*'[^']*@turystack\/react-ui\/(?:src|dist)\/[^']*'/g,
			)) {
				violations.push({
					file,
					line: lineOf(source, match.index ?? 0),
					message:
						'reaches past the package entry point for a type — import from the package root, or the contract acquires a second author',
					rule: 'CMP-2',
				})
			}
		}

		return conclude(
			'contract-sync',
			violations,
			files.length,
			'component file(s)',
		)
	},
}

/**
 * `ARC-TOP-2` — a domain concept lives in its domain.
 *
 * A domain folder that imports another domain's internals has stopped being a
 * boundary: the two now deploy, test and fail together.
 */
export const domainPlacement: Check = {
	id: 'domain-placement',
	rules: [
		'ARC-TOP-2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) =>
			/(?:^|\/)domains?\//.test(file),
		)
		const domainOf = (file: string) => /domains?\/([^/]+)\//.exec(file)?.[1]

		for (const file of files) {
			const owner = domainOf(file)
			const source = await context.read(file).catch(() => '')

			for (const match of source.matchAll(/from '([^']+)'/g)) {
				const target = resolveImport(file, match[1])
				const reached = /domains?\/([^/]+)\/(.+)/.exec(target)

				if (!reached || reached[1] === owner) {
					continue
				}

				const reachesIndex = /^index\./.test(reached[2])

				if (reachesIndex) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, match.index ?? 0),
					message: `reaches into domain '${reached[1]}' past its entry point — the two domains now deploy, test and fail together`,
					rule: 'ARC-TOP-2',
				})
			}
		}

		return conclude(
			'domain-placement',
			violations,
			files.length,
			'domain file(s)',
		)
	},
}

/** A call that tells the cache the write happened. */
const INVALIDATES =
	/\b(?:invalidateQueries|refetchQueries|resetQueries|removeQueries|setQueryData|setQueriesData|refetch)\b/

const IDENTIFIER = /^[A-Za-z_$][\w$]*/

/** Every `{ … }` of the code that contains `at`, outermost first. */
function blocksAround(
	code: string,
	at: number,
): Array<
	[
		number,
		number,
	]
> {
	const blocks: Array<
		[
			number,
			number,
		]
	> = []

	for (let open = code.indexOf('{'); open !== -1 && open < at; ) {
		const close = closeOf(code, open)

		if (close === -1) {
			break
		}

		if (close > at) {
			blocks.push([
				open,
				close,
			])
			open = code.indexOf('{', open + 1)
		} else {
			open = code.indexOf('{', close + 1)
		}
	}

	return blocks
}

/** The innermost block holding `at`, or the whole file. */
function scopeOf(
	code: string,
	at: number,
): [
	number,
	number,
] {
	return (
		blocksAround(code, at).pop() ?? [
			-1,
			code.length,
		]
	)
}

/**
 * Where an expression starting at `from` ends: a bracketed one at its closing
 * bracket, any other at the first `,`, `;`, line break or unmatched closer at
 * its own depth.
 */
function expressionEnd(code: string, from: number): number {
	let depth = 0

	for (let at = from; at < code.length; at += 1) {
		const character = code[at]

		if (character === '=' && code[at + 1] === '>') {
			at += 1
			continue
		}

		const isOpening = '([{'.includes(character)

		if (isOpening) {
			depth += 1
			continue
		}

		const isClosing = ')]}'.includes(character)

		if (isClosing) {
			if (depth === 0) {
				return at
			}

			depth -= 1
		} else if (depth === 0 && (character === ',' || character === ';')) {
			return at
		} else if (depth === 0 && character === '\n') {
			const after = code.slice(at).trimStart()
			const continuesExpression = /^(?:[.?:|&+\-*/=,)\]}]|=>)/.test(after)

			if (!continuesExpression) {
				return at
			}
		}
	}

	return code.length
}

/**
 * The parameter lists of every function whose body holds `at`, as
 * `[bodyStart, names]`. A parameter shadows anything declared outside its
 * function, which is the whole reason this exists: `useMutation(options)` in a
 * wrapper hook means the caller's options, never a module constant that
 * happens to share the name.
 */
function parametersAround(
	code: string,
	at: number,
): Array<{
	bodyStart: number
	names: Set<string>
}> {
	const found: Array<{
		bodyStart: number
		names: Set<string>
	}> = []

	for (const match of code.matchAll(/\(/g)) {
		const open = match.index ?? 0

		if (open >= at) {
			break
		}

		const close = closeOf(code, open)

		if (close === -1 || close >= at) {
			continue
		}

		const afterKeyword = /\b(?:if|for|while|switch|with|catch)\s*$/.test(
			code.slice(0, open),
		)

		if (afterKeyword) {
			continue
		}

		// `(…) =>`, `(…): T =>`, `(…) {` or `(…): T {` — a function's parameters.
		const tail = /^\s*(?::[^=;{]*?)?\s*(=>|\{)/.exec(code.slice(close + 1))

		if (!tail) {
			continue
		}

		let bodyStart = close + 1 + tail[0].length - tail[1].length

		if (tail[1] === '=>') {
			bodyStart += 2

			let atSpace = /\s/.test(code[bodyStart] ?? '')

			while (atSpace) {
				bodyStart += 1
				atSpace = /\s/.test(code[bodyStart] ?? '')
			}
		}

		const bracketedBody = '({['.includes(code[bodyStart] ?? '')
		let bodyEnd: number

		if (bracketedBody) {
			bodyEnd = closeOf(code, bodyStart)
		} else {
			bodyEnd = expressionEnd(code, bodyStart)
		}

		if (at < bodyStart || at > bodyEnd) {
			continue
		}

		const names = new Set(
			[
				...code.slice(open + 1, close).matchAll(/[A-Za-z_$][\w$]*/g),
			].map((name) => name[0]),
		)

		found.push({
			bodyStart,
			names,
		})
	}

	return found
}

/**
 * The code that declares `name` as seen from `at` — the initializer of the
 * nearest `const`/`let`/`var` whose block holds `at`, or the body of a
 * `function` — and whether a parameter shadows it. `at === -1` reads the
 * module level only, which is what an import resolves to.
 *
 * Comments and literal contents come back blanked, so an invalidation
 * mentioned in a comment is not read as one.
 */
function declarationOf(
	source: string,
	name: string,
	at = -1,
): string | 'parameter' | undefined {
	const { code } = scan(source)
	const visible = (offset: number) => {
		const [open, close] = scopeOf(code, offset)

		return at === -1 ? open === -1 : open < at && at < close
	}
	let best:
		| [
				number,
				string,
		  ]
		| undefined

	for (const match of code.matchAll(
		new RegExp(
			`\\b(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}(?![\\w$])`,
			'g',
		),
	)) {
		const offset = match.index ?? 0

		const isVisible = visible(offset)

		if (!isVisible) {
			continue
		}

		// The initializer starts after the first top-level `=` — a type
		// annotation may hold `=>`, which is not it.
		const after = offset + match[0].length
		const assign = code.slice(after).search(/(?<![=!<>])=(?![=>])/)

		if (assign === -1) {
			continue
		}

		let start = after + assign + 1

		let atSpace = /\s/.test(code[start] ?? '')

		while (atSpace) {
			start += 1
			atSpace = /\s/.test(code[start] ?? '')
		}

		const end = expressionEnd(code, start)
		const depth = scopeOf(code, offset)[0]

		if (!best || depth > best[0]) {
			best = [
				depth,
				code.slice(start, end).trim(),
			]
		}
	}

	if (at !== -1) {
		const shadow = parametersAround(code, at).filter((parameters) =>
			parameters.names.has(name),
		)
		const innermost = shadow.reduce(
			(deepest, parameters) => Math.max(deepest, parameters.bodyStart),
			-2,
		)

		if (innermost > (best?.[0] ?? -2)) {
			return 'parameter'
		}
	}

	if (best) {
		return best[1]
	}

	const functionDeclaration = new RegExp(
		`\\bfunction\\s+${name.replace(/\$/g, '\\$')}\\s*\\(`,
	).exec(code)

	if (!functionDeclaration) {
		return undefined
	}

	if (at === -1) {
		const [scopeStart] = scopeOf(code, functionDeclaration.index ?? 0)

		if (scopeStart !== -1) {
			return undefined
		}
	}

	const parametersOpen =
		(functionDeclaration.index ?? 0) + functionDeclaration[0].length - 1
	const body = code.indexOf('{', closeOf(code, parametersOpen))
	const close = body === -1 ? -1 : closeOf(code, body)

	return close === -1
		? undefined
		: code.slice(functionDeclaration.index ?? 0, close + 1)
}

/**
 * Where an import specifier lands among the project's files: a relative path,
 * or the `@/` alias of the app or package the importing file sits in.
 * `undefined` for a package — its source is not the project's, so there is
 * nothing here to read.
 */
function importedFile(
	context: CheckContext,
	from: string,
	specifier: string,
): string | undefined {
	let base: string | undefined

	const isRelative = specifier.startsWith('.')

	if (isRelative) {
		base = resolveImport(from, specifier)
	} else {
		const isAliased = specifier.startsWith('@/')

		if (isAliased) {
			const root = /^(.*?\/)?src\//.exec(from)

			base = root ? `${root[1] ?? ''}src/${specifier.slice(2)}` : undefined
		}
	}

	if (base === undefined) {
		return undefined
	}

	const stem = base.replace(/\.js$/, '')

	return [
		stem,
		`${stem}.ts`,
		`${stem}.tsx`,
		`${stem}/index.ts`,
		`${stem}/index.tsx`,
	].find((candidate) => context.files.includes(candidate))
}

/**
 * What a module exports under `exported`, followed through the hops a module
 * graph actually has: a local declaration, `export { local as exported }`,
 * `export { exported } from './x'`, `export * from './x'`, and the default
 * export. Returns the declaring code, or why it could not be read.
 */
async function exportedFrom(
	context: CheckContext,
	file: string,
	exported: string,
	depth: number,
): Promise<
	| {
			file: string
			source: string
			text: string
	  }
	| {
			unread: string
	  }
> {
	const source = await context.read(file).catch(() => '')
	const { code } = scan(source)

	if (exported === 'default') {
		const value = /\bexport\s+default\s+/.exec(code)

		if (!value) {
			return {
				unread: `${file} has no default export`,
			}
		}

		const start = (value.index ?? 0) + value[0].length
		const text = code.slice(start, expressionEnd(code, start)).trim()
		const local = IDENTIFIER.exec(text)?.[0]

		return local !== undefined && local === text
			? exportedFrom(context, file, local, depth + 1)
			: {
					file,
					source,
					text,
				}
	}

	const local = declarationOf(source, exported)

	if (typeof local === 'string') {
		return {
			file,
			source,
			text: local,
		}
	}

	for (const clause of code.matchAll(
		/\bexport\s+(?:type\s+)?\{([^}]*)\}\s*(?:from\s*(['"]))?/g,
	)) {
		for (const part of clause[1].split(',')) {
			const spec = /^\s*([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(part)

			if (!spec || (spec[2] ?? spec[1]) !== exported) {
				continue
			}

			if (!clause[2]) {
				return spec[1] === exported
					? {
							unread: `${file} exports \`${exported}\` without declaring it`,
						}
					: exportedFrom(context, file, spec[1], depth + 1)
			}

			const quote = (clause.index ?? 0) + clause[0].length - 1
			const literal = scan(source).literals.find((item) => item.start === quote)
			const target = literal
				? importedFile(context, file, literal.text.slice(1, -1))
				: undefined

			return target && depth < 6
				? exportedFrom(context, target, spec[1], depth + 1)
				: {
						unread: `\`${exported}\` is re-exported from a package`,
					}
		}
	}

	for (const star of importsOfStar(source)) {
		const target = importedFile(context, file, star)

		if (target && depth < 6) {
			const found = await exportedFrom(context, target, exported, depth + 1)

			if ('text' in found) {
				return found
			}
		}
	}

	return {
		unread: `\`${exported}\` is re-exported by ${file}, which does not declare it`,
	}
}

/** The specifiers of a file's `export * from '…'` lines. */
function importsOfStar(source: string): string[] {
	return [
		...source.matchAll(/\bexport\s+\*\s+from\s*['"]([^'"]+)['"]/g),
	].map((match) => match[1])
}

export type MutationOptions =
	| {
			text: string
	  }
	| {
			unread: string
	  }

/** Narrows an object literal's code to one of its properties' value. */
function propertyOf(text: string, key: string): string | undefined {
	const isObjectLiteral = text.startsWith('{')

	if (!isObjectLiteral) {
		return undefined
	}

	const entry = objectEntries(text, text, 0).find(
		(candidate) => candidate.key === key,
	)

	return entry ? text.slice(entry.value[0], entry.value[1]).trim() : undefined
}

/**
 * What a `useMutation(…)` call is configured with, read as code.
 *
 * Inline options are the call itself. Options built elsewhere are followed to
 * their declaration, the way the module graph resolves them: the nearest
 * declaration in scope (a parameter shadows anything outside its function), a
 * project file the import resolves to (relative, or the `@/` alias), through
 * `export { a as b }`, `export { b } from`, `export *` and default exports, one
 * hop at a time. `x.prop` reads that property, `cond ? a : b` reads both
 * branches and invalidates only when both do, `{ ...spread }` reads what it
 * spreads, and TanStack's own `mutationOptions(…)` is read through.
 *
 * Two things cannot be followed, and the gate says so instead of guessing: a
 * function parameter (the options belong to whoever calls the wrapper hook,
 * which is where they have to be read) and an export of a package, whose
 * source is not the project's. Those come back `unread` with the reason, and
 * the check counts them in its summary rather than passing or failing them.
 *
 * A function is read whole — an invalidation anywhere in its body counts, not
 * only in what it returns. That is the remaining over-read, and it errs toward
 * passing.
 */
export async function mutationOptions(
	context: CheckContext,
	file: string,
	source: string,
	argument: string,
	at: number,
	depth = 0,
): Promise<MutationOptions> {
	const trimmed = argument.trim()

	if (trimmed === '' || depth > 6) {
		return {
			text: trimmed,
		}
	}

	const invalidates = INVALIDATES.test(trimmed)

	if (invalidates) {
		return {
			text: trimmed,
		}
	}

	// `cond ? a : b` — both branches are writes the screen may make.
	const topLevelParts = splitTopLevel(trimmed, 0, trimmed.length)
	let question = -1

	if (topLevelParts.length === 1) {
		question = topLevelIndex(trimmed, '?')
	}

	if (question !== -1) {
		const colon = topLevelIndex(trimmed, ':', question + 1)

		if (colon !== -1) {
			const branches = await Promise.all(
				[
					trimmed.slice(question + 1, colon),
					trimmed.slice(colon + 1),
				].map((branch) =>
					mutationOptions(context, file, source, branch, at, depth + 1),
				),
			)
			const unread = branches.find((branch) => 'unread' in branch)

			if (unread) {
				return unread
			}

			const texts = branches.map((branch) =>
				'text' in branch ? branch.text : '',
			)

			const everyBranchInvalidates = texts.every((text) =>
				INVALIDATES.test(text),
			)

			if (everyBranchInvalidates) {
				return {
					text: texts.join('\n'),
				}
			}

			return {
				text:
					texts.find((text) => {
						const branchInvalidates = INVALIDATES.test(text)

						return !branchInvalidates
					}) ?? '',
			}
		}
	}

	// An object literal is read as written, and each `...spread` in it is
	// followed: `{ ...cancelOptions, mutationFn }` invalidates when what it
	// spreads does.
	const isObjectLiteral = trimmed.startsWith('{')

	if (isObjectLiteral) {
		const spreads = objectEntries(trimmed, trimmed, 0)
			.filter((entry) => entry.spread !== undefined)
			.map((entry) => trimmed.slice(entry.value[0], entry.value[1]))
		let text = trimmed
		let reason: string | undefined

		for (const spread of spreads) {
			const inner = await mutationOptions(
				context,
				file,
				source,
				spread,
				at,
				depth + 1,
			)

			if ('text' in inner) {
				text = `${text}\n${inner.text}`
			} else {
				reason ??= inner.unread
			}
		}

		if (reason !== undefined) {
			const spreadsInvalidate = INVALIDATES.test(text)

			if (!spreadsInvalidate) {
				return {
					unread: reason,
				}
			}
		}

		return {
			text,
		}
	}

	// A function is read whole: what it declares is what it returns.
	const isFunction = /^(?:async\b|function\b|\([^()]*\)\s*(?::[^=]*)?=>)/.test(
		trimmed,
	)

	if (isFunction) {
		return {
			text: trimmed,
		}
	}

	const name = IDENTIFIER.exec(trimmed)?.[0]

	if (!name) {
		return {
			text: trimmed,
		}
	}

	const rest = trimmed.slice(name.length)
	const property = /^\s*\.\s*([A-Za-z_$][\w$]*)\s*$/.exec(rest)?.[1]
	const isCall = /^\s*\(/.test(rest)
	const call = isCall ? rest.trim() : ''
	const withRest = async (
		declared: string,
		where: {
			file: string
			source: string
			at: number
		},
	): Promise<MutationOptions> => {
		const narrowed =
			property !== undefined ? propertyOf(declared, property) : declared

		if (narrowed === undefined) {
			return {
				unread: `\`${name}.${property}\` is not a property this gate can read`,
			}
		}

		const inner = await mutationOptions(
			context,
			where.file,
			where.source,
			narrowed,
			where.at,
			depth + 1,
		)

		if ('text' in inner) {
			return {
				text: `${call}\n${inner.text}`,
			}
		}

		return inner
	}

	const local = declarationOf(source, name, at)

	if (local === 'parameter') {
		return {
			unread: `\`${name}\` is a parameter, so its options are written by whoever passes it`,
		}
	}

	if (local !== undefined) {
		return withRest(local, {
			at,
			file,
			source,
		})
	}

	const imported = importsOf(source).find((binding) => binding.local === name)

	// TanStack's `mutationOptions` is the identity: the options are its argument.
	if (
		imported?.module === '@tanstack/react-query' &&
		imported.imported === 'mutationOptions' &&
		call !== ''
	) {
		const { code } = scan(call)

		return mutationOptions(
			context,
			file,
			source,
			call.slice(1, closeOf(code, 0)),
			at,
			depth + 1,
		)
	}

	if (!imported) {
		return {
			unread: `\`${name}\` is not declared in this file or imported into it`,
		}
	}

	const target = importedFile(context, file, imported.module)

	if (target === undefined) {
		return {
			unread: `\`${name}\` comes from the package \`${imported.module}\`, whose source this gate does not read`,
		}
	}

	const found = await exportedFrom(context, target, imported.imported, depth)

	if ('unread' in found) {
		return found
	}

	return withRest(found.text, {
		at: -1,
		file: found.file,
		source: found.source,
	})
}

/** The first `character` at depth 0 of `text`, from `from`, or -1. */
function topLevelIndex(text: string, character: string, from = 0): number {
	const { code } = scan(text)
	let depth = 0

	for (let at = from; at < code.length; at += 1) {
		const current = code[at]

		if (current === '=' && code[at + 1] === '>') {
			at += 1
			continue
		}

		const isOpening = '([{'.includes(current)

		if (isOpening) {
			depth += 1
			continue
		}

		const isClosing = ')]}'.includes(current)

		if (isClosing) {
			depth -= 1
		} else if (
			depth === 0 &&
			current === character &&
			code[at + 1] !== '.' &&
			code[at + 1] !== '?' &&
			code[at - 1] !== '?'
		) {
			return at
		}
	}

	return -1
}

/** Every `useMutation(` call: the offset of its name and of its `(`. */
function mutationCalls(code: string): Array<
	[
		number,
		number,
	]
> {
	const calls: Array<
		[
			number,
			number,
		]
	> = []

	for (const match of code.matchAll(/\buseMutation\s*/g)) {
		let at = (match.index ?? 0) + match[0].length

		// Type arguments may hold parentheses — `<V, E, (id: string) => void>`.
		if (code[at] === '<') {
			const close = closeOf(code, at)

			if (close === -1) {
				continue
			}

			at = close + 1

			let atSpace = /\s/.test(code[at] ?? '')

			while (atSpace) {
				at += 1
				atSpace = /\s/.test(code[at] ?? '')
			}
		}

		if (code[at] === '(') {
			calls.push([
				match.index ?? 0,
				at,
			])
		}
	}

	return calls
}

/** A write hook generated by `@turystack/react-query-sdk`, and what its write makes stale. */
const WRITE_HOOK =
	/\bexport\s+const\s+(use\w+)[^=]*=[^(]*\bcreateWriteHook\s*\(/
const DEFINE_WRITE = /\bdefineWrite\b/
const DECLARED_NOTHING = /\binvalidates\s*:\s*false\b/
const SDK_RUNTIME = '@turystack/react-query-sdk/runtime'

/** The app or package a file belongs to: `apps/console`. */
const ownerOf = (file: string) => /^(?:.*?\/)?(?=src\/)/.exec(file)?.[0] ?? ''

/** Whether a file connects a `QueryClient` to the writes the API accepts. */
const connectsWrites = (source: string) =>
	importsOf(source).some(
		({ imported, module }) =>
			module === SDK_RUNTIME &&
			(imported === 'connectInvalidation' || imported === 'createQueryClient'),
	)

type SdkWriteUse = {
	file: string
	hook: string
	line: number
	/** The generator's config says this write changes no read (`invalidates: false`). */
	changesNothing: boolean
	/** The app has a `QueryClient` that runs what the write declares. */
	isConnected: boolean
}

/**
 * Every write hook of the generated SDK a file imports. The invalidation is
 * written in the generated write — the reads of its tag, and what `invalidates`
 * adds — and the `QueryClient` of `createQueryClient` runs it.
 */
async function sdkWriteUses(
	context: CheckContext,
	files: string[],
): Promise<SdkWriteUse[]> {
	const hooks = new Map<
		string,
		{
			changesNothing: boolean
			hook: string
		}
	>()

	for (const file of context.files.filter(isGeneratedSdk)) {
		const source = await context.read(file)
		const hook = WRITE_HOOK.exec(source)?.[1]

		if (hook && DEFINE_WRITE.test(source)) {
			hooks.set(file, {
				changesNothing: DECLARED_NOTHING.test(source),
				hook,
			})
		}
	}

	if (hooks.size === 0) {
		return []
	}

	const uses: Omit<SdkWriteUse, 'isConnected'>[] = []
	const connected = new Set<string>()

	for (const file of files) {
		if (isGeneratedSdk(file) || isTestFile(file)) {
			continue
		}

		const source = await context.read(file)

		if (connectsWrites(source)) {
			connected.add(ownerOf(file))
		}

		for (const { imported, module } of importsOf(source)) {
			const target = importedFile(context, file, module)
			const write = target === undefined ? undefined : hooks.get(target)

			if (write?.hook === imported) {
				uses.push({
					...write,
					file,
					line: lineOf(source, source.indexOf(imported)),
				})
			}
		}
	}

	return uses.map((use) => ({
		...use,
		isConnected: connected.has(ownerOf(use.file)),
	}))
}

/**
 * `ARC-CON-9` — a mutation says what it invalidated.
 *
 * Without it the screen keeps showing the value from before the write, and the
 * user's only recourse is a reload — which is the bug report you get.
 *
 * Two forms are read: a `useMutation(…)`, by its options, and a write hook of
 * the generated SDK, by its definition. The second fails when the app never
 * connects a `QueryClient` to it, because then what it declares never runs. A
 * write declared to change no read is counted apart, by name.
 */
export const mutationInvalidates: Check = {
	id: 'mutation-invalidates',
	rules: [
		'ARC-CON-9',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const { excluded, files } = await scannable(context, (file) =>
			/\.(?:ts|tsx)$/.test(file),
		)
		let mutations = 0
		const unread: string[] = []

		for (const file of files) {
			const source = await context.read(file).catch(() => '')
			const { code } = scan(source)

			// The call's own balanced parentheses — wherever it sits. A mutation
			// inside a hook body is indented, so its `})` is never at column 0.
			for (const [offset, open] of mutationCalls(code)) {
				const close = closeOf(code, open)
				const end = close === -1 ? code.length : close
				const [first] = splitTopLevel(code, open + 1, end)
				const options = await mutationOptions(
					context,
					file,
					source,
					first ? code.slice(first[0], first[1]) : '',
					offset,
				)

				if ('unread' in options) {
					unread.push(`${file}:${lineOf(source, offset)}`)
					continue
				}

				mutations += 1

				const invalidates = INVALIDATES.test(options.text)

				if (invalidates) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, offset),
					message:
						"the mutation invalidates nothing — the screen keeps the value from before the write, and the user's only recourse is a reload",
					rule: 'ARC-CON-9',
				})
			}
		}

		const uses = await sdkWriteUses(context, files)
		const declaredNothing = [
			...new Set(
				uses.filter((use) => use.changesNothing).map((use) => use.hook),
			),
		].sort()

		mutations += uses.length

		for (const { changesNothing, file, hook, isConnected, line } of uses) {
			if (!isConnected && !changesNothing) {
				violations.push({
					file,
					line,
					message: `${hook} declares what it makes stale, and no QueryClient of ${ownerOf(file) || 'the app'} runs it — build the client with createQueryClient of ${SDK_RUNTIME}, or follow the writes with connectInvalidation(queryClient)`,
					rule: 'ARC-CON-9',
				})
			}
		}

		return conclude(
			'mutation-invalidates',
			violations,
			mutations,
			'mutation(s)',
			`${
				unread.length > 0
					? ` · ${unread.length} whose options are a parameter or a package export, read where they are written (${unread.slice(0, 3).join(', ')}${unread.length > 3 ? ', …' : ''})`
					: ''
			}${
				declaredNothing.length > 0
					? ` · ${declaredNothing.length} write(s) declared to change no read (${declaredNothing.join(', ')})`
					: ''
			}${aside(excluded)}`,
		)
	},
}

/**
 * A realtime subscription, not every `.on()` in the language.
 *
 * Matched loosely, this counted `child.stdout.on('data')` and `child.on('exit')`
 * as one channel with three owners — a CLI spawning a subprocess became a
 * finding about websockets. The receiver has to name itself, or the call has to
 * be `subscribe`, which nothing but a subscription is called.
 */
const REALTIME_SUBSCRIPTION =
	/\b(?:socket|channel|realtime|ws|pusher|ably|broadcast|subscription)\w*\.(?:subscribe|on)\(\s*'([^']+)'|\.subscribe\(\s*'([^']+)'/gi

/**
 * `API-8` — a real-time subscription has one owner.
 *
 * Subscribed in two components, the same message is handled twice, and the
 * second handler is the one nobody remembers writing.
 */
export const realtimeOwner: Check = {
	id: 'realtime-owner',
	rules: [
		'API-8',
	],
	async run(context: CheckContext) {
		const owners = new Map<string, string[]>()
		const { excluded, files } = await scannable(
			context,
			(file) =>
				/\.(?:ts|tsx)$/.test(file) && !isTestFile(file) && !isTestSupport(file),
		)

		for (const file of files) {
			const source = await context.read(file).catch(() => '')

			for (const match of source.matchAll(REALTIME_SUBSCRIPTION)) {
				const channel = match[1] ?? match[2]

				if (!channel) {
					continue
				}

				owners.set(channel, [
					...(owners.get(channel) ?? []),
					file,
				])
			}
		}

		const violations: Violation[] = []

		for (const [channel, subscribers] of owners) {
			if (subscribers.length < 2) {
				continue
			}

			violations.push({
				file: subscribers[1],
				message: `'${channel}' is subscribed in ${subscribers.length} places (${subscribers.join(', ')}) — the same message is then handled twice`,
				rule: 'API-8',
			})
		}

		return conclude(
			'realtime-owner',
			violations,
			owners.size,
			'subscription(s)',
			aside(excluded),
		)
	},
}

export const CONTRACT_CHECKS: Check[] = [
	contractDelta,
	contractSync,
	domainPlacement,
	mutationInvalidates,
	realtimeOwner,
	sdkShadow,
]
