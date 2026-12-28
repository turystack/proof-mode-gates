import { describe, expect, it } from 'vitest'

import {
	classesOf,
	codeOf,
	importsOf,
	objectEntries,
	parametersOf,
	scan,
} from '@/checks/source.js'

// turystack-proof:pattern-data — the sources below are inputs to the reader, not code anyone runs.

describe('scan', () => {
	it('blanks comments and literal contents, keeping offsets', () => {
		const source =
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
			"const a = 'page' // fromSearchParams(\n/* sort */ const b = `x${limit}y`"
		const { code } = scan(source)

		expect(code.length).toBe(source.length)
		expect(code).not.toMatch(/page|fromSearchParams|sort|x|y/)
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
		expect(code).toContain('${limit}')
		expect(code.split('\n')).toHaveLength(2)
	})

	it('reads a regex as a literal and a division as code', () => {
		const { code, literals } = scan('const r = /page/g\nconst d = a / b / c')

		expect(literals.map((literal) => literal.kind)).toEqual([
			'regex',
		])
		expect(code).toContain('a / b / c')
		expect(code).not.toContain('page')
	})

	it('reads a regex that opens a template interpolation, and keeps the code after the template', () => {
		const { code, literals } = scan(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
			'const a = `/${/_[a-z]+/.exec(path)} — a/b`\nif (ready()) {}',
		)

		expect(literals.map((literal) => literal.kind)).toEqual([
			'template',
			'regex',
		])
		expect(code).toContain('if (ready()) {}')
	})

	it('keeps a division inside an interpolation as code', () => {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
		const { literals } = scan('const a = `${total / count}`')

		expect(literals.map((literal) => literal.kind)).toEqual([
			'template',
		])
	})

	it('keeps an apostrophe in JSX text to its own line', () => {
		const { code } = scan(
			"<Typography>Don't do it</Typography>\nconst page = 1",
		)

		expect(code).toContain('const page = 1')
	})

	it('marks a template literal with an interpolation', () => {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
		const { literals } = scan('const u = `/orders?status=${status}`')

		expect(literals[0]).toMatchObject({
			interpolated: true,
			kind: 'template',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
			text: '`/orders?status=${status}`',
		})
	})
})

describe('importsOf', () => {
	it('reads aliases, defaults, namespaces and type-only imports', () => {
		const source = [
			"import { CreateWalletUseCase as CreateWallet, type Wallet } from '@acme/wallet'",
			"import type { Order } from '@/order.js'",
			"import Saga, * as all from '@turystack/saga'",
			"// import { Fake } from 'nowhere'",
		].join('\n')

		expect(
			importsOf(source).map(
				({ imported, local, typeOnly }) =>
					`${imported}>${local}${typeOnly ? ':t' : ''}`,
			),
		).toEqual([
			'CreateWalletUseCase>CreateWallet',
			'Wallet>Wallet:t',
			'Order>Order:t',
			'default>Saga',
			'*>all',
		])
	})
})

describe('objectEntries', () => {
	it('reads keys, quoted keys, shorthand and spreads', () => {
		const source = "({ tx: a, 'page': 1, sort, ...prev, run() { return 1 } })"
		const code = codeOf(source)
		const entries = objectEntries(source, code, source.indexOf('{'))

		expect(entries.map((entry) => entry.key ?? `...${entry.spread}`)).toEqual([
			'tx',
			'page',
			'sort',
			'...prev',
			'run',
		])
	})
})

describe('classesOf', () => {
	it('reads members at any indentation and ignores statements in helpers', () => {
		const source = [
			'function helper(x) {',
			'  if (x) {',
			'    for (const y of x) {}',
			'  }',
			'}',
			'export class CancelOrderUseCase {',
			"\tconstructor(\n\t\t@Inject(TOKEN) private readonly a: A,\n\t\tprivate readonly b: Repository<'t'>,\n\t) {}",
			'',
			'\tasync execute(input: { id: string }): Promise<{ ok: boolean }> {',
			'\t\tif (input) { return { ok: true } }',
			'\t\treturn { ok: false }',
			'\t}',
			'',
			'\tprivate load(id: string) { return id }',
			'\t#cache = new Map()',
			'\tget size() { return 1 }',
			'\tpreview = async (input: string) => input',
			'\t@Inject(B) readonly injected!: B',
			'}',
		].join('\n')
		const [info] = classesOf(source)

		expect(info.name).toBe('CancelOrderUseCase')
		expect(
			info.members.map(
				(member) =>
					`${member.visibility} ${member.kind} ${member.name}${member.isFunction ? '()' : ''}`,
			),
		).toEqual([
			'public constructor constructor()',
			'public method execute()',
			'private method load()',
			'private property #cache',
			'public accessor size()',
			'public property preview()',
			'public property injected',
		])

		const initializer = info.members[0]
		const code = codeOf(source)
		const parameters = parametersOf(
			source,
			code,
			initializer.parameters ?? [
				0,
				0,
			],
		)

		expect(
			parameters.map((parameter) => [
				parameter.name,
				parameter.type,
				parameter.decorators,
			]),
		).toEqual([
			[
				'a',
				'A',
				[
					'@Inject(TOKEN)',
				],
			],
			[
				'b',
				"Repository<'t'>",
				[],
			],
		])
		expect(info.members[6]).toMatchObject({
			decorators: [
				'@Inject(B)',
			],
			type: 'B',
		})
	})
})
