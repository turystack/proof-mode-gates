import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { actionOutcome } from '@/checks/action-outcome.js'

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
	'apps/api/src/controllers/auth/iam/session/session.controller.contract.ts'

async function findings(files: Record<string, string>) {
	const result = await actionOutcome.run(contextOf(files))

	return result.violations.map(
		(violation) => `${violation.file}:${violation.line} ${violation.message}`,
	)
}

describe('action-outcome', () => {
	it('names a hand-declared redirect_to in contracts and domain schemas, and a sent boolean in contracts only', async () => {
		const found = await findings({
			[CONTRACT]:
				'export const signInResponse = z.object({\n  redirect_to: z.string(),\n})\nexport const requestCodeResponse = z.object({\n  sent: z.boolean().meta({ example: true }),\n})',
			'domains/iam/src/entities/otp/otp.schema.ts':
				'export const otpSentSchema = z.object({ sent: z.literal(true), redirect_to: UrlSchema() })',
		})

		expect(found).toEqual([
			expect.stringMatching(
				/session\.controller\.contract\.ts:2 names `redirect_to`/,
			),
			expect.stringMatching(
				/session\.controller\.contract\.ts:5 answers `sent`/,
			),
			expect.stringMatching(/otp\.schema\.ts:1 names `redirect_to`/),
		])
	})

	it('names a mock answering redirect_to, the removed OAuth schema and a controller answering redirect_to', async () => {
		const found = await findings({
			[CONTRACT]:
				"import { redirectResponseSchema } from '@turystack/nestjs-oauth/contract'\nexport const SIGNED_IN = { redirect_to: CALLBACK + `?code=design` }\nexport const signInRoute = defineRoute({ response: redirectResponseSchema, mocks: { default: SIGNED_IN } })",
			'apps/api/src/controllers/auth/iam/session/session.controller.ts':
				'export class SessionController {\n  @Route({ responses: { 200: nextActionResponseSchema } })\n  async signIn() {\n    return { redirect_to: await this.oauth.completeAuthorization(id, userId) }\n  }\n}',
		})

		expect(found).toEqual([
			expect.stringMatching(
				/session\.controller\.contract\.ts:1 uses `redirectResponseSchema`, which @turystack\/nestjs-oauth 2 removed/,
			),
			expect.stringMatching(
				/session\.controller\.contract\.ts:2 names `redirect_to`/,
			),
			expect.stringMatching(
				/session\.controller\.contract\.ts:3 uses `redirectResponseSchema`/,
			),
			expect.stringMatching(/session\.controller\.ts:4 names `redirect_to`/),
		])
	})

	it('leaves next_action, sent data, property reads, comments and strings alone', async () => {
		expect(
			await findings({
				[CONTRACT]:
					"import { nextActionResponseSchema } from '@turystack/nestjs-oauth/contract'\n// redirect_to: z.string() was the old shape, redirectResponseSchema too\nexport const SIGNED_IN = { next_action: { type: 'redirect', url: CALLBACK + `?code=design` }, sent: true }\nexport const copy = 'sent: z.boolean(), redirect_to: x'\nexport const legacy = body.redirect_to\nexport const signInRoute = defineRoute({ response: nextActionResponseSchema, mocks: { default: SIGNED_IN } })\nexport const dispatchResponse = z.object({ dispatch: CodeDispatchSchema(), next_action: NextActionSchema([RedirectNextActionSchema()], { id: 'RequestCodeNextAction' }).optional() })",
			}),
		).toEqual([])
	})

	it('refuses required_actions declared nullable or answered null, as next_action', async () => {
		const found = await findings({
			[CONTRACT]:
				'export const profileResponse = z.object({\n  required_actions: organizationRequiredActionsSchema.nullable(),\n})\nexport const fine = z.object({ required_actions: organizationRequiredActionsSchema.optional() })\nexport const PROFILE = { required_actions: null }',
		})

		expect(found).toEqual([
			expect.stringMatching(
				/session\.controller\.contract\.ts:2 declares `required_actions` nullable/,
			),
			expect.stringMatching(
				/session\.controller\.contract\.ts:5 answers `required_actions: null`/,
			),
		])
	})

	it('refuses a nullable next_action schema, read on its own chain only', async () => {
		const found = await findings({
			[CONTRACT]:
				'export const resetResponse = z.object({\n  next_action: signInResponse.shape.next_action.nullable(),\n})\nexport const otherResponse = z.object({ next_action: z.nullable(redirectSchema) })\nexport const fineResponse = z.object({\n  next_action: z.object({ url: z.string().nullable() }).optional(),\n})',
			'domains/iam/src/entities/session/session.schema.ts':
				'export const sessionStepSchema = z.object({ next_action: RedirectNextActionSchema().nullish() })',
		})

		expect(found).toEqual([
			expect.stringMatching(
				/session\.controller\.contract\.ts:2 declares `next_action` nullable/,
			),
			expect.stringMatching(
				/session\.controller\.contract\.ts:4 declares `next_action` nullable/,
			),
			expect.stringMatching(/session\.schema\.ts:1 declares `next_action`/),
		])
	})

	it('refuses an answer writing next_action: null or required_actions: [] in contracts, their mocks, controllers and domain sources', async () => {
		const found = await findings({
			[CONTRACT]:
				"export const RESET = {\n  next_action: null,\n  required_actions: [],\n}\nexport const SIGNED_UP = { required_actions: [\n  { kind: 'organization_setup' },\n] }",
			'apps/api/src/controllers/auth/iam/password/password.controller.ts':
				'export class PasswordController {\n  async reset() {\n    return { ...result, next_action: null, required_actions: [ ] }\n  }\n}',
			'domains/iam/src/orchestrators/session/complete-sign-in/complete-sign-in.orchestrator.ts':
				"return {\n  next_action: { type: 'redirect', url },\n  required_actions: [],\n}",
			'domains/iam/src/testing/fixtures.ts':
				'export const X = { next_action: null }',
			'domains/iam/src/use-cases/organization/find-required-actions/find-required-actions.use-case.ts':
				"// required_actions: [] was the old answer\nconst copy = 'next_action: null'\nreturn required.length > 0 ? { required_actions: required } : {}",
			'domains/iam/src/use-cases/x/x.use-case.test.ts':
				'expect(result).toEqual({ required_actions: [] })',
		})

		expect(found).toEqual([
			expect.stringMatching(
				/session\.controller\.contract\.ts:2 answers `next_action: null`/,
			),
			expect.stringMatching(
				/session\.controller\.contract\.ts:3 answers `required_actions: \[\]`/,
			),
			expect.stringMatching(
				/password\.controller\.ts:3 answers `next_action: null`/,
			),
			expect.stringMatching(
				/password\.controller\.ts:3 answers `required_actions: \[\]`/,
			),
			expect.stringMatching(
				/complete-sign-in\.orchestrator\.ts:3 answers `required_actions: \[\]`/,
			),
		])
	})

	it('refuses a 202 that is not an async operation, read one definition deep', async () => {
		const found = await findings({
			[CONTRACT]:
				"const exportResponse = z.object({ ok: z.boolean() })\nexport const exportRoute = defineRoute({\n  method: 'POST',\n  status: 202,\n  response: exportResponse,\n})\nconst operationResponse = AsyncOperationSchema()\nexport const importRoute = defineRoute({ method: 'POST', status: 202, response: operationResponse })\nexport const inlineRoute = defineRoute({ method: 'POST', status: 202, response: AsyncOperationSchema() })\nexport const okRoute = defineRoute({ method: 'POST', status: 201, response: exportResponse })",
		})

		expect(found).toEqual([
			expect.stringMatching(
				/:4 answers 202 without `AsyncOperationSchema\(\)`/,
			),
		])
	})

	it('refuses a controller answering 202 when its contract has no operation', async () => {
		const controller =
			'apps/api/src/controllers/console/report/report/report.controller.ts'
		const found = await findings({
			[controller]:
				'export class ReportController {\n  @HttpCode(HttpStatus.ACCEPTED)\n  @Route({ responses: { 202: reportResponse } })\n  generate() {}\n}',
			'apps/api/src/controllers/console/report/report/report.controller.contract.ts':
				'export const reportResponse = z.object({ queued: z.boolean() })',
		})

		expect(found).toEqual([
			expect.stringMatching(/report\.controller\.ts:2 answers 202/),
			expect.stringMatching(/report\.controller\.ts:3 documents a 202/),
		])
		expect(
			await findings({
				[controller]:
					'export class ReportController {\n  @HttpCode(202)\n  generate() {}\n}',
				'apps/api/src/controllers/console/report/report/report.controller.contract.ts':
					'export const reportResponse = AsyncOperationSchema()',
			}),
		).toEqual([])
	})

	it('reads no test, mock or e2e and skips a project with nothing to read', async () => {
		const result = await actionOutcome.run(
			contextOf({
				'apps/api/e2e/console/x.e2e.test.ts': 'redirect_to: z.string()',
				'apps/api/src/controllers/x/x.controller.contract.test.ts':
					'z.object({ sent: z.boolean() })',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})
