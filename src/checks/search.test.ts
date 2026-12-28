import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import {
	searchClientBoundary,
	searchTenant,
	searchWriteInWorker,
} from '@/checks/search.js'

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

async function findings(check: Check, files: Record<string, string>) {
	const result = await check.run(contextOf(files))

	return {
		found: result.violations.map(({ file, line, message, rule }) => ({
			file,
			line,
			message,
			rule,
		})),
		state: result.state,
	}
}

const LIBRARY = {
	'package.json': JSON.stringify({
		name: '@turystack/nestjs-search',
	}),
}

const INDEX = 'domains/catalog/src/search/product.index.ts'
const USE_CASE = 'domains/catalog/src/use-cases/search-products.use-case.ts'
const CONTROLLER = 'apps/api/src/controllers/client/products.controller.ts'

const searching = (body: string) =>
	`export class SearchProductsUseCase {\n  constructor(private readonly search: SearchService) {}\n\n  execute = (input, profile, body, query, createDto) =>\n    ${body}\n}`

describe('search-tenant', () => {
	it('flags a defineIndex with no tenant, by name and line', async () => {
		const { found } = await findings(searchTenant, {
			[INDEX]:
				"import { defineIndex } from '@turystack/nestjs-search'\n\nexport const productIndex = defineIndex('product', {\n  schema: productDocument,\n  fields: { name: 'text', tenant_note: 'text' },\n  language: 'pt-br',\n})",
		})

		expect(found).toEqual([
			{
				file: INDEX,
				line: 3,
				message: expect.stringContaining(
					"defineIndex('product') declares no `tenant`",
				),
				rule: 'SRC-1',
			},
		])
	})

	it('passes a declared tenant, a shorthand one and a spread it cannot read', async () => {
		const { found, state } = await findings(searchTenant, {
			[INDEX]:
				"export const productIndex = defineIndex('product', { schema, tenant: 'organization_id', fields, language: 'pt-br' })\nexport const customerIndex = defineIndex('customer', { schema, tenant, fields, language })\nexport const orderIndex = defineIndex('order', { ...base, fields })",
		})

		expect(found).toEqual([])
		expect(state).toBe('pass')
	})

	it.each([
		[
			'body.organization_id',
		],
		[
			'query.organization_id',
		],
		[
			'input.body.organization_id',
		],
		[
			'request.query.organization_id',
		],
		[
			'params.organization_id',
		],
		[
			'input.pathParameters.organization_id',
		],
	])('flags a query whose tenant reads %s', async (value) => {
		const { found } = await findings(searchTenant, {
			[USE_CASE]: searching(
				`this.search.query(productIndex, { search: input.search, tenant: ${value} })`,
			),
		})

		expect(found).toEqual([
			{
				file: USE_CASE,
				line: 5,
				message: expect.stringContaining(
					`takes its tenant from client input (\`${value}\`)`,
				),
				rule: 'SRC-1',
			},
		])
	})

	// Provenance, not names: the tenant's root is traced to a decorated
	// parameter through aliases, destructurings, casts and options objects.
	const controller = (parameters: string, body: string) =>
		`export class ProductsController {\n  constructor(private readonly search: SearchService) {}\n\n  list(${parameters}) {\n    ${body}\n  }\n}`

	it.each([
		[
			'@Body() payload: SearchBody',
			'return this.search.query(productIndex, { tenant: payload.organization_id })',
			'payload.organization_id',
		],
		[
			'@Query() filters: ProductsQuery',
			'return this.search.query(productIndex, { tenant: filters.org })',
			'filters.org',
		],
		[
			'@Param() route: RouteParams',
			'return this.search.query(productIndex, { tenant: route.organization_id })',
			'route.organization_id',
		],
		[
			'@Headers() h: Record<string, string>',
			"return this.search.query(productIndex, { tenant: h['x-organization'] })",
			"h['x-organization']",
		],
		[
			'@Req() req: Request',
			'return this.search.query(productIndex, { tenant: req.body.organization_id })',
			'req.body.organization_id',
		],
		[
			'@Body() { organization_id }: SearchBody',
			'return this.search.query(productIndex, { tenant: organization_id })',
			'organization_id',
		],
		[
			'@Body() payload: SearchBody',
			'const org = payload.organization_id\n    return this.search.query(productIndex, { tenant: org })',
			'org',
		],
		[
			'@Body() payload: SearchBody',
			'const { organization_id: org } = payload\n    return this.search.query(productIndex, { tenant: org })',
			'org',
		],
		[
			'@Body() payload: unknown',
			'return this.search.query(productIndex, { tenant: (payload as SearchBody).organization_id })',
			'(payload as SearchBody).organization_id',
		],
		[
			'@Body() payload?: SearchBody',
			'return this.search.query(productIndex, { tenant: payload!.organization_id })',
			'payload!.organization_id',
		],
		[
			'@Req() req: Request',
			'const { body: sent } = req\n    return this.search.query(productIndex, { tenant: String(sent.organization_id) })',
			'String(sent.organization_id)',
		],
		[
			'input: CreateProductDto',
			'return this.search.query(productIndex, { tenant: input.organization_id })',
			'input.organization_id',
		],
	])('traces a tenant to client input: %s', async (parameters, body, value) => {
		const { found } = await findings(searchTenant, {
			[CONTROLLER]: controller(parameters, body),
		})

		expect(found).toEqual([
			{
				file: CONTROLLER,
				line: 4 + body.split('\n').length,
				message: expect.stringContaining(
					`takes its tenant from client input (\`${value}\`)`,
				),
				rule: 'SRC-1',
			},
		])
	})

	it('follows an options object built before the call: literal, spread and assignment', async () => {
		const { found } = await findings(searchTenant, {
			[CONTROLLER]: controller(
				'@Body() payload: SearchBody, @AuthenticatedProfile() profile: AccessProfile',
				[
					'const options = { tenant: payload.organization_id, search: payload.search }',
					'const base = { tenant: payload.organization_id }',
					'const spread = { ...base, search: payload.search }',
					'const assigned = { search: payload.search }',
					'assigned.tenant = payload.organization_id',
					'const none = { search: payload.search }',
					'const scoped = { tenant: profile.organization_id }',
					'this.search.query(productIndex, options)',
					'this.search.query(productIndex, spread)',
					'this.search.query(productIndex, assigned)',
					'this.search.query(productIndex, none)',
					'this.search.query(productIndex, scoped)',
					'this.search.query(productIndex, { ...scoped, search: payload.search })',
				].join('\n    '),
			),
		})

		expect(
			found.map(({ line, message }) => [
				line,
				message.slice(0, 40),
			]),
		).toEqual([
			[
				5,
				'SearchService.query takes its tenant fro',
			],
			[
				6,
				'SearchService.query takes its tenant fro',
			],
			[
				9,
				'SearchService.query takes its tenant fro',
			],
			[
				15,
				'SearchService.query passes no `tenant` —',
			],
		])
	})

	it('allows the token roots: the profile, req.user, and a scope passed down', async () => {
		const { found } = await findings(searchTenant, {
			[CONTROLLER]: controller(
				'@AuthenticatedProfile() profile: AccessProfile, @Req() req: Request, @Body() payload: SearchBody',
				[
					'this.search.query(productIndex, { tenant: profile.organization_id, search: payload.search })',
					'this.search.query(productIndex, { tenant: req.user.organization_id })',
					'const { user } = req',
					'this.search.query(productIndex, { tenant: user.organization_id })',
				].join('\n    '),
			),
		})

		expect(found).toEqual([])
	})

	it('finds SearchService however it arrives: alias, untyped @Inject, inject(), destructured, bracket', async () => {
		const { found } = await findings(searchTenant, {
			[CONTROLLER]: [
				"import { SearchService as Finder } from '@turystack/nestjs-search'",
				'export class A {',
				'  constructor(private readonly finder: Finder, @Inject(SearchService) private readonly untyped) {}',
				'  private readonly injected = inject(SearchService)',
				'  a(@Body() payload: SearchBody) { return this.finder.query(productIndex, { tenant: payload.org }) }',
				'  b(@Body() payload: SearchBody) { return this.untyped.query(productIndex, { tenant: payload.org }) }',
				'  c(@Body() payload: SearchBody) { return this.injected.queryMany([productIndex], { tenant: payload.org }) }',
				'  d(@Body() payload: SearchBody) { const { query } = this.finder; return query(productIndex, { tenant: payload.org }) }',
				"  e(@Body() payload: SearchBody) { return this.finder['query'](productIndex, { tenant: payload.org }) }",
				'}',
			].join('\n'),
		})

		expect(found.map(({ line }) => line)).toEqual([
			5,
			6,
			7,
			8,
			9,
		])
	})

	it('flags queryMany the same way, and a query with no tenant at all', async () => {
		const { found } = await findings(searchTenant, {
			[USE_CASE]: `export class SearchAllUseCase {\n  constructor(private readonly search: SearchService) {}\n\n  many = (body) => this.search.queryMany([productIndex, customerIndex], { tenant: body.tenant })\n  none = (input) => this.search.query(productIndex, { search: input.search })\n}`,
		})

		expect(
			found.map(({ line, message }) => [
				line,
				message.slice(0, 60),
			]),
		).toEqual([
			[
				4,
				expect.stringContaining('SearchService.queryMany takes its tenant'),
			],
			[
				5,
				expect.stringContaining('SearchService.query passes no `tenant`'),
			],
		])
	})

	it('passes a tenant from the scope or the use-case input, and leaves query.search alone', async () => {
		const { found } = await findings(searchTenant, {
			[CONTROLLER]: searching(
				'this.search.query(productIndex, { tenant: profile.organization_id, search: query.search, filters: { status: query.status } })',
			),
			[USE_CASE]: searching(
				'this.search.query(productIndex, { tenant: input.organization_id, search: input.query.search })',
			),
		})

		expect(found).toEqual([])
	})

	it('reads only SearchService fields: another .query( is not a search', async () => {
		const { found, state } = await findings(searchTenant, {
			[USE_CASE]:
				'export class ReportUseCase {\n  constructor(private readonly db: Pool) {}\n  run = (body) => this.db.query(sql, [body.organization_id])\n}',
		})

		expect(found).toEqual([])
		expect(state).toBe('skipped')
	})

	it('ignores tests, comments and the library itself', async () => {
		expect(
			(
				await findings(searchTenant, {
					'domains/catalog/src/search/product.index.test.ts':
						"defineIndex('product', { schema, fields })",
					[INDEX]:
						"// defineIndex('product', { schema, fields })\nexport const x = 1",
				})
			).state,
		).toBe('skipped')
		expect(
			(
				await findings(searchTenant, {
					...LIBRARY,
					'src/fixtures.ts': "defineIndex('product', { schema, fields })",
				})
			).state,
		).toBe('skipped')
	})
})

describe('search-client-boundary', () => {
	it('flags an engine client import, static or dynamic', async () => {
		const { found } = await findings(searchClientBoundary, {
			'domains/catalog/src/adapters/engine.ts':
				"import { Client } from '@opensearch-project/opensearch'\nimport type { estypes } from '@elastic/elasticsearch/lib/api/types'\nconst lazy = () => import('@elastic/elasticsearch')",
		})

		expect(
			found.map(({ line, message }) => [
				line,
				message.slice(0, 50),
			]),
		).toEqual([
			[
				1,
				'imports @opensearch-project/opensearch — an engine',
			],
			[
				2,
				'imports @elastic/elasticsearch/lib/api/types — an ',
			],
			[
				3,
				'loads @elastic/elasticsearch — an engine client ou',
			],
		])
	})

	it('flags re-exports and bare side-effect imports of an engine client', async () => {
		const { found } = await findings(searchClientBoundary, {
			'packages/search/src/index.ts': [
				"export { Client } from '@opensearch-project/opensearch'",
				"export * from '@elastic/elasticsearch'",
				"import '@elastic/elasticsearch'",
				'export {',
				'  Client as Engine,',
				"} from '@elastic/elasticsearch'",
				"const client = require('@opensearch-project/opensearch')",
			].join('\n'),
		})

		expect(
			found.map(({ line, message }) => [
				line,
				message.split(' @')[0],
			]),
		).toEqual([
			[
				1,
				're-exports',
			],
			[
				2,
				're-exports',
			],
			[
				3,
				'imports (for its side effects)',
			],
			[
				6,
				're-exports',
			],
			[
				7,
				'loads',
			],
		])
	})

	it.each([
		"'/_doc/' + id",
		"'/_count'",
		"'/_update_by_query'",
		"'/_delete_by_query'",
		"'/_mget'",
		"'/_msearch'",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
		'`${index}/_search`',
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
		'`${base}${index}_bulk`',
	])('flags the engine endpoint in %s', async (url) => {
		const { found } = await findings(searchClientBoundary, {
			'domains/catalog/src/use-cases/raw.use-case.ts': `await this.http.post(${url}, { body })`,
		})

		expect(found).toEqual([
			{
				file: 'domains/catalog/src/use-cases/raw.use-case.ts',
				line: 1,
				message: expect.stringMatching(
					/calls the engine's \/_[a-z_]+ endpoint by hand/,
				),
				rule: 'SRC-2',
			},
		])
	})

	it('flags an endpoint built as a path part joined later, and not a lone word elsewhere', async () => {
		expect(
			(
				await findings(searchClientBoundary, {
					'domains/catalog/src/raw.ts':
						"const url = [node, index, '_search'].join('/')",
				})
			).found,
		).toHaveLength(1)
		expect(
			(
				await findings(searchClientBoundary, {
					'domains/catalog/src/report.ts': "const field = '_count'",
				})
			).found,
		).toEqual([])
	})

	it('flags a hand-made request to the engine REST API', async () => {
		const { found } = await findings(searchClientBoundary, {
			'domains/catalog/src/use-cases/raw.use-case.ts':
				// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
				"const response = await fetch(`${node}/product/_search`, { method: 'POST' })\nawait this.http.post('/_bulk', { body })",
		})

		expect(
			found.map(({ line, message }) => [
				line,
				message,
			]),
		).toEqual([
			[
				1,
				expect.stringContaining("calls the engine's /_search endpoint by hand"),
			],
			[
				2,
				expect.stringContaining("calls the engine's /_bulk endpoint by hand"),
			],
		])
	})

	it.each([
		"to_tsvector('portuguese', name)",
		"websearch_to_tsquery('simple', $1)",
		'ts_rank(search_document, q)',
		'ts_rank_cd(search_document, q)',
		"plainto_tsquery('simple', $1)",
		'similarity(name, $1) > 0.3',
		'word_similarity($1, name) > 0.6',
		'search_document @@ q',
		'$1::tsquery',
		'name::tsvector',
	])('flags full-text SQL: %s', async (expression) => {
		const { found } = await findings(searchClientBoundary, {
			'packages/database/src/queries/product.ts': `export const q = sql\`SELECT * FROM product WHERE x @@ ${expression}\``,
		})

		expect(found).toEqual([
			{
				file: 'packages/database/src/queries/product.ts',
				line: 1,
				message: expect.stringContaining('writes full-text SQL'),
				rule: 'SRC-2',
			},
		])
	})

	it('passes SearchService, a migration helper and the words in comments or code', async () => {
		const { found, state } = await findings(searchClientBoundary, {
			'domains/catalog/src/use-cases/search-products.use-case.ts':
				"import { SearchService } from '@turystack/nestjs-search'\n// raw to_tsvector( lived here before\nexport const to_tsvector = () => this.search.query(productIndex, { tenant })",
			// The generated migration is SQL, not source: it is the helper's output.
			'packages/database/migrations/0004_product_search.sql':
				'ALTER TABLE product ADD COLUMN search_document tsvector GENERATED ALWAYS AS (to_tsvector(...)) STORED',
			'packages/database/migrations/0004_product_search.ts':
				"import { searchIndexSql } from '@turystack/nestjs-search/postgres'\nexport const up = searchIndexSql(productIndex)",
		})

		expect(found).toEqual([])
		expect(state).toBe('pass')
	})

	it('skips the library itself and tests', async () => {
		expect(
			(
				await findings(searchClientBoundary, {
					...LIBRARY,
					'src/postgres/postgres.adapter.ts':
						'sql`ts_rank_cd(d.search_document, q)`',
				})
			).state,
		).toBe('skipped')
		expect(
			(
				await findings(searchClientBoundary, {
					'domains/catalog/src/search.e2e.test.ts':
						"await fetch('http://127.0.0.1:9299/product/_search')",
				})
			).state,
		).toBe('skipped')
	})
})

describe('search-write-in-worker', () => {
	const handler =
		"@Handler('eventbridge-sqs', { event: ProductChanged })\nexport class IndexProductHandler {\n  constructor(private readonly indexProductUseCase: IndexProductUseCase) {}\n  execute = (event) => this.indexProductUseCase.execute(event.detail)\n}"
	const indexUseCase =
		'export class IndexProductUseCase {\n  constructor(private readonly search: SearchService) {}\n  execute = (product) => this.search.index(productIndex, product)\n}'

	it('flags a write straight in a controller', async () => {
		const { found } = await findings(searchWriteInWorker, {
			[CONTROLLER]:
				'export class ProductsController {\n  constructor(private readonly search: SearchService) {}\n  remove(@Param() params) {\n    return this.search.remove(productIndex, params.product_id)\n  }\n}',
		})

		expect(found).toEqual([
			{
				file: CONTROLLER,
				line: 4,
				message: expect.stringContaining(
					'SearchService.remove runs in a controller',
				),
				rule: 'SRC-3',
			},
		])
	})

	it('flags a write a controller reaches through a use-case and an orchestrator, naming the path', async () => {
		const { found } = await findings(searchWriteInWorker, {
			[CONTROLLER]:
				'export class ProductsController {\n  constructor(private readonly publishProductOrchestrator: PublishProductOrchestrator) {}\n  publish(@Body() body) { return this.publishProductOrchestrator.execute(body) }\n}',
			'domains/catalog/src/orchestrators/publish-product.orchestrator.ts':
				'export class PublishProductOrchestrator {\n  constructor(private readonly indexProductUseCase: IndexProductUseCase) {}\n  execute = (input) => this.indexProductUseCase.execute(input)\n}',
			'domains/catalog/src/use-cases/index-product.use-case.ts': indexUseCase,
		})

		expect(found).toEqual([
			{
				file: 'domains/catalog/src/use-cases/index-product.use-case.ts',
				line: 3,
				message: expect.stringContaining(
					`SearchService.index runs on a request path (${CONTROLLER} → domains/catalog/src/orchestrators/publish-product.orchestrator.ts → domains/catalog/src/use-cases/index-product.use-case.ts)`,
				),
				rule: 'SRC-3',
			},
		])
	})

	it('passes the same use-case when only a handler reaches it', async () => {
		const { found, state } = await findings(searchWriteInWorker, {
			[CONTROLLER]:
				'export class ProductsController {\n  constructor(private readonly createProductUseCase: CreateProductUseCase) {}\n  create(@Body() body) { return this.createProductUseCase.execute(body) }\n}',
			'apps/workers/src/handlers/index-product.handler.ts': handler,
			'domains/catalog/src/use-cases/create-product.use-case.ts':
				'export class CreateProductUseCase {\n  execute = (input) => this.product.insert(input)\n}',
			'domains/catalog/src/use-cases/index-product.use-case.ts': indexUseCase,
		})

		expect(found).toEqual([])
		expect(state).toBe('pass')
	})

	it('flags a use-case shared by a handler and a controller: it is on the request path', async () => {
		const { found } = await findings(searchWriteInWorker, {
			[CONTROLLER]:
				'export class ProductsController {\n  constructor(private readonly indexProductUseCase: IndexProductUseCase) {}\n  reindexOne(@Param() params) { return this.indexProductUseCase.execute(params) }\n}',
			'apps/workers/src/handlers/index-product.handler.ts': handler,
			'domains/catalog/src/use-cases/index-product.use-case.ts': indexUseCase,
		})

		expect(found).toHaveLength(1)
	})

	it('flags bulk and reindex as writes, and leaves query alone', async () => {
		const { found } = await findings(searchWriteInWorker, {
			[CONTROLLER]:
				'export class ProductsController {\n  constructor(private readonly search: SearchService) {}\n  a() { return this.search.bulk(productIndex, ops) }\n  b() { return this.search.reindex(productIndex, batches()) }\n  c() { return this.search.query(productIndex, { tenant }) }\n}',
		})

		expect(found.map(({ line }) => line)).toEqual([
			3,
			4,
		])
	})

	it('finds a write however SearchService arrives: alias, untyped @Inject, inject(), destructured, bracket', async () => {
		const { found } = await findings(searchWriteInWorker, {
			[CONTROLLER]: [
				"import { SearchService as Finder } from '@turystack/nestjs-search'",
				'export class ProductsController {',
				'  constructor(private readonly finder: Finder, @Inject(SearchService) private readonly untyped) {}',
				'  private readonly injected = inject(SearchService)',
				'  a() { return this.finder.index(productIndex, doc) }',
				'  b() { return this.untyped.remove(productIndex, id) }',
				'  c() { return this.injected.bulk(productIndex, ops) }',
				'  d() { const { index } = this.finder; return index(productIndex, doc) }',
				"  e() { return this.finder['remove'](productIndex, id) }",
				'}',
			].join('\n'),
		})

		expect(found.map(({ line }) => line)).toEqual([
			5,
			6,
			7,
			8,
			9,
		])
	})

	it('skips a project with no search write, and the library itself', async () => {
		expect(
			(
				await findings(searchWriteInWorker, {
					[CONTROLLER]:
						'export class ProductsController {\n  constructor(private readonly search: SearchService) {}\n  c() { return this.search.query(productIndex, { tenant }) }\n}',
				})
			).state,
		).toBe('skipped')
		expect(
			(
				await findings(searchWriteInWorker, {
					...LIBRARY,
					'src/search.controller.ts':
						'class C { constructor(private readonly search: SearchService) {} a() { this.search.index(i, d) } }',
				})
			).state,
		).toBe('skipped')
	})
})

describe('search-tenant · how a value is followed', () => {
	const handler = (parameters: string, body: string) =>
		`export class ProductsController {\n  constructor(private readonly search: SearchService) {}\n\n  async list(${parameters}) {\n    ${body}\n  }\n}`
	const messagesOf = async (parameters: string, body: string) =>
		(
			await findings(searchTenant, {
				[CONTROLLER]: handler(parameters, body),
			})
		).found.map(({ message }) => message)

	it.each([
		[
			'the rest of a destructured body',
			'@Body() { term, ...filters }: ListDto',
			'return this.search.query(productIndex, { tenant: filters.organization_id, term })',
		],
		[
			'a part destructured off the request',
			'@Req() { body, user, }: Request',
			'return this.search.query(productIndex, { tenant: body.organization_id })',
		],
		[
			'the request under another name',
			'@Req() request: Request',
			'const current = request\n    return this.search.query(productIndex, { tenant: current.query.organization_id })',
		],
		[
			'an option assigned after the object is made',
			'@Body() body: ListDto',
			'const options = {}\n    options.tenant = body.organization_id\n    return this.search.query(productIndex, options)',
		],
		[
			'options under another name',
			'@Body() body: ListDto',
			'const base = { tenant: body.organization_id }\n    const options = base\n    return this.search.query(productIndex, options)',
		],
		[
			'a spread of options',
			'@Body() body: ListDto',
			'const base = { tenant: body.organization_id }\n    return this.search.query(productIndex, { ...base, term })',
		],
		[
			'a callback that reads the body',
			'@Body() body: ListDto',
			'const tenant = pick((key) => body[key])\n    return this.search.query(productIndex, { tenant })',
		],
	])('refuses a tenant read from %s', async (_, parameters, body) => {
		expect(await messagesOf(parameters, body)).toEqual([
			expect.stringContaining('takes its tenant from client input'),
		])
	})

	it.each([
		[
			'the user of a destructured request',
			'@Req() { body, user }: Request',
			'return this.search.query(productIndex, { tenant: user.organization_id, term: body.term })',
		],
		[
			'options a function builds',
			'@Body() body: ListDto',
			'return this.search.query(productIndex, optionsOf(profile))',
		],
		[
			'options that spread what a function builds',
			'@Body() body: ListDto',
			'return this.search.query(productIndex, { ...optionsOf(profile), term })',
		],
		[
			'options whose spreads go round in circles',
			'@Body() body: ListDto',
			'const one = { ...two }\n    const two = { ...one }\n    return this.search.query(productIndex, one)',
		],
	])('leaves alone %s', async (_, parameters, body) => {
		expect(await messagesOf(parameters, body)).toEqual([])
	})

	it('names a query and an index given nothing to read a tenant from', async () => {
		expect(
			await messagesOf(
				'@Body() body: ListDto',
				'return this.search.query(productIndex)',
			),
		).toEqual([
			expect.stringContaining('SearchService.query passes no `tenant`'),
		])

		const { found } = await findings(searchTenant, {
			[INDEX]: 'defineIndex(NAME)\ndefineIndex(',
		})

		expect(found.map(({ message }) => message)).toEqual([
			expect.stringContaining("defineIndex('?') declares no `tenant`"),
			expect.stringContaining("defineIndex('?') declares no `tenant`"),
		])
	})

	it('reads a project whose manifest is no JSON as a project, not as the library', async () => {
		const { found } = await findings(searchTenant, {
			[INDEX]: "defineIndex('product')",
			'package.json': 'not json',
		})

		expect(found).toHaveLength(1)
	})
})

describe('search-write-in-worker · where the walk stops', () => {
	it('stops at a handler, by its folder, its file name or its decorator', async () => {
		const indexing = (name: string) =>
			`export class ${name} {\n  constructor(private readonly search: SearchService) {}\n  run = () => this.search.index(productIndex, product)\n}`

		const { found } = await findings(searchWriteInWorker, {
			'apps/api/src/product-indexer.handler.ts': indexing('NamedHandler'),
			[CONTROLLER]:
				'export class ProductsController {\n  uses = [FolderHandler, NamedHandler, DecoratedHandler, IndexProduct]\n}',
			'apps/workers/src/decorated.ts': `@Handler('eventbridge-sqs', { event })\n${indexing('DecoratedHandler')}`,
			'apps/workers/src/handlers/folder.ts': indexing('FolderHandler'),
			[USE_CASE]: indexing('IndexProduct'),
		})

		expect(found.map(({ file }) => file)).toEqual([
			USE_CASE,
		])
	})
})

describe('search-client-boundary · what names a client', () => {
	it('reads no client in a regex or in a text that loads nothing', async () => {
		const { state } = await findings(searchClientBoundary, {
			[USE_CASE]:
				"const pattern = /@opensearch-project/\nconst note = '@opensearch-project/opensearch'",
		})

		expect(state).toBe('pass')
	})
})
