import { describe, expect, it } from 'vitest'

import { requiredPort } from '@/checks/required-port.js'

const USE_CASE =
	'domains/billing/src/use-cases/refund-request/check-refund-policy/check-refund-policy.use-case.ts'

const run = (files: Record<string, string>) =>
	requiredPort.run({
		changed: [],
		files: Object.keys(files),
		read: async (file) => files[file] ?? '',
		workingDirectory: '/virtual',
	})

const constructorOf = (parameter: string) =>
	`@Injectable()\nexport class CheckRefundPolicyUseCase {\n  constructor(\n${parameter}\n  ) {}\n}\n`

describe('ADP-9 · gate:required-port', () => {
	it('passes a port injected required, and an @Optional() on what is not a port', async () => {
		const result = await run({
			[USE_CASE]: constructorOf(
				'    @Inject(BILLING_REFUND_POLICY_PORT)\n    private readonly billingRefundPolicyPort: BillingRefundPolicyPort,\n    @Optional()\n    @Inject(TestRunMarker)\n    private readonly marker?: TestRunMarker,',
			),
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toBe('1 port injection(s) inspected')
	})

	it('refuses @Optional() before or after the @Inject of a port, a namespaced token too, on the line of the decorator', async () => {
		for (const parameter of [
			'    @Optional()\n    @Inject(BILLING_REFUND_POLICY_PORT)\n    private readonly port?: BillingRefundPolicyPort,',
			'    @Inject(BILLING_REFUND_POLICY_PORT) @Optional()\n    private readonly port?: BillingRefundPolicyPort,',
			'    @Optional() @Inject(tokens.BILLING_REFUND_POLICY_PORT)\n    private readonly port?: BillingRefundPolicyPort,',
		]) {
			const result = await run({
				[USE_CASE]: constructorOf(parameter),
			})

			expect(result.state).toBe('fail')
			expect(result.violations).toEqual([
				expect.objectContaining({
					file: USE_CASE,
					line: 4,
					rule: 'ADP-9',
				}),
			])
			expect(result.violations[0]?.message).toContain(
				'@Optional() on the injection of BILLING_REFUND_POLICY_PORT',
			)
		}
	})

	it('reads the @Optional() of each parameter apart: the required port beside an optional marker passes', async () => {
		const result = await run({
			[USE_CASE]: constructorOf(
				'    @Optional()\n    @Inject(TestRunMarker)\n    private readonly marker?: TestRunMarker,\n    @Inject(BILLING_REFUND_POLICY_PORT)\n    private readonly port: BillingRefundPolicyPort,',
			),
		})

		expect(result.state).toBe('pass')
	})

	it('reads no test, no dist and no comment, and skips a project with no port injection', async () => {
		const optional = constructorOf(
			'    @Optional()\n    @Inject(BILLING_REFUND_POLICY_PORT)\n    private readonly port?: BillingRefundPolicyPort,',
		)
		const result = await run({
			'domains/billing/dist/index.js': optional,
			'domains/billing/src/support/test/checkout.database-case.ts': optional,
			[USE_CASE.replace('.use-case.ts', '.use-case.test.ts')]: optional,
			[USE_CASE]: `// @Optional() @Inject(BILLING_REFUND_POLICY_PORT) was here\n${constructorOf('    private readonly clock: ClockService,')}`,
		})

		expect(result.state).toBe('skipped')
	})
})
