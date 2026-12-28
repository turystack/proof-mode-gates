import { describe, expect, it } from 'vitest'

import { emailTemplateJsx, relationsTyped } from '@/checks/domain-sources.js'

async function findings(files: Record<string, string>) {
	const result = await emailTemplateJsx.run({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})

	return result.violations.map((violation) => [
		violation.file,
		violation.message.split(' — ')[0],
	])
}

const NOTIFICATIONS = 'domains/iam/src/notifications'
const EMAIL =
	"export type CodeEmailProperties = { code: string }\nexport const codeEmail = defineEmail({ id: 'iam.code', render: (t, p) => <p>{t('iam.emails.code.body', { code: p.code })}</p> })"
const WHATSAPP =
	"export const codeWhatsApp = defineWhatsAppAuthentication({ id: 'iam.code', name: 'sign_in_code', code: (p) => p.code })"

describe("email-template-jsx (PRJ-15) — each domain's own notifications", () => {
	it('accepts the topics beside their templates, each with its render test', async () => {
		expect(
			await findings({
				'domains/iam/package.json': '{ "name": "@acme/iam" }',
				'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
					"import { codeRequested } from '@/notifications/code-requested.topic.js'\nexport class CreateOtpUseCase {}",
				[`${NOTIFICATIONS}/code-requested.topic.ts`]:
					"import { codeEmail } from './emails/code.email.js'\nimport { codeWhatsApp } from '@/notifications/whatsapp/code.whatsapp.js'\nexport const codeRequested = defineTopic({ id: 'iam.code_requested', channels: { email: { template: codeEmail }, whatsapp: { template: codeWhatsApp } } })",
				[`${NOTIFICATIONS}/alerts/invitation-expiring.alert.ts`]:
					"export const invitationExpiringAlert = defineNotificationAlert({ id: 'iam.invitation_expiring' })",
				[`${NOTIFICATIONS}/iam.alerts.ts`]:
					"import { invitationExpiringAlert } from './alerts/invitation-expiring.alert.js'\nexport const iamAlerts = [invitationExpiringAlert]",
				[`${NOTIFICATIONS}/iam.topics.ts`]:
					"import { codeRequested } from './code-requested.topic.js'\nexport const iamTopics = [codeRequested]",
				[`${NOTIFICATIONS}/emails/code.email.test.tsx`]:
					"it('renders', () => {})",
				[`${NOTIFICATIONS}/emails/code.email.tsx`]: EMAIL,
				[`${NOTIFICATIONS}/whatsapp/code.whatsapp.test.ts`]:
					"it('renders', () => {})",
				[`${NOTIFICATIONS}/whatsapp/code.whatsapp.ts`]: WHATSAPP,
			}),
		).toEqual([])
	})

	it('refuses a template with no render test, a list, a stray file and a template out of its channel folder', async () => {
		expect(
			await findings({
				[`${NOTIFICATIONS}/emails/invite.email.tsx`]: EMAIL,
				[`${NOTIFICATIONS}/emails/iam.emails.ts`]:
					'export const iamEmails = [inviteEmail]',
				[`${NOTIFICATIONS}/whatsapp/code.whatsapp.test.ts`]:
					"it('renders', () => {})",
				[`${NOTIFICATIONS}/whatsapp/code.whatsapp.ts`]: WHATSAPP,
				[`${NOTIFICATIONS}/whatsapp/code.helpers.ts`]:
					'export const pad = (code: string) => code',
				[`${NOTIFICATIONS}/welcome.email.tsx`]: EMAIL,
			}),
		).toEqual([
			[
				`${NOTIFICATIONS}/emails/invite.email.tsx`,
				'a template with no render test beside it',
			],
			[
				`${NOTIFICATIONS}/emails/iam.emails.ts`,
				'`notifications/emails/` holds only e-mails',
			],
			[
				`${NOTIFICATIONS}/whatsapp/code.helpers.ts`,
				'`notifications/whatsapp/` holds only WhatsApp templates',
			],
			[
				`${NOTIFICATIONS}/welcome.email.tsx`,
				'a message template outside its channel folder',
			],
		])
	})

	it('refuses the old places, once per folder, and an import of the shared package', async () => {
		expect(
			await findings({
				'domains/iam/src/messaging-templates/emails/code.email.tsx': EMAIL,
				'domains/iam/src/messaging-templates/emails/iam.emails.ts':
					'export const iamEmails = [codeEmail]',
				'domains/iam/src/messaging-templates/whatsapp/code.whatsapp.ts':
					'export const codeWhatsApp = 1',
				'domains/iam/src/notifications/code-requested.topic.ts':
					"import { codeEmail } from '@acme/messaging-templates'\nexport const codeRequested = 1",
				'domains/partner/src/emails/welcome.email.tsx': EMAIL,
				'packages/messaging-templates/src/emails/iam/invite.email.test.tsx':
					"it('renders', () => {})",
				'packages/messaging-templates/src/emails/iam/invite.email.tsx': EMAIL,
				'packages/messaging-templates/src/index.ts':
					"export * from './emails/iam/invite.email.js'",
			}),
		).toEqual([
			[
				'domains/iam/src/notifications/code-requested.topic.ts',
				'imports the shared templates package `@acme/messaging-templates`',
			],
			[
				'domains/iam/src/messaging-templates/emails/code.email.tsx',
				"`domains/iam/src/messaging-templates/emails/` holds 2 file(s) of message templates out of their domain's notifications",
			],
			[
				'domains/iam/src/messaging-templates/whatsapp/code.whatsapp.ts',
				"`domains/iam/src/messaging-templates/whatsapp/` holds 1 file(s) of message templates out of their domain's notifications",
			],
			[
				'domains/partner/src/emails/welcome.email.tsx',
				"`domains/partner/src/emails/` holds 1 file(s) of message templates out of their domain's notifications",
			],
			[
				'packages/messaging-templates/src/emails/iam/invite.email.tsx',
				"`packages/messaging-templates/src/emails/iam/` holds 2 file(s) of message templates out of their domain's notifications",
			],
			[
				'packages/messaging-templates/src/index.ts',
				"`packages/messaging-templates/` holds 1 file(s) of message templates out of their domain's notifications",
			],
		])
	})

	it("refuses a domain reaching into another domain's topics or templates, never its own nor another's root", async () => {
		expect(
			await findings({
				'domains/billing/package.json': '{ "name": "@acme/billing" }',
				'domains/billing/src/notifications/invoice-paid.topic.ts':
					"import { codeEmail } from '../../../iam/src/notifications/emails/code.email.js'\nexport const invoicePaid = 1",
				'domains/billing/src/use-cases/invoice/pay-invoice/pay-invoice.use-case.ts':
					"import { codeRequested } from '@acme/iam/notifications/code-requested.topic.js'\nimport { IamModule } from '@acme/iam'\nimport { iamAlerts } from '@acme/iam/iam.alerts.js'\nimport { invoicePaid } from '../../../notifications/invoice-paid.topic.js'\nexport class PayInvoiceUseCase {}",
				'domains/iam/package.json': '{ "name": "@acme/iam" }',
			}),
		).toEqual([
			[
				'domains/billing/src/notifications/invoice-paid.topic.ts',
				'reaches into the notifications of the domain `iam` (`../../../iam/src/notifications/emails/code.email.js`)',
			],
			[
				'domains/billing/src/use-cases/invoice/pay-invoice/pay-invoice.use-case.ts',
				'reaches into the notifications of the domain `iam` (`@acme/iam/notifications/code-requested.topic.js`)',
			],
			[
				'domains/billing/src/use-cases/invoice/pay-invoice/pay-invoice.use-case.ts',
				'reaches into the notifications of the domain `iam` (`@acme/iam/iam.alerts.js`)',
			],
		])
	})

	it('refuses createElement in a domain, never in a test', async () => {
		expect(
			await findings({
				'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.test.ts':
					"createElement('p')",
				'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
					"import { createElement } from 'react'\nconst body = createElement('p')",
			}),
		).toEqual([
			[
				'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts',
				'`createElement(`',
			],
		])
	})

	it('names the whole old folder when a file of the shared package belongs to no domain', async () => {
		expect(
			await findings({
				'packages/messaging-templates/src/emails/base.email.test.tsx':
					"it('renders', () => {})",
				'packages/messaging-templates/src/whatsapp/iam/code.whatsapp.ts':
					WHATSAPP,
			}),
		).toEqual([
			[
				'packages/messaging-templates/src/emails/base.email.test.tsx',
				"`packages/messaging-templates/src/emails/` holds 1 file(s) of message templates out of their domain's notifications",
			],
			[
				'packages/messaging-templates/src/whatsapp/iam/code.whatsapp.ts',
				"`packages/messaging-templates/src/whatsapp/iam/` holds 1 file(s) of message templates out of their domain's notifications",
			],
		])
	})

	it('refuses a WhatsApp template with no test, and one outside its channel folder', async () => {
		expect(
			await findings({
				'domains/iam/src/support/code.whatsapp.ts': WHATSAPP,
				[`${NOTIFICATIONS}/whatsapp/code.whatsapp.ts`]: WHATSAPP,
			}),
		).toEqual([
			[
				'domains/iam/src/support/code.whatsapp.ts',
				'a message template outside its channel folder',
			],
			[
				`${NOTIFICATIONS}/whatsapp/code.whatsapp.ts`,
				'a template with no render test beside it',
			],
		])
	})

	it("refuses another domain's topic reached by a dynamic import or a require, and reads no comment", async () => {
		const file = 'domains/sales/src/use-cases/sell/sell.use-case.ts'

		expect(
			await findings({
				'domains/broken/package.json': '{ "private": true }',
				'domains/iam/package.json': '{ "name": "@acme/iam" }',
				[file]: [
					"// import { codeRequested } from '@acme/iam/notifications/code-requested.topic.js'",
					"const topic = await import('@acme/iam/notifications/code-requested.topic.js')",
					"const topics = require('@acme/iam/notifications/iam.topics.js')",
					"const { iamTables } = await import('@acme/iam')",
				].join('\n'),
			}),
		).toEqual([
			[
				file,
				'reaches into the notifications of the domain `iam` (`@acme/iam/notifications/code-requested.topic.js`)',
			],
			[
				file,
				'reaches into the notifications of the domain `iam` (`@acme/iam/notifications/iam.topics.js`)',
			],
		])
	})
})

describe('relations-typed (REP-L3)', () => {
	const file = 'domains/sales/src/support/sales.relations.ts'

	async function relations(source: string) {
		const result = await relationsTyped.run({
			changed: [
				file,
			],
			files: [
				file,
			],
			async read() {
				return source
			},
			workingDirectory: '/virtual',
		})

		return result.violations.map((violation) => violation.line)
	}

	it('accepts a constant typed against the schema', async () => {
		expect(
			await relations(
				"export const ORDER_RELATIONS = {\n  items: true,\n} as const satisfies RepositoryWith<'order'>",
			),
		).toEqual([])
	})

	it('refuses one closed with nothing, and one whose block never closes on a line of its own', async () => {
		expect(
			await relations(
				'export const ORDER_RELATIONS = {\n  items: true,\n} as const\n\nexport const BUYER_RELATIONS = { address: true }',
			),
		).toEqual([
			1,
			5,
		])
	})
})
