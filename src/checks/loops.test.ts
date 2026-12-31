import { describe, expect, it } from 'vitest'

import { declarationOf, loopsOf, statementEnd } from '@/checks/loops.js'

const endOf = (code: string, from = 0) =>
	code.slice(from, statementEnd(code, from))

describe('statementEnd: where an expression stops', () => {
	it.each([
		[
			'at the semicolon',
			'read(id); next()',
			'read(id)',
		],
		[
			'at the bracket that holds it',
			'read(id)) + 1',
			'read(id)',
		],
		[
			'at the line it does not carry over',
			'read(id)\nnext()',
			'read(id)',
		],
		[
			'past the line the next one goes on with',
			'orders\n  .map(read)\nnext()',
			'orders\n  .map(read)',
		],
		[
			'past the line that ends in an operator',
			'total +\n  amount\nnext()',
			'total +\n  amount',
		],
		[
			'at the end of code left open',
			'read(id',
			'read(id',
		],
	])('%s', (_, code, expected) => {
		expect(endOf(code)).toBe(expected)
	})
})

describe('loopsOf: what runs once per item', () => {
	it('reads a braceless body and a call with type arguments', () => {
		expect(
			loopsOf(
				'for (const id of ids) read(id)\nids.map<Order>((id) => read(id))',
			).map(({ kind }) => kind),
		).toEqual([
			'for',
			'map',
		])
	})

	it.each([
		[
			'a call left open',
			'ids.map((id) => read(id)',
		],
		[
			'a loop left open',
			'for (const id of ids',
		],
		[
			'a type named as a list helper',
			'type Batch = InBatches<Order>',
		],
	])('leaves %s alone', (_, code) => {
		expect(loopsOf(code)).toEqual([])
	})
})

describe('declarationOf: the nearest value of a name', () => {
	const code =
		'const rows = first\n{\n  const rows = inner\n}\nlet later\nconst total = rows.length'

	it('skips a declaration of a block that closed', () => {
		const found = declarationOf(code, 'rows', code.indexOf('rows.length'))

		expect(
			code
				.slice(
					...(found?.value ?? [
						0,
						0,
					]),
				)
				.trim(),
		).toBe('first')
	})

	it('answers nothing for a name with no value', () => {
		expect(declarationOf(code, 'later', code.length)).toBeUndefined()
	})
})
