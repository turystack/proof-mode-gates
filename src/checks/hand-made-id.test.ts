import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { handMadeIds, mayMakeIds, noHandMadeId } from '@/checks/hand-made-id.js'

function contextOf(files: Record<string, string>): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

const USE_CASE =
	'domains/billing/src/use-cases/create-invoice/create-invoice.use-case.ts'

describe('no-hand-made-id · TAB-20, the repository generates the key', () => {
	it.each([
		[
			"insert({ invoice_id: generateId('inv') })",
			'generateId(',
			undefined,
		],
		[
			"const id = generateId('inv')",
			'generateId(',
			undefined,
		],
		[
			'insert({ order_id: randomUUID() })',
			'randomUUID(',
			'order_id',
		],
		[
			'insert({ order_id: crypto.randomUUID() })',
			'randomUUID(',
			'order_id',
		],
		[
			'const order_item_id = uuidv7()',
			'uuidv7(',
			'order_item_id',
		],
		[
			'let order_id: string = nanoid()',
			'nanoid(',
			'order_id',
		],
		[
			'insert({ id: v7(), order_id })',
			'v7(',
			'id',
		],
	])('finds %s', (code, call, name) => {
		expect(handMadeIds(code)).toEqual([
			{
				call,
				line: 1,
				...(name === undefined
					? {}
					: {
							name,
						}),
			},
		])
	})

	it.each([
		'const requestId = randomUUID()',
		'const correlation = randomUUID()',
		'order_id: schema.uuid().notNull()',
		'order_id: z.uuid()',
		'if (order_id === uuid()) {}',
		"// insert({ invoice_id: generateId('inv') })",
		"const note = 'generateId(inv)'",
		'insert({ organization_id: input.organization_id })',
	])('leaves %s alone', (code) => {
		expect(handMadeIds(code)).toEqual([])
	})

	it.each([
		[
			'domains/billing/src/entities/invoice/invoice.mock.ts',
			true,
		],
		[
			'domains/billing/src/use-cases/create-invoice/create-invoice.use-case.test.ts',
			true,
		],
		[
			'domains/billing/src/testing/invoices.ts',
			true,
		],
		[
			'apps/api/src/e2e/billing.e2e.ts',
			true,
		],
		[
			'packages/database/src/fixtures/invoices.ts',
			true,
		],
		[
			'domains/billing/src/invoice.fixture.ts',
			true,
		],
		[
			'apps/api/src/controllers/console/billing/invoice/invoice.controller.contract.ts',
			true,
		],
		[
			USE_CASE,
			false,
		],
		[
			'packages/database/src/seed.ts',
			false,
		],
	])('%s may make ids by hand: %s', (file, expected) => {
		expect(mayMakeIds(file)).toBe(expected)
	})

	it('files each hand-made key of the backend under TAB-20, naming the call', async () => {
		const result = await noHandMadeId.run(
			contextOf({
				[USE_CASE]:
					"export class CreateInvoiceUseCase {\n  async execute() {\n    const order_id = randomUUID()\n    return this.invoiceRepository.insert({ invoice_id: generateId('inv'), order_id })\n  }\n}",
				'domains/billing/src/entities/invoice/invoice.mock.ts':
					"export const mockInvoice = () => ({ invoice_id: generateId('inv') })",
			}),
		)

		expect(result.state).toBe('fail')
		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.line,
				violation.rule,
				violation.message.split(' — ')[0],
			]),
		).toEqual([
			[
				USE_CASE,
				3,
				'TAB-20',
				'`order_id` is made by hand with `randomUUID()`',
			],
			[
				USE_CASE,
				4,
				'TAB-20',
				'`generateId()` makes an id by hand',
			],
		])
	})

	it('does not read a frontend app', async () => {
		const result = await noHandMadeId.run(
			contextOf({
				'apps/web/src/features/cart/cart.tsx':
					'export function Cart() { return null }',
				'apps/web/src/features/cart/use-cart.ts':
					'const line = { id: randomUUID() }',
			}),
		)

		expect(result.violations).toEqual([])
	})
})
