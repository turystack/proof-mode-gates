import { describe, expect, it } from 'vitest'

import { controllerReader } from '@/checks/controller-reader.js'

async function findings(files: Record<string, string>) {
	const result = await controllerReader.run({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})

	return result.violations.map((violation) => [
		violation.file,
		violation.line,
		violation.message.split(' — ')[0],
	])
}

const CONTROLLER =
	'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts'

describe('controller-reader (UC-14)', () => {
	it('refuses systemReader() and readerSchema in a controller, its import aside', async () => {
		expect(
			await findings({
				[CONTROLLER]: [
					"import { readerSchema, systemReader } from '@turystack/nestjs-context'",
					'export class InvoiceConsoleController {',
					'  read() {',
					'    return this.getInvoice.execute({ invoice_id }, { reader: systemReader() })',
					'  }',
					'  list(body) {',
					'    return this.listInvoices.execute({}, { reader: readerSchema.parse(body.reader) })',
					'  }',
					'}',
				].join('\n'),
			}),
		).toEqual([
			[
				CONTROLLER,
				4,
				'`systemReader()` in a controller',
			],
			[
				CONTROLLER,
				7,
				'`readerSchema` in a controller',
			],
		])
	})

	it('accepts readerFromContext and externalReaderSchema, a comment and a string', async () => {
		expect(
			await findings({
				[CONTROLLER]: [
					"import { externalReaderSchema, readerFromContext } from '@turystack/nestjs-context'",
					'// never systemReader() here',
					'export class InvoiceConsoleController {',
					'  read(body) {',
					"    const note = 'readerSchema'",
					"    return this.getInvoice.execute({ invoice_id }, { reader: body.reader ? externalReaderSchema.parse(body.reader) : readerFromContext(this.context.get(), 'team') })",
					'  }',
					'}',
				].join('\n'),
			}),
		).toEqual([])
	})

	it('reads neither a worker nor a controller test', async () => {
		const call = 'execute({}, { reader: systemReader() })'

		expect(
			await findings({
				'apps/api/src/controllers/console/billing/invoice/invoice.controller.test.ts':
					call,
				'apps/workers/src/domains/billing/schedulers/mark-overdue.handler.ts':
					call,
			}),
		).toEqual([])
	})
})
