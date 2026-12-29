import { describe, expect, it } from 'vitest'

import { endToEndLinks } from '@/e2e-links.js'

const injecting = (name: string, used: string, module: string) =>
	`import { ${used} } from '${module}'\nexport class ${name} {\n\tconstructor(private readonly used: ${used}) {}\n}\n`

const CONTROLLER = 'apps/api/src/controllers/console/sales/order'
const PAY = 'domains/sales/src/use-cases/order/pay-order'
const CLOSE = 'domains/sales/src/orchestrators/order/close-order'

const FILES: Record<string, string> = {
	'apps/api/e2e/console/sales/invoice.e2e.test.ts': '@console.listInvoices',
	'apps/api/e2e/console/sales/order.e2e.test.ts': '',
	'apps/api/e2e/journeys/sale.e2e.test.ts':
		"it('sells @console.payOrder:default')",
	'apps/api/e2e/support/session.ts': '',
	[`${CONTROLLER}/order.controller.contract.ts`]: "operationId: 'payOrder',",
	[`${CONTROLLER}/order.controller.ts`]: injecting(
		'OrderController',
		'CloseOrderOrchestrator',
		'@acme/sales',
	),
	'apps/console/e2e/orders.e2e.test.ts': '',
	'apps/console/e2e/team.e2e.test.ts': '',
	'apps/console/src/~sdk/order.ts': '',
	'apps/console/src/features/order/index.ts': "export * from './order-card.js'",
	'apps/console/src/features/order/order-card.tsx': '',
	'apps/console/src/routes/_app/orders.tsx':
		"import { OrderCard } from '@/features/order/index'",
	'apps/console/src/routes/_app/team.tsx': '',
	'apps/console/src/routeTree.gen.ts': "import './routes/_app/orders'",
	'apps/workers/e2e/domains/sales/pay.e2e.test.ts': '',
	'apps/workers/src/domains/sales/pay.handler.ts': injecting(
		'PayHandler',
		'PayOrderUseCase',
		'@acme/sales',
	),
	'apps/workers/src/main.ts': '',
	[`${CLOSE}/close-order.orchestrator.ts`]: injecting(
		'CloseOrderOrchestrator',
		'PayOrderUseCase',
		'@/use-cases/order/pay-order/index.js',
	),
	[`${PAY}/pay-order.use-case.test.ts`]: '',
	[`${PAY}/pay-order.use-case.ts`]: 'export class PayOrderUseCase {}',
}

const links = (changed: string[], caseTests: string[] = []) =>
	endToEndLinks(
		{
			changed,
			files: Object.keys(FILES),
			read: async (file) => FILES[file] ?? '',
			workingDirectory: '/nowhere',
		},
		changed,
		caseTests,
	)

const ORDER = [
	'apps/api/e2e/console/sales/order.e2e.test.ts',
	'apps/api/e2e/journeys/sale.e2e.test.ts',
]

describe('the E2E a change answers to', () => {
	it.each([
		[
			'a changed suite, itself',
			'apps/console/e2e/team.e2e.test.ts',
			[
				'apps/console/e2e/team.e2e.test.ts',
			],
		],
		[
			'a controller, its mirror and who tags its operations',
			`${CONTROLLER}/order.controller.ts`,
			ORDER,
		],
		[
			'a route contract, the same',
			`${CONTROLLER}/order.controller.contract.ts`,
			ORDER,
		],
		[
			'a handler, its mirror',
			'apps/workers/src/domains/sales/pay.handler.ts',
			[
				'apps/workers/e2e/domains/sales/pay.e2e.test.ts',
			],
		],
		[
			'an operation, every entry that runs it, through another',
			`${PAY}/pay-order.use-case.ts`,
			[
				...ORDER,
				'apps/workers/e2e/domains/sales/pay.e2e.test.ts',
			],
		],
		[
			'a feature, the pages that show it',
			'apps/console/src/features/order/order-card.tsx',
			[
				'apps/console/e2e/orders.e2e.test.ts',
			],
		],
	])('%s', async (_title, changed, expected) => {
		expect(
			await links([
				changed,
			]),
		).toEqual({
			files: expected,
			unlinked: [],
		})
	})

	it('are the ones the cases of the task name too', async () => {
		expect(
			await links(
				[],
				[
					'apps/console/e2e/orders.e2e.test.ts:12',
					'apps/console/e2e/gone.e2e.test.ts',
					`${PAY}/pay-order.use-case.test.ts`,
				],
			),
		).toMatchObject({
			files: [
				'apps/console/e2e/orders.e2e.test.ts',
			],
		})
	})

	it('are none for what nothing ties to a suite, and it is named when a person wrote it', async () => {
		expect(
			await links([
				'apps/workers/src/main.ts',
				'apps/api/e2e/support/session.ts',
				'apps/console/src/~sdk/order.ts',
				'apps/console/vite.config.ts',
				`${PAY}/pay-order.use-case.test.ts`,
				'domains/sales/README.md',
			]),
		).toEqual({
			files: [],
			unlinked: [
				'apps/workers/src/main.ts',
				'apps/api/e2e/support/session.ts',
			],
		})
	})
})
