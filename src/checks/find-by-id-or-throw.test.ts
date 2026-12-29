import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { findByIdOrThrow } from '@/checks/find-by-id-or-throw.js'

const USE_CASE =
	'domains/billing/src/use-cases/order/pay-order/pay-order.use-case.ts'
const FIND_ORDER =
	'domains/billing/src/use-cases/order/find-order/find-order.use-case.ts'
const ORCHESTRATOR =
	'domains/billing/src/orchestrators/order/place-order/place-order.orchestrator.ts'
const FLOW =
	'domains/~orchestration/src/flows/account/open-account/open-account.flow.ts'
const STEP =
	'domains/~orchestration/src/steps/account/open-account/open-account.step.ts'
const SCHEMA = 'packages/database/src/database.schema.ts'
const THROW = 'if (!order) {\n  throw new billingExceptions.orderNotFound()\n}'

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

const run = (files: Record<string, string>) =>
	findByIdOrThrow.run(contextOf(files))

const useCase = (body: string, table = 'billing_order') =>
	`export class PayOrderUseCase {
  constructor(
    @InjectRepository('${table}')
    private readonly orderRepository: Repository<'${table}'>,
  ) {}

  async execute(input: PayOrderInput, options: PayOrderOptions) {
${body}
    return order
  }
}`

async function findingsIn(body: string) {
	const { violations } = await run({
		[USE_CASE]: useCase(body),
	})

	return violations.length
}

it.each([
	SCHEMA,
	'packages/database/src/schema/billing.ts',
])('UC-18 · reads the key of a table in %s', async (schema) => {
	const body = `const order = await this.orderRepository.findFirst({ where: { reference_id: input.order_id } })\n${THROW}`
	const { violations } = await run({
		[schema]:
			"export const tables = defineDatabaseSchema((schema) => ({\n  billing_order: schema.table({\n    reference_id: schema.id('ord'),\n  }),\n}))\n",
		[USE_CASE]: useCase(body),
	})

	expect(violations).toHaveLength(1)
})

describe('UC-18 · a find by id thrown by hand', () => {
	it.each([
		[
			'findById',
			`const order = await this.orderRepository.findById(input.order_id)\n${THROW}`,
		],
		[
			'findById with options over several lines',
			`const order = await this.orderRepository.findById(input.order_id, {\n  reader: options.reader,\n  with: { items: true },\n})\n\n${THROW}`,
		],
		[
			'findFirst by the key alone',
			`const order = await this.orderRepository.findFirst({\n  reader: options.reader,\n  where: (fields, { eq }) =>\n    eq(fields.order_id, input.order_id),\n  with: { items: { where: (fields, { eq }) => eq(fields.status, 'open') } },\n})\n${THROW}`,
		],
		[
			'findFirst with the lock',
			`const order = await this.orderRepository.findFirst({ lock: 'update', where: (fields, { eq }) => eq(fields.order_id, input.order_id) })\n${THROW}`,
		],
		[
			'findFirst with the object form',
			`const order = await this.orderRepository.findFirst({ where: { order_id: input.order_id } })\n${THROW}`,
		],
		[
			'an explicit undefined, and no braces',
			'const order = await this.orderRepository.findById(input.order_id)\nif (order === undefined) throw new billingExceptions.orderNotFound()',
		],
		[
			'an absence named first',
			'const order = await this.orderRepository.findById(input.order_id)\nconst orderMissing = !order\n\nif (orderMissing) {\n  throw new billingExceptions.orderNotFound()\n}',
		],
		[
			'null or undefined',
			'const order = await this.orderRepository.findById(input.order_id)\nif (order === undefined || order === null) { throw new billingExceptions.orderNotFound() }',
		],
		[
			'other lines between the find and the throw',
			`const order = await this.orderRepository.findById(input.order_id)\nconst now = this.clockService.now()\nif (now) { this.log(now) }\n${THROW}`,
		],
		[
			'findFirstOrThrow by the key alone',
			`const order = await this.orderRepository.findFirstOrThrow(\n  {\n    lock: 'update',\n    reader: options.reader,\n    where: (fields, { eq }) => eq(fields.order_id, input.order_id),\n    with: { items: true },\n  },\n  () => new billingExceptions.orderNotFound(),\n)`,
		],
		[
			'findFirstOrThrow with the object form, returned in place',
			'return this.orderRepository.findFirstOrThrow({ where: { order_id: input.order_id } }, notFound)',
		],
		[
			'findFirstOrThrow inside a Promise.all',
			'const [order] = await Promise.all([\n  this.orderRepository.findFirstOrThrow({ where: (fields, { eq }) => eq(fields.order_id, input.order_id) }, notFound),\n])',
		],
	])('refuses %s', async (_, body) => {
		await expect(findingsIn(body)).resolves.toBe(1)
	})

	it.each([
		[
			'findByIdOrThrow',
			'const order = await this.orderRepository.findByIdOrThrow(input.order_id, () => new billingExceptions.orderNotFound())',
		],
		[
			'findFirstOrThrow by the id and another condition',
			'const order = await this.orderRepository.findFirstOrThrow({ where: (fields, { and, eq }) => and(eq(fields.order_id, input.order_id), eq(fields.organization_id, input.organization_id)) }, notFound)',
		],
		[
			'findFirstOrThrow by another column',
			'const order = await this.orderRepository.findFirstOrThrow({ where: (fields, { eq }) => eq(fields.number, input.number) }, notFound)',
		],
		[
			'findFirstOrThrow by the id or by something else',
			"const order = await this.orderRepository.findFirstOrThrow({ where: (fields, { eq }) => 'order_id' in input ? eq(fields.order_id, input.order_id) : eq(fields.number, input.number) }, notFound)",
		],
		[
			'findFirstOrThrow with a key findByIdOrThrow does not take',
			'const order = await this.orderRepository.findFirstOrThrow({ offset: 1, where: (fields, { eq }) => eq(fields.order_id, input.order_id) }, notFound)',
		],
		[
			'an absence that is an answer',
			'const order = await this.orderRepository.findById(input.order_id)\nif (!order) {\n  return undefined\n}',
		],
		[
			'an id and another condition',
			`const order = await this.orderRepository.findFirst({ where: (fields, { and, eq }) => and(eq(fields.order_id, input.order_id), eq(fields.organization_id, input.organization_id)) })\n${THROW}`,
		],
		[
			'an id and another key of the object form',
			`const order = await this.orderRepository.findFirst({ where: { order_id: input.order_id, status: 'open' } })\n${THROW}`,
		],
		[
			'another column',
			`const order = await this.orderRepository.findFirst({ where: (fields, { eq }) => eq(fields.number, input.number) })\n${THROW}`,
		],
		[
			'the id of another record',
			`const order = await this.orderRepository.findFirst({ where: (fields, { eq }) => eq(fields.cart_id, input.cart_id) })\n${THROW}`,
		],
		[
			'a guard that asks something else too',
			'const order = await this.orderRepository.findById(input.order_id)\nif (!order || order.user_id !== input.user_id) {\n  throw new billingExceptions.orderNotFound()\n}',
		],
		[
			'an absence named with something else, or used before the throw',
			'const order = await this.orderRepository.findById(input.order_id)\nconst orderMissing = !order || order.isClosed()\nif (orderMissing) {\n  throw new billingExceptions.orderNotFound()\n}',
		],
		[
			'a name of the absence that answers first',
			'const order = await this.orderRepository.findById(input.order_id)\nconst orderMissing = !order\nconst created = orderMissing ? await this.create(input) : order\nif (created === undefined) {\n  throw new billingExceptions.orderNotFound()\n}',
		],
		[
			'work before the throw',
			'const order = await this.orderRepository.findById(input.order_id)\nif (!order) {\n  await this.release(input)\n  throw new billingExceptions.orderNotFound()\n}',
		],
		[
			'a second chance before the throw',
			`let order = await this.orderRepository.findById(input.order_id)\nif (!order) {\n  order = await this.create(input)\n}\n${THROW}`,
		],
		[
			'a throw only under another condition',
			`const order = await this.orderRepository.findById(input.order_id)\nif (input.strict) {\n  ${THROW}\n}`,
		],
		[
			'a read under a condition',
			`const order = input.order_id ? await this.orderRepository.findById(input.order_id) : undefined\n${THROW}`,
		],
		[
			'a comment',
			`// const order = await this.orderRepository.findById(input.order_id)\nconst order = await this.build(input)\n${THROW}`,
		],
	])('accepts %s', async (_, body) => {
		await expect(findingsIn(body)).resolves.toBe(0)
	})

	it('takes the key from the database schema', async () => {
		const read = (column: string) =>
			useCase(
				`const order = await this.orderRepository.findFirst({ where: (fields, { eq }) => eq(fields.${column}, input.id) })\n${THROW}`,
				'order_item',
			)
		const schema =
			"export const databaseSchema = defineDatabaseSchema((schema) => ({\n  order_item: schema.table({\n    order_item_id: schema.id('itm'),\n    item_id: schema.idRef('itm'),\n  }),\n}))"

		await expect(
			run({
				[SCHEMA]: schema,
				[USE_CASE]: read('order_item_id'),
			}),
		).resolves.toMatchObject({
			violations: [
				{
					line: 8,
					rule: 'UC-18',
				},
			],
		})
		await expect(
			run({
				[SCHEMA]: schema,
				[USE_CASE]: read('item_id'),
			}),
		).resolves.toMatchObject({
			state: 'pass',
		})
	})

	it('names the call that replaces it', async () => {
		const { violations } = await run({
			[USE_CASE]: useCase(
				`const order = await this.orderRepository.findById(input.order_id)\n${THROW}`,
			),
		})

		expect(violations[0]?.message).toContain('orderRepository.findByIdOrThrow')
	})
})

describe('UC-18 · a find use-case thrown by hand', () => {
	const caller = (input: string) =>
		`export class PlaceOrder {\n  async execute(input, options) {\n    const order = await this.findOrderUseCase.execute(${input}, options)\n    ${THROW}\n  }\n}`
	const findOrder = (where: string) =>
		`export class FindOrderUseCase {\n  constructor(@InjectRepository('billing_order') private readonly orderRepository: Repository<'billing_order'>) {}\n  execute(input, options) {\n    return this.orderRepository.findFirst({ reader: options.reader, where: (fields, { and, eq }) => ${where} })\n  }\n}`
	const BY_ID = 'eq(fields.order_id, input.order_id)'

	it.each([
		ORCHESTRATOR,
		FLOW,
		STEP,
	])('refuses it in %s', async (file) => {
		const { violations } = await run({
			[FIND_ORDER]: findOrder(BY_ID),
			[file]: caller('{ order_id: input.order_id }'),
		})

		expect(violations).toHaveLength(1)
		expect(violations[0]?.message).toContain('getOrderUseCase')
	})

	it.each([
		[
			'the use-case filters by more than the id',
			findOrder(`and(${BY_ID}, eq(fields.status, 'open'))`),
			'{ order_id: input.order_id }',
		],
		[
			'the call says more than the id',
			findOrder(BY_ID),
			'{ order_id: input.order_id, status: input.status }',
		],
		[
			'the use-case is not in the project',
			'',
			'{ order_id: input.order_id }',
		],
	])('accepts it when %s', async (_, source, input) => {
		await expect(
			run({
				[ORCHESTRATOR]: caller(input),
				...(source
					? {
							[FIND_ORDER]: source,
						}
					: {}),
			}),
		).resolves.toMatchObject({
			violations: [],
		})
	})
})
