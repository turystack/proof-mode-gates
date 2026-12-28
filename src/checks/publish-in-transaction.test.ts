import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { publishInTransaction } from '@/checks/publish-in-transaction.js'

const FILE =
	'domains/billing/src/use-cases/subscription/cancel-subscription/cancel-subscription.use-case.ts'
const ORCHESTRATOR =
	'domains/billing/src/orchestrators/subscription/close-account/close-account.orchestrator.ts'
const FLOW =
	'domains/~orchestration/src/flows/account/leave-product/leave-product.flow.ts'
const CONTROLLER =
	'apps/api/src/controllers/console/billing/subscription/subscription.controller.ts'

const WRITE =
	'const subscriptionCanceled = await this.subscriptionRepository.update(subscription)'
const PUBLISH =
	'this.publisherService.publish(SubscriptionCanceled, subscriptionCanceled)'
const PROVIDER = 'await this.paymentGatewayPort.cancelSubscription({})'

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

const useCase = (members: string) =>
	`export class CancelSubscriptionUseCase {
  constructor(
    @InjectRepository('subscription') private readonly subscriptionRepository: Repository<'subscription'>,
    @Inject(PAYMENT_GATEWAY_PORT) private readonly paymentGatewayPort: PaymentGatewayPort,
    private readonly publisherService: PublisherService,
  ) {}

${members}
}`

const UNDECORATED = useCase(
	`  async execute(input) {\n    ${WRITE}\n    ${PUBLISH}\n    return subscriptionCanceled\n  }`,
)

const caller = (
	name: string,
	receives: string,
	decorator = '',
	call = 'return this.cancelSubscriptionUseCase.execute(input)',
) =>
	`export class ${name} {
  constructor(private readonly cancelSubscriptionUseCase: ${receives}) {}

  ${decorator}
  async execute(input) {
    ${call}
  }
}`

const run = (files: Record<string, string>) =>
	publishInTransaction.run(contextOf(files))

async function linesOf(files: Record<string, string>) {
	const { violations } = await run(files)

	return violations.map(({ file, line, rule }) => ({
		file,
		line,
		rule,
	}))
}

describe('publish-in-transaction · UC-11, inside the use-case', () => {
	it('accepts the provider outside and a private transactional save', async () => {
		const result = await run({
			[FILE]: useCase(
				`  async execute(input) {\n    ${PROVIDER}\n    return this.save(subscription)\n  }\n\n  @Transactional()\n  private async save(subscription) {\n    ${WRITE}\n    ${PUBLISH}\n    return subscriptionCanceled\n  }`,
			),
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('1 use-case(s)')
	})

	it('refuses the write and the publish with no transaction, at the publish', async () => {
		expect(
			await linesOf({
				[FILE]: useCase(
					`  async execute(input) {\n    ${PROVIDER}\n    ${WRITE}\n    ${PUBLISH}\n  }`,
				),
			}),
		).toEqual([
			{
				file: FILE,
				line: 11,
				rule: 'UC-11',
			},
		])
	})

	it('refuses a private save nobody decorated', async () => {
		expect(
			await linesOf({
				[FILE]: useCase(
					`  async execute(input) {\n    return this.save(subscription)\n  }\n\n  private async save(subscription) {\n    ${WRITE}\n    ${PUBLISH}\n  }`,
				),
			}),
		).toHaveLength(1)
	})

	it('refuses the publish left in execute after a transactional write', async () => {
		expect(
			await linesOf({
				[FILE]: useCase(
					`  async execute(input) {\n    const subscriptionCanceled = await this.save(subscription)\n    ${PUBLISH}\n  }\n\n  @Transactional()\n  private async save(subscription) {\n    ${WRITE}\n    return subscriptionCanceled\n  }`,
				),
			}),
		).toHaveLength(1)
	})

	it('refuses a write and a publish in two transactions', async () => {
		const { violations } = await run({
			[FILE]: useCase(
				`  async execute(input) {\n    const subscriptionCanceled = await this.save(subscription)\n    await this.announce(subscriptionCanceled)\n  }\n\n  @Transactional()\n  private async save(subscription) {\n    ${WRITE}\n    return subscriptionCanceled\n  }\n\n  @Transactional()\n  private async announce(subscriptionCanceled) {\n    ${PUBLISH}\n  }`,
			),
		})

		expect(violations.map(({ message }) => message)).toEqual([
			expect.stringContaining('holds no write'),
		])
	})

	it('accepts undecorated helpers reached only from a transactional method', async () => {
		expect(
			await linesOf({
				[FILE]: useCase(
					`  @Transactional()\n  async execute(input) {\n    const subscriptionCanceled = await this.write(subscription)\n    this.announce(subscriptionCanceled)\n  }\n\n  private async write(subscription) {\n    ${WRITE}\n    return subscriptionCanceled\n  }\n\n  private announce(subscriptionCanceled) {\n    ${PUBLISH}\n  }`,
				),
			}),
		).toEqual([])
	})

	it('refuses a helper that one path reaches outside the transaction', async () => {
		expect(
			await linesOf({
				[FILE]: useCase(
					`  async execute(input) {\n    await this.save(subscription)\n    await this.write(subscription)\n  }\n\n  @Transactional()\n  private async save(subscription) {\n    return this.write(subscription)\n  }\n\n  private async write(subscription) {\n    ${WRITE}\n    ${PUBLISH}\n  }`,
				),
			}),
		).toHaveLength(1)
	})

	it('follows a helper handed over instead of called', async () => {
		expect(
			await linesOf({
				[FILE]: useCase(
					`  @Transactional()\n  async execute(input) {\n    ${WRITE}\n    rows.forEach(this.announce, this)\n  }\n\n  private announce(subscriptionCanceled) {\n    ${PUBLISH}\n  }`,
				),
			}),
		).toEqual([])
	})

	it('refuses the publish after a physical removal', async () => {
		expect(
			await linesOf({
				[FILE]: useCase(
					`  async execute(input) {\n    await this.subscriptionRepository.purgeById(input.id)\n    ${PUBLISH}\n  }`,
				),
			}),
		).toHaveLength(1)
	})

	const SAVE = `  @Transactional()\n  private async save(subscription) {\n    ${WRITE}\n    ${PUBLISH}\n  }`

	it.each([
		`if (input.is_replay) {\n      this.publisherService.publish(SubscriptionReplayed, input)\n\n      return subscription\n    }`,
		`if (isRefused(input)) {\n      for (const row of rows) {\n        this.publisherService.publish(SubscriptionRefused, row)\n      }\n\n      throw new Error()\n    }`,
	])('accepts a branch that ends before any write', async (branch) => {
		expect(
			await linesOf({
				[FILE]: useCase(
					`  async execute(input) {\n    ${branch}\n\n    return this.save(input)\n  }\n\n${SAVE}`,
				),
			}),
		).toEqual([])
	})

	it.each([
		// The write is in the branch.
		`if (input.is_replay) {\n      ${WRITE}\n      ${PUBLISH}\n\n      return subscription\n    }`,
		// The write came before the branch.
		`${WRITE}\n\n    if (input.is_replay) {\n      ${PUBLISH}\n\n      return subscription\n    }`,
		// The branch goes on to the write.
		`if (input.is_replay) {\n      ${PUBLISH}\n    }`,
		// The return is of another function.
		`if (input.is_replay) {\n      ${PUBLISH}\n      rows.map((row) => { return row })\n    }`,
	])('refuses a branch that a write reaches: %s', async (branch) => {
		expect(
			await linesOf({
				[FILE]: useCase(
					`  async execute(input) {\n    ${branch}\n\n    return this.save(input)\n  }\n\n${SAVE}`,
				),
			}),
		).toHaveLength(1)
	})

	it('reads two methods that call each other', async () => {
		expect(
			await linesOf({
				[FILE]: useCase(
					`  @Transactional()\n  async execute(input) {\n    return this.write(input)\n  }\n\n  private async write(subscription) {\n    ${WRITE}\n    ${PUBLISH}\n    return this.next(subscription)\n  }\n\n  private async next(subscription) {\n    return this.write(subscription)\n  }`,
				),
			}),
		).toEqual([])
	})

	it.each([
		'outsideTransaction',
		'onAfterCommit',
	])('refuses a publish handed to %s', async (leaves) => {
		expect(
			await linesOf({
				[FILE]: useCase(
					`  @Transactional()\n  async execute(input) {\n    ${WRITE}\n    ${leaves}(() => ${PUBLISH})\n  }`,
				),
			}),
		).toHaveLength(1)
	})

	it('reads no use-case that only writes or only publishes, nor a decorator in a comment', async () => {
		const quiet = await run({
			[FILE]: useCase(`  async execute(input) {\n    ${WRITE}\n  }`),
			[FILE.replaceAll('cancel-subscription', 'ask-again')]: useCase(
				`  async execute(input) {\n    ${PUBLISH}\n  }`,
			),
		})

		expect(quiet.state).toBe('skipped')
		expect(
			await linesOf({
				[FILE]: useCase(
					`  // @Transactional()\n  async execute(input) {\n    ${WRITE}\n    ${PUBLISH}\n  }`,
				),
			}),
		).toHaveLength(1)
	})

	it('leaves a DynamoDB table out: that engine has no outbox', async () => {
		const result = await run({
			[FILE]: UNDECORATED,
			'packages/database/src/database.schema.ts':
				'export const databaseSchema = defineDynamoDatabaseSchema((t) => ({\n  subscription: t.table({ attributes: {} }),\n}))',
		})

		expect(result.state).toBe('skipped')
	})
})

describe('publish-in-transaction · UC-11, the transaction of the caller', () => {
	it('accepts it when every caller opens the transaction', async () => {
		expect(
			await linesOf({
				[FILE]: UNDECORATED,
				[ORCHESTRATOR]: caller(
					'CloseAccountOrchestrator',
					'CancelSubscriptionUseCase',
					'@Transactional()',
				),
			}),
		).toEqual([])
	})

	it('follows a composition with no transaction up to the flow that opens it', async () => {
		const files = {
			[FILE]: UNDECORATED,
			[ORCHESTRATOR]: caller(
				'CloseAccountOrchestrator',
				'CancelSubscriptionUseCase',
			),
		}
		const flow = (decorator: string) =>
			caller('LeaveProductFlow', 'CloseAccountOrchestrator', decorator)

		expect(
			await linesOf({
				...files,
				[FLOW]: flow('@Transactional()'),
			}),
		).toEqual([])
		expect(
			await linesOf({
				...files,
				[FLOW]: flow(''),
			}),
		).toHaveLength(1)
	})

	it('refuses it when one caller of two opens none', async () => {
		expect(
			await linesOf({
				[CONTROLLER]: caller(
					'SubscriptionController',
					'CancelSubscriptionUseCase',
				),
				[FILE]: UNDECORATED,
				[ORCHESTRATOR]: caller(
					'CloseAccountOrchestrator',
					'CancelSubscriptionUseCase',
					'@Transactional()',
				),
			}),
		).toHaveLength(1)
	})

	it('does not count the factory of test data as a caller', async () => {
		expect(
			await linesOf({
				'apps/api/src/testing/billing-test.factory.ts': caller(
					'BillingTestFactory',
					'CancelSubscriptionUseCase',
				),
				[FILE]: UNDECORATED,
				[ORCHESTRATOR]: caller(
					'CloseAccountOrchestrator',
					'CancelSubscriptionUseCase',
					'@Transactional()',
				),
			}),
		).toEqual([])
	})

	it('refuses it when nothing calls it, or only a test does', async () => {
		expect(
			await linesOf({
				[FILE]: UNDECORATED,
				[ORCHESTRATOR.replace('.ts', '.test.ts')]: caller(
					'CloseAccountOrchestrator',
					'CancelSubscriptionUseCase',
					'@Transactional()',
				),
			}),
		).toHaveLength(1)
	})

	it('refuses it when a script takes it from the container, or the caller leaves its transaction', async () => {
		const orchestrator = caller(
			'CloseAccountOrchestrator',
			'CancelSubscriptionUseCase',
			'@Transactional()',
		)

		expect(
			await linesOf({
				[FILE]: UNDECORATED,
				[ORCHESTRATOR]: orchestrator,
				'packages/database/src/seed.ts':
					'await app.get(CancelSubscriptionUseCase).execute({})',
			}),
		).toHaveLength(1)
		expect(
			await linesOf({
				[FILE]: UNDECORATED,
				[ORCHESTRATOR]: caller(
					'CloseAccountOrchestrator',
					'CancelSubscriptionUseCase',
					'@Transactional()',
					'await outsideTransaction(() => this.cancelSubscriptionUseCase.execute(input))',
				),
			}),
		).toHaveLength(1)
	})
})
