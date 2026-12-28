import { describe, expect, it } from 'vitest'

import {
	callsOn,
	classAliases,
	handlerClasses,
	receiversOf,
} from '@/checks/receivers.js'
import { scan } from '@/checks/source.js'

function methodsCalled(body: string): string[] {
	const source = `import { SearchService as Search } from '@turystack/nestjs-search'\n${body}`
	const scanned = scan(source)
	const receivers = receiversOf(
		scanned.code,
		classAliases(source, scanned, 'SearchService', /^@turystack\//),
	)

	return callsOn(scanned, receivers, [
		'query',
		'index',
	]).map(({ method }) => method)
}

describe('who holds a service', () => {
	it.each([
		'constructor(private readonly search: Search) {}\nrun() { this.search.query(x) }',
		'constructor(@Inject(SearchService) private readonly search) {}\nrun() { this.search.query(x) }',
		'const search = moduleRef.get(SearchService)\nsearch.query(x)',
		'const search: Search = await app.resolve(Search)\nsearch?.query?.(x)',
		'const search = new SearchService()\nsearch.query<Row>(x)',
		"constructor(private search: Search) {}\nrun() { this.search['query'](x) }",
		'constructor(private search: Search) {}\nrun() { const one = this.search; const two = one; two.query(x) }',
		'constructor(private search: Search) {}\nrun() { const { query } = this.search; query(x) }',
		'constructor(private search: Search) {}\nrun() { const { query: find = other } = this.search; find(x) }',
		'constructor(private search: Search) {}\nrun() { const find = this.search.query.bind(this.search); find(x) }',
	])('is followed to the call: %s', (body) => {
		expect(methodsCalled(body)).toEqual([
			'query',
		])
	})

	it.each([
		'constructor(private search: Other) {}\nrun() { this.search.query(x) }',
		'constructor(private search: Search) {}\nrun() { this.search.other(x) }',
		'constructor(private search: Search) {}\nrun() { this.search[`qu${y}`](x) }',
		"constructor(private search: Search) {}\nrun() { this.search['other'](x) }",
		"constructor(private search: Search) {}\nrun() { this.search['query'] }",
		'constructor(private search: Search) {}\nrun() { const { other, ...rest } = this.search; other(x) }',
		'constructor(private search: Search) {}\nrun() { // this.search.query(x)\n }',
	])('is not confused by: %s', (body) => {
		expect(methodsCalled(body)).toEqual([])
	})

	it('counts once a call two names of the service lead to', () => {
		expect(
			methodsCalled(
				'constructor(private search: Search) {}\nfirst() { const { query } = this.search; query(x) }\nsecond() { const search = this.search; const { query } = search; }\nthird() { const copy = this.search; const { query } = copy; }',
			),
		).toEqual([
			'query',
		])
	})

	it('reads a call that never closes to the end of the code', () => {
		const scanned = scan('search.query(term, { page')

		expect(
			callsOn(
				scanned,
				new Set([
					'search',
				]),
				[
					'query',
				],
			),
		).toEqual([
			{
				close: scanned.code.length,
				index: 7,
				method: 'query',
				open: 12,
			},
		])
	})

	it('takes an alias only from the module asked for', () => {
		const source = "import { SearchService as Search } from './mine'"

		expect([
			...classAliases(source, scan(source), 'SearchService', /^@turystack\//),
		]).toEqual([
			'SearchService',
		])
		expect([
			...classAliases(source, scan(source), 'SearchService'),
		]).toEqual([
			'SearchService',
			'Search',
		])
	})
})

describe('the handlers of a file', () => {
	const only = (source: string) => {
		const [handler] = handlerClasses(source, scan(source))

		return handler
	}

	it('reads each decorator apart', () => {
		const source =
			"@Handler('EVENTBRIDGE-SQS', { event: Paid })\nclass A<T extends { a: 1 }> {}\nclass B {}\n@Handler('schedule', {}, { trigger: { event: 1 } })\nexport class C {}\n@Handler('eventbridge', { allEvents: true })\nclass {}"

		expect(
			handlerClasses(source, scan(source)).map(
				({ allEvents, kind, name, validated }) => [
					name,
					kind,
					validated,
					allEvents,
				],
			),
		).toEqual([
			[
				'A',
				'eventbridge-sqs',
				true,
				false,
			],
			[
				'C',
				'schedule',
				false,
				false,
			],
			[
				'',
				'eventbridge',
				false,
				true,
			],
		])
	})

	it.each([
		"@Handler('schedule')",
		"@Handler('schedule', options)",
		'@Handler(source, merge({ event: Paid }))',
	])('declares no schema it cannot show: %s', (decorator) => {
		expect(only(`${decorator}\nclass A {}`)?.validated).toBe(false)
	})

	it('stops at the end of a class whose type arguments never close', () => {
		expect(only("@Handler('http')\nexport class Report<Row")).toBeUndefined()
	})

	it('reads no options from a decorator with none, or with a variable', () => {
		expect(
			only("@Handler('eventbridge-sqs', OPTIONS)\nexport class H {}"),
		).toMatchObject({
			allEvents: false,
			validated: false,
		})
		expect(only('@Handler()\nexport class H {}')).toMatchObject({
			kind: undefined,
			validated: false,
		})
	})

	it('gives a class with no name an empty one', () => {
		expect(only("@Handler('http')\nexport default class {}")?.name).toBe('')
	})
})
