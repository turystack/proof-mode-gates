import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import { noMemoryPage, noRowsToCount } from '@/checks/memory-lists.js'

// turystack-proof:pattern-data — every source below is a deliberate violation or its lawful twin, held as data.

const FILE =
	'domains/sales/src/use-cases/order/list-orders/list-orders.use-case.ts'

async function messagesOf(
	check: Check,
	source: string,
	file = FILE,
): Promise<string[]> {
	const context: CheckContext = {
		changed: [
			file,
		],
		files: [
			file,
			'apps/api/package.json',
			'apps/console/package.json',
			'apps/console/src/main.tsx',
			'domains/sales/package.json',
			'domains/sales/src/notifications/emails/order-paid.email.tsx',
		],
		read: async (read: string) => (read === file ? source : ''),
		workingDirectory: '/virtual',
	}

	return (await check.run(context)).violations.map(
		({ line, message }) => `${line}: ${message.split(' — ')[0]}`,
	)
}

const META =
	"limit, mode: 'page' as const, page, total_items: rows.length, total_pages: Math.ceil(rows.length / limit)"

describe('no-memory-page (REP-L1)', () => {
	it('a page sliced and counted in memory is one finding', async () => {
		expect(
			await messagesOf(
				noMemoryPage,
				`return {\n  data: rows.slice((page - 1) * limit, page * limit),\n  meta: { ${META} },\n}`,
			),
		).toEqual([
			'2: `data` is a slice of `rows`',
		])
	})

	it.each([
		[
			'only the total is counted',
			`return { data, meta: { ${META} } }`,
			'`total_items` is the length of `rows`',
		],
		[
			'the total is behind a variable',
			'const everyone = [...a, ...b]\nconst total = everyone.length\nreturn { data, meta: { total_items: total } }',
			'`total_items` is the length of `everyone`',
		],
		[
			'the total is what a filter kept',
			'return { data, meta: { total_items: rows.filter((row) => row.isOpen).length } }',
			'`total_items` is the length of `rows`',
		],
		[
			'the slice is behind a variable',
			'const data = rows.slice(start, start + limit)\nreturn { data, meta }',
			'`data` is a slice of `rows`',
		],
		[
			'a cursor made of a position',
			'return { data: rows.slice(start, end), meta: { has_more: end < rows.length } }',
			'`data` is a slice of `rows`',
		],
	])('%s', async (_, source, expected) => {
		const found = await messagesOf(noMemoryPage, source)

		expect(found).toHaveLength(1)
		expect(found[0]).toContain(expected)
	})

	it.each([
		'domains/sales/src/entities/order/order.entity.ts',
		'domains/sales/src/support/sales.pages.ts',
		'apps/api/src/support/pages.ts',
	])('reads %s too', async (file) => {
		expect(
			await messagesOf(
				noMemoryPage,
				`return { data, meta: { ${META} } }`,
				file,
			),
		).toHaveLength(1)
	})

	it.each([
		[
			'the database counted it',
			'const [data, total] = await Promise.all([read(), this.orderRepository.count({ where })])\nreturn { data, meta: { total_items: total, total_pages: Math.ceil(total / limit) } }',
		],
		[
			'the count of a read whose arguments measure something',
			'const total = await this.orderRepository.count({ where: ids.length > 0 ? some : all })\nreturn { data, meta: { total_items: total } }',
		],
		[
			'whether there is any is not the total',
			'return { data, meta: { total_items: rows.length === 0 ? 0 : counted } }',
		],
		[
			'one row over the limit says there is more',
			'return { data: rows.slice(0, limit), meta: { has_more: rows.length > limit } }',
		],
		[
			'the total is a parameter',
			'function metaOf(total: number) {\n  return { total_items: total }\n}\nfunction other() {\n  const total = rows.length\n}',
		],
		[
			'a set the code fixes',
			'const plans = PLANS.filter((plan) => plan.isListed)\nreturn { data: plans.slice(start, end), meta: { total_items: plans.length } }',
		],
		[
			'a slice that is no page',
			'return { data: name.slice(start, end) }',
		],
	])('passes: %s', async (_, source) => {
		expect(await messagesOf(noMemoryPage, source)).toEqual([])
	})

	it('leaves a contract, its mocks and a frontend alone', async () => {
		const source = `return { data, meta: { ${META} } }`

		for (const file of [
			'apps/api/src/controllers/console/order/order.controller.contract.ts',
			'apps/console/src/features/order/order.mock.ts',
			'domains/sales/src/testing/pages.ts',
		]) {
			expect(await messagesOf(noMemoryPage, source, file)).toEqual([])
		}
	})
})

const READ = 'const rows = await this.orderRepository.findMany({ where })\n'

describe('no-rows-to-count (REP-L1)', () => {
	it.each([
		'return rows.length',
		'return ids.map((id) => ({ id, total: rows.filter((row) => row.id === id).length }))',
		'return rows.reduce((sum, row) => sum + row.amount, 0)',
		'return sumBy(rows, (row) => row.amount)',
		'return Math.max(...rows.map((row) => row.amount))',
		'return new Set(rows.map((row) => row.buyer_id)).size',
		'if (rows.length === 0) {\n  return 0\n}\nreturn rows.filter((row) => ids.includes(row.id)).length',
	])('%s', async (use) => {
		expect(await messagesOf(noRowsToCount, `${READ}${use}`)).toEqual([
			'1: every row is read into `rows` and only measured',
		])
	})

	it('its place in a Promise.all', async () => {
		expect(
			await messagesOf(
				noRowsToCount,
				'const [buyer, rows] = await Promise.all([\n  this.buyerRepository.findById(id),\n  this.orderRepository.findMany({ where }),\n])\nreturn { buyer, total: rows.length }',
			),
		).toEqual([
			'3: every row is read into `rows` and only measured',
		])
	})

	it.each([
		[
			'returned too',
			`${READ}return { rows, total: rows.length }`,
		],
		[
			'spread',
			`${READ}total = rows.length\nreturn [...rows]`,
		],
		[
			'passed on',
			`${READ}return Order.totalOf(rows)`,
		],
		[
			'read by position',
			`${READ}return rows.length === 1 ? rows[0] : null`,
		],
		[
			'walked',
			`${READ}for (const row of rows) {\n  total += row.amount\n}`,
		],
		[
			'grouped by a reduce',
			`${READ}return rows.reduce((all, row) => all.set(row.id, row), new Map())`,
		],
		[
			'chosen by a rule of the entity',
			`${READ}return rows.filter((row) => row.isLate(now)).length`,
		],
		[
			'never used',
			READ,
		],
		[
			'with a limit',
			'const rows = await this.orderRepository.findMany({ limit: 2, where })\nreturn rows.length',
		],
		[
			'locked, for a limit two writes cannot pass together',
			"const rows = await this.orderRepository.findMany({ lock: 'update', where })\nreturn rows.length",
		],
		[
			'with options the file does not show',
			'const rows = await this.orderRepository.findMany({ ...options, where })\nreturn rows.length',
		],
		[
			'of an operation',
			'const rows = await this.listOrdersUseCase.execute({ ids })\nreturn rows.length',
		],
	])('passes: %s', async (_, source) => {
		expect(await messagesOf(noRowsToCount, source)).toEqual([])
	})
})
