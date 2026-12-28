import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { writeResultNames } from '@/checks/write-result-names.js'

const USE_CASE =
	'domains/billing/src/use-cases/order/pay-order/pay-order.use-case.ts'
const ORCHESTRATOR =
	'domains/billing/src/orchestrators/order/place-order/place-order.orchestrator.ts'
const FLOW =
	'domains/~orchestration/src/flows/account/open-account/open-account.flow.ts'
const STEP =
	'domains/~orchestration/src/steps/account/open-account/open-account.step.ts'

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

/** `<line>:<name> → <suggestion>` of each finding. */
async function refused(files: Record<string, string>) {
	const result = await writeResultNames.run(contextOf(files))

	return result.violations.map(({ line, message }) => {
		const [name, , suggestion] = [
			...message.matchAll(/`([^`]+)`/g),
		].map(([, text]) => text)

		return `${line}:${name} → ${suggestion}`
	})
}

const refusedIn = (source: string, file = USE_CASE) =>
	refused({
		[file]: source,
	})

describe('PRJ-21 · the result of a repository write', () => {
	it.each([
		[
			'a bare participle',
			'const saved = await this.orderRepository.update(order)',
			[
				'1:saved → orderUpdated',
			],
		],
		[
			'the plain name of a read',
			'const order = await this.orderRepository.insert(input)',
			[
				'1:order → orderCreated',
			],
		],
		[
			'another resource',
			'const cartUpdated = await this.orderRepository.updateById(id, input)',
			[
				'1:cartUpdated → orderUpdated',
			],
		],
		[
			'a word in -ed that tells nothing',
			'const orderFeed = await this.orderRepository.upsert(input)',
			[
				'1:orderFeed → orderSaved',
			],
		],
		[
			'a call on several lines, typed, with a generic and a handler of its failure',
			'const created: Order =\n\tawait this.orderRepository\n\t\t.insert<{ order_id: true }>(input)\n\t\t.catch(rethrow)',
			[
				'1:created → orderCreated',
			],
		],
		[
			'a variable declared before',
			'let saved: Order | undefined\nrun()\nsaved = await this.orderRepository.softDeleteById(id)',
			[
				'3:saved → orderDeleted',
			],
		],
		[
			'a list in the singular',
			'const categoryUpdated = await this.categoryRepository.updateMany({})',
			[
				'1:categoryUpdated → categoriesUpdated',
			],
		],
		[
			'the elements of a list',
			'const [claimed, next] = await this.orderRepository.updateMany({})',
			[
				'1:claimed → orderUpdated',
				'1:next → orderUpdated',
			],
		],
		[
			'the event it announces is the suggestion',
			'const saved = await this.orderRepository.update(order)\nthis.publisherService.publish(OrderPaid, { ...saved, actor })',
			[
				'1:saved → orderPaid',
			],
		],
		[
			'a result in parentheses, cast or asserted',
			'const saved = (await this.orderRepository.update(order)) as Order\nconst changed = (await this.orderRepository.update(order))!\nconst kept = await (this.orderRepository.update(order))',
			[
				'1:saved → orderUpdated',
				'2:changed → orderUpdated',
				'3:kept → orderUpdated',
			],
		],
		[
			'a list named as the event of one row',
			'const orderCanceled = await this.orderRepository.updateMany({})\n\nfor (const order of orderCanceled) {\n\tthis.publisherService.publish(OrderCanceled, order)\n}\nthis.publisherService.publish(OrderCanceled, orderCanceled)',
			[
				'1:orderCanceled → ordersCanceled',
			],
		],
		[
			'one name for two events takes the verb of the write',
			'const saved = await this.orderRepository.update(order)\nthis.publisherService.publish(OrderPaid, saved)\nthis.publisherService.publish(OrderClosed, saved)',
			[
				'1:saved → orderUpdated',
			],
		],
	])('refuses %s', async (_, source, expected) => {
		expect(await refusedIn(source)).toEqual(expected)
	})

	it.each([
		[
			'a regular participle',
			'const orderCanceled = await this.orderRepository.update(order)',
		],
		[
			'an irregular one',
			'const orderPaid = await this.orderRepository.update(order)',
		],
		[
			'a participle with its particle',
			'const orderHandedOver = await this.orderRepository.update(order)',
		],
		[
			'an irregular one with a prefix, and rarer ones',
			'const orderPrepaid = await this.orderRepository.update(order)\nconst orderUpheld = await this.orderRepository.update(order)\nconst orderOverwritten = await this.orderRepository.update(order)',
		],
		[
			'a participle that says as what',
			'const cardSetAsDefault = await this.cardRepository.update(card)',
		],
		[
			'the plural of a word in `s`, and a word with one form',
			'const orderStatusesChanged = await this.orderStatusRepository.updateMany({})\nconst analysesCreated = await this.analysisRepository.insertMany(rows)\nconst mediaUploaded = await this.mediaRepository.insertMany(rows)',
		],
		[
			'a question about the result',
			'const missing = (await this.orderRepository.update(order)) === undefined\nconst orderId = (await this.orderRepository.insert(input)).order_id\nconst total = (await this.orderRepository.insertMany(rows)).length',
		],
		[
			'the table prefix left out',
			'const productCreated = await this.billingCatalogProductRepository.insert(input)',
		],
		[
			'a qualifier and a part of the resource',
			'const previousOrderCancellationScheduled = await this.orderRepository.update(order)',
		],
		[
			'a plural list',
			'const categoriesCreated = await this.categoryRepository.insertMany(rows)\nconst peopleInvited = await this.personRepository.upsertMany({})\nconst settingsUpdated = await this.orderSettingsRepository.updateMany({})\nconst boxesDeleted = await this.boxRepository.deleteMany({})',
		],
		[
			'one element of a list',
			'const [, orderClaimed] = await this.orderRepository.updateMany({})',
		],
		[
			'the name of the event it announces',
			'const visitMarkedNoShow = await this.orderRepository.update(order)\nthis.publisherService.publish(VisitMarkedNoShow, visitMarkedNoShow)',
		],
		[
			'no variable at all',
			'await this.orderRepository.update(order)\nreturn this.orderRepository.insert(input)',
		],
		[
			'a read, a count of removed rows and another client',
			'const order = await this.orderRepository.findFirst({})\nconst count = await this.orderRepository.purgeMany({})\nconst removed = await this.orderRepository.deleteManyByIds(ids)\nconst response = await this.httpClient.delete(url)',
		],
		[
			'a field of the row and a pattern',
			'const orderId = this.orderRepository.insert(input).order_id\nconst { order_id } = await this.orderRepository.insert(input)\nconst {\n\torder_id: other\n} = await this.orderRepository.insert(input)',
		],
		[
			'code held in a string or a comment',
			"// const saved = await this.orderRepository.update(order)\nconst text = 'const saved = await this.orderRepository.update(order)'",
		],
	])('passes %s', async (_, source) => {
		expect(await refusedIn(source)).toEqual([])
	})

	it('reads every kind of operation, and nothing else', async () => {
		const source = 'const saved = await this.orderRepository.update(order)'

		for (const file of [
			ORCHESTRATOR,
			FLOW,
			STEP,
		]) {
			expect(await refusedIn(source, file), file).toHaveLength(1)
		}

		for (const file of [
			USE_CASE.replace('.ts', '.test.ts'),
			'domains/billing/src/support/billing.seed.ts',
			'apps/api/src/controllers/console/order/order.controller.ts',
			'packages/billing/src/use-cases/order/pay-order/pay-order.use-case.ts',
		]) {
			const result = await writeResultNames.run(
				contextOf({
					[file]: source,
				}),
			)

			expect(result.state, file).toBe('skipped')
		}
	})
})

describe('PRJ-21 · the result of a write use-case', () => {
	const call = (name: string, operation = 'payOrder') =>
		`const ${name} = await this.${operation}UseCase.execute(input)`
	const useCase = (body: string, returns = '', name = 'PayOrderUseCase') =>
		`export class ${name} {\n  async execute(input: Input)${returns} {\n${body}\n  }\n\n  private get other() { return 1 }\n}`
	const WRITE =
		'    const orderPaid = await this.orderRepository.update(order)\n'
	const PAID = useCase(`${WRITE}    return orderPaid`, ': Promise<Order>')
	const refusedCall = (name: string, declared: string) =>
		refused({
			[ORCHESTRATOR]: call(name),
			[USE_CASE]: declared,
		})

	it.each([
		[
			'declares the resource',
			PAID,
		],
		[
			'declares nothing and returns the row',
			useCase(
				`    const order = await this.orderRepository.findFirstOrThrow({})\n    if (order.isPaid()) {\n      return order\n    }\n${WRITE}    return orderPaid`,
			),
		],
	])('refuses a bare name when the use-case %s', async (_, declared) => {
		expect(await refusedCall('paid', declared)).toEqual([
			'1:paid → order<what happened>',
		])
		expect(await refusedCall('orderPaid', declared)).toEqual([])
		expect(await refusedCall('ordersPaid', declared)).toEqual([])
	})

	it.each([
		[
			'answers something else',
			useCase(`${WRITE}    return token`, ': Promise<OrderToken>'),
		],
		[
			'answers parts',
			useCase(`${WRITE}    return { orderPaid }`),
		],
		[
			'answers an inline object',
			useCase(`${WRITE}    return orderPaid`, ': Promise<{ id: string }>'),
		],
		[
			'answers a list, which may hold rows it did not write',
			useCase(`${WRITE}    return [orderPaid]`, ': Promise<Order[]>'),
		],
		[
			'answers nothing',
			useCase(WRITE),
		],
		[
			'writes nothing',
			useCase('    return this.read(input)', ': Promise<Order>'),
		],
		[
			'is of another class',
			useCase(`${WRITE}    return orderPaid`, ': Promise<Order>', 'Other'),
		],
	])('leaves out a use-case that %s', async (_, declared) => {
		expect(await refusedCall('paid', declared)).toEqual([])
	})

	it('leaves out a use-case the project does not hold, and a verb that answers', async () => {
		const file = (name: string) =>
			`domains/billing/src/use-cases/order/${name}/${name}.use-case.ts`

		expect(
			await refused({
				[ORCHESTRATOR]: `${call('paid')}\n${call('order', 'verifyOrder')}`,
				[file('verify-order')]: useCase(
					`${WRITE}    return orderPaid`,
					': Promise<Order>',
					'VerifyOrderUseCase',
				),
			}),
		).toEqual([])
	})

	it('suggests the participle of a verb of the table', async () => {
		expect(
			await refused({
				'domains/billing/src/use-cases/order/create-order/create-order.use-case.ts':
					useCase(
						'    return this.orderRepository.insert(input)',
						': Promise<Order>',
						'CreateOrderUseCase',
					),
				[ORCHESTRATOR]: call('order', 'createOrder'),
			}),
		).toEqual([
			'1:order → orderCreated',
		])
	})

	it('reads a verb of two words the project declares', async () => {
		const verbs = {
			turystack: {
				lifecycleVerbs: [
					'HandOver',
				],
			},
		}

		expect(
			await refused({
				'domains/rental/src/use-cases/rental/hand-over-unit/hand-over-unit.use-case.ts':
					useCase(
						'    return this.rentalUnitRepository.update(unit)',
						': Promise<RentalUnit>',
						'HandOverUnitUseCase',
					),
				[FLOW]: `${call('unit', 'handOverUnit')}\n${call('unitHandedOver', 'handOverUnit')}`,
				'package.json': JSON.stringify(verbs),
			}),
		).toEqual([
			'1:unit → unit<what happened>',
		])
	})
})
