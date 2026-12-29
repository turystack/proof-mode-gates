import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'

/**
 * The checks that run the project's own code — the contract, the API's
 * message catalogue — instead of reading it. What they prove is structure
 * and consistency, not behaviour: a mock against its schema, a scenario
 * against the E2E titles, a locale against the base. A test file asserting
 * the same would only test the libraries again in every project
 * (`turystack-backend-pattern` › `TST-14`), so each is a gate, with what it
 * found as its violations.
 *
 * They run through the API's own `tsx`, from the API's folder, so the
 * contract resolves its `@/` aliases and the built domains exactly as
 * `pnpm api:generate` does. Without it — no install, no build — the check
 * fails, naming what it could not run: a gate that cannot look is never a
 * pass.
 */

const TSX = 'node_modules/.bin/tsx'
/** The API's contract assembly: `src/contract.ts`, or `src/contract/contract.ts` (by role, item 14). */
const API_CONTRACT = /^(apps\/[^/]+)\/src\/(contract(?:\/contract)?\.ts)$/
/** Where the API's E2E lives, outside `src/`, and the exemptions only this gate reads. */
const E2E_FOLDER = 'e2e'
const EXEMPTIONS = 'e2e/scenarios.exempt.ts'
const API_MESSAGES = /^(apps\/[^/]+)\/src\/i18n\/index\.ts$/
/** What makes an app a backend one: the API's root module, or the workers'. */
const BACKEND_MODULES = [
	'src/app.module.ts',
	'src/workers.module.ts',
]
const E2E_TEST = /\.e2e\.test\.ts$/

type Execution = {
	code: number
	stderr: string
	stdout: string
}

function runTsx(
	directory: string,
	script: string,
	input: string,
	binary = join(directory, TSX),
): Promise<Execution> {
	return new Promise((resolve) => {
		const child = execFile(
			binary,
			[
				'--eval',
				script,
			],
			{
				cwd: directory,
				maxBuffer: 16 * 1024 * 1024,
				timeout: 120_000,
			},
			(error, stdout, stderr) => {
				resolve({
					code:
						error && typeof error.code === 'number'
							? error.code
							: error
								? 1
								: 0,
					stderr,
					stdout,
				})
			},
		)

		child.stdin?.end(input)
	})
}

/** The last line of the output that parses as JSON: what the script printed. */
function answerOf<T>(execution: Execution): T | undefined {
	const lines = execution.stdout.trim().split('\n').reverse()

	for (const line of lines) {
		try {
			return JSON.parse(line) as T
		} catch {}
	}

	return undefined
}

/** Why a script could not answer, in one line. */
function failureOf(execution: Execution): string {
	const reason =
		execution.stderr
			.split('\n')
			.map((line) => line.trim())
			.find(
				(line) => /error/i.test(line) && !/ExperimentalWarning/.test(line),
			) ??
		execution.stderr.trim().split('\n').at(-1) ??
		''

	return `exited ${execution.code}${reason ? `: ${reason.slice(0, 300)}` : ''}`
}

/**
 * Runs the contract once: every mock against its schema, every scenario
 * against the titles of the E2E tests that run, the exemptions as
 * `e2e/scenarios.exempt.ts` writes them — a file of the suite, never of the
 * contract, which ships. The contract's path, whether the exemptions exist and
 * the sources arrive on stdin, read the way every gate reads a file (tracked
 * and untracked), never listed again by the script.
 */
const CONTRACT_SCRIPT = `
(async () => {
  const { readFileSync } = await import('node:fs')
  const { pathToFileURL } = await import('node:url')
  const { operationKeyOf, verifyContract, uncoveredScenarios } = await import('@turystack/nestjs-server/contract')
  const { contract, exemptions, sources } = JSON.parse(readFileSync(0, 'utf8'))
  const assembly = await import(pathToFileURL(contract).href)
  const exempt = exemptions ? await import(pathToFileURL(exemptions).href) : {}
  const codes = {}
  for (const route of assembly.contract.routes) {
    for (const [scenario, mock] of Object.entries(route.mocks)) {
      if (mock?.failure === true) codes['@' + operationKeyOf(route) + ':' + scenario] = mock.code
    }
  }
  console.log(JSON.stringify({
    exempted: Object.keys(exempt.unreproducibleScenarios ?? {}),
    codes,
    mocks: verifyContract(assembly.contract),
    scenarios: uncoveredScenarios(assembly.contract, sources, exempt.unreproducibleScenarios ?? {}),
  }))
})().catch((error) => {
  console.error('error:', error instanceof Error ? error.message : String(error))
  process.exit(1)
})
`

type ContractFindings = {
	/** The error code of every scenario that is a refusal, by its tag. */
	codes: Record<string, string>
	/** The tags `e2e/scenarios.exempt.ts` names. */
	exempted: string[]
	mocks: string[]
	scenarios: string[]
}

const contractRuns = new Map<string, Promise<ContractFindings | string>>()

/** The contract assembly of an API, as the project holds it. */
function contractFileOf(context: CheckContext, api: string): string {
	const byRole = `${api}/src/contract/contract.ts`

	return context.files.includes(byRole) ? byRole : `${api}/src/contract.ts`
}

/** The contract's findings for one API, run once per gate run and shared by both checks. */
function contractFindings(
	context: CheckContext,
	api: string,
): Promise<ContractFindings | string> {
	const key = `${context.workingDirectory}\u0000${api}`
	const known = contractRuns.get(key)

	if (known) {
		return known
	}

	const run = (async () => {
		const directory = join(context.workingDirectory, api)

		if (!existsSync(join(directory, TSX))) {
			return `${api} has no ${TSX}: install the repository (pnpm install) so the contract can run`
		}

		const sources = await Promise.all(
			context.files
				.filter(
					(file) =>
						file.startsWith(`${api}/${E2E_FOLDER}/`) && E2E_TEST.test(file),
				)
				.sort()
				.map((file) => context.read(file)),
		)
		const exemptions = context.files.includes(`${api}/${EXEMPTIONS}`)
			? join(context.workingDirectory, api, EXEMPTIONS)
			: undefined
		const execution = await runTsx(
			directory,
			CONTRACT_SCRIPT,
			JSON.stringify({
				contract: join(context.workingDirectory, contractFileOf(context, api)),
				exemptions,
				sources,
			}),
		)
		const answer = answerOf<ContractFindings>(execution)

		if (execution.code !== 0 || !answer) {
			return `the contract of ${api} could not run (${failureOf(execution)}) — build the domains first (pnpm build)`
		}

		return answer
	})()

	contractRuns.set(key, run)

	return run
}

function apisWith(context: CheckContext, pattern: RegExp): string[] {
	return [
		...new Set(
			context.files
				.map((file) => pattern.exec(file)?.[1])
				.filter((api): api is string => api !== undefined),
		),
	]
}

/**
 * `ARC-CTR-13` — every mock answers what its route's schema accepts:
 * `verifyContract(contract)` is empty. A mock the schema refuses shows the
 * Design a state the real API can never answer, and the person validates it.
 * A mock that depends on its request is checked by the mock server as it
 * answers, so only the static ones are read here.
 *
 * A contract `defineRoute` refuses for repeating what it derives does not
 * load, and that is reported here too, with the route and the scenario.
 */
export const contractMocks: Check = {
	id: 'contract-mocks',
	rules: [
		'ARC-CTR-13',
	],
	async run(context: CheckContext) {
		const apis = apisWith(context, API_CONTRACT)
		const violations: Violation[] = []

		for (const api of apis) {
			const findings = await contractFindings(context, api)
			const file = contractFileOf(context, api)

			if (typeof findings === 'string') {
				violations.push({
					file,
					message: findings,
					rule: 'ARC-CTR-13',
				})
				continue
			}

			for (const problem of findings.mocks) {
				violations.push({
					file,
					message: `a mock its schema refuses: ${problem}`,
					rule: 'ARC-CTR-13',
				})
			}
		}

		return conclude(
			'contract-mocks',
			violations,
			apis.length,
			'contract(s)',
			' · run through the API',
		)
	},
}

/** A tag alone, as `uncoveredScenarios` answers it; a sentence is its finding about an exemption. */
const TAG = /^@([\w-]+)\.[^\s:]+:(\S+)$/
/** What every route answers through a guard or a pipe of the platform, never by a rule of the product. */
const ACCESS_CODES = new Set([
	'access.forbidden',
	'auth.unauthorized',
])
const PLATFORM_CODES = new Set([
	'validation.invalid_payload',
])
const TEST_FILE = /\.test\.tsx?$/

/**
 * Whether a test names a refusal: its code in quotes, or the class of the
 * domain's catalogue that carries it — `custodyExceptions.stayNotOpen` is
 * `custody.stay_not_open` (`ARC-CTR-14`).
 */
export function namesCode(source: string, code: string): boolean {
	const camel = (name: string) =>
		name.replace(/[_-]([a-z0-9])/g, (_, letter: string) => letter.toUpperCase())
	const [module = '', name = ''] = code.split('.')
	const member = `${camel(module)}Exceptions.${camel(name)}`

	return (
		[
			`'${code}'`,
			`"${code}"`,
			`\`${code}\``,
		].some((written) => source.includes(written)) ||
		new RegExp(
			`(?<![\\w$])${member.replace('.', '\\s*\\.\\s*')}(?![\\w$])`,
		).test(source)
	)
}

/**
 * A refusal a `@turystack` library throws — `storage.invalid_image` — is
 * proved by the library's own test, unless a domain has the same name.
 */
export function isLibraryCode(
	code: string,
	files: readonly string[],
	manifests: readonly string[],
): boolean {
	const folder = (code.split('.')[0] ?? '').replaceAll('_', '-')

	return (
		folder !== '' &&
		!files.some((file) => file.startsWith(`domains/${folder}/`)) &&
		manifests.some((manifest) =>
			manifest.includes(`"@turystack/nestjs-${folder}"`),
		)
	)
}

/** The one file that sends every operation of an audience with no session and with no key. */
export function accessSweepOf(api: string, audience: string): string {
	return `${api}/${E2E_FOLDER}/${audience}/access.e2e.test.ts`
}

/**
 * What the contract still owes a proof, each scenario at the cheapest level
 * that can be wrong:
 *
 * - `default`: the operation works over HTTP on the real stack — an E2E title;
 * - a refusal of access: one sweep per audience, over every operation;
 * - a refusal of the business: its code asserted by some test, which is the
 *   one of the use-case or the entity that throws it; a library's refusal is
 *   proved in the library;
 * - any other state (`empty`, `closed`): the operation's own test, not asked.
 *
 * An exemption is only for a `default` no E2E can reach.
 */
export function scenariosLeft({
	accessSwept,
	codes,
	exempted,
	isCodeTested,
	scenarios,
}: Pick<ContractFindings, 'codes' | 'exempted' | 'scenarios'> & {
	/** Whether the sweep of an audience exists. */
	accessSwept: (audience: string) => boolean
	/** Whether some test of the repository writes the code. */
	isCodeTested: (code: string) => boolean
}): string[] {
	const left: string[] = []
	const unswept = new Set<string>()
	const untested = new Map<string, string[]>()

	for (const scenario of scenarios) {
		const [, audience, name] = TAG.exec(scenario) ?? []

		if (audience === undefined || name === undefined || name === 'default') {
			left.push(scenario)
			continue
		}

		const code = codes[scenario]

		if (code === undefined || PLATFORM_CODES.has(code)) {
			continue
		}

		if (ACCESS_CODES.has(code)) {
			if (!accessSwept(audience)) {
				unswept.add(audience)
			}
			continue
		}

		if (!isCodeTested(code)) {
			untested.set(code, [
				...(untested.get(code) ?? []),
				scenario,
			])
		}
	}

	return [
		...left,
		...exempted
			.filter((tag) => TAG.exec(tag)?.[2] !== 'default')
			.map(
				(tag) =>
					`${tag} is exempted and asks for no E2E: only a \`default\` does — drop the exemption`,
			),
		...[
			...unswept,
		]
			.sort()
			.map(
				(audience) =>
					`no E2E sweeps the access of ${audience}: write e2e/${audience}/access.e2e.test.ts, which sends every operation of its document with no session (401) and with a session that holds no key (403)`,
			),
		...[
			...untested,
		].map(
			([code, tags]) =>
				`no test asserts ${code} (${tags.join(', ')}): prove it in the test of the use-case or the entity that refuses`,
		),
	]
}

/** `export const unreproducibleScenarios` (or `let`/`var`, or a re-export) in the contract. */
const EXEMPTIONS_IN_CONTRACT =
	/\bexport\s+(?:const|let|var)\s+unreproducibleScenarios\b|\bexport\s*\{[^}]*\bunreproducibleScenarios\b[^}]*\}/

/**
 * `HRN-44` — every scenario a person validated in the Design is proved at the
 * cheapest level that can be wrong (`scenariosLeft`). A `default` is in the
 * title of an E2E test that runs — `it` or `smoke` — under `apps/<api>/e2e/`,
 * or in `unreproducibleScenarios` of `apps/<api>/e2e/scenarios.exempt.ts` with
 * the reason a third party alone can produce it. A refusal of the business is
 * looked up by its code in the repository's tests: that some test writes it is
 * what is read; that the scene is the right one is review. The exemptions are
 * the suite's, not the contract's: the contract ships to production, so
 * exemptions still exported there are a finding. The contract is run, not
 * read, so the scenarios a helper builds are counted; an exemption nobody
 * needs, or one the contract no longer declares, is a finding too.
 */
export const scenarioCoverage: Check = {
	id: 'scenario-coverage',
	rules: [
		'HRN-44',
	],
	async run(context: CheckContext) {
		const apis = apisWith(context, API_CONTRACT)
		const violations: Violation[] = []
		const tests =
			apis.length === 0
				? []
				: await Promise.all(
						context.files
							.filter((file) => TEST_FILE.test(file))
							.map((file) => context.read(file)),
					)
		const manifests = await Promise.all(
			apis.map((api) => context.read(`${api}/package.json`)),
		)
		const isCodeTested = (code: string) =>
			isLibraryCode(code, context.files, manifests) ||
			tests.some((source) => namesCode(source, code))

		for (const api of apis) {
			const file = contractFileOf(context, api)
			const exportsExemptions = EXEMPTIONS_IN_CONTRACT.exec(
				await context.read(file),
			)

			if (exportsExemptions) {
				violations.push({
					file,
					message: `the contract exports unreproducibleScenarios — the contract ships to production and the exemptions are the suite's: move them to ${api}/${EXEMPTIONS}, the only file this gate reads them from`,
					rule: 'HRN-44',
				})
			}

			const findings = await contractFindings(context, api)

			if (typeof findings === 'string') {
				violations.push({
					file,
					message: findings,
					rule: 'HRN-44',
				})
				continue
			}

			const left = scenariosLeft({
				...findings,
				accessSwept: (audience) =>
					context.files.includes(accessSweepOf(api, audience)),
				isCodeTested,
			})

			for (const scenario of left) {
				violations.push({
					file,
					message: TAG.test(scenario)
						? `${scenario} is reproduced by no E2E test: write its tag in the title of an it(…) or smoke(…) that calls the operation on the real API`
						: scenario,
					rule: 'HRN-44',
				})
			}
		}

		return conclude(
			'scenario-coverage',
			violations,
			apis.length,
			'contract(s)',
			' · run through the API, against the titles of its E2E tests',
		)
	},
}

/**
 * The dotted key of every message in `tree` that says nothing: `''`, or only
 * blanks. A type cannot see it — `LocaleMessages` asks for a `string`, and
 * `''` is one — nor can `checkMessages`, for which `''` is valid ICU with no
 * arguments; on screen it is a label, a button or an error with no words.
 *
 * Its source runs inside the project's `tsx` (the scripts below inline it),
 * so it reads nothing outside itself.
 */
export function emptyMessageKeys(tree: unknown, prefix = ''): string[] {
	const keys: string[] = []

	if (typeof tree !== 'object' || tree === null) {
		return keys
	}

	for (const [name, value] of Object.entries(tree)) {
		const key = prefix === '' ? name : `${prefix}.${name}`

		if (typeof value === 'string') {
			if (value.trim() === '') {
				keys.push(key)
			}
			continue
		}

		keys.push(...emptyMessageKeys(value, key))
	}

	return keys
}

/**
 * Each locale of the API's catalogue against the base: the same keys, the
 * same placeholders and plural forms (`checkMessages` of `@turystack/i18n`),
 * and no message left empty — the base's included. `tsc` holds the keys;
 * what each string carries only a run can see.
 */
const MESSAGES_SCRIPT = `
(async () => {
  const { checkMessages } = await import('@turystack/i18n')
  const catalogue = await import('./src/i18n/index.ts')
  ${emptyMessageKeys.toString()}
  const problems = {}
  for (const locale of catalogue.locales) {
    const found = [
      ...checkMessages(catalogue.messages[catalogue.baseLocale], catalogue.messages[locale]),
      ...emptyMessageKeys(catalogue.messages[locale]).map((key) => ({ key, kind: 'empty' })),
    ]
    if (found.length > 0) problems[locale] = found
  }
  console.log(JSON.stringify({ problems }))
})().catch((error) => {
  console.error('error:', error instanceof Error ? error.message : String(error))
  process.exit(1)
})
`

/**
 * Each locale of a web app's catalogue against the base, namespace by
 * namespace: the files are loaded by their own path — never the barrel,
 * which opens with the libraries' messages — through the API's `tsx`. The
 * pairs arrive on stdin. Every namespace file is also read for empty
 * messages, each base once however many locales it pairs with.
 */
const WEB_MESSAGES_SCRIPT = `
(async () => {
  const { readFileSync } = await import('node:fs')
  const { pathToFileURL } = await import('node:url')
  const { checkMessages } = await import('@turystack/i18n')
  ${emptyMessageKeys.toString()}
  const { pairs } = JSON.parse(readFileSync(0, 'utf8'))
  const problems = {}
  const report = (where, found) => {
    if (found.length > 0) problems[where] = [...(problems[where] ?? []), ...found]
  }
  const emptyIn = (namespace, tree) => emptyMessageKeys(tree).map((key) => ({ key: namespace + '.' + key, kind: 'empty' }))
  const basesRead = new Set()
  for (const pair of pairs) {
    const base = await import(pathToFileURL(pair.base).href)
    const translated = await import(pathToFileURL(pair.locale).href)
    const found = checkMessages(base.default, translated.default).map((problem) => ({ ...problem, key: pair.namespace + '.' + problem.key }))
    report(pair.app + ' ' + pair.localeName, [...found, ...emptyIn(pair.namespace, translated.default)])
    if (!basesRead.has(pair.base)) {
      basesRead.add(pair.base)
      report(pair.app + ' ' + pair.baseLocaleName, emptyIn(pair.namespace, base.default))
    }
  }
  console.log(JSON.stringify({ problems }))
})().catch((error) => {
  console.error('error:', error instanceof Error ? error.message : String(error))
  process.exit(1)
})
`

const WEB_CATALOGUE = /^((?:apps|packages)\/[^/]+)\/src\/i18n\/index\.ts$/
const WEB_NAMESPACE_FILE =
	/^((?:apps|packages)\/[^/]+)\/src\/i18n\/([^/]+)\/([^/]+)\/index\.ts$/
const BASE_LOCALE = /export\s+const\s+baseLocale\s*=\s*['"]([^'"]+)['"]/

type WebMessagesPair = {
	app: string
	base: string
	baseLocaleName: string
	locale: string
	localeName: string
	namespace: string
}

/**
 * The namespace files of every web catalogue — an app with no
 * `app.module.ts`, or a package (`packages/oauth-clients` holds the
 * sign-in screen's words) — each other locale's beside its base's. A namespace
 * only the other locale has is `tsc`'s finding: its barrel satisfies the
 * base's.
 */
async function webMessagesPairs(
	context: CheckContext,
): Promise<WebMessagesPair[]> {
	const pairs: WebMessagesPair[] = []
	const webApps = apisWith(context, WEB_CATALOGUE).filter(
		(app) => !context.files.includes(`${app}/src/app.module.ts`),
	)

	for (const app of webApps) {
		const index = await context.read(`${app}/src/i18n/index.ts`)
		const baseLocale = BASE_LOCALE.exec(index)?.[1]

		if (!baseLocale) {
			continue
		}

		for (const file of context.files) {
			const match = WEB_NAMESPACE_FILE.exec(file)

			if (!match || match[1] !== app || match[2] === baseLocale) {
				continue
			}

			const localeName = match[2] ?? ''
			const namespace = match[3] ?? ''
			const baseFile = `${app}/src/i18n/${baseLocale}/${namespace}/index.ts`
			const baseExists = context.files.includes(baseFile)

			if (!baseExists) {
				continue
			}

			pairs.push({
				app,
				base: join(context.workingDirectory, baseFile),
				baseLocaleName: baseLocale,
				locale: join(context.workingDirectory, file),
				localeName,
				namespace,
			})
		}
	}

	return pairs
}

/** What one problem of a catalogue says: an empty message by its key, the rest as `checkMessages` found it. */
function problemMessage(locale: string, problem: unknown): string {
	const empty =
		typeof problem === 'object' &&
		problem !== null &&
		'kind' in problem &&
		problem.kind === 'empty' &&
		'key' in problem

	if (empty) {
		return `${locale} leaves ${String(problem.key)} empty — every message says something, in every locale, the base's included`
	}

	return `${locale} does not match the base locale: ${JSON.stringify(problem)}`
}

/**
 * `TST-14` — what checks a catalogue is a gate, not a test: every locale of
 * a backend app's messages — the workers', which send them, and the API's — and of each web app's namespaces, matches its
 * base locale — the placeholders, plural forms and valid ICU that `tsc`
 * cannot read; the keys are `tsc`'s (`satisfies LocaleMessages<typeof
 * base>`) — and no message of any locale, the base's included, is empty
 * (`''` or blanks), which neither `tsc` nor `checkMessages` refuses.
 */
export const messagesMatchBase: Check = {
	id: 'messages-match-base',
	rules: [
		'TST-14',
	],
	async run(context: CheckContext) {
		const apis = apisWith(context, API_MESSAGES).filter((api) =>
			BACKEND_MODULES.some((file) => context.files.includes(`${api}/${file}`)),
		)
		const violations: Violation[] = []
		const runner = apis.find((api) =>
			existsSync(join(context.workingDirectory, api, TSX)),
		)

		for (const api of apis) {
			const directory = join(context.workingDirectory, api)
			const file = `${api}/src/i18n/index.ts`

			// The workers have no `tsx` of their own: the API's reads their folder.
			if (!runner) {
				violations.push({
					file,
					message: `${api} has no ${TSX}: install the repository (pnpm install) so the catalogue can be checked`,
					rule: 'TST-14',
				})
				continue
			}

			const execution = await runTsx(
				directory,
				MESSAGES_SCRIPT,
				'',
				join(context.workingDirectory, runner, TSX),
			)
			const answer = answerOf<{
				problems: Record<string, unknown[]>
			}>(execution)

			if (execution.code !== 0 || !answer) {
				violations.push({
					file,
					message: `the catalogue of ${api} could not be checked (${failureOf(execution)})`,
					rule: 'TST-14',
				})
				continue
			}

			for (const [locale, problems] of Object.entries(answer.problems)) {
				for (const problem of problems) {
					violations.push({
						file,
						message: problemMessage(locale, problem),
						rule: 'TST-14',
					})
				}
			}
		}

		const pairs = await webMessagesPairs(context)
		const webApps = new Set(pairs.map((pair) => pair.app))

		if (pairs.length > 0 && !runner) {
			violations.push({
				file: `${pairs[0]?.app}/src/i18n/index.ts`,
				message: `no backend app with ${TSX} to run the web catalogues through: install the repository (pnpm install) so they can be checked`,
				rule: 'TST-14',
			})
		}

		if (pairs.length > 0 && runner) {
			const execution = await runTsx(
				join(context.workingDirectory, runner),
				WEB_MESSAGES_SCRIPT,
				JSON.stringify({
					pairs,
				}),
			)
			const answer = answerOf<{
				problems: Record<string, unknown[]>
			}>(execution)

			if (execution.code !== 0 || !answer) {
				violations.push({
					file: `${pairs[0]?.app}/src/i18n/index.ts`,
					message: `the web catalogues could not be checked through ${runner} (${failureOf(execution)})`,
					rule: 'TST-14',
				})
			}

			for (const [where, problems] of Object.entries(answer?.problems ?? {})) {
				const [app = '', locale = ''] = where.split(' ')

				for (const problem of problems) {
					violations.push({
						file: `${app}/src/i18n/${locale}`,
						message: problemMessage(locale, problem),
						rule: 'TST-14',
					})
				}
			}
		}

		return conclude(
			'messages-match-base',
			violations,
			apis.length + webApps.size,
			'catalogue(s)',
			' · run through the API',
		)
	},
}

export const CONTRACT_RUN_CHECKS: Check[] = [
	contractMocks,
	messagesMatchBase,
	scenarioCoverage,
]
