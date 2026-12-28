import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { listPaginated } from '@/checks/list-paginated.js'

function run(files: Record<string, string>) {
	const context: CheckContext = {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}

	return listPaginated.run(context)
}

const SCHEMAS = {
	Invoice: {
		properties: {
			invoice_id: {
				type: 'string',
			},
			lines: {
				items: {
					$ref: '#/components/schemas/InvoiceLine',
				},
				type: 'array',
			},
		},
		type: 'object',
	},
	InvoiceLine: {
		properties: {
			amount: {
				type: 'number',
			},
		},
		type: 'object',
	},
	PaginationMeta: {
		discriminator: {
			propertyName: 'mode',
		},
		oneOf: [
			{
				$ref: '#/components/schemas/PaginationMetaPage',
			},
			{
				$ref: '#/components/schemas/PaginationMetaCursor',
			},
		],
	},
	PaginationMetaCursor: {
		properties: {
			has_more: {
				type: 'boolean',
			},
			limit: {
				type: 'number',
			},
			mode: {
				enum: [
					'cursor',
				],
				type: 'string',
			},
		},
		type: 'object',
	},
	PaginationMetaPage: {
		properties: {
			limit: {
				type: 'number',
			},
			mode: {
				enum: [
					'page',
				],
				type: 'string',
			},
			page: {
				type: 'number',
			},
		},
		type: 'object',
	},
}

function document(
	operations: Record<
		string,
		{
			method?: string
			operationId: string
			schema: unknown
			status?: string
		}
	>,
): string {
	const paths: Record<string, unknown> = {}

	for (const [path, operation] of Object.entries(operations)) {
		paths[path] = {
			[operation.method ?? 'get']: {
				operationId: operation.operationId,
				responses: {
					[operation.status ?? '200']: {
						content: {
							'application/json': {
								schema: operation.schema,
							},
						},
						description: 'ok',
					},
					'404': {
						content: {
							'application/json': {
								schema: {
									items: {
										type: 'string',
									},
									type: 'array',
								},
							},
						},
						description: 'not found',
					},
				},
			},
		}
	}

	return JSON.stringify(
		{
			components: {
				schemas: SCHEMAS,
			},
			openapi: '3.1.0',
			paths,
		},
		null,
		2,
	)
}

const PAGE = {
	properties: {
		data: {
			items: {
				$ref: '#/components/schemas/Invoice',
			},
			type: 'array',
		},
		meta: {
			$ref: '#/components/schemas/PaginationMeta',
		},
	},
	type: 'object',
}

const CONSOLE = 'apps/api/openapi/console.json'

describe('list-paginated (REP-L1)', () => {
	describe('accepts', () => {
		it('a page, an item whose array is embedded, and an object with no data', async () => {
			const result = await run({
				[CONSOLE]: document({
					'/api/v1/console/invoices': {
						operationId: 'listInvoices',
						schema: PAGE,
					},
					'/api/v1/console/invoices/{invoice_id}': {
						operationId: 'getInvoice',
						schema: {
							$ref: '#/components/schemas/Invoice',
						},
					},
					'/api/v1/console/invoices/counts': {
						operationId: 'getInvoiceCounts',
						schema: {
							properties: {
								by: {
									type: 'object',
								},
								total: {
									type: 'number',
								},
							},
							type: 'object',
						},
					},
				}),
			})

			expect(result.violations).toEqual([])
			expect(result.state).toBe('pass')
		})

		it('a cursor page, a page built with allOf, and a non-2xx array', async () => {
			const result = await run({
				[CONSOLE]: document({
					'/api/v1/console/messages': {
						operationId: 'listMessages',
						schema: {
							allOf: [
								PAGE,
							],
						},
					},
					'/api/v1/console/notifications': {
						operationId: 'listNotifications',
						schema: {
							properties: {
								data: PAGE.properties.data,
								meta: {
									$ref: '#/components/schemas/PaginationMetaCursor',
								},
							},
							type: 'object',
						},
					},
				}),
			})

			expect(result.violations).toEqual([])
		})

		it('the fixed-mode metas of CursorPaginatedResponseSchema and PagePaginatedResponseSchema', async () => {
			const result = await run({
				[CONSOLE]: document({
					'/api/v1/console/audit-events': {
						operationId: 'listAuditEvents',
						schema: {
							properties: {
								data: PAGE.properties.data,
								meta: {
									properties: {
										has_more: {
											type: 'boolean',
										},
										limit: {
											type: 'number',
										},
										next_cursor: {
											type: 'string',
										},
									},
									type: 'object',
								},
							},
							type: 'object',
						},
					},
					'/api/v1/console/invoices': {
						operationId: 'listInvoices',
						schema: {
							properties: {
								data: PAGE.properties.data,
								meta: {
									properties: {
										limit: {
											type: 'number',
										},
										page: {
											type: 'number',
										},
										total_items: {
											type: 'number',
										},
										total_pages: {
											type: 'number',
										},
									},
									type: 'object',
								},
							},
							type: 'object',
						},
					},
				}),
			})

			expect(result.violations).toEqual([])
		})

		it("ignores the blueprint's copy of the documents", async () => {
			const result = await run({
				'apps/blueprint/openapi/console.json': document({
					'/x': {
						operationId: 'listX',
						schema: {
							type: 'array',
						},
					},
				}),
				[CONSOLE]: document({
					'/y': {
						operationId: 'getY',
						schema: {
							type: 'object',
						},
					},
				}),
			})

			expect(result.violations).toEqual([])
		})
	})

	describe('refuses', () => {
		it('an array at the top, on any method', async () => {
			const result = await run({
				[CONSOLE]: document({
					'/api/v1/console/custody-boards': {
						method: 'post',
						operationId: 'searchBoard',
						schema: {
							items: {
								$ref: '#/components/schemas/Invoice',
							},
							type: 'array',
						},
						status: '201',
					},
				}),
			})

			expect(result.state).toBe('fail')
			expect(result.violations).toEqual([
				expect.objectContaining({
					file: CONSOLE,
					line: expect.any(Number),
					message: expect.stringMatching(
						/^audience console · searchBoard · POST \/api\/v1\/console\/custody-boards \(201\): array at the top/,
					),
					rule: 'REP-L1',
				}),
			])
		})

		it('data with no meta, and data beside a meta that is no pagination', async () => {
			const result = await run({
				'apps/api/openapi/member.json': document({
					'/api/v1/member/a': {
						operationId: 'listA',
						schema: {
							properties: {
								data: PAGE.properties.data,
							},
							type: 'object',
						},
					},
					'/api/v1/member/b': {
						operationId: 'listB',
						schema: {
							properties: {
								data: PAGE.properties.data,
								meta: {
									properties: {
										total: {
											type: 'number',
										},
									},
									type: 'object',
								},
							},
							type: 'object',
						},
					},
				}),
			})

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining(
					'audience member · listA · GET /api/v1/member/a (200): `data` without `meta`',
				),
				expect.stringContaining(
					'listB · GET /api/v1/member/b (200): `data` without a page `meta`',
				),
			])
		})

		it('a union whose one variant is a bare array', async () => {
			const result = await run({
				[CONSOLE]: document({
					'/z': {
						operationId: 'getZ',
						schema: {
							oneOf: [
								{
									type: 'object',
								},
								{
									type: 'array',
								},
							],
						},
					},
				}),
			})

			expect(result.violations).toHaveLength(1)
		})

		it('a document that is not JSON', async () => {
			const result = await run({
				[CONSOLE]: 'not json',
			})

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining('is not a JSON object'),
			])
		})

		it('a data whose non-null variant is an array, with no meta', async () => {
			const result = await run({
				[CONSOLE]: document({
					'/n': {
						operationId: 'listN',
						schema: {
							properties: {
								data: {
									anyOf: [
										{
											items: {
												type: 'object',
											},
											type: 'array',
										},
										{
											type: 'null',
										},
									],
								},
							},
							type: 'object',
						},
					},
				}),
			})

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining('listN · GET /n (200): `data` without `meta`'),
			])
		})

		it('a $ref that leads nowhere, at the top and in data', async () => {
			const result = await run({
				[CONSOLE]: document({
					'/a': {
						operationId: 'getA',
						schema: {
							$ref: '#/components/schemas/Missing',
						},
					},
					'/b': {
						operationId: 'listB',
						schema: {
							properties: {
								data: {
									$ref: '#/components/schemas/Gone',
								},
							},
							type: 'object',
						},
					},
				}),
			})

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining(
					'getA · GET /a (200): a `$ref` that leads nowhere',
				),
				expect.stringContaining(
					'listB · GET /b (200): a `$ref` that leads nowhere',
				),
			])
		})

		it('a contract route its audience document does not have: the document is stale', async () => {
			const result = await run({
				'apps/api/src/controllers/console/billing/invoice/invoice.controller.contract.ts':
					[
						"defineRoute({ audience: 'console', method: 'GET', operationId: 'listInvoices', path: 'invoices', tag: 'Invoice' })",
						"defineRoute({ audience: 'console', method: 'GET', operationId: 'getInvoice', path: 'invoices/{invoice_id}', tag: 'Invoice', version: 2 })",
						"defineRoute({ audience: 'backoffice', method: 'GET', operationId: 'listAll', path: 'all', tag: 'Invoice' })",
					].join('\n'),
				[CONSOLE]: document({
					'/api/v1/console/invoices': {
						operationId: 'listInvoices',
						schema: PAGE,
					},
				}),
			})

			expect(result.violations).toEqual([
				expect.objectContaining({
					file: 'apps/api/src/controllers/console/billing/invoice/invoice.controller.contract.ts',
					line: 2,
					message: expect.stringContaining(
						'audience console · getInvoiceV2 · GET invoices/{invoice_id}: the contract declares it and apps/api/openapi/console.json does not — the document is stale',
					),
					rule: 'REP-L1',
				}),
			])
		})
	})

	it('nothing to read is skipped, not passed', async () => {
		expect((await run({})).state).toBe('skipped')
	})

	describe('what an OpenAPI document may leave out', () => {
		const RULED = 'apps/api/openapi/console.json'
		const reasonsOf = async (specification: unknown) =>
			(
				await run({
					[RULED]: JSON.stringify(specification),
				})
			).violations.map(({ message }) => message)
		const answering = (schema: unknown, rest: object = {}) => ({
			...rest,
			paths: {
				'/things': {
					get: {
						responses: {
							200: {
								content: {
									'application/json': {
										schema,
									},
								},
							},
						},
					},
				},
			},
		})

		it('judges a nullable array as an array, and an operation with no id by that', async () => {
			const reasons = await reasonsOf(
				answering({
					type: [
						'array',
						'null',
					],
				}),
			)

			expect(reasons).toEqual([
				expect.stringMatching(/\(no operationId\).*array at the top/),
			])
		})

		it('names a reference that goes round in circles or out of the document', async () => {
			for (const reference of [
				'#/components/schemas/Loop',
				'./other.json#/Thing',
				'#/components/schemas/Loop/type/deeper',
			]) {
				expect(
					await reasonsOf(
						answering(
							{
								$ref: reference,
							},
							{
								components: {
									schemas: {
										Loop: {
											$ref: '#/components/schemas/Loop',
										},
									},
								},
							},
						),
					),
				).toEqual([
					expect.stringContaining('a `$ref` that leads nowhere'),
				])
			}
		})

		it('has nothing to judge in a path, a response or a body that is not written', async () => {
			for (const specification of [
				{},
				{
					paths: {
						'/things': null,
					},
				},
				{
					paths: {
						'/things': {
							get: {
								operationId: 'getThings',
							},
						},
					},
				},
				{
					paths: {
						'/things': {
							get: {
								responses: {
									200: {
										content: {
											'application/json': null,
										},
									},
								},
							},
						},
					},
				},
				answering(undefined),
			]) {
				expect(await reasonsOf(specification)).toEqual([])
			}
		})
	})
})
