import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	emailLayout,
	emailThroughPublish,
	infraEmailPipeline,
	useCasePublishes,
} from '@/checks/email-events.js'

const HANDLER = 'apps/workers/src/notifications/send-notification.handler.ts'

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

function projectWith(handler: string) {
	return contextOf({
		'apps/api/package.json':
			'{ "dependencies": { "@turystack/nestjs-notifications": "x" } }',
		[HANDLER]: handler,
		'infra/infra.ts':
			"export default defineInfra({ workers: workers({ app: 'workers' }) })",
	})
}

describe('infra-email-pipeline — the consumer in either spelling of its source', () => {
	it.each([
		"'eventbridge-sqs'",
		'"eventbridge-sqs"',
		"'EVENTBRIDGE-SQS'",
	])(
		'finds the notification worker declared as @Handler(%s, …)',
		async (source) => {
			const result = await infraEmailPipeline.run(
				projectWith(
					`@Handler(${source}, { event: NotificationRequested })\nclass SendNotificationHandler extends NotificationHandler {}`,
				),
			)

			expect(result.violations).toEqual([])
		},
	)

	it('still refuses a consumer on a direct bus rule, with no queue', async () => {
		const result = await infraEmailPipeline.run(
			projectWith(
				"@Handler('eventbridge', { event: NotificationRequested })\nclass SendNotificationHandler extends NotificationHandler {}",
			),
		)

		expect(result.violations).toEqual([
			{
				file: 'apps/workers',
				message:
					"no `@Handler('eventbridge-sqs', { event: NotificationRequested })` class extending `NotificationHandler` — the notifications reach the bus and nothing delivers them",
				rule: 'EVT-12',
			},
		])
	})
})

const CASCADE =
	'domains/partner/src/use-cases/partner-member/end-organization-partner-members/end-organization-partner-members.use-case.ts'

const CASCADE_CODE =
	"export class EndOrganizationPartnerMembersUseCase {\n  async execute(input) {\n    await this.partnerMemberRepository.updateMany({ data: { status: 'ended' }, where })\n  }\n}"

const ORCHESTRATOR =
	'domains/partner/src/orchestrators/partner/delete-organization-partner/delete-organization-partner.orchestrator.ts'

const ORCHESTRATOR_CODE =
	'export class DeleteOrganizationPartnerOrchestrator {\n  constructor(@Inject(EndOrganizationPartnerMembersUseCase) private readonly end: EndOrganizationPartnerMembersUseCase) {}\n}'

const DELETION_HANDLER =
	'apps/workers/src/domains/partner/delete-org-partner.handler.ts'

function deletionHandler(
	event = 'OrganizationDeleted',
	injects = 'DeleteOrganizationPartnerOrchestrator',
) {
	return `@Handler('eventbridge-sqs', { event: ${event} })\nclass DeleteOrganizationPartnerHandler {\n  constructor(@Inject(${injects}) private readonly step: ${injects}) {}\n}`
}

async function cascadeViolations(files: Record<string, string>) {
	const result = await useCasePublishes.run(contextOf(files))

	return result.violations.map((violation) => violation.file)
}

describe('use-case-publishes · EVT-9, the batch cascade of a parent deletion', () => {
	it('accepts a batch write injected by an orchestrator that only a handler of a `…Deleted` event injects', async () => {
		expect(
			await cascadeViolations({
				[CASCADE]: CASCADE_CODE,
				[DELETION_HANDLER]: deletionHandler(),
				[ORCHESTRATOR]: ORCHESTRATOR_CODE,
			}),
		).toEqual([])
	})

	it('accepts a batch write injected straight by a handler of `…Deleted` events, single or multi', async () => {
		expect(
			await cascadeViolations({
				[CASCADE]: CASCADE_CODE,
				[DELETION_HANDLER]:
					"@Handler('eventbridge-sqs', { events: [OrganizationDeleted, WorkspaceDeleted] })\nclass H {\n  constructor(@Inject(EndOrganizationPartnerMembersUseCase) private readonly end: EndOrganizationPartnerMembersUseCase) {}\n}",
			}),
		).toEqual([])
	})

	it('refuses the batch write when a handler of another event reaches it', async () => {
		expect(
			await cascadeViolations({
				[CASCADE]: CASCADE_CODE,
				[DELETION_HANDLER]: deletionHandler('OrganizationUpdated'),
				[ORCHESTRATOR]: ORCHESTRATOR_CODE,
			}),
		).toEqual([
			CASCADE,
		])
	})

	it('refuses the batch write when a handler subscribes to a deletion and to another event', async () => {
		expect(
			await cascadeViolations({
				[CASCADE]: CASCADE_CODE,
				[DELETION_HANDLER]:
					"@Handler('eventbridge-sqs', { events: [OrganizationDeleted, OrganizationUpdated] })\nclass H {\n  constructor(@Inject(EndOrganizationPartnerMembersUseCase) private readonly end: EndOrganizationPartnerMembersUseCase) {}\n}",
			}),
		).toEqual([
			CASCADE,
		])
	})

	it('refuses the batch write when a controller also injects it', async () => {
		expect(
			await cascadeViolations({
				'apps/api/src/controllers/console/partner/partner.controller.ts':
					'export class PartnerController {\n  constructor(@Inject(EndOrganizationPartnerMembersUseCase) private readonly end: EndOrganizationPartnerMembersUseCase) {}\n}',
				[CASCADE]: CASCADE_CODE,
				[DELETION_HANDLER]: deletionHandler(),
				[ORCHESTRATOR]: ORCHESTRATOR_CODE,
			}),
		).toEqual([
			CASCADE,
		])
	})

	it('refuses a single-row write even when only a deletion reaches it', async () => {
		expect(
			await cascadeViolations({
				[CASCADE]:
					'export class EndOrganizationPartnerMembersUseCase {\n  async execute(member) {\n    await this.partnerMemberRepository.updateMany({ data, where })\n    await this.partnerMemberRepository.update(member)\n  }\n}',
				[DELETION_HANDLER]: deletionHandler(),
				[ORCHESTRATOR]: ORCHESTRATOR_CODE,
			}),
		).toEqual([
			CASCADE,
		])
	})

	it('refuses a batch write nothing injects, or that only a test injects', async () => {
		expect(
			await cascadeViolations({
				[CASCADE]: CASCADE_CODE,
				[CASCADE.replace('.use-case.ts', '.use-case.test.ts')]:
					'new Thing(@Inject(EndOrganizationPartnerMembersUseCase))',
			}),
		).toEqual([
			CASCADE,
		])
	})

	it('refuses the batch write when another class of the deletion handler file injects it', async () => {
		expect(
			await cascadeViolations({
				[CASCADE]: CASCADE_CODE,
				[DELETION_HANDLER]: `${deletionHandler()}\n\n@Handler('eventbridge-sqs', { event: OrganizationUpdated })\nclass Other {\n  constructor(@Inject(EndOrganizationPartnerMembersUseCase) private readonly end: EndOrganizationPartnerMembersUseCase) {}\n}`,
				[ORCHESTRATOR]: ORCHESTRATOR_CODE,
			}),
		).toEqual([
			CASCADE,
		])
	})

	it('accepts the batch write when the deletion handler is the second class of its file', async () => {
		expect(
			await cascadeViolations({
				[CASCADE]: CASCADE_CODE,
				[DELETION_HANDLER]: `class Helper {}\n\n${deletionHandler()}`,
				[ORCHESTRATOR]: ORCHESTRATOR_CODE,
			}),
		).toEqual([])
	})

	it('refuses the batch write when the handler reacts to an undeletion', async () => {
		expect(
			await cascadeViolations({
				[CASCADE]: CASCADE_CODE,
				[DELETION_HANDLER]: deletionHandler('OrganizationUndeleted'),
				[ORCHESTRATOR]: ORCHESTRATOR_CODE,
			}),
		).toEqual([
			CASCADE,
		])
	})

	it('accepts a batch write two deletion paths reach through two orchestrators', async () => {
		expect(
			await cascadeViolations({
				[CASCADE]: CASCADE_CODE,
				[DELETION_HANDLER]: deletionHandler(),
				'apps/workers/src/domains/partner/delete-workspace-partner.handler.ts':
					deletionHandler(
						'WorkspaceDeleted',
						'DeleteWorkspacePartnerOrchestrator',
					),
				[ORCHESTRATOR]: ORCHESTRATOR_CODE,
				'domains/partner/src/orchestrators/partner/delete-workspace-partner/delete-workspace-partner.orchestrator.ts':
					'export class DeleteWorkspacePartnerOrchestrator {\n  constructor(@Inject(EndOrganizationPartnerMembersUseCase) private readonly end: EndOrganizationPartnerMembersUseCase) {}\n}',
			}),
		).toEqual([])
	})

	it('names the cascade in the message it refuses with', async () => {
		const result = await useCasePublishes.run(
			contextOf({
				[CASCADE]: CASCADE_CODE,
			}),
		)

		expect(result.violations).toEqual([
			{
				file: CASCADE,
				line: 3,
				message: expect.stringContaining('cascade of a parent'),
				rule: 'EVT-9',
			},
		])
	})
})

describe('use-case-publishes · EVT-9, the recorder of every fact', () => {
	const RECORDER =
		'domains/audit/src/use-cases/audit-event/record-audit-event/record-audit-event.use-case.ts'
	const RECORDER_CODE =
		'export class RecordAuditEventUseCase {\n  async execute(input) {\n    return this.auditEventRepository.insert(row)\n  }\n}'
	const recorderHandler = (options: string) =>
		`@Handler('eventbridge-sqs', ${options})\nclass RecordAuditEventHandler {\n  constructor(@Inject(RecordAuditEventUseCase) private readonly record: RecordAuditEventUseCase) {}\n}`

	it('accepts a write injected only by a handler of every event', async () => {
		expect(
			await cascadeViolations({
				[RECORDER]: RECORDER_CODE,
				'apps/workers/src/domains/audit/record-audit-event.handler.ts':
					recorderHandler('{ allEvents: true }'),
			}),
		).toEqual([])
	})

	it('refuses the write when a handler of a named event or a controller also injects it', async () => {
		expect(
			await cascadeViolations({
				[RECORDER]: RECORDER_CODE,
				'apps/workers/src/domains/audit/other.handler.ts': recorderHandler(
					'{ event: OrderPaid }',
				),
				'apps/workers/src/domains/audit/record-audit-event.handler.ts':
					recorderHandler('{ allEvents: true }'),
			}),
		).toEqual([
			RECORDER,
		])
		expect(
			await cascadeViolations({
				[RECORDER]: RECORDER_CODE,
				'apps/workers/src/domains/audit/record-audit-event.handler.ts':
					recorderHandler('{ allEvents: false }'),
			}),
		).toEqual([
			RECORDER,
		])
	})

	it('refuses a write nothing injects', async () => {
		expect(
			await cascadeViolations({
				[RECORDER]: RECORDER_CODE,
			}),
		).toEqual([
			RECORDER,
		])
	})
})

describe('use-case-publishes · EVT-9, a step of a fact the composition announces', () => {
	const WRITER =
		'domains/billing/src/use-cases/invoice/attach-invoice-payment/attach-invoice-payment.use-case.ts'
	const WRITER_CODE =
		'export class AttachInvoicePaymentUseCase {\n  async execute(input) {\n    await this.invoiceRepository.update(invoice)\n  }\n}'
	const PUBLISHER =
		'domains/billing/src/use-cases/invoice/settle-invoice/settle-invoice.use-case.ts'
	const PUBLISHER_CODE =
		'export class SettleInvoiceUseCase {\n  async execute(input) {\n    await this.invoiceRepository.update(invoice)\n    this.publisherService.publish(InvoicePaid, data)\n  }\n}'
	const COMPOSITION =
		'domains/billing/src/orchestrators/invoice/pay-invoice/pay-invoice.orchestrator.ts'

	function composing(...names: string[]) {
		return `export class PayInvoiceOrchestrator {\n  constructor(${names.map((name) => `@Inject(${name}) private readonly ${name[0]?.toLowerCase()}${name.slice(1)}: ${name}`).join(', ')}) {}\n}`
	}

	it('accepts the write when every composition also runs a publishing operation of the aggregate', async () => {
		expect(
			await cascadeViolations({
				[COMPOSITION]: composing(
					'AttachInvoicePaymentUseCase',
					'SettleInvoiceUseCase',
				),
				[PUBLISHER]: PUBLISHER_CODE,
				[WRITER]: WRITER_CODE,
			}),
		).toEqual([])
	})

	it('refuses it when what the composition announces is another aggregate', async () => {
		expect(
			await cascadeViolations({
				[COMPOSITION]: composing(
					'AttachInvoicePaymentUseCase',
					'RenameBuyerUseCase',
				),
				'domains/billing/src/use-cases/buyer/rename-buyer/rename-buyer.use-case.ts':
					'export class RenameBuyerUseCase {\n  async execute(input) {\n    await this.buyerRepository.update(buyer)\n    this.publisherService.publish(BuyerRenamed, data)\n  }\n}',
				[WRITER]: WRITER_CODE,
			}),
		).toEqual([
			WRITER,
		])
	})

	it('refuses it when a controller reaches the write with no composition', async () => {
		expect(
			await cascadeViolations({
				[COMPOSITION]: composing(
					'AttachInvoicePaymentUseCase',
					'SettleInvoiceUseCase',
				),
				[PUBLISHER]: PUBLISHER_CODE,
				[WRITER]: WRITER_CODE,
				'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts':
					'export class InvoiceConsoleController {\n  constructor(@Inject(AttachInvoicePaymentUseCase) private readonly attachInvoicePaymentUseCase: AttachInvoicePaymentUseCase) {}\n}',
			}),
		).toEqual([
			WRITER,
		])
	})
})

describe("use-case-publishes · EVT-9, the children's batch change a parent's fact carries", () => {
	const CHILDREN =
		'domains/event/src/use-cases/event-participant/cancel-event-participants/cancel-event-participants.use-case.ts'
	const CHILDREN_CODE =
		"export class CancelEventParticipantsUseCase {\n  async execute(input) {\n    await this.eventParticipantRepository.updateMany({ data: { status: 'canceled' }, where })\n  }\n}"
	const PARENT =
		'domains/event/src/use-cases/event/cancel-event/cancel-event.use-case.ts'
	const PARENT_CODE =
		'export class CancelEventUseCase {\n  async execute(input) {\n    await this.eventRepository.update(event)\n    this.publisherService.publish(EventCanceled, data)\n  }\n}'
	const CARRIER =
		'domains/event/src/orchestrators/event/cancel-event/cancel-event.orchestrator.ts'

	function carrier(parent = 'CancelEventUseCase') {
		return `export class CancelEventOrchestrator {\n  constructor(@Inject(CancelEventParticipantsUseCase) private readonly children: CancelEventParticipantsUseCase, @Inject(${parent}) private readonly parent: ${parent}) {}\n}`
	}

	it('accepts the batch write of the children when every orchestrator injecting it also runs the use-case publishing the parent fact', async () => {
		expect(
			await cascadeViolations({
				[CARRIER]: carrier(),
				[CHILDREN]: CHILDREN_CODE,
				[PARENT]: PARENT_CODE,
			}),
		).toEqual([])
	})

	it('accepts it when another path reaches it only from a deletion handler', async () => {
		expect(
			await cascadeViolations({
				[CARRIER]: carrier(),
				[CHILDREN]: CHILDREN_CODE,
				[DELETION_HANDLER]: deletionHandler(
					'OrganizationDeleted',
					'CancelEventParticipantsUseCase',
				),
				[PARENT]: PARENT_CODE,
			}),
		).toEqual([])
	})

	it('refuses it when the use-case the orchestrator runs publishes a fact that does not close the parent', async () => {
		expect(
			await cascadeViolations({
				[CARRIER]: carrier('RenameEventUseCase'),
				[CHILDREN]: CHILDREN_CODE,
				'domains/event/src/use-cases/event/rename-event/rename-event.use-case.ts':
					'export class RenameEventUseCase {\n  async execute(input) {\n    await this.eventRepository.update(event)\n    this.publisherService.publish(EventRenamed, data)\n  }\n}',
			}),
		).toEqual([
			CHILDREN,
		])
	})

	it('refuses it when the orchestrator runs no use-case that publishes', async () => {
		expect(
			await cascadeViolations({
				[CARRIER]: carrier('GetEventUseCase'),
				[CHILDREN]: CHILDREN_CODE,
				'domains/event/src/use-cases/event/get-event/get-event.use-case.ts':
					'export class GetEventUseCase {\n  async execute(input) {\n    return this.eventRepository.findFirst(input)\n  }\n}',
			}),
		).toEqual([
			CHILDREN,
		])
	})

	it('refuses a single-row write of the children even inside a carrying orchestrator', async () => {
		expect(
			await cascadeViolations({
				[CARRIER]: carrier(),
				[CHILDREN]:
					'export class CancelEventParticipantsUseCase {\n  async execute(input) {\n    await this.eventParticipantRepository.update(participant)\n  }\n}',
				[PARENT]: PARENT_CODE,
			}),
		).toEqual([
			CHILDREN,
		])
	})

	it('refuses it when a controller also injects the children write', async () => {
		expect(
			await cascadeViolations({
				[CARRIER]: carrier(),
				[CHILDREN]: CHILDREN_CODE,
				[PARENT]: PARENT_CODE,
				'apps/api/src/controllers/console/event/event/event.controller.ts':
					'export class EventConsoleController {\n  constructor(@Inject(CancelEventParticipantsUseCase) private readonly children: CancelEventParticipantsUseCase) {}\n}',
			}),
		).toEqual([
			CHILDREN,
		])
	})
})

describe('email-through-publish · EVT-11, only the topic imports its templates', () => {
	const findings = async (files: Record<string, string>) =>
		(await emailThroughPublish.run(contextOf(files))).violations.map(
			(violation) => violation.file,
		)

	it("reads no topic: the topic importing its own templates is the domain's notifications", async () => {
		expect(
			await findings({
				'domains/iam/src/notifications/code-requested.topic.ts':
					"import { codeEmail } from './emails/code.email.js'\nimport { codeWhatsApp } from '@/notifications/whatsapp/code.whatsapp.js'\nexport const codeRequested = defineTopic({})",
				'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
					"import { codeRequested } from '@/notifications/code-requested.topic.js'\nexport class CreateOtpUseCase { execute() { this.notificationService.send(codeRequested, {}) } }",
			}),
		).toEqual([])
	})

	it("refuses an operation importing its domain's template, through the alias or a relative path", async () => {
		expect(
			await findings({
				'domains/iam/src/orchestrators/otp/sign-in/sign-in.ts':
					"import { codeWhatsApp } from '../../../notifications/whatsapp/code.whatsapp.js'\nexport class SignIn { execute() { this.notificationService.send(codeRequested, {}) } }",
				'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
					"import { codeEmail } from '@/notifications/emails/code.email.js'\nexport class CreateOtpUseCase { execute() { this.notificationService.send(codeRequested, {}) } }",
			}),
		).toEqual([
			'domains/iam/src/orchestrators/otp/sign-in/sign-in.ts',
			'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts',
		])
	})
})

describe('email-through-publish — what a request may reach', () => {
	it('refuses a domain that talks to the mail provider, and leaves an operation that sends nothing alone', async () => {
		const result = await emailThroughPublish.run(
			contextOf({
				'domains/iam/src/adapters/mail/mail.adapter.ts':
					"import { createTransport } from 'nodemailer'",
				'domains/iam/src/use-cases/user/get-user/get-user.use-case.ts':
					'export class GetUserUseCase {}',
			}),
		)

		expect(result.violations).toEqual([
			{
				file: 'domains/iam/src/adapters/mail/mail.adapter.ts',
				line: 1,
				message: expect.stringContaining('a domain talks to the mail provider'),
				rule: 'EVT-11',
			},
		])
	})
})

describe('email-layout — which module sends e-mail', () => {
	const MODULE = 'apps/api/src/app.module.ts'

	function moduleWith(topics: string) {
		return contextOf({
			'domains/iam/src/notifications/code.topic.ts':
				'export const codeSent = defineTopic({ channels: { whatsapp: { template } } })\nexport const invited = defineTopic({ channels: { email: { template } } })',
			[MODULE]: `NotificationsModule.forRoot({ topics: ${topics} })`,
		})
	}

	it.each([
		'[]',
		'[codeSent]',
		'[codeSent, codeSent]',
	])(
		'asks no layout of a module whose topics send no e-mail: %s',
		async (topics) => {
			const result = await emailLayout.run(moduleWith(topics))

			expect(result.violations).toEqual([])
			expect(result.state).toBe('skipped')
		},
	)

	it.each([
		'[codeSent, invited]',
		'[unknownTopic]',
	])('asks the layout of one that sends e-mail, or may: %s', async (topics) => {
		const result = await emailLayout.run(moduleWith(topics))

		expect(result.violations.map((violation) => violation.file)).toContain(
			MODULE,
		)
	})
})
