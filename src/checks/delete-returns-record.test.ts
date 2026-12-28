import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { deleteReturnsRecord } from '@/checks/delete-returns-record.js'

const DELETE_ORDER =
	'domains/billing/src/use-cases/order/delete-order/delete-order.use-case.ts'
const CANCEL_ORDER =
	'domains/billing/src/use-cases/order/cancel-order/cancel-order.use-case.ts'
const ORCHESTRATOR =
	'domains/billing/src/orchestrators/order/delete-order/delete-order.orchestrator.ts'
const FLOW =
	'domains/~orchestration/src/flows/order/delete-order/delete-order.flow.ts'
const STEP =
	'domains/~orchestration/src/steps/order/delete-order/delete-order.step.ts'

const READ =
	'const order = await this.orderRepository.findByIdOrThrow(input.order_id, notFound)'
const DELETE =
	'const orderDeleted = await this.orderRepository.softDeleteById(order.order_id)'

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

const useCase = (body: string, answers = '', name = 'DeleteOrder') =>
	`export class ${name}UseCase {
  constructor(
    @InjectRepository('billing_order')
    private readonly orderRepository: Repository<'billing_order'>,
    @InjectRepository('billing_order_item')
    private readonly orderItemRepository: Repository<'billing_order_item'>,
    private readonly storageService: StorageService,
  ) {}

  async execute(input: Input, options: Options)${answers} {
    ${body}
  }
}`

async function findingsIn(files: Record<string, string>) {
	const { violations } = await deleteReturnsRecord.run(contextOf(files))

	return violations
}

describe('UC-19 · a use-case that deletes', () => {
	it.each([
		[
			'void',
			`${READ}\n${DELETE}\nthis.publisherService.publish(OrderDeleted, orderDeleted)`,
			': Promise<void>',
			'answers `void`',
		],
		[
			'boolean',
			'const [orderDeleted] = await this.orderRepository.deleteMany({ where })\nif (orderDeleted === undefined) {\n  return false\n}\nreturn true',
			': Promise<boolean>',
			'answers `boolean`',
		],
		[
			'nothing, with no type written',
			'await this.orderRepository.deleteById(input.order_id)',
			'',
			'answers nothing',
		],
		[
			'true, with no type written',
			'await this.orderRepository.deleteById(input.order_id)\nreturn true',
			'',
			'answers `true`',
		],
		[
			'the row read before',
			`${READ}\n${DELETE}\nreturn order`,
			': Promise<Order>',
			'`order`, the row read before',
		],
		[
			'void, its children deleted after it',
			`${READ}\n${DELETE}\nawait this.orderItemRepository.deleteMany({ where })`,
			': Promise<void>',
			'orderRepository.softDeleteById',
		],
	])('refuses %s', async (_, body, answers, said) => {
		const violations = await findingsIn({
			[DELETE_ORDER]: useCase(body, answers),
		})

		expect(violations).toHaveLength(1)
		expect(violations[0]).toMatchObject({
			file: DELETE_ORDER,
			rule: 'UC-19',
		})
		expect(violations[0]?.message).toContain(said)
	})

	it('refuses another verb whose only write deletes one row', async () => {
		const body =
			'await this.orderRepository.updateById(input.order_id, { deleted_by })\nawait this.orderRepository.softDeleteById(input.order_id)'

		await expect(
			findingsIn({
				[CANCEL_ORDER]: useCase(body, ': Promise<void>', 'CancelOrder'),
			}),
		).resolves.toHaveLength(1)
	})

	it.each([
		[
			'what the repository answered',
			`${READ}\n${DELETE}\nreturn orderDeleted`,
			': Promise<Order>',
		],
		[
			'the repository call itself',
			'return this.orderRepository.deleteById(input.order_id)',
			'',
		],
		[
			'the row, or nothing when there was none',
			'const [orderDeleted] = await this.orderRepository.deleteMany({ where })\nreturn orderDeleted',
			': Promise<Order | undefined>',
		],
		[
			'the row left as it was, before any delete',
			`${READ}\nif (order.isDeleted()) {\n  return order\n}\n${DELETE}\nreturn orderDeleted`,
			'',
		],
		[
			'the row of a branch that deletes nothing',
			`${READ}\nif (order.isDraft()) {\n  ${DELETE}\n  return orderDeleted\n}\nreturn order`,
			'',
		],
		[
			'a true that is a callback’s',
			`${READ}\n${DELETE}\nconst kept = rows.filter((row) => {\n  return true\n})\nreturn orderDeleted`,
			'',
		],
		[
			'void, deleting no row of a repository',
			'await this.storageService.deleteByKey(input.key)\nawait this.paymentGatewayPort.deleteOrder(input)',
			': Promise<void>',
		],
		[
			'void, where the repository answers a count',
			'await this.orderRepository.purgeById(input.order_id)',
			': Promise<void>',
		],
		[
			'void, inside a loop',
			'for (const id of input.order_ids) {\n  await this.orderRepository.deleteById(id)\n}',
			': Promise<void>',
		],
		[
			'void, once per item of a list',
			'await Promise.all(input.order_ids.map((id) => this.orderRepository.deleteById(id)))',
			': Promise<void>',
		],
	])('accepts %s', async (_, body, answers) => {
		await expect(
			findingsIn({
				[DELETE_ORDER]: useCase(body, answers),
			}),
		).resolves.toEqual([])
	})

	it.each([
		[
			'children deleted as a step of another write',
			'const orderCanceled = await this.orderRepository.update(order)\nawait this.orderItemRepository.deleteById(input.order_item_id)',
			'CancelOrder',
		],
		[
			'old rows deleted after new ones are stored',
			'await this.orderRepository.upsertMany({ data })\nawait this.orderRepository.deleteMany({ where })',
			'StoreOrders',
		],
		[
			'children replaced',
			'await this.orderItemRepository.deleteById(input.order_item_id)\nawait this.orderItemRepository.insert(data)',
			'ChangeOrderItem',
		],
		[
			'a delete under a condition of another operation',
			'if (input.gone) {\n  await this.orderRepository.deleteById(input.order_id)\n}',
			'SettleOrder',
		],
		[
			'a delete of many rows',
			'const ordersDeleted = await this.orderRepository.deleteMany({ where })',
			'DeleteOrders',
		],
	])('accepts %s', async (_, body, name) => {
		await expect(
			findingsIn({
				[CANCEL_ORDER]: useCase(body, ': Promise<void>', name),
			}),
		).resolves.toEqual([])
	})
})

describe('UC-19 · what composes a delete', () => {
	const deleted = useCase(`${READ}\n${DELETE}\nreturn orderDeleted`)
	const caller = (name: string, body: string, answers = '') =>
		`export class ${name} {\n  async execute(input: Input, options: Options)${answers} {\n    ${body}\n  }\n}`
	const CALL =
		'const orderDeleted = await this.deleteOrderUseCase.execute(input, options)'

	it('refuses the orchestrator and the flow over it that answer void', async () => {
		const violations = await findingsIn({
			[DELETE_ORDER]: deleted,
			[FLOW]: caller(
				'DeleteOrderFlow',
				'await this.deleteOrderOrchestrator.execute(input, options)',
				': Promise<void>',
			),
			[ORCHESTRATOR]: caller(
				'DeleteOrderOrchestrator',
				`${CALL}\nawait this.revokeSessionsUseCase.execute(input, options)`,
				': Promise<void>',
			),
		})

		expect(violations.map(({ file }) => file).sort()).toEqual([
			ORCHESTRATOR,
			FLOW,
		])
	})

	it('refuses the record read by the use-case before the delete', async () => {
		await expect(
			findingsIn({
				[DELETE_ORDER]: deleted,
				[ORCHESTRATOR]: caller(
					'DeleteOrderOrchestrator',
					`const order = await this.getOrderUseCase.execute(input, options)\n${CALL}\nreturn order`,
				),
			}),
		).resolves.toHaveLength(1)
	})

	it.each([
		[
			'the deleted record',
			ORCHESTRATOR,
			caller('DeleteOrderOrchestrator', `${CALL}\nreturn orderDeleted`),
			deleted,
		],
		[
			'a composition of another resource',
			FLOW,
			caller('DeleteCustomerFlow', CALL, ': Promise<void>'),
			deleted,
		],
		[
			'a use-case that deletes at the provider',
			ORCHESTRATOR,
			caller('DeleteOrderOrchestrator', CALL, ': Promise<void>'),
			useCase(
				'await this.paymentGatewayPort.deleteOrder(input)',
				': Promise<void>',
			),
		],
		[
			'a step',
			STEP,
			caller('DeleteOrderStep', CALL, ': Promise<void>'),
			deleted,
		],
	])('accepts %s', async (_, file, source, target) => {
		await expect(
			findingsIn({
				[DELETE_ORDER]: target,
				[file]: source,
			}),
		).resolves.toEqual([])
	})
})
