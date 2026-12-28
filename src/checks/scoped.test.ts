import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { noRuleInUseCase } from '@/checks/scoped.js'

// turystack-proof:pattern-data — the dirty files below are deliberate violations, held as data so the check can be proved to fire on them.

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

const RULE = 'if (invitation.status !== "pending") { throw new Error("x") }'

describe('no-rule-in-use-case reads the use-case tree the skill lays out', () => {
	it('inspects use-cases/{context}/{operation}/{operation}.ts and finds the rule there', async () => {
		const result = await noRuleInUseCase.run(
			contextOf({
				'domains/iam/src/use-cases/invitation/renew-invitation/renew-invitation.ts':
					RULE,
			}),
		)

		expect(result.state).toBe('fail')
		expect(result.violations.map((violation) => violation.file)).toEqual([
			'domains/iam/src/use-cases/invitation/renew-invitation/renew-invitation.ts',
		])
	})

	it('reads an orchestrator the same way: a rule copied there holds for one path too', async () => {
		const result = await noRuleInUseCase.run(
			contextOf({
				'domains/iam/src/orchestrators/invitation/resend-invitation/resend-invitation.ts':
					RULE,
			}),
		)

		expect(result.state).toBe('fail')
	})

	it.each([
		'if (input.plan !== undefined) { check(input.plan) }',
		"if (result.status === 'rejected') { log(result.reason) }",
		"if (status === undefined || status.operator === 'present') { return all }",
	])(
		'leaves a condition that decides nothing about the domain: %s',
		async (source) => {
			const result = await noRuleInUseCase.run(
				contextOf({
					'domains/iam/src/use-cases/invitation/list-invitations/list-invitations.ts':
						source,
				}),
			)

			expect(result.state).toBe('pass')
		},
	)

	it('still finds the rule beside a presence check, and after an innocent condition', async () => {
		const result = await noRuleInUseCase.run(
			contextOf({
				'domains/iam/src/use-cases/a/first/first.ts':
					"if (row.status !== undefined && row.status !== 'pending') { refuse() }",
				'domains/iam/src/use-cases/a/second/second.ts':
					'if (plan !== undefined) { use(plan) }\nif (balance.total < amount) { refuse() }',
			}),
		)

		expect(result.violations.map(({ line }) => line)).toEqual([
			1,
			2,
		])
	})

	it('leaves the operation folder’s other files alone: types, barrel, tests', async () => {
		const result = await noRuleInUseCase.run(
			contextOf({
				'domains/iam/src/use-cases/invitation/renew-invitation/index.ts': RULE,
				'domains/iam/src/use-cases/invitation/renew-invitation/renew-invitation.test.ts':
					RULE,
				'domains/iam/src/use-cases/invitation/renew-invitation/renew-invitation.types.ts':
					RULE,
			}),
		)

		expect(result.state).toBe('skipped')
	})
})
