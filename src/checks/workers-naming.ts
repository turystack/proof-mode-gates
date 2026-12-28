import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'

/**
 * The longest handler name, as `HANDLER_NAME_MAX_LENGTH` of
 * `@turystack/infra` and `@turystack/nestjs-events/names`: with a stage of
 * at most 12, a project of at most 16 and a 3-letter domain code, every
 * resource name of a 64-character type fits whole.
 */
export const HANDLER_NAME_MAX_LENGTH = 25

/** A handler name: lowercase letters and digits, single `-` between words. */
const HANDLER_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** A domain code: three lowercase letters, the rule id prefix lowercased. */
const DOMAIN_CODE = /^[a-z]{3}$/

/**
 * The fixed codes of the consumers a library ships into the workers app, by
 * the folder each sits in — the same table as `LIBRARY_DOMAIN_CODES` of
 * `@turystack/infra`: `notifications/` (`@turystack/nestjs-notifications`, its
 * `NotificationHandler`) and `database-translation/`
 * (`@turystack/nestjs-database`).
 */
export const LIBRARY_DOMAIN_CODES: Readonly<Record<string, string>> = {
	'database-translation': 'trl',
	notifications: 'ntf',
}

/** Where a project declares its domain codes: the root `package.json`. */
export const DOMAIN_CODES_FILE = 'package.json'

/** The key, under `turystack`, that holds them: `{ "turystack": { "domainCodes": { "billing": "bil" } } }`. */
export const DOMAIN_CODES_KEY = 'domainCodes'

const WORKERS_HANDLER = /^apps\/workers\/src\/(?:.+\/)?([^/]+)\.handler\.ts$/
const DOMAIN_PACKAGE = /^domains\/([^/~]+)\/package\.json$/

/** The handler name of a workers entry, or undefined when the file is none. */
export function workersHandlerName(file: string): string | undefined {
	return WORKERS_HANDLER.exec(file)?.[1]
}

/**
 * Why a handler name breaks `PRJ-17`, or undefined when it keeps it: its
 * intent in kebab-case, at most {@link HANDLER_NAME_MAX_LENGTH} characters.
 */
export function handlerNameProblem(name: string): string | undefined {
	const kebab = HANDLER_NAME.test(name)

	if (!kebab) {
		return `the handler name "${name}" is not kebab-case — lowercase letters and digits, single - between words: it is the middle of every AWS name of the handler`
	}

	if (name.length > HANDLER_NAME_MAX_LENGTH) {
		return `the handler name "${name}" has ${name.length} characters — at most ${HANDLER_NAME_MAX_LENGTH}, its intent in kebab-case, so <stage>-<project>-<dom>-<handler>-<type> fits AWS's 64 whole; say the intent in fewer words`
	}

	return undefined
}

/**
 * `PRJ-17` — a workers handler's name is its intent in kebab-case, at most
 * 25 characters: `apps/workers/src/**\/<name>.handler.ts`. The name is the
 * middle of the handler's AWS names (`<stage>-<project>-<dom>-<name>-fn`),
 * and within 25 none of them is ever cut to a hash.
 */
export const handlerNameLength: Check = {
	id: 'handler-name-length',
	rules: [
		'PRJ-17',
	],
	run(context: CheckContext) {
		const violations: Violation[] = []
		const handlers = context.files.filter((file) => {
			const isHandler = WORKERS_HANDLER.test(file)
			const isTest = /\.(?:test|spec)\.tsx?$/.test(file)

			return isHandler && !isTest
		})

		for (const file of handlers) {
			const name = workersHandlerName(file) ?? ''
			const problem = handlerNameProblem(name)

			if (problem) {
				violations.push({
					file,
					message: problem,
					rule: 'PRJ-17',
				})
			}
		}

		return conclude(
			'handler-name-length',
			violations,
			handlers.length,
			'workers handler file(s)',
		)
	},
}

type DeclaredCodes =
	| {
			codes: Record<string, unknown>
	  }
	| {
			problem: string
	  }

async function readDeclaredCodes(
	context: CheckContext,
): Promise<DeclaredCodes> {
	const hasManifest = context.files.includes(DOMAIN_CODES_FILE)

	if (!hasManifest) {
		return {
			codes: {},
		}
	}

	let manifest: unknown

	try {
		manifest = JSON.parse(await context.read(DOMAIN_CODES_FILE))
	} catch {
		return {
			problem: 'the root package.json does not parse',
		}
	}

	const turystack =
		manifest !== null && typeof manifest === 'object'
			? (manifest as Record<string, unknown>).turystack
			: undefined
	const declared =
		turystack !== null && typeof turystack === 'object'
			? (turystack as Record<string, unknown>)[DOMAIN_CODES_KEY]
			: undefined

	if (declared === undefined) {
		return {
			codes: {},
		}
	}

	const isMap =
		declared !== null &&
		typeof declared === 'object' &&
		!Array.isArray(declared)

	if (!isMap) {
		return {
			problem: `turystack.${DOMAIN_CODES_KEY} is not a map of each domain to its 3-letter code`,
		}
	}

	return {
		codes: declared as Record<string, unknown>,
	}
}

/**
 * `PRJ-17` — every package of `domains/` has a 3-letter code of its own,
 * declared in the root `package.json` (`turystack.domainCodes`): its
 * business-rule id prefix lowercased (`BIL-14` → `bil`). The code names the
 * domain in every AWS name of its workers handlers
 * (`<stage>-<project>-<dom>-<handler>-<type>`), so a missing code leaves a
 * handler unnamed and a shared one gives two domains the same names. The
 * library consumers' codes (`ntf`, `trl`) are taken.
 */
export const domainCodes: Check = {
	id: 'domain-codes',
	rules: [
		'PRJ-17',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const domains = context.files
			.map((file) => DOMAIN_PACKAGE.exec(file)?.[1])
			.filter((domain): domain is string => domain !== undefined)
			.sort()

		if (domains.length === 0) {
			return conclude('domain-codes', [], 0, 'domain package(s)')
		}

		const declared = await readDeclaredCodes(context)

		if ('problem' in declared) {
			return conclude(
				'domain-codes',
				[
					{
						file: DOMAIN_CODES_FILE,
						message: declared.problem,
						rule: 'PRJ-17',
					},
				],
				domains.length,
				'domain package(s)',
			)
		}

		const owners = new Map<string, string>(
			Object.entries(LIBRARY_DOMAIN_CODES).map(([folder, code]) => [
				code,
				`the library consumer ${folder}/`,
			]),
		)
		const packages = new Set(domains)

		for (const domain of domains) {
			const hasCode = Object.hasOwn(declared.codes, domain)

			if (!hasCode) {
				violations.push({
					file: `domains/${domain}/package.json`,
					message: `the domain ${domain} has no code — declare it in the root package.json, "turystack": { "${DOMAIN_CODES_KEY}": { "${domain}": "<its rule id prefix, lowercased>" } }: it names every AWS resource of its workers handlers`,
					rule: 'PRJ-17',
				})
				continue
			}

			const code = declared.codes[domain]
			const wellFormed = typeof code === 'string' && DOMAIN_CODE.test(code)

			if (!wellFormed) {
				violations.push({
					file: DOMAIN_CODES_FILE,
					message: `turystack.${DOMAIN_CODES_KEY}.${domain} is ${JSON.stringify(code)} — three lowercase letters, the domain's rule id prefix lowercased (BIL → bil)`,
					rule: 'PRJ-17',
				})
				continue
			}

			const owner = owners.get(code as string)

			if (owner !== undefined) {
				violations.push({
					file: DOMAIN_CODES_FILE,
					message: `turystack.${DOMAIN_CODES_KEY} gives "${code}" to ${owner} and to ${domain} — a code names one domain, or two of them share every AWS name`,
					rule: 'PRJ-17',
				})
				continue
			}

			owners.set(code as string, domain)
		}

		for (const domain of Object.keys(declared.codes).sort()) {
			const isPackage = packages.has(domain)

			if (!isPackage) {
				violations.push({
					file: DOMAIN_CODES_FILE,
					message: `turystack.${DOMAIN_CODES_KEY} declares a code for ${domain}, and no package of domains/ is named ${domain} — remove it, or name the folder it belongs to`,
					rule: 'PRJ-17',
				})
			}
		}

		return conclude(
			'domain-codes',
			violations,
			domains.length,
			'domain package(s)',
		)
	},
}

export const WORKERS_NAMING_CHECKS: Check[] = [
	domainCodes,
	handlerNameLength,
]
