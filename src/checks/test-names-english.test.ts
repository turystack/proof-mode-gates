import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { foreignWords, testNamesEnglish } from '@/checks/test-names-english.js'

const run = (files: Record<string, string>) =>
	testNamesEnglish.run({
		changed: [],
		files: Object.keys(files),
		read: async (file) => files[file] ?? '',
		workingDirectory: '/virtual',
	} satisfies CheckContext)

const linesOf = async (files: Record<string, string>) =>
	(await run(files)).violations.map(({ file, line }) => `${file}:${line}`)

describe('a name that is not in English', () => {
	it.each([
		'não abre sem plano',
		'Quando o plano vence, o acesso fecha',
		'lista de produtos por nome',
		'leva o retirado à página do substituto',
		'o cartão expira',
		'refuses the plan que venceu',
		'TC-1 @console.product:list sem permissão',
		'cuando el plan vence',
		'productos con descuento de los clientes',
		'¿abre?',
		'отказывает без плана',
		'zeigt nicht den Plan',
		'"Entrar" abre a tela',
		`\${plan} fica ativo`,
	])('is refused: "%s"', (title) => {
		expect(foreignWords(title)).not.toEqual([])
	})
})

describe('a name in English', () => {
	it.each([
		'opens "Esqueceu sua senha?" from the sign-in page',
		"opens 'Esqueceu sua senha?' of the user's account",
		'opens \\"Não tenho conta\\" from the sign-in page',
		'opens “Não tenho conta” and `quando`',
		'the Grátis plan has no limit',
		'Grátis is the first plan',
		'São Paulo and Rio de Janeiro da Silva are places',
		'Los Angeles and Las Vegas de Nevada',
		'sends to person@acme.com and to acme.com',
		'splits the com suffix',
		'as a member, no row is left to do',
		'a naïve façade is still one façade',
		'a DOS attack and a SEM campaign',
		'TC-1 ABC-AC-2 @a.sem:para lists the plans',
		'reads /para/que and por_email.ts',
		`keeps \${plans.map((plan) => { return 'não' + plan })} in order`,
		'shows \\(não) once',
		'the Δ and the µ of a value',
		'',
	])('passes: "%s"', (title) => {
		expect(foreignWords(title)).toEqual([])
	})
})

describe('where a name is read', () => {
	it('reads every group, case and step, with its line', async () => {
		const file = 'apps/console/e2e/plan.spec.ts'

		expect(
			await linesOf({
				[file]: [
					"test.describe('sem plano', () => {",
					"  test('opens the plan', async () => {",
					"    await test.step('não abre', async () => {})",
					"    await step('quando vence', async () => {})",
					'  })',
					"  it.each([['não']])('fica %s', () => {})",
					"  it.each`a\nnão`('fica $a', () => {})",
					"  smoke.runIf(on())('uma compra', () => {})",
					'})',
				].join('\n'),
			}),
		).toEqual([
			`${file}:1`,
			`${file}:3`,
			`${file}:4`,
			`${file}:6`,
			`${file}:7`,
			`${file}:9`,
		])
	})

	it('leaves data, comments and a name built at run time alone', async () => {
		const result = await run({
			'src/plan.test.ts': [
				"// it('não abre', () => {})",
				'it(titleOf("não abre"), () => {})',
				"it('opens the plan', () => { expect(name).toBe('não abre') })",
				"/não/.test('não abre')",
			].join('\n'),
		})

		expect(result.state).toBe('pass')
	})

	it('reads the suites, cases, steps and functions of Swift', async () => {
		const file = 'apps/member/ios/Tests/PlanTests.swift'

		expect(
			await linesOf({
				[file]: [
					'@Suite("Quando o plano vence")',
					'struct PlanTests {',
					'  @Test("não abre") func opens() {}',
					'  @Test("opens \\"Não tenho conta\\"") func opensAccount() {}',
					'  @Test func semPlano() {}',
					'  @Test func testSemPlano() {}',
					'  func testUmaCompra() {}',
					'  @Test func `fica ativo`() {}',
					'  func helperSemPlano() {}',
					'  // @Test("não abre")',
					'  XCTContext.runActivity(named: "abre a tela") { _ in }',
					'}',
				].join('\n'),
			}),
		).toEqual([
			`${file}:1`,
			`${file}:3`,
			`${file}:5`,
			`${file}:6`,
			`${file}:7`,
			`${file}:8`,
			`${file}:11`,
		])
	})

	it('reads the names of Kotlin', async () => {
		const file = 'apps/member/android/src/test/PlanTest.kt'

		expect(
			await linesOf({
				[file]: [
					'@DisplayName("Quando o plano vence")',
					'class PlanTest {',
					'  @Test fun `não abre`() {}',
					'  @Test fun `opens "Não tenho conta"`() {}',
					'  @Test fun sem_plano() {}',
					'  @Test fun opensThePlan() {}',
					'}',
				].join('\n'),
			}),
		).toEqual([
			`${file}:1`,
			`${file}:3`,
			`${file}:5`,
		])
	})

	it('has nothing to read in generated code or in production code', async () => {
		const result = await run({
			'apps/api/e2e/~sdk/plan.ts': "it('não abre', () => {})",
			'src/plan.ts': "it('não abre', () => {})",
		})

		expect(result.state).toBe('skipped')
	})

	it('names the file, the title and the words that gave it away', async () => {
		const { violations } = await run({
			'src/plan.test.ts': "it('lista de planos por nome', () => {})",
		})

		expect(violations).toEqual([
			{
				file: 'src/plan.test.ts',
				line: 1,
				message:
					'"lista de planos por nome" is not in English (de, por) — write the name in English, and keep a text of the interface or of data between quotes',
				rule: 'ARC-TST-10',
			},
		])
	})
})
