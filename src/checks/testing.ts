import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { isUnderOperations } from '@/checks/operation-files.js'
import { mirrorOfController } from '@/checks/placement.js'
import { isBlueprintApp, packageOf } from '@/checks/project-root.js'
import { aside, scannable } from '@/checks/scope.js'
import { ownTestsOf } from '@/checks/test-placement.js'

/**
 * What a test suite has to be true about itself.
 *
 * Coverage is a rung of its own and answers a different question. These checks
 * answer the one coverage cannot: whether the tests are at the level they claim
 * to be. A unit case that opens a database by hand is slow, flaky and proves
 * nothing a database case would not; an "e2e" test against mocks proves the
 * mocks.
 */

const isUnit = (file: string) => {
	const isTest = /\.test\.tsx?$/.test(file)

	if (!isTest) {
		return false
	}

	const otherLevel = /\.(?:e2e|int|integration)\./.test(file)

	return !otherLevel
}
const isEndToEndTest = (file: string) => /\.e2e\.(?:test\.)?tsx?$/.test(file)
const isIntegration = (file: string) =>
	/\.(?:int|integration)\.(?:test\.)?tsx?$/.test(file)
const isAnyTest = (file: string) => {
	const unit = isUnit(file)

	if (unit) {
		return true
	}

	const endToEnd = isEndToEndTest(file)

	if (endToEnd) {
		return true
	}

	return isIntegration(file)
}

/**
 * Whether a test file holds database cases: the `test` of
 * `withDatabase(…)` from `@turystack/nestjs-testing/database`, whose cases run
 * on the real repositories, each rolled back.
 */
export function holdsDatabaseCases(source: string): boolean {
	const imported = /\bfrom\s*['"]@turystack\/nestjs-testing\/database['"]/.test(
		source,
	)

	return imported && /\bwithDatabase\s*\(/.test(source)
}

/**
 * Whether the file runs at least one database case: the `test` that
 * `withDatabase(…)` returns, called as a case — `databaseTest('…', …)`, its
 * `.only`/`.concurrent`/`.sequential`, or a table through `.each`/`.for`. A
 * `withDatabase` nobody calls, or one whose every case is `.skip`/`.todo`,
 * proves nothing on the database.
 */
export function runsDatabaseCase(source: string): boolean {
	if (!holdsDatabaseCases(source)) {
		return false
	}

	const names = [
		...source.matchAll(
			/\b(?:const|let|var)\s+([\w$]+)\s*=\s*withDatabase\s*\(/g,
		),
	].flatMap((match) =>
		match[1]
			? [
					match[1].replace(/\$/g, '\\$'),
				]
			: [],
	)

	return names.some((name) => {
		const called = new RegExp(
			`(?<![\\w$.])${name}(?:\\s*\\.\\s*(?:only|concurrent|sequential))?\\s*\\(\\s*['"\`]`,
		)
		const table = new RegExp(
			`(?<![\\w$.])${name}\\s*\\.\\s*(?:each|for)\\s*[(\`]`,
		)

		return called.test(source) || table.test(source)
	})
}

const INFRA =
	/\b(?:PrismaClient|createConnection|new Pool|mongoose\.connect|createClient\(|Redis\(|testcontainers)\b/

/**
 * `ARC-TST-2` — a unit test touches no infrastructure.
 *
 * The reason is not purity. A unit test that reaches a database is the test
 * that fails in CI for reasons unrelated to the change, and a suite people
 * learn to re-run is a suite that no longer gates anything.
 */
export const unitNoInfra: Check = {
	id: 'unit-no-infra',
	rules: [
		'ARC-TST-2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const { excluded, files: units } = await scannable(context, isUnit)

		for (const file of units) {
			const source = await context.read(file)
			const match = INFRA.exec(source)

			if (!match) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, match.index),
				message: `${match[0]} in a unit test — this is the test that fails in CI for reasons unrelated to the change, and a suite people re-run gates nothing`,
				rule: 'ARC-TST-2',
			})
		}

		return conclude(
			'unit-no-infra',
			violations,
			units.length,
			'unit test(s)',
			aside(excluded),
		)
	},
}

/**
 * `TST-5` — a database case runs the real repository and no third party.
 *
 * Two findings. Reaching a third party makes the suite depend on someone
 * else's uptime, and a red build nobody can fix is a red build people start
 * ignoring. Replacing the repository the database cases boot makes them unit
 * cases with a slower name: the query, the constraint and the transaction
 * they exist to prove are the mock's, and the mock agrees with whatever the
 * test says. The file's unit cases keep their `fakeRepository`: they are not
 * what this reads.
 */
/**
 * The clients that leave the process: HTTP libraries and the SDKs of the
 * providers a Turystack backend talks to. A value import of one in a test
 * file with database cases is a call to someone else's server, unless the file mocks
 * that module (`vi.mock`) — and `import type` imports nothing.
 */
const THIRD_PARTY_MODULE =
	/^(?:axios|node-fetch|undici|got|ky|superagent|stripe|twilio|(?:node:)?https|@aws-sdk\/.+|@sendgrid\/.+)$/

const STATIC_IMPORT =
	/^[ \t]*import\s+(type\s+)?(?:[^'";]*?\bfrom\s*)?['"]([^'"]+)['"]/gm
const DYNAMIC_IMPORT = /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g
const MOCKED_MODULE =
	/\bvi\.(?:mock|doMock)\(\s*(?:import\(\s*)?['"]([^'"]+)['"]/g

/**
 * A request written without a client import: the global `fetch` (not a
 * method of the same name), or a literal provider URL handed to a client.
 */
const THIRD_PARTY_CALL =
	/(?<![\w.])fetch\s*\(|\baxios\s*(?:\.\w+)?\(\s*[`'"]https?:\/\//

/** Where the file first reaches a third party, or -1. */
function thirdPartyIndex(source: string): number {
	const mocked = new Set(
		[
			...source.matchAll(MOCKED_MODULE),
		].map((match) => match[1]),
	)
	const imported = [
		...[
			...source.matchAll(STATIC_IMPORT),
		]
			.filter((match) => !match[1])
			.map((match) => ({
				index: match.index,
				module: match[2] ?? '',
			})),
		...[
			...source.matchAll(DYNAMIC_IMPORT),
		]
			.filter(
				(match) =>
					!/\bvi\.(?:mock|doMock)\(\s*$/.test(source.slice(0, match.index)),
			)
			.map((match) => ({
				index: match.index,
				module: match[1] ?? '',
			})),
	].filter(
		(entry) =>
			THIRD_PARTY_MODULE.test(entry.module) && !mocked.has(entry.module),
	)
	const call = THIRD_PARTY_CALL.exec(source)
	const fetchStubbed = /\bvi\.stubGlobal\(\s*['"]fetch['"]/.test(source)
	const indices = [
		...imported.map((entry) => entry.index),
		...(call && !fetchStubbed
			? [
					call.index,
				]
			: []),
	]

	return indices.length > 0 ? Math.min(...indices) : -1
}

/**
 * The repository the database cases boot, replaced: the database module
 * mocked, or any provider override of a repository token — `useValue`,
 * `useFactory`, `useClass` or `useExisting` beside `getRepositoryToken(…)`
 * in one provider, or `overrideProvider(getRepositoryToken(…))`.
 */
const MOCKED_REPOSITORY =
	/\{[^{}]*\bgetRepositoryToken\([^)]*\)[^{}]*\buse(?:Value|Factory|Class|Existing)\b|\{[^{}]*\buse(?:Value|Factory|Class|Existing)\b[^{}]*\bgetRepositoryToken\(|\boverrideProvider\(\s*getRepositoryToken\(|\bvi\.mock\(\s*(?:import\(\s*)?['"]@turystack\/nestjs-database['"]/

export const databaseCaseNoIo: Check = {
	id: 'database-case-no-io',
	rules: [
		'TST-5',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const { excluded, files: candidates } = await scannable(context, isUnit)
		const tests: string[] = []

		for (const file of candidates) {
			const source = await context.read(file)

			if (!holdsDatabaseCases(source)) {
				continue
			}

			tests.push(file)

			const thirdParty = thirdPartyIndex(source)
			const mockedRepository = MOCKED_REPOSITORY.exec(source)

			if (thirdParty !== -1) {
				violations.push({
					file,
					line: lineOf(source, thirdParty),
					message:
						"reaches a real third party — the suite then depends on someone else's uptime, and a red build nobody can fix is one people ignore; the provider's adapter is mocked through its port",
					rule: 'TST-5',
				})
			}

			if (mockedRepository) {
				violations.push({
					file,
					line: lineOf(source, mockedRepository.index),
					message: `${mockedRepository[0].replace(/\s+/g, ' ')} beside database cases — they exist to run the real repository; with a mock, the query, the constraint and the transaction they prove are the mock's`,
					rule: 'TST-5',
				})
			}
		}

		return conclude(
			'database-case-no-io',
			violations,
			tests.length,
			'test file(s) with database cases',
			aside(excluded),
		)
	},
}

/**
 * `TST-10` — a domain that writes through a repository has database cases.
 *
 * A domain's unit cases fake every table, so the query, the unique index, the
 * soft delete and the transaction are proved by nothing below the E2E — and
 * the E2E proves them only through a route, slowly, for the paths someone
 * thought to drive. Every use-case or orchestrator that injects a repository
 * (`@InjectRepository` under `domains/<name>/src/{use-cases,orchestrators}`)
 * holds database cases (`withDatabase` of `@turystack/nestjs-testing/database`)
 * in its own `<file>.test.ts` — one operation's database cases elsewhere in
 * the domain prove nothing about this one's query or lock. A repository
 * injected outside an operation (a seed) asks for at least one test file in
 * the domain with database cases. The one `vitest.config.ts` creates the
 * run's database — a `globalSetup` whose file calls `testDatabase(…)`. A
 * domain with no repository yet (a catalogue, an entity) has nothing for
 * database cases to prove. An operation with no test file of its own is
 * `business-file-tested`'s finding, not this one's.
 */
const DOMAIN_SOURCE = /^domains\/([^/]+)\/src\/.+\.tsx?$/
/** An operation's file, its types aside. */
const DOMAIN_OPERATION = {
	test: (file: string) =>
		/^domains\/.+(?<!\.(?:types|d))\.tsx?$/.test(file) &&
		isUnderOperations(file),
}

/** Whether the package's vitest config runs a global setup that creates the test database. */
async function createsTestDatabase(
	context: CheckContext,
	root: string,
): Promise<boolean> {
	const config = `${root}vitest.config.ts`

	if (!context.files.includes(config)) {
		return false
	}

	const source = await context.read(config)
	const setupBlock = /\bglobalSetup\s*:\s*\[([^\]]*)\]/.exec(source)?.[1] ?? ''
	const setups = [
		...setupBlock.matchAll(/['"]\.\/([^'"]+)['"]/g),
	].map((match) => `${root}${match[1]}`)

	for (const setup of setups) {
		if (!context.files.includes(setup)) {
			continue
		}

		if (/\btestDatabase\s*\(/.test(await context.read(setup))) {
			return true
		}
	}

	return false
}

export const domainDatabaseTests: Check = {
	id: 'domain-database-tests',
	rules: [
		'TST-10',
	],
	async run(context: CheckContext) {
		const withRepository = new Map<string, string>()
		const operations: string[] = []

		for (const file of context.files) {
			const match = DOMAIN_SOURCE.exec(file)
			const isTest = /\.test\.tsx?$/.test(file)

			if (!match?.[1] || isTest) {
				continue
			}

			const isOperation = DOMAIN_OPERATION.test(file)

			if (withRepository.has(match[1]) && !isOperation) {
				continue
			}

			const source = await context.read(file)

			if (!/@InjectRepository\(/.test(source)) {
				continue
			}

			if (!withRepository.has(match[1])) {
				withRepository.set(match[1], file)
			}

			if (isOperation) {
				operations.push(file)
			}
		}

		if (withRepository.size === 0) {
			return {
				id: 'domain-database-tests',
				state: 'skipped',
				summary: 'no domain writes through a repository',
				violations: [],
			}
		}

		const violations: Violation[] = []
		const known = new Set(context.files)
		const domainsWithOperationFindings = new Set<string>()

		for (const operation of operations) {
			const test = ownTestsOf(operation).find((candidate) =>
				known.has(candidate),
			)

			if (!test || runsDatabaseCase(await context.read(test))) {
				continue
			}

			domainsWithOperationFindings.add(operation.split('/')[1] ?? '')
			violations.push({
				file: operation,
				message: `injects a repository and its ${test.split('/').pop()} has no database cases — its query, constraint and lock are then proved by fakes only; add \`withDatabase(…)\` cases (@turystack/nestjs-testing/database) beside the unit ones`,
				rule: 'TST-10',
			})
		}

		for (const [domain, file] of withRepository) {
			const root = `domains/${domain}/`
			let hasCases = false

			for (const candidate of context.files) {
				const inDomain = candidate.startsWith(root) && isUnit(candidate)

				if (inDomain && holdsDatabaseCases(await context.read(candidate))) {
					hasCases = true
					break
				}
			}

			const reportedPerOperation = domainsWithOperationFindings.has(domain)

			if (!hasCases && !reportedPerOperation) {
				violations.push({
					file,
					message: `domains/${domain} writes through a repository and no test file has database cases — the query, the constraint and the transaction are then proved by fakes only; add \`withDatabase(…)\` cases to the \`<operation>.test.ts\` beside the use-case`,
					rule: 'TST-10',
				})
			}

			if (!(await createsTestDatabase(context, root))) {
				violations.push({
					file: `${root}vitest.config.ts`,
					message: `domains/${domain}: vitest.config.ts runs no global setup that calls testDatabase(…) — the database cases need the run's database; add globalSetup: ['./vitest.global.ts'] with \`export const { setup, teardown } = testDatabase({ … })\``,
					rule: 'TST-10',
				})
			}
		}

		return conclude(
			'domain-database-tests',
			violations,
			withRepository.size + operations.length,
			'domain(s) and operation(s) with a repository',
		)
	},
}

/**
 * `TST-L1` — a test file is `<file>.test.ts(x)` or an E2E: no
 * `*.integration.test.ts`, no `vitest.integration.*`.
 *
 * Database cases live in the same file as the unit cases of what they test,
 * and run in the same `pnpm test` with one coverage report. A second suffix
 * splits one file's proof in two, brings back a second config, a second
 * script and a coverage merge — and a file whose only test is the integration
 * one is invisible to the unit floor.
 */
const INTEGRATION_LEVEL_FILE =
	/\.(?:int|integration)\.(?:test|spec)\.[cm]?tsx?$|(?:^|\/)vitest\.integration\.[\w.]*[cm]?[jt]s$/

export const noIntegrationTestFile: Check = {
	id: 'no-integration-test-file',
	rules: [
		'TST-L1',
	],
	async run(context: CheckContext) {
		const tests = context.files.filter(isAnyTest)
		const violations: Violation[] = context.files
			.filter((file) => INTEGRATION_LEVEL_FILE.test(file))
			.map((file) => ({
				file,
				message: /vitest\.integration\./.test(file)
					? "a second test config for an integration level — the database cases run in the package's one vitest.config.ts (globalSetup: testDatabase); delete this file"
					: 'an integration-level test file — its cases are database cases of the sibling `<file>.test.ts` (`withDatabase` of @turystack/nestjs-testing/database); move them there and delete this file',
				rule: 'TST-L1',
			}))

		return conclude(
			'no-integration-test-file',
			violations,
			tests.length,
			'test file(s)',
		)
	},
}

/**
 * `TST-6` — an e2e test runs against the real thing.
 *
 * An e2e suite with mocks in it proves the mocks agree with the test. That is a
 * tautology wearing the name of the most expensive tier in the pyramid.
 */
export const e2eNoMocks: Check = {
	id: 'e2e-no-mocks',
	rules: [
		'TST-6',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const tests = context.files.filter(isEndToEndTest)

		for (const file of tests) {
			const source = await context.read(file)
			const match =
				/\b(?:vi|jest)\.mock\(|mockResolvedValue|msw|setupServer\(/.exec(source)

			if (!match) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, match.index),
				message: `${match[0]} in an e2e test — this proves the mocks agree with the test, which is a tautology wearing the name of the most expensive tier`,
				rule: 'TST-6',
			})
		}

		return conclude('e2e-no-mocks', violations, tests.length, 'e2e test(s)')
	},
}

/**
 * `ARC-TST-4` — the e2e tier runs against real infrastructure, declared once.
 *
 * Declared per test, each file brings up its own idea of the environment, and
 * the difference between them is where the flakiness comes from.
 */
export const e2eRealInfra: Check = {
	id: 'e2e-real-infra',
	rules: [
		'ARC-TST-4',
	],
	async run(context: CheckContext) {
		const tests = context.files.filter(isEndToEndTest)

		if (tests.length === 0) {
			return {
				id: 'e2e-real-infra',
				state: 'skipped',
				summary: 'no e2e test to inspect',
				violations: [],
			}
		}

		const declared = context.files.some((file) =>
			/(?:docker-compose|compose)\.(?:e2e\.)?ya?ml$|globalSetup|e2e\.setup\.ts$/.test(
				file,
			),
		)

		return declared
			? {
					id: 'e2e-real-infra',
					state: 'pass',
					summary: `${tests.length} e2e test(s) against a declared environment`,
					violations: [],
				}
			: {
					id: 'e2e-real-infra',
					state: 'fail',
					summary: `${tests.length} e2e test(s) with no declared environment`,
					violations: [
						{
							file: tests[0],
							message:
								'no compose file or global setup declares the infrastructure — each test then brings up its own idea of the environment, and the difference is the flakiness',
							rule: 'ARC-TST-4',
						},
					],
				}
	},
}

/**
 * `ARC-TST-6` — the tiers are configured separately.
 *
 * One config for everything means the slow tier's timeouts apply to the fast
 * one, and the fast one stops being fast enough to run on every save.
 */
export const testConfigSplit: Check = {
	id: 'test-config-split',
	rules: [
		'ARC-TST-6',
	],
	async run(context: CheckContext) {
		const configs = context.files.filter((file) =>
			/vitest[\w.]*\.config\.[cm]?[jt]s$/.test(file),
		)

		if (configs.length === 0) {
			return {
				id: 'test-config-split',
				state: 'skipped',
				summary: 'no vitest config found',
				violations: [],
			}
		}

		const hasEndToEndConfiguration = configs.some((file) => /e2e/.test(file))
		const e2eTests = context.files.filter(isEndToEndTest)

		if (e2eTests.length === 0 || hasEndToEndConfiguration) {
			return {
				id: 'test-config-split',
				state: 'pass',
				summary: `${configs.length} test config(s)`,
				violations: [],
			}
		}

		return {
			id: 'test-config-split',
			state: 'fail',
			summary: `${e2eTests.length} e2e test(s) share the default config`,
			violations: [
				{
					file: configs[0],
					message:
						"no vitest.e2e.config — one config for every tier applies the slow tier's timeouts to the fast one, and the fast one stops running on every save",
					rule: 'ARC-TST-6',
				},
			],
		}
	},
}

/**
 * `ARC-TST-7` — a suite fails loudly rather than reporting on nothing.
 *
 * `passWithNoTests` turns a deleted file into a green build. It is the single
 * flag most likely to make a whole rung meaningless.
 */
export const failLoud: Check = {
	id: 'fail-loud',
	rules: [
		'ARC-TST-7',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const configs = context.files.filter((file) =>
			/vitest[\w.]*\.config\.[cm]?[jt]s$|vitest\.base\.[cm]?js$/.test(file),
		)

		for (const file of configs) {
			const source = await context.read(file)
			const match = /passWithNoTests\s*:\s*true/.exec(source)

			if (!match) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, match.index),
				message:
					'passWithNoTests: true turns a deleted test file into a green build — it is the single flag most able to make a rung report on nothing',
				rule: 'ARC-TST-7',
			})
		}

		return conclude('fail-loud', violations, configs.length, 'test config(s)')
	},
}

/**
 * `TST-L1` — the tests sit beside what they test.
 *
 * A parallel `__tests__` tree means a moved file leaves its test behind, and a
 * test nobody can find beside its subject is a test nobody updates. A route
 * has no test at all (frontend `TST-9`, `gate:route-no-unit-test`) and an E2E
 * sits in the app's `e2e/`, outside `src/` (`gate:e2e-outside-src`).
 */
export const testFilePlacement: Check = {
	id: 'test-file-placement',
	rules: [
		'TST-L1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const tests = context.files.filter(isAnyTest)

		for (const file of tests) {
			// `src/support/test/` is where the shared harness lives (`TST-8`,
			// `PRJ-9`/`STR-7`); a test of one of its helpers sits beside it.
			const parallelTree = /(?:^|\/)(?:__tests__|tests?)\//.test(file)
			const supportHarness = /(?:^|\/)src\/support\/test\//.test(file)
			// A rule that holds across several contracts has no file to sit beside
			// (`PRJ-23`); `api-source-shape` refuses one there that has a subject.
			const contractRule = /^apps\/[^/]+\/src\/contract\/tests\//.test(file)

			if (!parallelTree || supportHarness || contractRule) {
				continue
			}

			// A suite outside `src/` tests the package, not a module — there is no
			// file for it to sit beside, so the law has nothing to say about it.
			const underSource = /(?:^|\/)src\//.test(file)

			if (!underSource) {
				continue
			}

			violations.push({
				file,
				message:
					'lives in a parallel test tree — a moved file then leaves its test behind, and a test that is not beside its subject is one nobody updates',
				rule: 'TST-L1',
			})
		}

		return conclude(
			'test-file-placement',
			violations,
			tests.length,
			'test file(s)',
		)
	},
}

/**
 * `ARC-TST-1` / `TST-1` — every tier the project claims actually exists.
 *
 * A pyramid with a missing tier is a pyramid where the missing tier's failures
 * are found by users.
 *
 * A tier is required when the project has something that tier is the only way
 * to prove. A pure library — parsers, helpers, a rule engine — is fully covered
 * by unit tests, and demanding an e2e suite of it produces a red that the only
 * available fix is a fake test. The seam has to exist before "you have not
 * tested the seam" is a sentence that means anything.
 */
const NEEDS_INTEGRATION = /\.(?:repository|adapter|client|gateway)\.ts$/
const NEEDS_END_TO_END =
	/\.(?:controller|handler|subscriber)\.ts$|(?:^|\/)routes?\/.+\.tsx$/

export const testLevels: Check = {
	id: 'test-levels',
	rules: [
		'ARC-TST-1',
		'TST-1',
	],
	async run(context: CheckContext) {
		// The backend's database cases sit in the `<file>.test.ts` of what
		// they prove (`withDatabase`, `TST-1`, `TST-L1`); a seam's colocated
		// spec still counts, for a stack whose skill names no suffix.
		const seamSpecs = new Set(
			context.files
				.filter((file) => NEEDS_INTEGRATION.test(file))
				.flatMap((file) => [
					file.replace(/\.ts$/, '.test.ts'),
					file.replace(/\.ts$/, '.test.tsx'),
				]),
		)
		const databaseCases: string[] = []
		const units: string[] = []

		for (const file of context.files) {
			if (!isUnit(file)) {
				continue
			}

			if (seamSpecs.has(file)) {
				databaseCases.push(file)
				continue
			}

			units.push(file)

			if (holdsDatabaseCases(await context.read(file))) {
				databaseCases.push(file)
			}
		}

		const e2e = context.files.filter(isEndToEndTest)
		const total = new Set([
			...units,
			...databaseCases,
			...e2e,
		]).size

		if (total === 0) {
			return {
				id: 'test-levels',
				state: 'skipped',
				summary: 'no test to inspect',
				violations: [],
			}
		}

		const hasSeams = context.files.some((file) => NEEDS_INTEGRATION.test(file))
		const hasEntryPoints = context.files.some((file) =>
			NEEDS_END_TO_END.test(file),
		)

		const missing = [
			units.length === 0 && 'unit',
			hasSeams && databaseCases.length === 0 && 'database',
			hasEntryPoints && e2e.length === 0 && 'e2e',
		].filter(Boolean) as string[]

		return {
			id: 'test-levels',
			state: missing.length > 0 ? 'fail' : 'pass',
			summary: `${units.length} test file(s) · ${databaseCases.length} with database cases · ${e2e.length} e2e`,
			violations: missing.map((tier) => ({
				file: '.',
				message: `no ${tier} test in the project — the failures that tier would catch are found by users instead`,
				rule: 'ARC-TST-1',
			})),
		}
	},
}

/**
 * Where the E2E of a controller lives: under its app's `e2e/`, mirroring
 * its path below `src/controllers/`, the resource folder folded into its
 * file — never beside it, since `src/` is what ships.
 */
function mirroredEndToEndOf(
	file: string,
	suffix: '.controller.ts',
	tree: 'controllers',
): string | undefined {
	const ending = suffix.replace(/\./g, '\\.')
	const match = new RegExp(`^(.*?)(?:^|/)?src/(.+)${ending}$`).exec(file)

	if (!match) {
		return undefined
	}

	const root = match[1] ?? ''
	const relative = (match[2] ?? '').replace(new RegExp(`^${tree}/`), '')
	const mirror = mirrorOfController(relative)

	return `${root}${root === '' || root.endsWith('/') ? '' : '/'}e2e/${mirror}.e2e.test.ts`
}

/**
 * `TST-7` — a controller has its E2E, at the app's `e2e/`:
 * `apps/api/src/controllers/console/iam/member/member.controller.ts` →
 * `apps/api/e2e/console/iam/member.e2e.test.ts`. A controller outside a
 * `controllers/` tree mirrors its path under `src/` the same way.
 */
export function controllerEndToEndOf(file: string): string | undefined {
	return mirroredEndToEndOf(file, '.controller.ts', 'controllers')
}

/**
 * `TST-8` — a handler has its E2E, at the app's `e2e/`, its path under
 * `src/` mirrored as it is — a handler is one file, never a folder
 * (`PRJ-16`): `apps/workers/src/domains/iam/delete-expired-sessions.handler.ts`
 * → `apps/workers/e2e/domains/iam/delete-expired-sessions.e2e.test.ts`.
 */
export function handlerEndToEndOf(file: string): string | undefined {
	const match = /^(.*?)(?:^|\/)?src\/(.+)\.handler\.ts$/.exec(file)

	if (!match) {
		return undefined
	}

	const root = match[1] ?? ''

	return `${root}${root === '' || root.endsWith('/') ? '' : '/'}e2e/${match[2]}.e2e.test.ts`
}

function mirroredCoverage(spec: {
	id: string
	rule: string
	suffix: '.controller.ts' | '.handler.ts'
	expectedOf: (file: string) => string | undefined
	shape: string
	what: string
	why: string
}): Check {
	const { expectedOf, id, rule, shape, suffix, what, why } = spec

	return {
		id,
		rules: [
			rule,
		],
		run(context: CheckContext) {
			const subjects = context.files.filter((file) => {
				const subject = file.endsWith(suffix)
				const blueprint = isBlueprintApp(context, file)

				return subject && !blueprint
			})
			const known = new Set(context.files)
			const violations: Violation[] = []

			for (const file of subjects) {
				const expected = expectedOf(file)
				const covered =
					expected !== undefined &&
					(known.has(expected) || known.has(`${expected}x`))

				if (covered) {
					continue
				}

				violations.push({
					file,
					message: `no E2E for this ${what} — expected ${expected ?? shape}, its path mirrored under the app's e2e/ (one beside it does not count: src/ is what ships); ${why}`,
					rule,
				})
			}

			return conclude(id, violations, subjects.length, `${what}(s)`)
		},
	}
}

export const controllerEndToEnd = mirroredCoverage({
	expectedOf: controllerEndToEndOf,
	id: 'controller-e2e',
	rule: 'TST-7',
	shape: 'e2e/<audience>/<domain>/<resource>.e2e.test.ts',
	suffix: '.controller.ts',
	what: 'controller',
	why: 'the controller is the only place routing, validation, auth and the envelope meet',
})

/** The most cases a controller's E2E holds: its life, another tenant, money or a provider. */
const CONTROLLER_CASES = 6
const CASE =
	/^[ \t]*(?:it|test|smoke|localOnly)(?:\s*\.\s*\w+(?:\s*\([^()]*(?:\([^()]*\)[^()]*)*\))?)*\s*\(/gm
const ACCESS_REFUSAL = /['"`](?:access\.forbidden|auth\.unauthorized)['"`]/

/**
 * `TST-24` — a controller's E2E proves the wiring, and only that.
 *
 * Every case past the first few is a rule, a limit or a filter proved again
 * through HTTP, at seconds each, and a refusal of access is the sweep's
 * (`e2e/<audience>/access.e2e.test.ts`). Which rule a case repeats is review;
 * what is read here is what the repetition always looks like: a long file, and
 * the guard's own codes. Journeys, webhooks and the handlers' E2E are not
 * controllers' and are not read.
 */
export const endToEndWiringOnly: Check = {
	id: 'e2e-wiring-only',
	rules: [
		'TST-24',
	],
	async run(context: CheckContext) {
		const files = [
			...new Set(
				context.files.flatMap((file) => controllerEndToEndOf(file) ?? []),
			),
		].filter((file) => context.files.includes(file))
		const violations: Violation[] = []

		for (const file of files) {
			const source = await context.read(file)
			const cases = [
				...source.matchAll(CASE),
			].length

			if (cases > CONTROLLER_CASES) {
				violations.push({
					file,
					message: `${cases} cases, and a controller's E2E holds at most ${CONTROLLER_CASES}: keep the life of the resource and another tenant's refusal, and prove each rule in the test of its use-case`,
					rule: 'TST-24',
				})
			}

			const refusal = ACCESS_REFUSAL.exec(source)

			if (refusal) {
				violations.push({
					file,
					line: lineOf(source, refusal.index),
					message:
						"asserts a refusal of access: the audience's e2e/<audience>/access.e2e.test.ts proves it for every operation at once",
					rule: 'TST-24',
				})
			}
		}

		return conclude(
			'e2e-wiring-only',
			violations,
			files.length,
			"controller's E2E(s)",
		)
	},
}

export const handlerEndToEnd = mirroredCoverage({
	expectedOf: handlerEndToEndOf,
	id: 'handler-e2e',
	rule: 'TST-8',
	shape: 'e2e/domains/<domain>/<name>.e2e.test.ts',
	suffix: '.handler.ts',
	what: 'handler',
	why: 'a handler is reached only by a real message, so nothing below the E2E proves it is wired to one',
})

/**
 * `TST-3` (backend) / `TST-8` (frontend) — setup is shared, not restated per
 * file.
 *
 * Restated, the files drift, and the difference between two setups is where a
 * test that passes alone and fails in the suite comes from.
 *
 * The law is about setup that exists. A suite of pure assertions has none to
 * share, and requiring a setup module of it asks for an empty file whose only
 * purpose is to satisfy this check — which is the definition of a gate teaching
 * people to work around it rather than with it. So the count is of files that
 * actually set something up.
 *
 * Judged per package (the nearest `package.json`): each package runs its own
 * suite, so one package's shared module does not serve another's tests. The
 * skills' own modules count — the backend's `vitest.setup.ts` (12-testing,
 * TST-3), the app's root `vitest.setup.ts` that configures
 * `@turystack/react-testing` (13-testing, TST-8;
 * `gate:harness-from-react-testing`) and the fixtures under
 * `src/support/test/`. A
 * `*.test-utils.ts` no longer counts: a local copy of a library's helper is
 * `TST-L5`'s finding (`gate:no-local-test-helper`), and `src/test/` is
 * `PRJ-9`/`STR-7`'s (`gate:config-at-root`).
 */
const DOES_SETUP =
	/\b(?:beforeEach|beforeAll|afterEach|afterAll)\s*\(|\b(?:vi|jest)\.mock\s*\(|\brender\s*\(/

const SHARED_SETUP =
	/(?:test|vitest)[\w.-]*setup\.[cm]?tsx?$|(?:^|\/)src\/support\/test\/(?:.+\/)?[^/]+\.[cm]?tsx?$/

/** A module under `src/support/test/` that is itself a test is not the shared one. */
const isSharedSetup = (file: string) => {
	const setupPath = SHARED_SETUP.test(file)

	if (!setupPath) {
		return false
	}

	const isTest = /\.(?:test|spec|e2e|int)(?:\.[\w-]+)*\.[cm]?tsx?$/.test(file)

	return !isTest
}

function sharedSetupCheck(spec: {
	id: string
	rule: string
	pick: (file: string) => boolean
}): Check {
	const { id, rule, pick } = spec

	return {
		id,
		rules: [
			rule,
		],
		async run(context: CheckContext) {
			const candidates = context.files.filter(pick)
			const byPackage = new Map<string, string[]>()

			for (const file of candidates) {
				const source = await context.read(file)
				const doesSetup = DOES_SETUP.test(source)

				if (!doesSetup) {
					continue
				}

				const dir = packageOf(context, file) ?? ''
				byPackage.set(dir, [
					...(byPackage.get(dir) ?? []),
					file,
				])
			}

			const judged = [
				...byPackage,
			]
				.filter(([, tests]) => tests.length >= 2)
				.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))

			if (judged.length === 0) {
				return {
					id,
					state: 'skipped' as const,
					summary:
						candidates.length < 2
							? 'fewer than two test files'
							: `${candidates.length} test file(s), no package with two or more that set something up`,
					violations: [],
				}
			}

			const modules = context.files.filter(isSharedSetup)
			const violations: Violation[] = []

			for (const [dir, tests] of judged) {
				const hasSharedModule = modules.some(
					(file) => (packageOf(context, file) ?? '') === dir,
				)

				if (hasSharedModule) {
					continue
				}

				violations.push({
					file: tests[0],
					message: `${dir === '' ? '.' : dir}: ${tests.length} test file(s) set something up and the package has no shared setup module — restated setup drifts between files, and the difference is where a test that passes alone and fails in the suite comes from`,
					rule,
				})
			}

			const total = judged.reduce((sum, [, tests]) => sum + tests.length, 0)

			return violations.length > 0
				? {
						id,
						state: 'fail' as const,
						summary: `${violations.length} of ${judged.length} package(s) with no shared setup`,
						violations,
					}
				: {
						id,
						state: 'pass' as const,
						summary: `${total} test file(s) over a shared setup in ${judged.length} package(s)`,
						violations: [],
					}
		},
	}
}

export const sharedSetup = sharedSetupCheck({
	id: 'shared-setup',
	pick: isAnyTest,
	rule: 'TST-3',
})

export const sharedHarness = sharedSetupCheck({
	id: 'shared-harness',
	pick: (file) => /\.test\.tsx$/.test(file),
	rule: 'TST-8',
})

/**
 * `TST-7` — mocks stop at the SDK boundary.
 *
 * Mocking below it — the fetch, the transport — means the test asserts on the
 * shape of the network call rather than on behaviour, and it breaks on every
 * regeneration for no reason a reader can act on.
 */
export const mockBoundary: Check = {
	id: 'mock-boundary',
	rules: [
		'TST-7',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const { excluded, files: tests } = await scannable(context, (file) =>
			/\.test\.tsx?$/.test(file),
		)

		for (const file of tests) {
			const source = await context.read(file)
			const match =
				/(?:vi|jest)\.(?:mock|spyOn)\(\s*(?:global\s*,\s*)?['"]?(?:global\.)?fetch/.exec(
					source,
				)

			if (!match) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, match.index),
				message:
					'mocks fetch rather than the SDK — the test then asserts on the shape of the network call and breaks on every regeneration',
				rule: 'TST-7',
			})
		}

		return conclude(
			'mock-boundary',
			violations,
			tests.length,
			'test file(s)',
			aside(excluded),
		)
	},
}

/**
 * `TST-2` — every component has at least a render test.
 *
 * It is the cheapest test there is and it catches the most common frontend
 * break: a component that throws on mount because a provider is missing. The
 * components are the `.tsx` of an app's `features/`, `ui/` and `layouts/` and
 * of `packages/web-ui/src`, each with its `.test.tsx` beside it. A page is
 * not one: its route composes it and is proved by the page's E2E (frontend
 * `TST-9`), so nothing under `src/routes/` asks for a render test. Which
 * component bears data is not readable from a path, so every one is asked.
 */
const RENDERED_COMPONENT =
	/^(?:apps\/[^/]+\/src\/(?:features|ui|layouts)\/|packages\/web-ui\/src\/).+\.tsx$/

export const renderSmoke: Check = {
	id: 'render-smoke',
	rules: [
		'TST-2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const known = new Set(context.files)
		const components = context.files.filter((file) => {
			const component = RENDERED_COMPONENT.test(file)
			const companion =
				/\.(?:test|spec|stories|types|styles|context)\.tsx$/.test(file) ||
				/(?:^|\/)index\.tsx$/.test(file)

			return component && !companion
		})

		for (const file of components) {
			const test = file.replace(/\.tsx$/, '.test.tsx')

			if (known.has(test)) {
				continue
			}

			violations.push({
				file,
				message:
					'no render test — the cheapest test there is, and the one that catches a component throwing on mount because a provider is missing',
				rule: 'TST-2',
			})
		}

		return conclude(
			'render-smoke',
			violations,
			components.length,
			'component(s)',
		)
	},
}

export const TESTING_CHECKS: Check[] = [
	controllerEndToEnd,
	endToEndWiringOnly,
	databaseCaseNoIo,
	domainDatabaseTests,
	e2eNoMocks,
	e2eRealInfra,
	failLoud,
	handlerEndToEnd,
	mockBoundary,
	noIntegrationTestFile,
	renderSmoke,
	sharedHarness,
	sharedSetup,
	testConfigSplit,
	testFilePlacement,
	testLevels,
	unitNoInfra,
]
