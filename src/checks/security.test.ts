import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import {
	noStorageCredential,
	schemaStrict,
	secretScan,
	webhookSignature,
} from '@/checks/security.js'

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

const run = (check: Check, files: Record<string, string>) =>
	check.run(contextOf(files))

const CONTROLLER =
	'apps/api/src/controllers/webhooks/order/provider/provider.controller.ts'
const USE_CASE =
	'domains/order/src/use-cases/order-webhook/receive-order-webhook/receive-order-webhook.use-case.ts'
const PORT = 'domains/order/src/ports/payment/payment.port.ts'
const ADAPTER = 'domains/order/src/adapters/payment/stripe/stripe.adapter.ts'

const callsTheUseCase =
	'export class ProviderController {\n  constructor(private readonly receiveOrderWebhookUseCase: ReceiveOrderWebhookUseCase) {}\n}'
const callsThePort =
	'export class ReceiveOrderWebhookUseCase {\n  constructor(@Inject(PAYMENT_PORT) private readonly paymentPort: PaymentPort) {}\n}'
const declaresThePort = "export const PAYMENT_PORT = Symbol('PAYMENT_PORT')"

describe('ARC-SEC-8 · gate:webhook-signature', () => {
	it('refuses a receiver nobody verifies', async () => {
		const result = await run(webhookSignature, {
			[CONTROLLER]: 'export class ProviderController {}',
		})

		expect(result.state).toBe('fail')
		expect(result.violations).toMatchObject([
			{
				file: CONTROLLER,
				rule: 'ARC-SEC-8',
			},
		])
	})

	it.each([
		[
			'the route itself',
			{
				[CONTROLLER]: 'const event = stripe.webhooks.constructEvent(body)',
			},
		],
		[
			'the operation it calls',
			{
				[CONTROLLER]: callsTheUseCase,
				[USE_CASE]:
					'export class ReceiveOrderWebhookUseCase {\n  async execute(input) {\n    verifySignature(input)\n  }\n}',
			},
		],
		[
			"the provider's adapter, behind the port the operation injects",
			{
				[ADAPTER]: 'createVerify(algorithm)',
				[CONTROLLER]: callsTheUseCase,
				[PORT]: declaresThePort,
				[USE_CASE]: callsThePort,
			},
		],
	])('passes when the signature is verified in %s', async (_, files) => {
		expect((await run(webhookSignature, files)).state).toBe('pass')
	})

	it.each([
		[
			'an adapter that does not verify',
			{
				[ADAPTER]: 'export class StripeAdapter {}',
				[PORT]: declaresThePort,
			},
		],
		[
			"another port's adapter",
			{
				'domains/order/src/adapters/mail/ses/ses.adapter.ts':
					'createVerify(algorithm)',
				'domains/order/src/ports/mail/mail.port.ts':
					"export const MAIL_PORT = Symbol('MAIL_PORT')",
				[PORT]: declaresThePort,
			},
		],
		[
			"only the adapter's test",
			{
				[PORT]: declaresThePort,
				'domains/order/src/adapters/payment/stripe/stripe.adapter.test.ts':
					'createVerify(algorithm)',
			},
		],
	])('refuses with %s', async (_, files) => {
		const result = await run(webhookSignature, {
			[CONTROLLER]: callsTheUseCase,
			[USE_CASE]: callsThePort,
			...files,
		})

		expect(result.state).toBe('fail')
	})

	it('looks only at what receives: no contract, client, record or picture', async () => {
		const result = await run(webhookSignature, {
			'apps/api/src/controllers/webhooks/index.ts': 'export {}',
			'apps/api/src/controllers/webhooks/order/provider.controller.contract.ts':
				'export {}',
			'apps/api/src/controllers/webhooks/order/readme.md': 'text',
			'apps/console/src/~sdk/webhooks/client.ts': 'export {}',
			'domains/order/src/entities/order-webhook.entity.ts': 'export {}',
		})

		expect(result.state).toBe('skipped')
	})
})

describe('ARC-SEC-4 · gate:schema-strict', () => {
	it('names the input that accepts undeclared fields, on its line', async () => {
		const result = await run(schemaStrict, {
			'domains/order/src/schemas/order.schema.ts':
				'export const orderSchema = z.object({})\n\nexport const createOrderInput = z.object({ a: z.string() }).strict()\n\nexport const updateOrderInput = z.object({ a: z.string() })',
		})

		expect(result.violations.map(({ line }) => line)).toEqual([
			5,
		])
	})
})

describe('ARC-SEC-7 · gate:secret-scan', () => {
	it('names the kind of secret and its line', async () => {
		const secret = `AKIA${'A1B2C3D4E5F6G7H8'}`
		const result = await run(secretScan, {
			'src/a.ts': `const region = 'us-east-1'\nconst key = '${secret}'`,
		})

		expect(result.violations).toMatchObject([
			{
				file: 'src/a.ts',
				line: 2,
				message: expect.stringContaining('an AWS access key id'),
			},
		])
	})
})

describe('UPL-1 · gate:no-storage-credential', () => {
	it('refuses a key in the bundle, and leaves a test alone', async () => {
		const source = 'const client = new S3Client({ secretAccessKey })'
		const result = await run(noStorageCredential, {
			'src/upload.test.ts': source,
			'src/upload.ts': source,
		})

		expect(result.violations.map(({ file }) => file)).toEqual([
			'src/upload.ts',
		])
	})
})
