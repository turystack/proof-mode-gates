import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { scan } from '@/checks/source.js'

/** An API: the application that has an `app.module.ts`. */
const APP_MODULE = /^(apps\/[^/]+\/src)\/app\.module\.ts$/

const ROOT_FILES = [
	'app.module.ts',
	'main.ts',
	'serverless.ts',
]
const MODULE_FOLDERS = [
	'audiences',
	'domains',
	'platform',
]
const CONTRACT_FILES = [
	'contract.ts',
	'design.ts',
	'openapi.ts',
]
const CONTRACT_FOLDERS = [
	'document',
	'fields',
	'impact',
	'mocks',
	'routes',
	'tests',
]

const TEST = /\.test\.tsx?$/
const CONTROLLERS_KEY = /(?<![\w.])controllers\s*(?=[:,}])/g
/** A module given options; `ContextModule.register()` takes none and is only imported. */
const CONFIGURED_MODULE =
	/(?<![\w.])([A-Z]\w*Module)\s*\.\s*(\w+)\s*\((?!\s*\))/g

const baseOf = (file: string) => file.slice(file.lastIndexOf('/') + 1)

/** What is off its place in one API's `src/`, by path alone. */
function misplacedIn(source: string, files: readonly string[]): Violation[] {
	const found = new Map<string, string>()
	const report = (path: string, message: string) => {
		if (!found.has(path)) {
			found.set(path, message)
		}
	}
	const inside = files.map((file) => file.slice(source.length + 1))
	const outsideTests = new Set(
		inside.filter((path) => !path.startsWith('contract/tests/')).map(baseOf),
	)

	for (const path of inside) {
		const [folder = '', child = '', ...deeper] = path.split('/')

		if (child === '') {
			if (!ROOT_FILES.includes(folder)) {
				report(
					path,
					'the root of src/ holds main.ts, app.module.ts and serverless.ts alone — the file goes to the folder of its role',
				)
			}

			continue
		}

		if (folder === 'modules') {
			if (deeper.length === 0) {
				report(
					path,
					'a module straight in modules/ — a domain goes to modules/domains/, a configured library to modules/platform/, the controllers of an audience to modules/audiences/',
				)
			} else if (!MODULE_FOLDERS.includes(child)) {
				report(
					`modules/${child}`,
					'modules/ holds domains/, platform/ and audiences/ alone',
				)
			}

			continue
		}

		if (folder === 'i18n') {
			if (child !== 'index.ts') {
				report(
					`i18n/${child}`,
					'an API writes no text to a person — i18n/ holds index.ts alone, the list of locales; the words of an e-mail or a push go to apps/workers/src/i18n/, which translates and sends them',
				)
			}

			continue
		}

		if (folder !== 'contract') {
			continue
		}

		if (deeper.length === 0) {
			if (!CONTRACT_FILES.includes(child)) {
				report(
					path,
					'the root of contract/ holds contract.ts, design.ts and openapi.ts alone — the rest goes by what it is to impact/, fields/, routes/, document/ or mocks/, and a test with no file of its own to tests/<domain>/',
				)
			}

			continue
		}

		if (!CONTRACT_FOLDERS.includes(child)) {
			report(
				`contract/${child}`,
				'contract/ holds impact/, fields/, routes/, document/, mocks/ and tests/ alone',
			)
			continue
		}

		if (child !== 'tests' || !TEST.test(path)) {
			continue
		}

		const subject = baseOf(path).replace(TEST, '.ts')

		if (outsideTests.has(subject)) {
			report(
				path,
				`the test of ${subject} is away from it — a test sits beside its file; contract/tests/ is for a rule that crosses contracts`,
			)
		}
	}

	return [
		...found,
	].map(([path, message]) => ({
		file: `${source}/${path}`,
		message,
		rule: 'PRJ-23',
	}))
}

/** What `app.module.ts` does besides importing modules. */
function assemblyProblems(file: string, source: string): Violation[] {
	const { code } = scan(source)

	return [
		...[
			...code.matchAll(CONTROLLERS_KEY),
		].map((match) => ({
			file,
			line: lineOf(source, match.index),
			message:
				'registers controllers — each audience has its module, modules/audiences/<audience>.module.ts',
			rule: 'PRJ-23',
		})),
		...[
			...code.matchAll(CONFIGURED_MODULE),
		].map((match) => ({
			file,
			line: lineOf(source, match.index),
			message: `configures a module (${match[1]}.${match[2]}) — a library is configured in modules/platform/, a domain in modules/domains/, and app.module.ts only imports them`,
			rule: 'PRJ-23',
		})),
	]
}

/**
 * `PRJ-23` — the shape of an API's `src/`.
 *
 * Every folder of an API started flat, and each file that landed beside the
 * last one was reasonable alone: an `app.module.ts` of seven hundred lines, a
 * `modules/` with only the domains somebody remembered, a `contract/` where
 * the assembly, the shared fields and the tests of three domains sat side by
 * side. The place of a file is a question with one answer, so a machine asks
 * it. A folder the API does not need is absent, never a finding.
 */
export const apiSourceShape: Check = {
	id: 'api-source-shape',
	rules: [
		'PRJ-23',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let inspected = 0

		for (const file of context.files) {
			const source = APP_MODULE.exec(file)?.[1]

			if (source === undefined) {
				continue
			}

			const files = context.files.filter((candidate) =>
				candidate.startsWith(`${source}/`),
			)

			inspected += files.length
			violations.push(
				...misplacedIn(source, files),
				...assemblyProblems(file, await context.read(file)),
			)
		}

		return conclude(
			'api-source-shape',
			violations,
			inspected,
			'API source file(s)',
		)
	},
}
