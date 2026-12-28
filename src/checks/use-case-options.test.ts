import { describe, expect, it } from 'vitest'

import { importedFile, useCaseOptions } from '@/checks/use-case-options.js'

async function findings(files: Record<string, string>) {
	const result = await useCaseOptions.run({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})

	return result.violations.map((violation) => ({
		file: violation.file,
		line: violation.line,
		message: violation.message,
		rule: violation.rule,
	}))
}

const OPERATION = 'domains/billing/src/use-cases/invoice/get-invoice'
const USE_CASE = `${OPERATION}/get-invoice.use-case.ts`
const TYPES = `${OPERATION}/get-invoice.types.ts`

const useCase = (signature: string, imports = '') =>
	`${imports}export class GetInvoiceUseCase {\n  async execute(${signature}) {\n    return input\n  }\n}\n`

describe('use-case-options (UC-14) — the operation', () => {
	it('accepts execute(input, options) with the lock and the reader in options', async () => {
		expect(
			await findings({
				[TYPES]: 'export type GetInvoiceInput = { invoice_id: string }',
				[USE_CASE]: useCase(
					"input: GetInvoiceInput, options: { lock?: 'update'; reader: Reader }",
					"import type { GetInvoiceInput } from './get-invoice.types.js'\n",
				),
			}),
		).toEqual([])
	})

	it('refuses a reader in an input written in place', async () => {
		expect(
			await findings({
				[USE_CASE]: useCase('input: { invoice_id: string; reader: Reader }'),
			}),
		).toEqual([
			{
				file: USE_CASE,
				line: 2,
				message: expect.stringMatching(
					/^GetInvoiceUseCase\.execute\(input: \{ invoice_id: string; reader: Reader \}\) takes `reader` in its input — .* they go in the second argument, execute\(input: GetInvoiceInput, options: \{ lock\?: 'update'; reader: Reader \}\)/,
				),
				rule: 'UC-14',
			},
		])
	})

	it('refuses the lock and the reader of an input declared in <op>.types.ts', async () => {
		const result = await findings({
			[TYPES]:
				"export type GetInvoiceInput = Pick<Invoice, 'invoice_id'> & {\n  lock?: 'update'\n  reader: InvoiceReader\n}",
			[USE_CASE]: useCase(
				'input: GetInvoiceInput',
				"import type { GetInvoiceInput } from '@/use-cases/invoice/get-invoice/get-invoice.types.js'\n",
			),
		})

		expect(result.map((finding) => finding.message)).toEqual([
			expect.stringContaining('takes `lock` and `reader` in its input'),
		])
	})

	it('reads a destructured input', async () => {
		const result = await findings({
			[TYPES]:
				'export type GetInvoiceInput = { invoice_id: string; reader: InvoiceReader }',
			[USE_CASE]: useCase('{ invoice_id, reader }: GetInvoiceInput'),
		})

		expect(result.map((finding) => finding.message)).toEqual([
			expect.stringContaining(
				'GetInvoiceUseCase.execute({ invoice_id, reader }: GetInvoiceInput) takes `reader`',
			),
		])
	})

	it("follows a Pick of another operation's input through a barrel", async () => {
		const orchestrator =
			'domains/billing/src/orchestrators/invoice/show-invoice/show-invoice.orchestrator.ts'

		const result = await findings({
			'domains/billing/src/orchestrators/invoice/show-invoice/show-invoice.types.ts':
				"import type { GetInvoiceInput } from '@/use-cases/invoice/get-invoice/index.js'\nexport type ShowInvoiceInput = Pick<GetInvoiceInput, 'invoice_id' | 'reader'> & { editor: Editor }",
			[orchestrator]:
				"import type { ShowInvoiceInput } from './show-invoice.types.js'\nexport class ShowInvoiceOrchestrator {\n  async execute(input: ShowInvoiceInput) {}\n}",
			[`${OPERATION}/index.ts`]:
				"export * from './get-invoice.types.js'\nexport { GetInvoiceUseCase } from './get-invoice.use-case.js'",
			[TYPES]:
				'export type GetInvoiceInput = { invoice_id: string; reader: InvoiceReader }',
		})

		expect(result.map((finding) => finding.file)).toEqual([
			orchestrator,
		])
	})

	it('accepts an input that omits the lock of the input it narrows', async () => {
		expect(
			await findings({
				'domains/service/src/orchestrators/request/get-request/get-request.orchestrator.ts':
					"import type { GetRequestInput } from '@/use-cases/request/get-request/get-request.types.js'\nexport class GetRequestOrchestrator {\n  async execute(input: Omit<GetRequestInput, 'lock'>) {}\n}",
				'domains/service/src/use-cases/request/get-request/get-request.types.ts':
					"export type GetRequestInput = { request_id: string; lock?: 'update' }",
			}),
		).toEqual([])
	})
})

describe('use-case-options (UC-14) — the call', () => {
	const CONTROLLER =
		'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts'

	it('refuses `.execute({ … reader … })`, written out or shorthand', async () => {
		const result = await findings({
			[CONTROLLER]: [
				'export class InvoiceConsoleController {',
				'  read() {',
				"    return this.getInvoice.execute({ invoice_id, reader: { kind: 'team', organization_id } })",
				'  }',
				'  lock() {',
				"    return this.getInvoice.execute({\n      invoice_id,\n      lock: 'update',\n      reader,\n    })",
				'  }',
				'}',
			].join('\n'),
		})

		expect(
			result.map((finding) => [
				finding.line,
				finding.message,
			]),
		).toEqual([
			[
				3,
				expect.stringMatching(
					/^\.execute\(\{ … reader … \}\) passes `reader` inside the input — the options are the second argument: execute\(\{ …the data… \}, \{ reader \}\)/,
				),
			],
			[
				6,
				expect.stringContaining('passes `lock` and `reader` inside the input'),
			],
		])
	})

	it('accepts the options as the second argument, and a nested reader', async () => {
		expect(
			await findings({
				[CONTROLLER]: [
					'export class InvoiceConsoleController {',
					'  read() {',
					"    return this.getInvoice.execute({ invoice_id, filter: { reader: 'x' } }, { reader })",
					'  }',
					'  list(input) {',
					'    return this.listInvoices.execute(input, { lock })',
					'  }',
					'}',
				].join('\n'),
			}),
		).toEqual([])
	})

	it('does not read tests, e2e or mocks', async () => {
		const call = 'await useCase.execute({ invoice_id, reader })'

		expect(
			await findings({
				'apps/api/e2e/console/billing/invoice.e2e.test.ts': call,
				[`${OPERATION}/get-invoice.use-case.test.ts`]: call,
				'domains/billing/src/testing/invoice.mock.ts': call,
			}),
		).toEqual([])
	})
})

describe('importedFile', () => {
	const files = new Set([
		'domains/billing/src/use-cases/invoice/get-invoice/get-invoice.types.ts',
		'domains/billing/src/use-cases/invoice/get-invoice/index.ts',
	])

	it('lands a relative, an @/ and a folder specifier on a project file', () => {
		expect(importedFile(USE_CASE, './get-invoice.types.js', files)).toBe(
			'domains/billing/src/use-cases/invoice/get-invoice/get-invoice.types.ts',
		)
		expect(
			importedFile(
				'domains/billing/src/orchestrators/x/x.orchestrator.ts',
				'@/use-cases/invoice/get-invoice/index.js',
				files,
			),
		).toBe('domains/billing/src/use-cases/invoice/get-invoice/index.ts')
		expect(importedFile(USE_CASE, '../get-invoice', files)).toBe(
			'domains/billing/src/use-cases/invoice/get-invoice/index.ts',
		)
		expect(importedFile(USE_CASE, '@acme/billing', files)).toBeUndefined()
	})

	it('lands nowhere from an @/ outside a src folder, or on a file that is not there', () => {
		expect(
			importedFile('scripts/seed.ts', '@/use-cases/index.js', files),
		).toBeUndefined()
		expect(importedFile(USE_CASE, './missing.js', files)).toBeUndefined()
	})
})

describe('use-case-options (UC-14) — how far a type is read', () => {
	const TYPED = "import type { GetInvoiceInput } from './index.js'\n"
	const declared =
		'export type GetInvoiceInput = { invoice_id: string; reader: InvoiceReader }'
	const countOf = async (files: Record<string, string>) =>
		(await findings(files)).length

	it('follows a named re-export, past the barrels that lead elsewhere', async () => {
		expect(
			await countOf({
				[`${OPERATION}/index.ts`]:
					"export { Invoice } from './invoice.js'\nexport * from '@acme/shared'\nexport * from './other.js'\nexport type { GetInvoiceInput } from './input.js'",
				[`${OPERATION}/input.ts`]: declared,
				[`${OPERATION}/other.ts`]: 'export type Other = { reader: Reader }',
				[USE_CASE]: useCase('input: GetInvoiceInput', TYPED),
			}),
		).toBe(1)
	})

	it('gives up on a type no file it can reach declares', async () => {
		const barrel = (index: number) => `${OPERATION}/barrel-${index}.ts`

		expect(
			await countOf({
				...Object.fromEntries(
					[
						1,
						2,
						3,
						4,
						5,
					].map((index) => [
						barrel(index),
						`export * from './barrel-${index + 1}.js'`,
					]),
				),
				[`${OPERATION}/index.ts`]: "export * from './barrel-1.js'",
				[barrel(6)]: declared,
				[USE_CASE]: useCase('input: GetInvoiceInput', TYPED),
			}),
		).toBe(0)
	})

	it('reads an input with a default value, beside a type that holds an arrow', async () => {
		expect(
			await countOf({
				[USE_CASE]: useCase(
					'input: { lock: string; when: (at: Date) => boolean } = EMPTY, options: Options',
				),
			}),
		).toBe(1)
		expect(
			await countOf({
				[USE_CASE]: useCase(
					'input: (value: Map<string, Reader>) => void, options: { reader: Reader }',
				),
			}),
		).toBe(0)
	})

	it.each([
		[
			'an execute with no parameter',
			'',
		],
		[
			'an input with no type',
			'input, options: { reader: Reader }',
		],
		[
			'an input of a type that is not a name',
			"input: ''",
		],
	])('judges nothing in %s', async (_, signature) => {
		expect(
			await countOf({
				[USE_CASE]: useCase(signature),
			}),
		).toBe(0)
	})

	it('judges no operation whose class has no execute', async () => {
		expect(
			await countOf({
				[USE_CASE]:
					'export class GetInvoiceUseCase {\n  run(input: { reader: Reader }) {}\n}',
			}),
		).toBe(0)
	})
})
