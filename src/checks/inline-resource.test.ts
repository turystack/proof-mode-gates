import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { inlineResource } from '@/checks/inline-resource.js'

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
	'apps/api/src/controllers/console/partner/partner/partner.controller.contract.ts'

async function findings(source: string, file = CONTRACT) {
	const result = await inlineResource.run(
		contextOf({
			[file]: source,
		}),
	)

	return result.violations.map(
		(violation) => `${violation.line} ${violation.message}`,
	)
}

function route(response: string, method = 'POST', path = 'partners') {
	return `defineRoute({\n  method: '${method}',\n  path: '${path}',\n  response: ${response},\n})`
}

describe('inline-resource', () => {
	it('refuses a response wrapping the resource and its relation side by side, through an extend and a meta', async () => {
		const found = await findings(
			[
				'const partnerSetupResult = z',
				'  .object({',
				"    partner: partnerItem.meta({ description: 'The partner just signed up' }),",
				'    location: partnerLocationSchema.pick({ partner_location_id: true }),',
				'  })',
				"  .meta({ id: 'CreatedPartner' })",
				'export const completedOrganizationSetupResponse = partnerSetupResult',
				'  .extend({ required_actions: organizationRequiredActionsSchema })',
				"  .meta({ id: 'CompletedOrganizationSetup' })",
				`export const routes = [${route('completedOrganizationSetupResponse')}, ${route('partnerSetupResult')}]`,
			].join('\n'),
		)

		expect(found).toEqual([
			'13 answers the resource wrapped in `{ partner, location }` — a response is the resource itself at the root, its relations nested by name (`{ ...partner, location: {...} }`), CTL-19; only GET profile is a composite',
			expect.stringMatching(/^17 answers the resource wrapped in/),
		])
	})

	it('refuses an inline wrapper, a single-entity wrapper and a plural list of a relation', async () => {
		const found = await findings(
			[
				route(
					'z.object({ partner: partnerItem, locations: z.array(partnerLocationResponse) })',
				),
				route(
					'z.object({ user: userSchema.nullable() })',
					'GET',
					'users/{user_id}',
				),
				route(
					'z.object({ partner, categories: categoryItem.array(), warnings: WarningsSchema() })',
				),
			].join('\n'),
		)

		expect(found).toEqual([
			expect.stringMatching(/^4 .*`\{ partner, locations \}`/),
			expect.stringMatching(/^9 .*`\{ user \}`/),
			expect.stringMatching(/^14 .*`\{ partner, categories \}`/),
		])
	})

	it('leaves the GET profile composite alone, but not another method on it', async () => {
		const profile =
			'z.object({ user: userSchema.pick({ user_id: true }), organization: organizationSchema })'

		expect(await findings(route(profile, 'GET', 'profile'))).toEqual([])
		expect(await findings(route(profile, 'PATCH', 'profile'))).toEqual([
			expect.stringMatching(/^4 .*`\{ user, organization \}`/),
		])
		expect(await findings(route(profile, 'GET', 'profile/sessions'))).toEqual([
			expect.stringMatching(/^4 /),
		])
	})

	it('leaves lists, groupings, resources with nested relations and outcome-only answers alone', async () => {
		expect(
			await findings(
				[
					'const partnerListResponse = z.object({ data: z.array(partnerItem), meta: listMetaSchema })',
					'const alertListResponse = z.object({ data: z.array(alertItem).meta({ description: "x" }) })',
					'const boardResponse = z.object({ to_do: z.array(cardResponse), done: z.array(cardResponse) })',
					'const partnerResponse = partnerItem.extend({ location: partnerLocationSchema.pick({ partner_location_id: true }) })',
					'const createdLocation = z.object({ partner_id: partnerSchema.shape.partner_id, location: partnerLocationSchema })',
					'const nextStep = z.object({ next_action: seaSessionNextAction.optional() })',
					'const inlineWrapper = z.object({ partner: z.object({ name: z.string() }) })',
					'const statusOnly = z.object({ status: organizationSchema.shape.status })',
					route('partnerListResponse', 'GET'),
					route('alertListResponse', 'GET', 'alerts'),
					route('boardResponse', 'GET', 'board'),
					route('partnerResponse'),
					route('createdLocation'),
					route('nextStep'),
					route('inlineWrapper'),
					route('statusOnly'),
					route('PaginatedResponseSchema(partnerItem)', 'GET'),
					route('importedEnvelope', 'GET'),
					route('z.object({ partner: partnerItem }).pick({ partner: true })'),
					route('importedBase.extend({ location: partnerLocationSchema })'),
					route(
						'z.object({ ...partnerItem.shape, location: partnerLocationSchema })',
					),
				].join('\n'),
			),
		).toEqual([])
	})

	it('counts a …Schema as an entity only when its stem is an entity folder of the project', async () => {
		const project = {
			[CONTRACT]: [
				route(
					'z.object({ status: orderStatusSchema })',
					'GET',
					'orders/{order_id}/status',
				),
				route(
					'z.object({ code: otpCodeSchema, token: otpEmailChangeRevertTokenSchema })',
				),
				route(
					'z.object({ partner: partnerSchema, location: partnerLocationSchema.pick({ kind: true }) })',
				),
				route('z.object({ partner: partnerItem, status: orderStatusSchema })'),
			].join('\n'),
			'domains/partner/src/entities/partner-location/partner-location.schema.ts':
				'',
			'domains/partner/src/entities/partner/partner.schema.ts': '',
			'domains/sales/src/entities/order/order.schema.ts': '',
		}
		const result = await inlineResource.run(contextOf(project))

		expect(
			result.violations.map(
				(violation) => `${violation.line} ${violation.message}`,
			),
		).toEqual([
			expect.stringMatching(/^14 .*`\{ partner, location \}`/),
		])
		expect(
			await findings(
				`const x = 1\n${route('z.object({ status: orderStatusSchema })')}`,
			),
		).toEqual([
			expect.stringMatching(/^5 .*`\{ status \}`/),
		])
	})

	it('reads only route contracts, not their tests, comments or strings', async () => {
		const wrapper = route('z.object({ partner: partnerItem })')

		expect(
			await findings(
				wrapper,
				'apps/api/src/controllers/console/partner/partner/partner.controller.contract.test.ts',
			),
		).toEqual([])
		expect(
			await findings(
				`// ${wrapper}\nconst copy = "${wrapper.replace(/\n/g, ' ').replace(/'/g, '`')}"`,
			),
		).toEqual([])

		const result = await inlineResource.run(
			contextOf({
				'apps/api/e2e/console/partner.e2e.test.ts': wrapper,
			}),
		)

		expect(result.state).toBe('skipped')
	})
})
