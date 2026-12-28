import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { noDummyWriteLock } from '@/checks/dummy-write-lock.js'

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

const USE_CASE = 'domains/billing/src/use-cases/invoice/x/x.use-case.ts'

async function findings(source: string, file = USE_CASE) {
	const result = await noDummyWriteLock.run(
		contextOf({
			[file]: source,
		}),
	)

	return result.violations.map((violation) => [
		violation.rule,
		violation.line,
	])
}

describe('no-dummy-write-lock', () => {
	it('refuses an updated_at-only write by predicate and by key, and the event it publishes', async () => {
		expect(
			await findings(
				'async execute(input) {\n  await this.invoiceRepository.updateMany({ where, data: { updated_at: now } })\n  await this.invoiceRepository.updateById(input.invoice_id, { updated_at })\n  this.publisherService.publish(InvoiceTouched, payload)\n}',
			),
		).toEqual([
			[
				'REP-11',
				2,
			],
			[
				'REP-11',
				3,
			],
			[
				'EVT-13',
				4,
			],
		])
	})

	it('names only the dummy when the operation also makes a real write', async () => {
		expect(
			await findings(
				"async execute(input) {\n  await this.invoiceRepository.updateMany({ data: { updated_at: now }, where })\n  await this.invoiceRepository.updateById(input.invoice_id, { status: 'void' })\n  this.publisherService.publish(InvoiceVoided, payload)\n}",
			),
		).toEqual([
			[
				'REP-11',
				2,
			],
		])
	})

	it('passes a real write that also stamps updated_at, a spread, a lock read and a test', async () => {
		expect(
			await findings(
				"async execute(input) {\n  await this.invoiceRepository.findMany({ lock: 'update', where })\n  await this.invoiceRepository.updateById(id, { status: 'paid', updated_at: now })\n  await this.invoiceRepository.updateMany({ data: { ...changes }, where })\n  // updateMany({ data: { updated_at: now } }) in a comment\n  this.publisherService.publish(InvoicePaid, payload)\n}",
			),
		).toEqual([])
		expect(
			await findings(
				'await this.invoiceRepository.updateMany({ data: { updated_at: now }, where })',
				'domains/billing/src/use-cases/invoice/x/x.use-case.test.ts',
			),
		).toEqual([])
	})

	it('judges only data it can read: a variable, or options built elsewhere, is no dummy', async () => {
		expect(
			await findings(
				'async execute(input) {\n  await this.invoiceRepository.updateById(input.invoice_id, changes)\n  await this.invoiceRepository.updateMany(options)\n  await this.invoiceRepository.updateMany({ where })\n}',
			),
		).toEqual([])
	})
})
