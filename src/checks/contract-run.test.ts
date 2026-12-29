import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	contractMocks,
	emptyMessageKeys,
	isLibraryCode,
	messagesMatchBase,
	namesCode,
	scenarioCoverage,
	scenariosLeft,
} from '@/checks/contract-run.js'

/**
 * A project whose API's `tsx` answers the web catalogues' check with what
 * `checkMessages` found, and writes the pairs it was handed beside it — so a
 * test reads both what the gate reports and what it asked.
 */
function projectAnswering(webAnswer: string): string {
	const root = mkdtempSync(join(tmpdir(), 'messages-match-base-'))
	const bin = join(root, 'apps', 'api', 'node_modules', '.bin')

	mkdirSync(bin, {
		recursive: true,
	})
	writeFileSync(
		join(bin, 'tsx'),
		`#!/bin/sh\ncase "$2" in\n  *pairs*) cat > "${root}/pairs.json"; echo '${webAnswer}' ;;\n  *) cat > /dev/null; echo '{"problems":{}}' ;;\nesac\n`,
		{
			mode: 0o755,
		},
	)

	return root
}

const roots: string[] = []

afterAll(() => {
	for (const root of roots) {
		rmSync(root, {
			force: true,
			recursive: true,
		})
	}
})

function contextOf(root: string, files: Record<string, string>): CheckContext {
	return {
		changed: [],
		files: Object.keys(files),
		read: async (file) => files[file] ?? '',
		workingDirectory: root,
	}
}

const PROJECT = {
	'apps/api/src/app.module.ts': 'export class AppModule {}',
	'apps/api/src/i18n/index.ts': "export const baseLocale = 'en'",
	'apps/console/src/i18n/en/iam/index.ts': 'export default {} as const',
	'apps/console/src/i18n/index.ts': "export const baseLocale = 'en'",
	'apps/console/src/i18n/pt-br/iam/index.ts': 'export default {}',
	'packages/oauth-clients/src/i18n/en/sign-in/index.ts':
		'export default {} as const',
	'packages/oauth-clients/src/i18n/index.ts': "export const baseLocale = 'en'",
	'packages/oauth-clients/src/i18n/pt-br/sign-in/index.ts': 'export default {}',
}

describe('messages-match-base · the web catalogues', () => {
	it('hands every other locale of an app and of a package beside its base, and passes when they match', async () => {
		const root = projectAnswering('{"problems":{}}')

		roots.push(root)

		const result = await messagesMatchBase.run(contextOf(root, PROJECT))
		const { pairs } = JSON.parse(readFileSync(join(root, 'pairs.json'), 'utf8'))

		expect(result.state).toBe('pass')
		expect(
			pairs.map(
				(pair: { app: string; localeName: string; namespace: string }) =>
					`${pair.app} ${pair.localeName} ${pair.namespace}`,
			),
		).toEqual([
			'apps/console pt-br iam',
			'packages/oauth-clients pt-br sign-in',
		])
		expect(pairs[0].base).toBe(
			join(root, 'apps/console/src/i18n/en/iam/index.ts'),
		)
		expect(pairs[0].baseLocaleName).toBe('en')
	})

	it('reports an empty message by its key, in the locale that leaves it empty — the base too', async () => {
		const root = projectAnswering(
			'{"problems":{"apps/console pt-br":[{"key":"iam.title","kind":"empty"}],"apps/console en":[{"key":"iam.save","kind":"empty"}]}}',
		)

		roots.push(root)

		const result = await messagesMatchBase.run(contextOf(root, PROJECT))

		expect(result.state).toBe('fail')
		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'apps/console/src/i18n/pt-br',
				message:
					"pt-br leaves iam.title empty — every message says something, in every locale, the base's included",
				rule: 'TST-14',
			}),
			expect.objectContaining({
				file: 'apps/console/src/i18n/en',
				message: expect.stringContaining('en leaves iam.save empty'),
			}),
		])
	})

	it('reports a placeholder the base does not have, in the locale that has it', async () => {
		const root = projectAnswering(
			'{"problems":{"apps/console pt-br":[{"key":"iam.welcome","kind":"arguments","expected":["name:argument"],"actual":["nome:argument"]}]}}',
		)

		roots.push(root)

		const result = await messagesMatchBase.run(contextOf(root, PROJECT))

		expect(result.state).toBe('fail')
		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'apps/console/src/i18n/pt-br',
				message: expect.stringContaining('"key":"iam.welcome"'),
				rule: 'TST-14',
			}),
		])
	})

	it('fails, naming what is missing, when no API can run the catalogues', async () => {
		const root = mkdtempSync(join(tmpdir(), 'messages-match-base-'))

		roots.push(root)

		const result = await messagesMatchBase.run(
			contextOf(root, {
				'apps/console/src/i18n/en/iam/index.ts': 'export default {} as const',
				'apps/console/src/i18n/index.ts': "export const baseLocale = 'en'",
				'apps/console/src/i18n/pt-br/iam/index.ts': 'export default {}',
			}),
		)

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.message).toMatch(
			/no backend app with node_modules\/\.bin\/tsx/u,
		)
	})
})

describe('messages-match-base · an empty message', () => {
	it('names every message that says nothing, at any depth, blanks included', () => {
		expect(
			emptyMessageKeys({
				code: {
					hint: ' ',
					label: 'Código',
				},
				title: '',
				welcome: 'Olá, {name}',
			}),
		).toEqual([
			'code.hint',
			'title',
		])
	})

	it('finds nothing in a catalogue where every message has words', () => {
		expect(
			emptyMessageKeys({
				app: {
					retry: 'Tentar de novo',
				},
			}),
		).toEqual([])
	})

	it('runs on its own source, as the scripts inline it in the project', () => {
		const inlined = new Function(
			`${emptyMessageKeys.toString()}\nreturn emptyMessageKeys`,
		)() as typeof emptyMessageKeys

		expect(
			inlined({
				a: {
					b: '',
				},
			}),
		).toEqual([
			'a.b',
		])
	})
})

describe('isLibraryCode', () => {
	const manifests = [
		'{ "dependencies": { "@turystack/nestjs-postal-address": "1.0.0" } }',
	]

	it('leaves to the library the refusal the library throws', () => {
		expect(
			isLibraryCode('postal_address.country_not_supported', [], manifests),
		).toBe(true)
	})

	it('keeps asking for the refusal of a module no library names', () => {
		expect(isLibraryCode('billing.invoice_not_open', [], manifests)).toBe(false)
	})

	it('keeps asking when a domain of the project has the name', () => {
		expect(
			isLibraryCode(
				'postal_address.country_not_supported',
				[
					'domains/postal-address/src/index.ts',
				],
				manifests,
			),
		).toBe(false)
	})
})

describe('scenariosLeft', () => {
	const left = (
		given: Partial<Parameters<typeof scenariosLeft>[0]>,
	): string[] =>
		scenariosLeft({
			accessSwept: () => true,
			codes: {},
			exempted: [],
			isCodeTested: () => false,
			scenarios: [],
			...given,
		})

	it('asks an E2E of every operation that answers', () => {
		const scenarios = [
			'@console.listInvoices:default',
		]

		expect(
			left({
				scenarios,
			}),
		).toEqual(scenarios)
	})

	it('asks nothing of a state that is no refusal', () => {
		expect(
			left({
				scenarios: [
					'@console.listInvoices:empty',
				],
			}),
		).toEqual([])
	})

	it('takes a refusal of the business from the test that asserts its code', () => {
		const given = {
			codes: {
				'@console.removeMember:last_owner': 'iam.last_owner',
				'@management.removeMember:last_owner': 'iam.last_owner',
			},
			scenarios: [
				'@console.removeMember:last_owner',
				'@management.removeMember:last_owner',
			],
		}

		expect(
			left({
				...given,
				isCodeTested: (code) => code === 'iam.last_owner',
			}),
		).toEqual([])

		const untested = left(given)

		expect(untested).toHaveLength(1)
		expect(untested[0]).toContain('iam.last_owner')
		expect(untested[0]).toContain('@management.removeMember:last_owner')
	})

	it('asks one sweep per audience for the refusals of access', () => {
		const given = {
			codes: {
				'@console.listInvoices:denied': 'access.forbidden',
				'@console.voidInvoice:denied': 'access.forbidden',
			},
			isCodeTested: () => true,
			scenarios: [
				'@console.listInvoices:denied',
				'@console.voidInvoice:denied',
			],
		}

		expect(left(given)).toEqual([])

		const unswept = left({
			...given,
			accessSwept: () => false,
		})

		expect(unswept).toHaveLength(1)
		expect(unswept[0]).toContain('e2e/console/access.e2e.test.ts')
	})

	it('refuses an exemption of what asks for no E2E', () => {
		const found = left({
			exempted: [
				'@auth.signInWithProvider:default',
				'@console.removeMember:last_owner',
			],
		})

		expect(found).toHaveLength(1)
		expect(found[0]).toContain('@console.removeMember:last_owner')
	})

	it('keeps what the contract says about an exemption', () => {
		const finding =
			'@console.gone:default is exempted and the contract declares no such scenario'

		expect(
			left({
				scenarios: [
					finding,
				],
			}),
		).toEqual([
			finding,
		])
	})
})

describe('namesCode', () => {
	it('reads the code in quotes and the class of the catalogue', () => {
		const code = 'custody.custody_stay_not_open'

		expect(namesCode(`toBe('${code}')`, code)).toBe(true)
		expect(
			namesCode('toThrow(custodyExceptions.custodyStayNotOpen)', code),
		).toBe(true)
		expect(
			namesCode(
				'toThrow(billingCatalogExceptions.productInUse)',
				'billing-catalog.product_in_use',
			),
		).toBe(true)
	})

	it('takes neither another module nor a longer name', () => {
		const code = 'custody.not_open'

		expect(namesCode('toThrow(rentalExceptions.notOpen)', code)).toBe(false)
		expect(namesCode('toThrow(custodyExceptions.notOpenYet)', code)).toBe(false)
	})
})

/** A project whose API's `tsx` answers the contract run and keeps what it was handed. */
function contractProject(): string {
	const root = mkdtempSync(join(tmpdir(), 'scenario-coverage-'))
	const bin = join(root, 'apps', 'api', 'node_modules', '.bin')

	mkdirSync(bin, {
		recursive: true,
	})
	writeFileSync(
		join(bin, 'tsx'),
		`#!/bin/sh\ncat > "${root}/input.json"\necho '{"codes":{},"exempted":[],"mocks":[],"scenarios":[]}'\n`,
		{
			mode: 0o755,
		},
	)

	return root
}

describe('scenario-coverage · HRN-44 · the suite outside src/, the exemptions its own', () => {
	const API = {
		'apps/api/e2e/console/iam/member.e2e.test.ts':
			"it('@list_members:empty', () => {})",
		'apps/api/e2e/scenarios.exempt.ts':
			"export const unreproducibleScenarios = { '@post_auth_social:default': 'needs the provider' }",
		'apps/api/e2e/support/harness.ts': 'export const harness = {}',
		'apps/api/src/contract/contract.ts':
			'export const contract = defineContract({})',
		'apps/api/src/controllers/console/iam/member/member.controller.e2e.test.ts':
			"it('@list_members:default', () => {})",
	}

	it('runs the contract by role against the titles under e2e/, with the exemptions of e2e/scenarios.exempt.ts', async () => {
		const root = contractProject()

		roots.push(root)

		const result = await scenarioCoverage.run(contextOf(root, API))
		const input = JSON.parse(readFileSync(join(root, 'input.json'), 'utf8'))

		expect(result.state).toBe('pass')
		expect(input).toEqual({
			contract: join(root, 'apps/api/src/contract/contract.ts'),
			exemptions: join(root, 'apps/api/e2e/scenarios.exempt.ts'),
			sources: [
				"it('@list_members:empty', () => {})",
			],
		})
	})

	it('hands no exemptions when the suite declares none, and reads src/contract.ts', async () => {
		const root = contractProject()

		roots.push(root)

		await scenarioCoverage.run(
			contextOf(root, {
				'apps/api/src/contract.ts':
					'export const contract = defineContract({})',
			}),
		)
		const input = JSON.parse(readFileSync(join(root, 'input.json'), 'utf8'))

		expect(input.contract).toBe(join(root, 'apps/api/src/contract.ts'))
		expect(input.exemptions).toBeUndefined()
		expect(input.sources).toEqual([])
	})

	it('refuses exemptions the contract still exports — it ships to production', async () => {
		const root = contractProject()

		roots.push(root)

		const result = await scenarioCoverage.run(
			contextOf(root, {
				'apps/api/src/contract.ts':
					'export const contract = defineContract({})\nexport const unreproducibleScenarios = {}',
			}),
		)

		expect(result.state).toBe('fail')
		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'apps/api/src/contract.ts',
				message: expect.stringContaining('apps/api/e2e/scenarios.exempt.ts'),
				rule: 'HRN-44',
			}),
		])
	})
})

/** A project whose API's `tsx` is the shell script the test writes; none when it writes none. */
function projectRunning(script?: string): string {
	const root = mkdtempSync(join(tmpdir(), 'contract-run-'))
	const bin = join(root, 'apps', 'api', 'node_modules', '.bin')

	roots.push(root)
	mkdirSync(bin, {
		recursive: true,
	})

	if (script !== undefined) {
		writeFileSync(join(bin, 'tsx'), `#!/bin/sh\ncat > /dev/null\n${script}\n`, {
			mode: 0o755,
		})
	}

	return root
}

const CONTRACT = {
	'apps/api/package.json':
		'{ "dependencies": { "@turystack/nestjs-storage": "1.0.0" } }',
	'apps/api/src/contract.ts': 'export const contract = defineContract({})',
}

describe('the contract, run through the API', () => {
	it('names every mock its schema refuses', async () => {
		const root = projectRunning(
			`echo 'loading'\necho '{"codes":{},"exempted":[],"mocks":["@console.getOrder:default status"],"scenarios":[]}'`,
		)
		const result = await contractMocks.run(contextOf(root, CONTRACT))

		expect(result.violations).toEqual([
			{
				file: 'apps/api/src/contract.ts',
				message: 'a mock its schema refuses: @console.getOrder:default status',
				rule: 'ARC-CTR-13',
			},
		])
	})

	it('asks each scenario no test proves, a refusal by its code and an operation by its tag', async () => {
		const root = projectRunning(
			`echo '${JSON.stringify({
				codes: {
					'@console.cancelOrder:closed': 'order.closed',
					'@console.cancelOrder:denied': 'access.forbidden',
					'@console.cancelOrder:gone': 'order.gone',
					'@console.cancelOrder:image': 'storage.invalid_image',
				},
				exempted: [],
				mocks: [],
				scenarios: [
					'@console.cancelOrder:default',
					'@console.cancelOrder:closed',
					'@console.cancelOrder:gone',
					'@console.cancelOrder:image',
					'@console.cancelOrder:denied',
				],
			})}'`,
		)
		const result = await scenarioCoverage.run(
			contextOf(root, {
				...CONTRACT,
				'domains/order/src/entities/order/order.entity.test.ts':
					"expect(error.code).toBe('order.closed')",
			}),
		)

		expect(result.violations.map(({ message }) => message)).toEqual([
			expect.stringMatching(
				/^@console\.cancelOrder:default is reproduced by no E2E test/,
			),
			expect.stringMatching(/^no E2E sweeps the access of console/),
			expect.stringMatching(/^no test asserts order\.gone/),
		])
	})

	it('fails both checks, naming what to install, where the API has no tsx', async () => {
		const context = contextOf(projectRunning(), CONTRACT)

		for (const check of [
			contractMocks,
			scenarioCoverage,
		]) {
			const result = await check.run(context)

			expect(result.state).toBe('fail')
			expect(result.violations.map(({ message }) => message)).toEqual([
				expect.stringContaining('apps/api has no node_modules/.bin/tsx'),
			])
		}
	})

	it.each([
		[
			'the line that names the error',
			"echo '(node) ExperimentalWarning: x' >&2; echo '  TypeError: no routes' >&2; echo 'at x.ts' >&2; exit 3",
			'exited 3: TypeError: no routes',
		],
		[
			'the last line when none does',
			"echo 'first' >&2; echo 'killed by the system' >&2; exit 2",
			'exited 2: killed by the system',
		],
		[
			'the code alone when it said nothing',
			'exit 4',
			'exited 4)',
		],
		[
			'an exit of 1 when a signal ended it',
			'kill -9 $$',
			'exited 1)',
		],
		[
			'an exit of 0 when it printed no answer',
			"echo 'no JSON here'",
			'exited 0)',
		],
	])(
		'says why the contract could not run: %s',
		async (_case, script, reason) => {
			const result = await contractMocks.run(
				contextOf(projectRunning(script), CONTRACT),
			)

			expect(result.violations).toHaveLength(1)
			expect(result.violations[0]?.message).toContain(
				`the contract of apps/api could not run (${reason}`,
			)
		},
	)
})

describe('messages-match-base · what cannot be checked', () => {
	const MESSAGES = {
		'apps/api/src/app.module.ts': 'export class AppModule {}',
		'apps/api/src/i18n/index.ts': "export const baseLocale = 'en'",
	}

	it('reports each problem of the catalogue of the API', async () => {
		const root = projectRunning(
			`echo '{"problems":{"pt-br":[{"key":"iam.title","kind":"empty"}]}}'`,
		)
		const result = await messagesMatchBase.run(contextOf(root, MESSAGES))

		expect(result.violations).toEqual([
			{
				file: 'apps/api/src/i18n/index.ts',
				message: expect.stringContaining('pt-br leaves iam.title empty'),
				rule: 'TST-14',
			},
		])
	})

	it('reads the catalogue of the workers, who send the messages, through the tsx of the API', async () => {
		const root = projectRunning(
			`case "$PWD" in */workers) echo '{"problems":{"fr":[{"key":"iam.title","kind":"empty"}]}}' ;; *) echo '{"problems":{}}' ;; esac`,
		)

		mkdirSync(join(root, 'apps', 'workers'), {
			recursive: true,
		})

		const result = await messagesMatchBase.run(
			contextOf(root, {
				...MESSAGES,
				'apps/workers/src/i18n/index.ts': "export const baseLocale = 'en'",
				'apps/workers/src/workers.module.ts':
					'export const AppWorkersModule = 1',
			}),
		)

		expect(result.violations).toEqual([
			{
				file: 'apps/workers/src/i18n/index.ts',
				message: expect.stringContaining('fr leaves iam.title empty'),
				rule: 'TST-14',
			},
		])
	})

	it('fails where the API has no tsx, and where the script fails', async () => {
		const missing = await messagesMatchBase.run(
			contextOf(projectRunning(), MESSAGES),
		)
		const broken = await messagesMatchBase.run(
			contextOf(projectRunning("echo 'Error: boom' >&2; exit 1"), PROJECT),
		)

		expect(missing.violations.map(({ message }) => message)).toEqual([
			expect.stringContaining('apps/api has no node_modules/.bin/tsx'),
		])
		expect(broken.violations.map(({ message }) => message)).toEqual([
			'the catalogue of apps/api could not be checked (exited 1: Error: boom)',
			'the web catalogues could not be checked through apps/api (exited 1: Error: boom)',
		])
	})

	it('pairs no namespace its base does not have, nor an app that names no base', async () => {
		const root = projectRunning(`echo '{"problems":{}}'`)
		const result = await messagesMatchBase.run(
			contextOf(root, {
				...MESSAGES,
				'apps/console/src/i18n/index.ts': "export const baseLocale = 'en'",
				'apps/console/src/i18n/pt-br/iam/index.ts': 'export default {}',
				'apps/site/src/i18n/index.ts': 'export const locales = []',
				'apps/site/src/i18n/pt-br/home/index.ts': 'export default {}',
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('1 catalogue(s)')
	})
})

describe('emptyMessageKeys', () => {
	it('finds no message in what is no catalogue', () => {
		expect(emptyMessageKeys(null)).toEqual([])
		expect(
			emptyMessageKeys({
				retries: 3,
			}),
		).toEqual([])
	})
})
