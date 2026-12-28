import { describe, expect, it } from 'vitest'

import {
	notificationGroupOverList,
	portExternal,
	portProvidersOf,
} from '@/checks/backend-boundaries.js'

const MODULE = 'domains/billing/src/billing.module.ts'

async function findings(source: string, more: Record<string, string> = {}) {
	const files: Record<string, string> = {
		...more,
		'domains/billing/src/adapters/payment/stripe.adapter.ts':
			'export class StripeAdapter {}',
		'domains/billing/src/ports/payment/payment.port.ts':
			"export const PAYMENT_PORT = Symbol('payment')",
		[MODULE]: source,
	}
	const result = await portExternal.run({
		changed: [],
		files: Object.keys(files),
		async read(file) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})

	return result.violations.map(({ file, line, message }) => [
		file,
		line,
		message.split(' — ')[0],
	])
}

describe('port-external · ADP-7, a port stands for a provider outside the system', () => {
	it('reads the whole provider, whatever its object holds before the port', async () => {
		expect(
			await findings(
				'const providers = [\n  { useFactory: () => { return { a: 1 } }, provide: PAYMENT_PORT, useClass: StripeAdapter },\n  { useClass: ChargeInvoiceUseCase },\n]',
			),
		).toEqual([])
	})

	it('refuses a port an operation answers', async () => {
		expect(
			await findings(
				'const providers = [\n  { inject: { a: {} }, provide: PAYMENT_PORT, useExisting: ChargeInvoiceUseCase },\n]',
			),
		).toEqual([
			[
				MODULE,
				2,
				'PAYMENT_PORT is answered by ChargeInvoiceUseCase',
			],
		])
	})

	it('refuses a port with no adapter of its own domain, and an adapter that receives an operation', async () => {
		expect(
			await findings('export class BillingModule {}', {
				'domains/billing/src/adapters/mail/mail.adapter.ts':
					'export class MailAdapter {\n  constructor(\n    @Inject(CONFIG) private readonly config: Config,\n    @Inject(ChargeInvoiceUseCase) private readonly charge: ChargeInvoiceUseCase,\n  ) {}\n}',
				'domains/billing/src/ports/sms/sms.port.ts':
					"export const SMS_PORT = Symbol('sms')",
			}),
		).toEqual([
			[
				'domains/billing/src/adapters/mail/mail.adapter.ts',
				undefined,
				'receives ChargeInvoiceUseCase',
			],
			[
				'domains/billing/src/ports/sms/sms.port.ts',
				undefined,
				'no adapter in domains/billing/src/adapters/sms/',
			],
		])
	})
})

describe('notification-group-over-list · EVT-17', () => {
	const file =
		'domains/billing/src/use-cases/invoice/void-invoice/void-invoice.use-case.ts'

	async function result(recipients: string) {
		return notificationGroupOverList.run({
			changed: [],
			files: [
				file,
			],
			async read() {
				return `export class VoidInvoiceUseCase {\n  execute() {\n    this.publisherService.publish(InvoiceVoided, {})\n    this.notificationService.send(invoiceVoided, { recipient_user_ids: ${recipients} })\n  }\n}`
			},
			workingDirectory: '/virtual',
		})
	}

	it('warns about a list read in the operation, and leaves the one person the fact names alone', async () => {
		const listed = await result('members.map((member) => member.user_id)')
		const named = await result('[invoice.owner_user_id]')

		expect(listed.state).toBe('warn')
		expect(listed.violations.map(({ line }) => line)).toEqual([
			4,
		])
		expect(named.state).toBe('pass')
	})
})

describe('portProvidersOf', () => {
	it('answers the object of each port provider, and nothing for one outside an object', () => {
		expect(
			portProvidersOf(
				'[{ provide: MAIL_PORT, useClass: A }, { provide: CLOCK, useClass: B }, { provide: tokens.SMS_PORT, useClass: C }]',
			),
		).toBe(
			'{ provide: MAIL_PORT, useClass: A }\n{ provide: tokens.SMS_PORT, useClass: C }',
		)
		expect(portProvidersOf('provide: MAIL_PORT')).toBe('')
	})
})
