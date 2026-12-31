import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { noReadInLoop } from '@/checks/loop-reads.js'
import { runChecks } from '@/checks/registry.js'

// turystack-proof:pattern-data — every project below is a deliberate violation or its lawful twin, held as data.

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

const FILE =
	'domains/sales/src/orchestrators/order/ship-orders/ship-orders.orchestrator.ts'

const operation = (execute: string, rest = '') => `
export class ShipOrdersOrchestrator {
	constructor(
		@Inject(ListOrderLinesUseCase)
		private readonly listOrderLinesUseCase: ListOrderLinesUseCase,
		@Inject(GetOrderUseCase)
		private readonly getOrderUseCase: GetOrderUseCase,
		@Inject(FindBuyerUseCase)
		private readonly findBuyerUseCase: FindBuyerUseCase,
		@Inject(ShipOrderUseCase)
		private readonly shipOrderUseCase: ShipOrderUseCase,
		@InjectRepository('sales_order')
		private readonly orderRepository: Repository<'sales_order'>,
	) {}

	async execute(input: Input, options: Options) {
${execute}
	}
${rest}
}
`

async function linesOf(source: string, file = FILE): Promise<string[]> {
	const { violations } = await noReadInLoop.run(
		contextOf({
			[file]: source,
		}),
	)

	return violations.map(
		({ line, message }) =>
			`${source.split('\n')[(line ?? 0) - 1]?.trim()} ← ${message.split(' — ')[0]}`,
	)
}

describe('no-read-in-loop (UC-9): a read per item', () => {
	it.each([
		[
			'a repository in a for…of',
			'for (const id of input.ids) {\n  rows.push(await this.orderRepository.findById(id))\n}',
			'orderRepository.findById() runs once per turn of a `for`',
		],
		[
			'a count in a map under Promise.all',
			'return Promise.all(input.ids.map((id) => this.orderRepository.count({ where: (fields, { eq }) => eq(fields.id, id) })))',
			'orderRepository.count() runs once per turn of a `map`',
		],
		[
			'a query builder in a flatMap',
			'return input.ids.flatMap((id) => this.orderRepository.query().where(eq(id)))',
			'orderRepository.query() runs once per turn of a `flatMap`',
		],
		[
			'an operation that reads in a reduce',
			'return input.ids.reduce(async (all, id) => [...(await all), await this.listOrderLinesUseCase.execute({ id }, options)], [])',
			'listOrderLinesUseCase.execute() runs once per turn of a `reduce`',
		],
		[
			'pages walked by a while',
			'let page = 1\nwhile (more) {\n  const read = await this.orderRepository.findPage({ page })\n  more = read.data.length > 0\n  page += 1\n}',
			'orderRepository.findPage() runs once per turn of a `while`',
		],
		[
			'an index over the ids',
			'for (let index = 0; index < ids.length; index += 1) {\n  const id = ids[index]\n  rows.push(await this.orderRepository.findById(id))\n}',
			'orderRepository.findById() runs once per turn of a `for`',
		],
		[
			'mapWithConcurrency',
			'return mapWithConcurrency(input.ids, 5, (id) => this.orderRepository.findById(id))',
			'orderRepository.findById() runs once per turn of a `mapWithConcurrency`',
		],
		[
			'a helper of the project that runs in batches',
			'return inBatchesOf(input.ids, async (id) => this.orderRepository.findById(id))',
			'orderRepository.findById() runs once per turn of a `inBatchesOf`',
		],
		[
			'a map with its type argument',
			'return Promise.all(input.ids.map<Promise<Order>>((id) => this.orderRepository.findById(id)))',
			'orderRepository.findById() runs once per turn of a `map`',
		],
		[
			'a cursor taken apart on each turn',
			'let cursor = first\nwhile (cursor) {\n  const { data, meta } = await this.orderRepository.findPage({ cursor })\n  rows.push(...data);\n  [cursor] = [meta.next_cursor]\n}',
			'orderRepository.findPage() runs once per turn of a `while`',
		],
		[
			'pages walked by a do',
			'let page = 1\ndo {\n  const [last] = await this.orderRepository.findMany({ page })\n  page += 1\n} while (page < 9)',
			'orderRepository.findMany() runs once per turn of a `do`',
		],
		[
			'a function declared in the operation and called per item',
			'const repository = this.orderRepository\nfunction read(id: string) {\n  return repository.findById(id)\n}\nfor (const id of input.ids) {\n  rows.push(await read(id))\n}',
			'repository.findById() runs once per turn of a `for` through read()',
		],
		[
			'a local function called per item',
			'const read = (id: string) => this.orderRepository.findById(id)\nfor (const id of input.ids) {\n  rows.push(await read(id))\n}',
			'orderRepository.findById() runs once per turn of a `for` through read()',
		],
	])('%s', async (_, body, expected) => {
		const found = await linesOf(operation(body))

		expect(found).toHaveLength(1)
		expect(found[0]).toContain(expected)
	})

	it('every place of every file, in order', async () => {
		const twice =
			'for (const id of input.ids) {\n  await this.orderRepository.findById(id)\n  await this.getOrderUseCase.execute({ id }, options)\n}'
		const second = FILE.replaceAll('ship-orders', 'pack-orders')
		const { violations } = await noReadInLoop.run(
			contextOf({
				[FILE]: operation(twice),
				[second]: operation(twice),
			}),
		)

		expect(violations.map(({ file }) => file)).toEqual([
			second,
			second,
			FILE,
			FILE,
		])
		expect(violations[0]?.line).toBeLessThan(violations[1]?.line ?? 0)
	})

	it('a method of the class that reads, called or handed to map', async () => {
		const method =
			'private viewOf(id: string): Promise<{ id: string }> {\n  return this.listOrderLinesUseCase.execute({ id }, {})\n}'

		for (const body of [
			'for (const id of input.ids) {\n  views.push(await this.viewOf(id))\n}',
			'return Promise.all(input.ids.map(this.viewOf.bind(this)))',
		]) {
			expect(await linesOf(operation(body, method))).toHaveLength(1)
		}
	})

	it('the read a method was given, walked page by page', async () => {
		const found = await linesOf(
			operation(
				'let page = 1\nwhile (!last) {\n  const listed = await read({ page })\n  last = listed.data.length < 100\n  page += 1\n}',
			),
		)

		expect(found[0]).toContain('read() runs once per turn')
	})

	it('a handler of the workers', async () => {
		const found = await linesOf(
			operation(
				'for (const id of input.ids) {\n  await this.orderRepository.findById(id)\n}',
			),
			'apps/workers/src/handlers/sales/ship-orders.handler.ts',
		)

		expect(found).toHaveLength(1)
	})
})

describe('no-read-in-loop (UC-9): what passes', () => {
	it.each([
		[
			'the rows a for…of walks are read once',
			'for (const row of await this.orderRepository.findMany({ where })) {\n  total += row.amount\n}',
		],
		[
			'ids mapped inside the arguments of one read',
			'return this.orderRepository.findMany({ where: (fields, { inArray }) => inArray(fields.id, rows.map((row) => row.id)) })',
		],
		[
			'a loop of writes',
			'for (const order of orders) {\n  await this.orderRepository.update(order)\n}',
		],
		[
			'the locked record each write starts from',
			"for (const id of input.ids) {\n  const order = await this.orderRepository.findByIdOrThrow(id, notFound, { lock: 'update' })\n  order.ship()\n  await this.orderRepository.update(order)\n}",
		],
		[
			'rows locked one by one, in order',
			"for (const id of input.ids) {\n  await this.getOrderUseCase.execute({ id }, { lock: 'update' })\n}",
		],
		[
			'the record an operation refuses to miss, beside its write',
			'for (const id of input.ids) {\n  const order = await this.getOrderUseCase.execute({ id }, options)\n  await this.shipOrderUseCase.execute({ order }, options)\n}',
		],
		[
			'the record the write takes',
			'for (const id of input.ids) {\n  const buyer = await this.findBuyerUseCase.execute({ id }, options)\n  await this.shipOrderUseCase.execute({ buyer, id }, options)\n}',
		],
		[
			'a list read by the turn that writes',
			'for (const id of input.ids) {\n  const lines = await this.listOrderLinesUseCase.execute({ id }, options)\n  await this.shipOrderUseCase.execute({ id, lines }, options)\n}',
		],
		[
			'an exists read by the turn that writes',
			'for (const id of input.ids) {\n  if (!(await this.orderRepository.exists({ where }))) {\n    await this.orderRepository.insert({ id })\n  }\n}',
		],
		[
			'a record kept for later, in a turn that writes',
			'for (const id of input.ids) {\n  buyers.push(await this.findBuyerUseCase.execute({ id }, options))\n  await this.shipOrderUseCase.execute({ id }, options)\n}',
		],
		[
			'the same question asked until its answer changes',
			'while (stale) {\n  await push(seller)\n  seller = await this.orderRepository.findById(input.id)\n  stale = seller.fee !== pushed\n}',
		],
		[
			'a poll with an end',
			'for (let attempt = 1; attempt <= 5; attempt += 1) {\n  const order = await this.orderRepository.findById(input.id)\n  if (order.sent) {\n    return order\n  }\n}',
		],
		[
			'a loop in a comment and in a string',
			"// for (const id of ids) { this.orderRepository.findById(id) }\nreturn 'for (const id of ids) { this.orderRepository.findById(id) }'",
		],
		[
			'a helper over a list given no function to run',
			'const batches = splitInBatches(input.ids, 50)\nreturn this.orderRepository.findMany({ where: anyOf(batches) })',
		],
		[
			'a repository method that is neither a read nor a write',
			'for (const id of input.ids) {\n  names.push(this.orderRepository.describe(id))\n}',
		],
		[
			'a callback that runs once',
			'return this.retry(async () => this.orderRepository.findById(input.id))',
		],
	])('%s', async (_, body) => {
		expect(await linesOf(operation(body))).toEqual([])
	})

	it('is skipped with no operation to read, and leaves other files alone', async () => {
		const source =
			'for (const id of ids) {\n  await this.orderRepository.findById(id)\n}'
		const result = await noReadInLoop.run(
			contextOf({
				'domains/sales/src/database.seed.ts': source,
				[FILE.replace('.ts', '.test.ts')]: source,
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('no-read-in-loop (UC-9): a write outside the turn', () => {
	it.each([
		[
			'a record read in a loop of its own',
			'for (const id of input.ids) {\n  orders.push(await this.getOrderUseCase.execute({ id }, options))\n}\nawait this.shipOrderUseCase.execute({ orders }, options)',
		],
	])('%s', async (_, body) => {
		expect(await linesOf(operation(body))).toHaveLength(1)
	})
})

describe('the declared exception of the four gates', () => {
	const file =
		'domains/sales/src/use-cases/order/list-orders/list-orders.use-case.ts'
	const project = (entry: object) =>
		contextOf({
			[file]:
				'for (const id of ids) {\n  rows.push(await this.orderRepository.findById(id))\n}',
			'package.json': JSON.stringify({
				turystack: {
					exceptions: [
						entry,
					],
				},
			}),
		})

	it('keeps what it names, counted, and asks for its reason', async () => {
		const [kept] = await runChecks(
			project({
				gates: [
					'no-read-in-loop',
				],
				path: file,
				reason: 'each read counts what the write before it changed',
			}),
			[
				'no-read-in-loop',
			],
		)
		const refused = await runChecks(
			project({
				gates: [
					'no-read-in-loop',
				],
				path: file,
			}),
			[
				'no-read-in-loop',
			],
		)

		expect(kept.state).toBe('pass')
		expect(kept.summary).toContain('1 kept by turystack.exceptions')
		expect(refused.map(({ id, state }) => `${id}: ${state}`)).toEqual([
			'declared-exceptions: fail',
			'no-read-in-loop: fail',
		])
	})
})
