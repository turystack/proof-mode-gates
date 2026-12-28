import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { retryAfterGate } from '@/checks/retry-after.js'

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

const CATALOGUE =
	"export const iamExceptions = createExceptions((builder) =>\n  builder.module('iam', {\n    conflict: ['already_registered'],\n    tooManyRequests: [\n      'otp_limit_exceeded',\n      'sign_in_locked',\n    ],\n  }),\n)"

async function findings(files: Record<string, string>) {
	const result = await retryAfterGate.run(contextOf(files))

	return result.violations.map(
		(violation) => `${violation.file}:${violation.line} ${violation.message}`,
	)
}

describe('retry-after', () => {
	it('names a catalogue 429 and a bare TooManyRequestsError thrown without a wait', async () => {
		const found = await findings({
			'domains/iam/src/entities/otp/otp.entity.ts':
				"throw new iamExceptions.otpLimitExceeded()\nthrow new iamExceptions.signInLocked({ user_id })\nthrow new iamExceptions.alreadyRegistered()\nthrow new TooManyRequestsError('Slow down')",
			'domains/iam/src/support/iam.exceptions.ts': CATALOGUE,
		})

		expect(found).toEqual([
			expect.stringMatching(/otp\.entity\.ts:4 throws a 429/),
			expect.stringMatching(
				/otp\.entity\.ts:1 throws `iamExceptions\.otpLimitExceeded`/,
			),
			expect.stringMatching(
				/otp\.entity\.ts:2 throws `iamExceptions\.signInLocked`/,
			),
		])
	})

	it('passes a throw that carries retryAfter, the library error, mentions and tests', async () => {
		expect(
			await findings({
				'apps/api/src/controllers/auth/iam/session/session.controller.contract.ts':
					'export const signInRoute = defineRoute({ exceptions: [iamExceptions.signInLocked], mocks: { rate_limited: iamExceptions.signInLocked } })',
				'domains/iam/src/entities/otp/otp.entity.ts':
					"throw new iamExceptions.otpLimitExceeded({ ...retryAfter(this.lockedUntil) })\nthrow new TooManyRequestsError('Slow down', retryAfter(30))\nthrow new RateLimitExceededError(key)\n// throw new iamExceptions.signInLocked()\nconst copy = 'new TooManyRequestsError()'",
				'domains/iam/src/entities/user/user.entity.test.ts':
					'throw new iamExceptions.signInLocked()',
				'domains/iam/src/support/iam.exceptions.ts': CATALOGUE,
			}),
		).toEqual([])
	})

	it('follows a catalogue of several modules', async () => {
		expect(
			await findings({
				'domains/billing/src/support/billing.exceptions.ts':
					"export const billingExceptions = createExceptions((builder) => ({\n  billing: builder.module('billing', { tooManyRequests: ['checkout_throttled'] }),\n}))",
				'domains/billing/src/use-cases/checkout.use-case.ts':
					'throw new billingExceptions.billing.checkoutThrottled()',
			}),
		).toEqual([
			expect.stringMatching(
				/checkout\.use-case\.ts:1 throws `billingExceptions\.checkoutThrottled`/,
			),
		])
	})

	it('reads a throw whose call never closes to the end of the file', async () => {
		expect(
			await findings({
				'domains/iam/src/entities/otp/otp.entity.ts':
					"throw new TooManyRequestsError('Slow down', retryAfter(30)",
				'domains/iam/src/entities/user/user.entity.ts':
					"throw new TooManyRequestsError('Slow down'",
			}),
		).toEqual([
			expect.stringMatching(/user\.entity\.ts:1 throws a 429/),
		])
	})

	it('reads the codes of a catalogue that never closes', async () => {
		expect(
			await findings({
				'domains/iam/src/entities/otp/otp.entity.ts':
					'throw new iamExceptions.signInLocked()',
				'domains/iam/src/support/iam.exceptions.ts':
					"export const iamExceptions = createExceptions((builder) => builder.module('iam', { tooManyRequests: ['sign_in_locked'",
			}),
		).toHaveLength(1)
	})

	it('has no 429 to look for in a catalogue whose list is empty', async () => {
		expect(
			await findings({
				'domains/iam/src/entities/otp/otp.entity.ts':
					'throw new iamExceptions.alreadyRegistered()',
				'domains/iam/src/support/iam.exceptions.ts':
					"export const iamExceptions = createExceptions((builder) => builder.module('iam', { tooManyRequests: [] }))",
			}),
		).toEqual([])
	})
})
