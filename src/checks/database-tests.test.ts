import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	databaseCaseNoIo,
	domainDatabaseTests,
	noIntegrationTestFile,
} from '@/checks/testing.js'

// turystack-proof:pattern-data — the sources below are deliberate violations, held as data so the checks can be proved to fire on them.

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

const TEST = 'domains/billing/src/use-cases/pay-invoice/pay-invoice.test.ts'

const DATABASE_CASES =
	"import { withDatabase } from '@turystack/nestjs-testing/database'\nconst databaseTest = withDatabase({ providers, tables })\n"

async function findingsOf(source: string): Promise<string[]> {
	const result = await databaseCaseNoIo.run(
		contextOf({
			[TEST]: `${DATABASE_CASES}${source}`,
		}),
	)

	return result.violations.map((violation) => violation.message)
}

describe('TST-5 · database cases run the real repository', () => {
	it.each([
		"{ provide: getRepositoryToken('invoice'), useValue: invoiceRepository }",
		"{ provide: getRepositoryToken('invoice'), useFactory: () => invoiceRepository }",
		"{ provide: getRepositoryToken('invoice'), useClass: InMemoryInvoiceRepository }",
		"{ provide: getRepositoryToken('invoice'), useExisting: InMemoryInvoiceRepository }",
		"{ useFactory: () => invoiceRepository, provide: getRepositoryToken('invoice') }",
		".overrideProvider(getRepositoryToken('invoice')).useValue(invoiceRepository)",
		"vi.mock('@turystack/nestjs-database')",
	])('refuses a repository replaced by %s', async (source) => {
		expect(await findingsOf(source)).toEqual([
			expect.stringContaining(
				'beside database cases — they exist to run the real repository',
			),
		])
	})

	it("accepts a port mocked beside the real repository, and the unit cases' fake of the same file", async () => {
		expect(
			await findingsOf(
				"providers: [PayInvoice, { provide: PAYMENT_PORT, useValue: paymentPort }]\nconst invoiceRepository = database.repository('invoice')\nconst unitRepository = fakeRepository<'invoice'>()",
			),
		).toEqual([])
	})

	it('reads no file without database cases', async () => {
		const result = await databaseCaseNoIo.run(
			contextOf({
				[TEST]: "import axios from 'axios'",
			}),
		)

		expect(result.violations).toEqual([])
	})
})

describe('TST-5 · database cases reach no third party', () => {
	it.each([
		"import axios from 'axios'",
		"import fetch from 'node-fetch'",
		"import { request } from 'undici'",
		"import { S3Client } from '@aws-sdk/client-s3'",
		"import Stripe from 'stripe'",
		"import { request } from 'node:https'",
		"const { Client } = require('undici')",
		"const sdk = await import('@aws-sdk/client-sqs')",
		'await fetch(paymentUrl)',
		"await fetch('https://provider.example')",
		"await axios.post('https://provider.example')",
	])('refuses %s', async (source) => {
		expect(await findingsOf(source)).toEqual([
			expect.stringContaining('reaches a real third party'),
		])
	})

	it.each([
		"import type Stripe from 'stripe'",
		"import Stripe from 'stripe'\nvi.mock('stripe')",
		"vi.mock(import('@aws-sdk/client-s3'))\nimport { S3Client } from '@aws-sdk/client-s3'",
		'await paymentPort.fetch(invoiceId)',
		"import { passThroughTransactions } from '@turystack/nestjs-database/testing'",
	])('accepts %s', async (source) => {
		expect(await findingsOf(source)).toEqual([])
	})
})

describe('TST-10 · a domain with a repository has database cases', () => {
	const WITH_REPOSITORY = {
		'domains/billing/src/use-cases/pay-invoice/pay-invoice.test.ts': `${DATABASE_CASES}databaseTest('pays', async () => {})`,
		'domains/billing/src/use-cases/pay-invoice/pay-invoice.ts':
			"@InjectRepository('invoice') private readonly invoiceRepository",
	}

	it('refuses a domain whose config creates no test database', async () => {
		const result = await domainDatabaseTests.run(
			contextOf({
				...WITH_REPOSITORY,
				'domains/billing/vitest.config.ts':
					"export default backend({ setupFiles: ['./vitest.setup.ts'] })",
			}),
		)

		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.message,
			]),
		).toEqual([
			[
				'domains/billing/vitest.config.ts',
				expect.stringContaining('runs no global setup that calls testDatabase'),
			],
		])
	})

	const CREATES_DATABASE = {
		'domains/billing/vitest.config.ts':
			"export default backend({ globalSetup: ['./vitest.global.ts'] })",
		'domains/billing/vitest.global.ts':
			'export const { setup, teardown } = testDatabase({ migrationsFolder })',
	}

	async function findingsOf(files: Record<string, string>) {
		const result = await domainDatabaseTests.run(
			contextOf({
				...CREATES_DATABASE,
				...files,
			}),
		)

		return result.violations.map((violation) => [
			violation.file,
			violation.message,
		])
	}

	it('refuses a use-case whose own test fakes every table', async () => {
		expect(
			await findingsOf({
				...WITH_REPOSITORY,
				'domains/billing/src/use-cases/pay-invoice/pay-invoice.test.ts':
					"const invoiceRepository = fakeRepository<'invoice'>()",
			}),
		).toEqual([
			[
				'domains/billing/src/use-cases/pay-invoice/pay-invoice.ts',
				expect.stringContaining(
					'injects a repository and its pay-invoice.test.ts has no database cases',
				),
			],
		])
	})

	it('refuses a use-case with no database case of its own, though a sibling has them', async () => {
		expect(
			await findingsOf({
				...WITH_REPOSITORY,
				'domains/billing/src/orchestrators/refund-invoice/refund-invoice.orchestrator.test.ts':
					"it('refunds', async () => {})",
				'domains/billing/src/orchestrators/refund-invoice/refund-invoice.orchestrator.ts':
					"@InjectRepository('refund') private readonly refundRepository",
				'domains/billing/src/use-cases/void-invoice/void-invoice.use-case.test.ts':
					"const invoiceRepository = fakeRepository<'invoice'>()",
				'domains/billing/src/use-cases/void-invoice/void-invoice.use-case.ts':
					"@InjectRepository('invoice') private readonly invoiceRepository",
			}),
		).toEqual([
			[
				'domains/billing/src/orchestrators/refund-invoice/refund-invoice.orchestrator.ts',
				expect.stringContaining('has no database cases'),
			],
			[
				'domains/billing/src/use-cases/void-invoice/void-invoice.use-case.ts',
				expect.stringContaining(
					'its void-invoice.use-case.test.ts has no database cases',
				),
			],
		])
	})

	it.each([
		[
			'declared and never called',
			`${DATABASE_CASES}it('pays', async () => {})`,
		],
		[
			'every case skipped',
			`${DATABASE_CASES}databaseTest.skip('pays', async () => {})\ndatabaseTest.todo('refunds')`,
		],
		[
			'set up without the import',
			"const databaseTest = withDatabase({ providers, tables })\ndatabaseTest('pays', async () => {})",
		],
	])('refuses database cases %s', async (_, test) => {
		expect(
			await findingsOf({
				...WITH_REPOSITORY,
				'domains/billing/src/use-cases/pay-invoice/pay-invoice.test.ts': test,
			}),
		).toEqual([
			[
				'domains/billing/src/use-cases/pay-invoice/pay-invoice.ts',
				expect.stringContaining('has no database cases'),
			],
		])
	})

	it.each([
		"databaseTest('pays', async () => {})",
		"databaseTest.only('pays', async () => {})",
		"databaseTest.each([1, 2])('pays %s', async () => {})",
		'databaseTest.for([1, 2])(`pays %s`, async () => {})',
		'databaseTest(\n  `pays`,\n  { meta: { committed: true } },\n  async () => {},\n)',
	])('accepts a use-case whose own test runs %s', async (call) => {
		expect(
			await findingsOf({
				...WITH_REPOSITORY,
				'domains/billing/src/use-cases/pay-invoice/pay-invoice.test.ts': `${DATABASE_CASES}${call}`,
			}),
		).toEqual([])
	})

	it('leaves an operation with no test of its own to business-file-tested', async () => {
		expect(
			await findingsOf({
				...WITH_REPOSITORY,
				'domains/billing/src/use-cases/pay-invoice/pay-invoice.test.ts': `${DATABASE_CASES}databaseTest('pays', async () => {})`,
				'domains/billing/src/use-cases/void-invoice/void-invoice.use-case.ts':
					"@InjectRepository('invoice') private readonly invoiceRepository",
			}),
		).toEqual([])
	})

	it('refuses a domain whose only repository is outside an operation and whose tests fake every table', async () => {
		expect(
			await findingsOf({
				'domains/billing/src/support/billing.seed.test.ts':
					"const invoiceRepository = fakeRepository<'invoice'>()",
				'domains/billing/src/support/billing.seed.ts':
					"@InjectRepository('invoice') private readonly invoiceRepository",
			}),
		).toEqual([
			[
				'domains/billing/src/support/billing.seed.ts',
				expect.stringContaining('no test file has database cases'),
			],
		])
	})

	it('accepts database cases and the config that creates their database', async () => {
		const result = await domainDatabaseTests.run(
			contextOf({
				...WITH_REPOSITORY,
				'domains/billing/vitest.config.ts':
					"export default backend({\n  globalSetup: [\n    './vitest.global.ts',\n  ],\n})",
				'domains/billing/vitest.global.ts':
					'export const { setup, teardown } = testDatabase({ migrationsFolder })',
			}),
		)

		expect(result.state).toBe('pass')
	})
})

describe('TST-L1 · no integration-level test file', () => {
	it('refuses an integration test file and an integration config, and nothing else', async () => {
		const result = await noIntegrationTestFile.run(
			contextOf({
				'domains/billing/src/a/a.int.test.ts': '',
				'domains/billing/src/a/a.integration.test.ts': '',
				'domains/billing/src/a/a.test.ts': '',
				'domains/billing/src/a/a.ts': '',
				'domains/billing/src/integration/integration.ts': '',
				'domains/billing/vitest.config.ts': '',
				'domains/billing/vitest.global.ts': '',
				'domains/billing/vitest.integration.config.ts': '',
				'domains/billing/vitest.integration.global.ts': '',
			}),
		)

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'domains/billing/src/a/a.int.test.ts',
			'domains/billing/src/a/a.integration.test.ts',
			'domains/billing/vitest.integration.config.ts',
			'domains/billing/vitest.integration.global.ts',
		])
	})
})
