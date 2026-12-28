import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { contractText } from '@/checks/contract-text.js'

function run(files: Record<string, string>) {
	const context: CheckContext = {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}

	return contractText.run(context)
}

type Operation = {
	description?: string
	summary?: string
	responses?: Record<string, unknown>
}

function documentOf(
	operations: Record<string, Operation>,
	schemas: Record<string, unknown> = {},
): string {
	const paths: Record<string, Record<string, Operation>> = {}

	for (const [key, operation] of Object.entries(operations)) {
		const [method = 'get', path = '/'] = key.split(' ')

		paths[path] = {
			...paths[path],
			[method]: operation,
		}
	}

	return JSON.stringify({
		components: {
			schemas,
		},
		openapi: '3.1.0',
		paths,
	})
}

const TERSE = {
	description: 'Lists invoices.',
	summary: 'List Invoices',
}

const INVOICE = {
	properties: {
		due_at: {
			description: 'Due date',
			type: 'string',
		},
		invoice_id: {
			description: 'Invoice id',
			type: 'string',
		},
	},
	type: 'object',
}

async function messages(files: Record<string, string>): Promise<string[]> {
	const result = await run(files)

	return result.violations.map((violation) => violation.message)
}

describe('gate:contract-text', () => {
	it('passes a terse route and terse fields', async () => {
		const result = await run({
			'apps/api/openapi/console.json': documentOf(
				{
					'get /api/v1/console/invoices': TERSE,
					'post /api/v1/console/invoices/{invoice_id}:pay': {
						description: 'Pays an open invoice.',
						summary: 'Pay Invoice',
					},
				},
				{
					Invoice: INVOICE,
				},
			),
		})

		expect(result.state).toBe('pass')
	})

	it('skips when the API writes no document', async () => {
		const result = await run({
			'apps/api/src/main.ts': '',
		})

		expect(result.state).toBe('skipped')
	})

	it("does not judge the blueprint's copy", async () => {
		const result = await run({
			'apps/blueprint/openapi/console.json': documentOf({
				'get /x': {
					description: 'x',
					summary: 'the list of the stock',
				},
			}),
		})

		expect(result.state).toBe('skipped')
	})

	it('refuses a summary that is a sentence, not verb + entity in Title Case', async () => {
		const found = await messages({
			'apps/api/openapi/console.json': documentOf({
				'get /api/v1/console/product-stocks': {
					description: 'Lists the stock.',
					summary: 'List the stock',
				},
			}),
		})

		expect(found).toEqual([
			"GET /api/v1/console/product-stocks: summary 'List the stock' — verb + entity in Title Case, at most 6 words ('List Invoices', 'Get Invoice Impact')",
		])
	})

	it('refuses a missing summary and a missing description', async () => {
		const found = await messages({
			'apps/api/openapi/console.json': documentOf({
				'get /api/v1/console/invoices': {},
			}),
		})

		expect(found).toEqual([
			"GET /api/v1/console/invoices: no summary — verb + entity in Title Case ('List Invoices', 'Pay Invoice')",
			"GET /api/v1/console/invoices: no description — one short sentence of what it does ('Pays an open invoice.')",
		])
	})

	it('refuses a description of more than one sentence or too long', async () => {
		const found = await messages({
			'apps/api/openapi/console.json': documentOf({
				'post /api/v1/console/partner-locations': {
					description:
						'Opens a location at the spot the person picked. The map point is optional.',
					summary: 'Create Location',
				},
				'post /api/v1/console/partner-locations/{workspace_id}:add-service': {
					description:
						'Includes a service in the location, custody making it a custody location and rental turning its fleet on.',
					summary: 'Add Location Service',
				},
			}),
		})

		expect(found).toEqual([
			'POST /api/v1/console/partner-locations: description of 74 characters and 2 sentence(s) — one sentence of at most 100 characters; rules, refusals and effects belong to the docs',
			'POST /api/v1/console/partner-locations/{workspace_id}:add-service: description of 105 characters and 1 sentence(s) — one sentence of at most 100 characters; rules, refusals and effects belong to the docs',
		])
	})

	it('refuses the scope in words and an error code', async () => {
		const found = await messages({
			'apps/api/openapi/console.json': documentOf({
				'get /api/v1/console/invites': {
					description: 'Lists invites of the organization.',
					summary: 'List Invites',
				},
				'post /api/v1/console/invites': {
					description:
						'Invites a person; refused with billing.plan_feature_missing.',
					summary: 'Create Invite',
				},
			}),
		})

		expect(found).toEqual([
			"GET /api/v1/console/invites: description says the scope in words ('of the organization'): the audience and the session already say it",
			'POST /api/v1/console/invites: description of 60 characters and 2 sentence(s) — one sentence of at most 100 characters; rules, refusals and effects belong to the docs',
			"POST /api/v1/console/invites: description names the error code 'billing.plan_feature_missing': it belongs to the response of its status",
		])
	})

	it('refuses a long field description, in the components and inline in a body', async () => {
		const long =
			'Map point latitude; null with no point marked, the map then using the spot'
		const found = await messages({
			'apps/api/openapi/console.json': documentOf(
				{
					'get /api/v1/console/rentals': {
						...TERSE,
						responses: {
							'200': {
								content: {
									'application/json': {
										schema: {
											properties: {
												data: {
													items: {
														properties: {
															note: {
																description: long,
																type: 'string',
															},
														},
														type: 'object',
													},
													type: 'array',
												},
											},
											type: 'object',
										},
									},
								},
							},
						},
					},
				},
				{
					Location: {
						properties: {
							latitude: {
								anyOf: [
									{
										type: 'number',
									},
									{
										type: 'null',
									},
								],
								description: long,
							},
						},
						type: 'object',
					},
				},
			),
		})

		expect(found).toEqual([
			"GET /api/v1/console/rentals body.data[].note: description of 74 characters — what it is in at most 60 ('Due date', 'Units available'); rules belong to the docs",
			"Location.latitude: description of 74 characters — what it is in at most 60 ('Due date', 'Units available'); rules belong to the docs",
		])
	})

	it('does not judge a parameter: its text is the query grammar', async () => {
		const document = JSON.parse(
			documentOf({
				'get /api/v1/console/invoices': TERSE,
			}),
		)

		document.paths['/api/v1/console/invoices'].get.parameters = [
			{
				description:
					'Comma-separated values; prefix with ! to exclude, or send empty / present. Allowed: open, paid.',
				in: 'query',
				name: 'status',
			},
		]

		const result = await run({
			'apps/api/openapi/console.json': JSON.stringify(document),
		})

		expect(result.state).toBe('pass')
	})

	it('points to the source that holds the text, once for every audience that publishes it', async () => {
		const route = {
			description:
				'Lists the stock of each size of the store items in a location.',
			summary: 'List the stock',
		}
		const result = await run({
			'apps/api/openapi/console.json': documentOf({
				'get /api/v1/console/product-stocks': route,
			}),
			'apps/api/openapi/management.json': documentOf({
				'get /api/v1/management/product-stocks': route,
			}),
			'apps/api/src/controllers/console/billing-catalog/product-stock/product-stock.controller.contract.ts':
				[
					'export const productStockConsoleRoutes = [',
					'  defineRoute({',
					"    summary: 'List the stock',",
					'  }),',
					']',
				].join('\n'),
		})

		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.line,
				violation.rule,
			]),
		).toEqual([
			[
				'apps/api/src/controllers/console/billing-catalog/product-stock/product-stock.controller.contract.ts',
				3,
				'CTL-6',
			],
		])
	})

	it('refuses a document that does not parse', async () => {
		const found = await messages({
			'apps/api/openapi/console.json': '{',
		})

		expect(found).toEqual([
			'is not an OpenAPI document — run `pnpm api:generate`',
		])
	})
})
