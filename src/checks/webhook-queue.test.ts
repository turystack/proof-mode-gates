import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { webhookThroughQueue } from '@/checks/webhook-queue.js'

function contextOf(files: Record<string, string>): CheckContext {
	return {
		changed: [],
		files: Object.keys(files),
		async read(file) {
			return files[file] ?? ''
		},
		workingDirectory: '/project',
	}
}

const CONTROLLER =
	'apps/api/src/controllers/webhooks/billing/provider/provider.controller.ts'
const RECEIVE =
	'domains/billing/src/orchestrators/billing-webhook/receive-billing-webhook/receive-billing-webhook.orchestrator.ts'
const RECORD =
	'domains/billing/src/use-cases/billing-webhook/record-billing-webhook/record-billing-webhook.use-case.ts'
const SETTLE =
	'domains/billing/src/use-cases/billing-webhook/settle-billing-webhook/settle-billing-webhook.use-case.ts'
const PAY =
	'domains/billing/src/use-cases/invoice/settle-invoice/settle-invoice.use-case.ts'
const PROCESS =
	'domains/~orchestration/src/flows/billing-webhook/process-billing-webhook/process-billing-webhook.flow.ts'
const SCHEDULE =
	'domains/billing/src/use-cases/billing-webhook/schedule-stalled-billing-webhooks/schedule-stalled-billing-webhooks.use-case.ts'
const CONSUMER =
	'apps/workers/src/domains/billing/consumers/process-billing-webhook.handler.ts'
const SWEEP =
	'apps/workers/src/domains/billing/schedulers/sweep-billing-webhooks.handler.ts'

/** The whole flow, as a project that follows the law writes it. */
const FLOW: Record<string, string> = {
	[CONSUMER]: `@Handler(
  'eventbridge-sqs',
  { event: BillingWebhookProcessingRequested },
  { queue: { maxReceive: 8 } },
)
export class ProcessBillingWebhookHandler {
  constructor(
    @Inject(ProcessBillingWebhookFlow)
    private readonly processBillingWebhookFlow: ProcessBillingWebhookFlow,
  ) {}

  async handle(event: Event) {
    await this.processBillingWebhookFlow.execute(event.data)
  }
}
`,
	[CONTROLLER]: `@Controller('webhooks/billing')
export class ProviderController {
  constructor(
    @Inject(ReceiveBillingWebhookOrchestrator)
    private readonly receiveBillingWebhookOrchestrator: ReceiveBillingWebhookOrchestrator,
  ) {}

  receive(request: Request) {
    return this.receiveBillingWebhookOrchestrator.execute(request.body)
  }
}
`,
	[PAY]: `@Injectable()
export class SettleInvoiceUseCase {
  constructor(
    @InjectRepository('billing_invoice')
    private readonly billingInvoiceRepository: Repository<'billing_invoice'>,
  ) {}

  @Transactional()
  async execute(input: Input) {
    await this.billingInvoiceRepository.update(input)
  }
}
`,
	[PROCESS]: `@Injectable()
export class ProcessBillingWebhookFlow {
  constructor(
    @Inject(SettleInvoiceUseCase)
    private readonly settleInvoiceUseCase: SettleInvoiceUseCase,
    @Inject(SettleBillingWebhookUseCase)
    private readonly settleBillingWebhookUseCase: SettleBillingWebhookUseCase,
  ) {}

  async execute(input: Input) {
    return this.apply(input).catch(async (error: unknown) => {
      await this.settleBillingWebhookUseCase.execute({ error, ...input })

      throw error
    })
  }

  private async apply(input: Input) {
    await this.settleInvoiceUseCase.execute(input)
    await this.settleBillingWebhookUseCase.execute(input)
  }
}
`,
	[RECEIVE]: `@Injectable()
export class ReceiveBillingWebhookOrchestrator {
  constructor(
    @Inject(PAYMENT_GATEWAY_PORT)
    private readonly paymentGatewayPort: PaymentGatewayPort,
    @Inject(RecordBillingWebhookUseCase)
    private readonly recordBillingWebhookUseCase: RecordBillingWebhookUseCase,
  ) {}

  async execute(input: Input) {
    const notification = await this.paymentGatewayPort.verifyNotification(input)

    return this.recordBillingWebhookUseCase.execute(notification)
  }
}
`,
	[RECORD]: `@Injectable()
export class RecordBillingWebhookUseCase {
  constructor(
    @InjectRepository('billing_webhook')
    private readonly billingWebhookRepository: Repository<'billing_webhook'>,
    @Inject(PublisherService)
    private readonly publisherService: PublisherService,
  ) {}

  @Transactional()
  async execute(input: Input) {
    const { billing_webhook_id } = await this.billingWebhookRepository.insert(input)

    this.publisherService.publish(BillingWebhookProcessingRequested, {
      billing_webhook_id,
    })
  }
}
`,
	[SCHEDULE]: `@Injectable()
export class ScheduleStalledBillingWebhooksUseCase {
  constructor(
    @InjectRepository('billing_webhook')
    private readonly billingWebhookRepository: Repository<'billing_webhook'>,
    @Inject(PublisherService)
    private readonly publisherService: PublisherService,
  ) {}

  async execute() {
    const stalled = await this.billingWebhookRepository.findMany({})

    for (const { billing_webhook_id } of stalled) {
      this.publisherService.publish(BillingWebhookProcessingRequested, {
        billing_webhook_id,
      })
    }
  }
}
`,
	[SETTLE]: `@Injectable()
export class SettleBillingWebhookUseCase {
  constructor(
    @InjectRepository('billing_webhook')
    private readonly billingWebhookRepository: Repository<'billing_webhook'>,
  ) {}

  @Transactional()
  async execute(input: Input) {
    await this.billingWebhookRepository.update(input)
  }
}
`,
	[SWEEP]: `@Handler('schedule', { name: 'sweep-billing-webhooks', rate: '30 minutes' })
export class SweepBillingWebhooksHandler {
  constructor(
    @Inject(ScheduleStalledBillingWebhooksUseCase)
    private readonly scheduleStalledBillingWebhooksUseCase: ScheduleStalledBillingWebhooksUseCase,
  ) {}

  async handle() {
    await this.scheduleStalledBillingWebhooksUseCase.execute()
  }
}
`,
}

const run = (changes: Record<string, string> = {}, without: string[] = []) => {
	const files = {
		...FLOW,
		...changes,
	}

	return webhookThroughQueue.run(
		contextOf(
			Object.fromEntries(
				Object.entries(files).filter(([file]) => !without.includes(file)),
			),
		),
	)
}

describe('webhook-through-queue', () => {
	it('accepts store and publish, a consumer of a queue and a schedule that asks again', async () => {
		const result = await run()

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('accepts a flow with no schedule: it is only the fallback', async () => {
		expect(
			(
				await run({}, [
					SCHEDULE,
					SWEEP,
				])
			).state,
		).toBe('pass')
	})

	it('accepts a schedule that removes old notifications', async () => {
		const result = await run({
			[SCHEDULE]: `export class ScheduleStalledBillingWebhooksUseCase {
  constructor(
    @InjectRepository('billing_webhook')
    private readonly billingWebhookRepository: Repository<'billing_webhook'>,
  ) {}

  async execute() {
    await this.billingWebhookRepository.deleteManyByIds([])
  }
}
`,
		})

		expect(result.violations).toEqual([])
	})

	it('accepts the publish of another operation the transaction calls', async () => {
		const result = await run({
			[RECORD]: FLOW[RECORD]
				.replace(
					'@Inject(PublisherService)\n    private readonly publisherService: PublisherService',
					'@Inject(RequestBillingWebhookUseCase)\n    private readonly requestBillingWebhookUseCase: RequestBillingWebhookUseCase',
				)
				.replace(
					'this.publisherService.publish(BillingWebhookProcessingRequested, {',
					'await this.requestBillingWebhookUseCase.execute({',
				),
			'domains/billing/src/use-cases/billing-webhook/request-billing-webhook/request-billing-webhook.use-case.ts': `export class RequestBillingWebhookUseCase {
  async execute(input: Input) {
    this.publisherService.publish(BillingWebhookProcessingRequested, input)
  }
}
`,
		})

		expect(result.violations).toEqual([])
	})

	it('refuses a route that processes on arrival', async () => {
		const result = await run({
			[CONTROLLER]: FLOW[CONTROLLER].replaceAll(
				/ReceiveBillingWebhookOrchestrator/g,
				'ProcessBillingWebhookFlow',
			),
		})

		expect(result.violations.map(({ message }) => message)).toEqual([
			expect.stringContaining('the route never stores the notification'),
			expect.stringContaining(
				'processes on arrival: SettleInvoiceUseCase writes `billing_invoice`',
			),
		])
	})

	it('refuses a route that stores, publishes and still does the work', async () => {
		const result = await run({
			[RECEIVE]: FLOW[RECEIVE].replace(
				'  ) {}',
				`    @Inject(SettleInvoiceUseCase)
    private readonly settleInvoiceUseCase: SettleInvoiceUseCase,
  ) {}`,
			),
		})

		expect(result.violations).toMatchObject([
			{
				file: CONTROLLER,
				message: expect.stringContaining('processes on arrival'),
				rule: 'ARC-DEL-10',
			},
		])
	})

	it('refuses a route that asks the provider for more than the signature', async () => {
		const result = await run({
			[RECEIVE]: FLOW[RECEIVE].replace(
				'return this.record',
				'await this.paymentGatewayPort.getSubscription(notification)\n\n    return this.record',
			),
		})

		expect(result.violations[0]?.message).toContain(
			'calls the provider (`paymentGatewayPort.getSubscription`)',
		)
	})

	it('refuses the row and the event outside one transaction', async () => {
		const result = await run({
			[RECORD]: FLOW[RECORD].replace('  @Transactional()\n', ''),
		})

		expect(result.violations).toMatchObject([
			{
				file: CONTROLLER,
				message: expect.stringContaining(
					'not published in the same transaction',
				),
			},
		])
	})

	it('refuses an event nobody consumes, and one consumed without a queue', async () => {
		const missing = await run({}, [
			CONSUMER,
		])
		const direct = await run({
			[CONSUMER]: FLOW[CONSUMER].replace("'eventbridge-sqs'", "'eventbridge'"),
		})

		expect(missing.violations).toMatchObject([
			{
				message: expect.stringContaining('no handler consumes it'),
			},
		])
		expect(direct.violations).toMatchObject([
			{
				message: expect.stringContaining('without a queue (eventbridge)'),
			},
		])
	})

	it('refuses a consumer that leaves no trace on the row', async () => {
		const result = await run({
			[PROCESS]: `export class ProcessBillingWebhookFlow {
  constructor(
    @Inject(SettleInvoiceUseCase)
    private readonly settleInvoiceUseCase: SettleInvoiceUseCase,
  ) {}
}
`,
		})

		expect(result.violations).toMatchObject([
			{
				file: CONSUMER,
				message: expect.stringContaining('never writes on the notification'),
			},
		])
	})

	it('refuses a failure that is written and not thrown again', async () => {
		const result = await run({
			[PROCESS]: FLOW[PROCESS].replace('\n      throw error\n', ''),
		})

		expect(result.violations).toMatchObject([
			{
				file: PROCESS,
				message: expect.stringContaining('not thrown again'),
			},
		])
	})

	it('refuses a schedule that processes', async () => {
		const throughTheFlow = await run({
			[SWEEP]: FLOW[SWEEP].replaceAll(
				'ScheduleStalledBillingWebhooksUseCase',
				'ProcessBillingWebhookFlow',
			),
		})
		const onTheRow = await run({
			[SCHEDULE]: FLOW[SCHEDULE].replace(
				'const stalled',
				'await this.billingWebhookRepository.update({})\n    const stalled',
			),
		})

		for (const { violations } of [
			throughTheFlow,
			onTheRow,
		]) {
			expect(violations).toMatchObject([
				{
					file: SWEEP,
					message: expect.stringContaining('the schedule processes'),
				},
			])
		}
	})

	it('refuses a schedule that asks with an event of its own', async () => {
		const result = await run({
			[SCHEDULE]: FLOW[SCHEDULE].replace(
				'BillingWebhookProcessingRequested',
				'BillingWebhookRetryRequested',
			),
		})

		expect(result.violations).toMatchObject([
			{
				file: SWEEP,
				message: expect.stringContaining('the same event'),
			},
		])
	})

	it('leaves a schedule of something else alone', async () => {
		const result = await run({
			'apps/workers/src/domains/billing/schedulers/settle-invoices.handler.ts': `@Handler('schedule', { name: 'settle-invoices', rate: '1 hour' })
export class SettleInvoicesHandler {
  constructor(
    @Inject(SettleInvoiceUseCase)
    private readonly settleInvoiceUseCase: SettleInvoiceUseCase,
  ) {}
}
`,
		})

		expect(result.violations).toEqual([])
	})
})
