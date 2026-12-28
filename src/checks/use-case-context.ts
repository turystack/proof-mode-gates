import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { scan } from '@/checks/source.js'

/**
 * How a domain's use-cases are grouped, and what each may touch (roadmap 31,
 * items 1, 2 and 4).
 *
 * A domain with fifty operations in one folder is read by searching. Grouped
 * by context — `use-cases/{context}/{operation}/` — the operations that write
 * one table sit together, and a use-case reaching another context's table is
 * visible from its path: that is a composition, and composing is an
 * orchestrator's job.
 */

const USE_CASE_FILE = /^(domains\/[^/]+)\/src\/use-cases\/(.+)$/

/** `use-cases/<context>/<operation>/<file>`, read from a file of a domain. */
export type UseCasePath = {
	domain: string
	context: string
	operation: string
	file: string
}

/** The context and operation of a use-case file, or `undefined` when it is not laid out by context. */
export function useCasePathOf(file: string): UseCasePath | undefined {
	const match = USE_CASE_FILE.exec(file)
	const parts = match?.[2]?.split('/') ?? []

	if (!match?.[1] || parts.length !== 3) {
		return undefined
	}

	const [context = '', operation = '', name = ''] = parts

	return {
		context,
		domain: match[1],
		file: name,
		operation,
	}
}

const isTest = (file: string) => /\.(?:test|spec)\.tsx?$/.test(file)

/**
 * Backend `PRJ-5` — a use-case lives at `use-cases/{context}/{operation}/`.
 *
 * Every file under a domain's `use-cases/` sits exactly three levels down —
 * the context, the operation, the file — except the barrels of `use-cases/`
 * and of a context (`use-cases/index.ts`, `use-cases/<context>/index.ts`). A
 * file one level up is an operation with no context (the flat layout); one
 * level further down is a folder inside an operation, which is a second
 * operation hiding in the first.
 */
export const useCaseFolderContext: Check = {
	id: 'use-case-folder-context',
	rules: [
		'PRJ-5',
	],
	run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const useCase = USE_CASE_FILE.test(file)
			const hidden = (file.split('/').at(-1) ?? '').startsWith('.')

			return useCase && !hidden
		})

		for (const file of files) {
			const parts = USE_CASE_FILE.exec(file)?.[2]?.split('/') ?? []
			const barrel = parts.at(-1) === 'index.ts' && parts.length <= 2
			const laidOut = parts.length === 3

			if (barrel || laidOut) {
				continue
			}

			const flat = parts.length < 3

			violations.push({
				file,
				message: flat
					? `a use-case with no context — it lives at use-cases/<context>/${parts[0] ?? '<operation>'}/, the context being the table (or the subject) the operation writes`
					: 'a folder inside an operation — an operation is one folder of files (use-cases/<context>/<operation>/<file>); a second folder is a second operation',
				rule: 'PRJ-5',
			})
		}

		return conclude(
			'use-case-folder-context',
			violations,
			files.length,
			'use-case file(s)',
		)
	},
}

const snakeOf = (kebab: string) => kebab.replace(/-/g, '_')

/**
 * Whether a context owns a table.
 *
 * The rule, the same in every domain and with nothing to declare: a context
 * `c` (its folder, kebab-case, read as snake_case) owns the table named `c`,
 * and every table named `c_<x>` or `<x>_c` — the relation tables of `c`. So
 * `role` owns `role` and `role_permission`; `social-identity` owns
 * `user_social_identity`; `user` owns `user` and `user_social_identity` too: a
 * relation table belongs to both sides it joins, since either may write it
 * (`register-user({ social_identity })`, `create-role({ permissions })`).
 * A table prefixed by the use-case's domain is read without the prefix
 * (`domainFolder`): in `domains/iam`, `role` owns `iam_role` and
 * `iam_role_permission`.
 */
export function contextOwnsTable(
	contextFolder: string,
	table: string,
	domainFolder?: string,
): boolean {
	const owner = snakeOf(contextFolder)

	// A table carries its domain's prefix (`iam_user`, `iam_role_permission`)
	// and the context does not: the prefix is dropped before the rule is read,
	// and only the prefix of the domain the use-case lives in.
	if (domainFolder !== undefined) {
		const prefix = `${snakeOf(domainFolder)}_`
		const prefixed = table.startsWith(prefix) && table.length > prefix.length

		if (
			prefixed &&
			contextOwnsTable(contextFolder, table.slice(prefix.length))
		) {
			return true
		}
	}

	if (table === owner) {
		return true
	}

	if (table.startsWith(`${owner}_`)) {
		return true
	}

	return table.endsWith(`_${owner}`)
}

const INJECT_REPOSITORY = /@InjectRepository\s*\(\s*(['"`])([^'"`]*)\1/g

/**
 * Backend `UC-8` — a use-case injects only its own context's repositories.
 *
 * `@InjectRepository('<table>')` in `use-cases/<context>/<operation>/` names a
 * table its context owns (`contextOwnsTable`). A second context's table is a
 * write — or a read — that crosses contexts, and the operation that needs both
 * is an orchestrator composing one use-case of each (`orchestrators/`). A
 * screen's read of related data is one query through the context's own
 * repository, with `with`. Tests are not read; a use-case outside the
 * context layout is `gate:use-case-folder-context`'s finding.
 */
export const useCaseOwnContext: Check = {
	id: 'use-case-own-context',
	rules: [
		'UC-8',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const useCases = context.files.filter((file) => {
			const path = useCasePathOf(file)
			const code = /\.tsx?$/.test(file)

			return path !== undefined && code && !isTest(file)
		})

		for (const file of useCases) {
			const path = useCasePathOf(file)

			if (!path) {
				continue
			}

			const source = await context.read(file)
			const { code } = scan(source)

			for (const match of source.matchAll(INJECT_REPOSITORY)) {
				const at = match.index ?? 0
				const inCode = code[at] === '@'
				const table = match[2] ?? ''

				const domainFolder = path.domain.split('/').at(-1)

				if (!inCode || contextOwnsTable(path.context, table, domainFolder)) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, at),
					message: `a use-case of the ${path.context} context injecting the ${table} repository — another context's table; compose one use-case of each context in an orchestrator (orchestrators/<context>/<operation>/), or read the relation through the ${path.context} repository's with`,
					rule: 'UC-8',
				})
			}
		}

		return conclude(
			'use-case-own-context',
			violations,
			useCases.length,
			'use-case file(s)',
		)
	},
}

const SUPPORT_FILE = /^domains\/[^/]+\/src\/support\/.+\.tsx?$/

/** A repository reached: injected by name, or typed as a parameter or a field. */
const REPOSITORY_USE = /@InjectRepository\s*\(|\bRepository\s*</g

/**
 * Backend `PRJ-11` — `support/` holds only what crosses the domain.
 *
 * A function in `support/` that takes a `Repository`, or a class there that
 * injects one, is a use-case without the name: it reads or writes a table,
 * and its callers then share a query nobody owns. What it does belongs to an
 * entity (a rule over a row) or to a use-case of the table's context. What
 * stays — exceptions, providers, ports, crypto, the session ledger — touches
 * no table. The seed (`<domain>.seed.ts`) is the one writer that stays: it
 * fills every table of the domain at boot, which no context owns. Tests are
 * not read.
 */
export const supportNoRepository: Check = {
	id: 'support-no-repository',
	rules: [
		'PRJ-11',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const support = SUPPORT_FILE.test(file)
			const seed = /\.seed\.ts$/.test(file)

			return support && !seed && !isTest(file)
		})

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)
			const match = [
				...code.matchAll(REPOSITORY_USE),
			][0]

			if (!match) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, match.index ?? 0),
				message:
					"a Repository in support/ — a function or class that takes or injects one is a use-case without the name; move the rule to its entity, or the read or write to a use-case of the table's context",
				rule: 'PRJ-11',
			})
		}

		return conclude(
			'support-no-repository',
			violations,
			files.length,
			'support file(s)',
		)
	},
}

export const USE_CASE_CONTEXT_CHECKS: Check[] = [
	supportNoRepository,
	useCaseFolderContext,
	useCaseOwnContext,
]
