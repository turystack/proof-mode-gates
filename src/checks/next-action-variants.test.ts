import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { nextActionVariants } from '@/checks/next-action-variants.js'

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

const CONTRACT =
	'apps/api/src/controllers/member/sea/sea-session/sea-session.controller.contract.ts'
const SCHEMA = 'domains/iam/src/entities/organization/organization.schema.ts'

async function findings(files: Record<string, string>) {
	const result = await nextActionVariants.run(contextOf(files))

	return result.violations.map(
		(violation) => `${violation.file}:${violation.line} ${violation.message}`,
	)
}

describe('next-action-variants', () => {
	it('refuses the old generic union, with no argument or an object first', async () => {
		const found = await findings({
			[CONTRACT]:
				"export const a = z.object({ next_action: NextActionSchema().optional() })\nexport const b = NextActionSchema({ origins: ['console'], extra: [] })\nexport const c = NextActionSchema(\n  {\n    origins,\n  },\n)",
		})

		expect(found).toEqual([
			expect.stringMatching(/:1 calls `NextActionSchema\(\)` in its old form/),
			expect.stringMatching(/:2 calls `NextActionSchema\(\)` in its old form/),
			expect.stringMatching(/:3 calls `NextActionSchema\(\)` in its old form/),
		])
	})

	it('refuses a list naming the three built-in steps together, not two of them', async () => {
		const found = await findings({
			[CONTRACT]:
				"export const every = NextActionSchema(\n  [\n    RedirectNextActionSchema({ origins }),\n    ExternalLinkNextActionSchema(),\n    ChallengeNextActionSchema(),\n  ],\n  { id: 'EveryNextAction' },\n)\nexport const two = NextActionSchema([RedirectNextActionSchema(), ChallengeNextActionSchema()], { id: 'SignInNextAction' })",
		})

		expect(found).toEqual([
			expect.stringMatching(
				/:1 lists `RedirectNextActionSchema`, `ExternalLinkNextActionSchema` and `ChallengeNextActionSchema` together/,
			),
		])
	})

	it('refuses a variant factory without an id, an id only inside the shape included', async () => {
		const found = await findings({
			[SCHEMA]:
				"export const setup = RequiredActionSchema('organization_setup')\nexport const terms = RequiredActionSchema('accept_terms', { description: 'x', shape: { id: z.string() } })\nexport const list = RequiredActionsSchema([setup, terms])\nexport const inspection = NextActionVariantSchema('inspection_required', { sea_session_id: z.string() }, { description: 'x' })\nexport const fine = RequiredActionSchema('x', { id: 'XRequiredAction' })\nexport const opaque = RequiredActionSchema('y', options)\nexport const spread = RequiredActionsSchema([fine], { ...base })",
		})

		expect(found).toEqual([
			expect.stringMatching(
				/:1 calls `RequiredActionSchema\(` without an `id` — a variant without a registered id/,
			),
			expect.stringMatching(
				/:2 calls `RequiredActionSchema\(` without an `id`/,
			),
			expect.stringMatching(
				/:3 calls `RequiredActionsSchema\(` without an `id`/,
			),
			expect.stringMatching(
				/:4 calls `NextActionVariantSchema\(` without an `id`/,
			),
		])
	})

	it('refuses a variant written in place in the list without .meta({ id })', async () => {
		const found = await findings({
			[CONTRACT]:
				"export const next = NextActionSchema([\n  RedirectNextActionSchema(),\n  z.object({ type: z.literal('inspection_required'), url: z.url() }),\n  z.object({ type: z.literal('payment') }).meta({ id: 'PaymentNextAction' }),\n], { id: 'SeaSessionNextAction' })",
			[SCHEMA]:
				"export const list = RequiredActionsSchema([\n  z.object({ kind: z.literal('organization_setup') }).meta({ description: 'x' }),\n  z.object({ label: z.string() }),\n], { id: 'OrganizationRequiredActions' })",
		})

		expect(found).toEqual([
			expect.stringMatching(
				/sea-session\.controller\.contract\.ts:3 writes a variant in place/,
			),
			expect.stringMatching(
				/organization\.schema\.ts:2 writes a variant in place/,
			),
		])
	})

	it('leaves the new API, the built-ins alone, comments, strings, tests and other files alone', async () => {
		expect(
			await findings({
				[CONTRACT]:
					"// NextActionSchema() was the generic union\nconst copy = 'RequiredActionSchema(x)'\nexport const next = NextActionSchema([RedirectNextActionSchema(), seaSessionInspectionRequiredNextActionSchema], { id: 'SeaSessionNextAction' })\nexport const redirect = RedirectNextActionSchema({ origins: ['console'] })\nexport const inspection = NextActionVariantSchema('inspection_required', shape, { id: 'SeaSessionInspectionRequiredNextAction' })",
				'apps/api/src/controllers/x/x.controller.contract.test.ts':
					'NextActionSchema()',
				'apps/api/src/controllers/x/x.controller.ts': 'NextActionSchema()',
				'domains/iam/src/use-cases/x/x.use-case.ts':
					"RequiredActionSchema('x')",
				'packages/contract/src/next.ts':
					"export const step = NextActionSchema([ChallengeNextActionSchema({ id: 'X' })], { id: 'Y' })",
			}),
		).toEqual([])
	})

	it('reads the packages too, and skips a project with nothing to read', async () => {
		expect(
			await findings({
				'packages/contract/src/next.ts':
					'export const step = NextActionSchema()',
			}),
		).toEqual([
			expect.stringMatching(/packages\/contract\/src\/next\.ts:1 calls/),
		])

		const result = await nextActionVariants.run(
			contextOf({
				'apps/api/e2e/x.e2e.test.ts': 'NextActionSchema()',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})
