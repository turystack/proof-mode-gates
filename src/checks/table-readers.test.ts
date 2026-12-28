import { describe, expect, it } from 'vitest'

import {
	repositoriesOf,
	tableReaders,
	tablesOf,
} from '@/checks/table-readers.js'

async function findings(files: Record<string, string>) {
	const result = await tableReaders.run({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})

	return result
}

const TABLES = 'domains/billing/src/database.tables.ts'

const tables = (invoiceOptions: string) =>
	[
		"import { Invoice } from '@/entities/invoice/invoice.entity.js'",
		"import { Seller } from '@/entities/seller/seller.entity.js'",
		'export const billingTables = defineDatabaseTables(databaseSchema, {',
		`  billing_invoice: { entity: Invoice${invoiceOptions} },`,
		'  billing_seller: {',
		'    entity: Seller,',
		'  },',
		'})',
	].join('\n')

const GET_INVOICE =
	'domains/billing/src/use-cases/invoice/get-invoice/get-invoice.use-case.ts'
const SHOW_INVOICE =
	'domains/billing/src/orchestrators/invoice/show-invoice/show-invoice.orchestrator.ts'

const controller = (audience: string, injected: string, from: string) =>
	[
		`import { ${injected} } from '${from}'`,
		`export class Invoice${audience}Controller {`,
		'  constructor(',
		`    @Inject(${injected})`,
		`    private readonly operation: ${injected},`,
		'  ) {}',
		'}',
	].join('\n')

const BILLING = {
	'domains/billing/package.json': '{ "name": "@acme/billing" }',
	[GET_INVOICE]:
		"export class GetInvoiceUseCase {\n  constructor(\n    @InjectRepository('billing_invoice')\n    private readonly invoiceRepository: Repository<'billing_invoice'>,\n  ) {}\n}",
	[SHOW_INVOICE]:
		"import { GetInvoiceUseCase } from '@/use-cases/invoice/get-invoice/index.js'\nexport class ShowInvoiceOrchestrator {\n  constructor(private readonly getInvoiceUseCase: GetInvoiceUseCase) {}\n}",
}

const TWO_AUDIENCES = {
	...BILLING,
	'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts':
		controller('Console', 'ShowInvoiceOrchestrator', '@acme/billing'),
	'apps/api/src/controllers/member/billing/invoice/invoice.controller.ts':
		controller('Member', 'GetInvoiceUseCase', '@acme/billing'),
}

describe('tablesOf', () => {
	it('reads each table of defineDatabaseTables and whether it declares readers', () => {
		expect(
			tablesOf(tables(', readers: invoiceReaders')).map((table) => [
				table.name,
				table.hasReaders,
			]),
		).toEqual([
			[
				'billing_invoice',
				true,
			],
			[
				'billing_seller',
				false,
			],
		])
	})
})

describe('repositoriesOf', () => {
	it('reads the literal tables, never a comment', () => {
		expect(
			repositoriesOf(
				"// @InjectRepository('ghost')\nclass A { constructor(@InjectRepository('billing_invoice') r, @InjectRepository(TABLE) t) {} }",
			),
		).toEqual([
			'billing_invoice',
		])
	})
})

describe('table-readers (REP-13)', () => {
	it('refuses a table two audiences reach with no readers, through an orchestrator and a use-case', async () => {
		const result = await findings({
			...TWO_AUDIENCES,
			[TABLES]: tables(''),
		})

		expect(result.violations).toEqual([
			{
				file: TABLES,
				line: 4,
				message: expect.stringMatching(
					/^table `billing_invoice` is reached by 2 audiences — console \(apps\/api\/src\/controllers\/console\/billing\/invoice\/invoice\.controller\.ts\), member \(apps\/api\/src\/controllers\/member\/billing\/invoice\/invoice\.controller\.ts\) — and declares no `readers`: .*billing_invoice: \{ entity, readers \}$/,
				),
				rule: 'REP-13',
			},
		])
	})

	it('accepts the table once it declares readers', async () => {
		const result = await findings({
			...TWO_AUDIENCES,
			[TABLES]: tables(', readers: invoiceReaders'),
		})

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('accepts a table only one audience reaches', async () => {
		const result = await findings({
			...BILLING,
			'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts':
				controller('Console', 'ShowInvoiceOrchestrator', '@acme/billing'),
			'apps/api/src/controllers/console/billing/report/report.controller.ts':
				controller('Report', 'GetInvoiceUseCase', '@acme/billing'),
			[TABLES]: tables(''),
		})

		expect(result.violations).toEqual([])
	})

	it('follows a port to the operation another domain binds it to', async () => {
		const result = await findings({
			...BILLING,
			'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts':
				controller('Console', 'GetInvoiceUseCase', '@acme/billing'),
			'apps/api/src/controllers/member/event/ticket/ticket.controller.ts':
				controller('Member', 'GetTicketUseCase', '@acme/event'),
			'domains/billing/src/billing.module.ts':
				'@Global()\n@Module({\n  providers: [\n    {\n      inject: [GetInvoiceUseCase],\n      provide: EVENT_INVOICE_PORT,\n      useFactory: (getInvoice: GetInvoiceUseCase) => ({ get: (input) => getInvoice.execute(input) }),\n    },\n  ],\n})\nexport class BillingModule {}',
			'domains/event/package.json': '{ "name": "@acme/event" }',
			'domains/event/src/use-cases/ticket/get-ticket/get-ticket.use-case.ts':
				'export class GetTicketUseCase {\n  constructor(@Inject(EVENT_INVOICE_PORT) private readonly invoices: EventInvoicePort) {}\n}',
			[TABLES]: tables(''),
		})

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining(
				'table `billing_invoice` is reached by 2 audiences — console',
			),
		])
	})

	it('resolves a class name two domains share by the package it is imported from', async () => {
		const result = await findings({
			...BILLING,
			'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts':
				controller('Console', 'GetInvoiceUseCase', '@acme/billing'),
			'apps/api/src/controllers/member/legacy/invoice/invoice.controller.ts':
				controller('Member', 'GetInvoiceUseCase', '@acme/legacy'),
			'domains/legacy/package.json': '{ "name": "@acme/legacy" }',
			'domains/legacy/src/use-cases/invoice/get-invoice/get-invoice.use-case.ts':
				"export class GetInvoiceUseCase {\n  constructor(@InjectRepository('legacy_invoice') private readonly r: Repository<'legacy_invoice'>) {}\n}",
			[TABLES]: tables(''),
		})

		expect(result.violations).toEqual([])
	})
})

describe('table-readers (ENT-11)', () => {
	it('refuses a checkIfReadableBy left on an entity, and reads no comment or test', async () => {
		const entity = 'domains/partner/src/entities/partner/partner.entity.ts'
		const result = await findings({
			[entity]:
				'// checkIfReadableBy was here\nexport class Partner {\n  checkIfReadableBy(reader: PartnerReader) {}\n}',
			'domains/partner/src/entities/partner/partner.entity.test.ts':
				'partner.checkIfReadableBy(reader)',
			'domains/partner/src/use-cases/partner/get-partner/get-partner.use-case.ts':
				'export class GetPartnerUseCase {\n  execute() {\n    partner.checkIfReadableBy(reader)\n  }\n}',
		})

		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.line,
				violation.rule,
			]),
		).toEqual([
			[
				entity,
				3,
				'ENT-11',
			],
		])
	})

	it('reads only the tables written in a registry that closes', () => {
		expect(tablesOf('defineDatabaseTables(databaseSchema, {')).toEqual([])
		expect(tablesOf('defineDatabaseTables(databaseSchema)')).toEqual([])
		expect(tablesOf('defineDatabaseTables(databaseSchema, tables)')).toEqual([])
		expect(
			tablesOf(
				'defineDatabaseTables(databaseSchema, { ...shared, invoice: invoiceTable })',
			).map(({ hasReaders, name }) => [
				name,
				hasReaders,
			]),
		).toEqual([
			[
				'invoice',
				false,
			],
		])
	})
})

describe('table-readers · how an operation is reached', () => {
	const EXPORT_PORT = {
		...BILLING,
		'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts':
			controller('Console', 'GetInvoiceUseCase', '@acme/billing'),
		'apps/api/src/controllers/member/event/ticket/ticket.controller.ts':
			controller('Member', 'GetTicketUseCase', '@acme/event'),
		'domains/event/package.json': '{ "name": "@acme/event" }',
		[TABLES]: tables(''),
	}
	const ticket = (...ports: string[]) => ({
		'domains/event/src/use-cases/ticket/get-ticket/get-ticket.use-case.ts': `export class GetTicketUseCase {\n  constructor(${ports.map((port, index) => `@Inject(${port}) private readonly port${index}: Port`).join(', ')}) {}\n}`,
	})
	const reached = async (files: Record<string, string>) =>
		(
			await findings({
				...EXPORT_PORT,
				...files,
			})
		).violations.map(({ message }) => message.slice(0, 48))

	it('follows a port bound with useExisting, past the providers before it, once', async () => {
		expect(
			await reached({
				...ticket('EVENT_INVOICE_PORT', 'EVENT_INVOICE_PORT'),
				'domains/billing/src/billing.module.ts':
					'@Module({\n  providers: [\n    { useFactory: () => ({}), provide: EVENT_INVOICE_PORT, useExisting: GetInvoiceUseCase },\n  ],\n})\nexport class BillingModule {}',
			}),
		).toEqual([
			'table `billing_invoice` is reached by 2 audience',
		])
	})

	it('reaches nothing through a port bound to a value, or in code that never closes', async () => {
		for (const provider of [
			'const binding = { provide: EVENT_INVOICE_PORT, useValue: {} }',
			'const binding = { provide: EVENT_INVOICE_PORT, inject: [] }',
			'provide: EVENT_INVOICE_PORT, useExisting: GetInvoiceUseCase',
			'const binding = { provide: EVENT_INVOICE_PORT, useExisting: GetInvoiceUseCase',
		]) {
			expect(
				await reached({
					...ticket('EVENT_INVOICE_PORT'),
					'domains/billing/src/billing.module.ts': provider,
				}),
			).toEqual([])
		}
	})

	it('walks operations that call each other without going round for ever', async () => {
		const operation = (name: string, other: string, table: string) =>
			`import { ${other}UseCase } from '@acme/billing'\nexport class ${name}UseCase {\n  constructor(\n    @InjectRepository('${table}') private readonly repository: Repository<'${table}'>,\n    private readonly other: ${other}UseCase,\n  ) {}\n}`

		expect(
			await reached({
				...ticket(),
				[GET_INVOICE]: operation('GetInvoice', 'GetSeller', 'billing_invoice'),
				'apps/api/src/controllers/member/event/ticket/ticket.controller.ts':
					controller('Member', 'GetSellerUseCase', '@acme/billing'),
				'domains/billing/src/use-cases/seller/get-seller/get-seller.use-case.ts':
					operation('GetSeller', 'GetInvoice', 'billing_seller'),
			}),
		).toEqual([
			'table `billing_invoice` is reached by 2 audience',
			'table `billing_seller` is reached by 2 audiences',
		])
	})

	it('names no domain from a manifest without a name', async () => {
		expect(
			await reached({
				...ticket(),
				'domains/event/package.json': '{ "private": true }',
				'domains/legacy/package.json': 'not json',
			}),
		).toEqual([])
	})
})
