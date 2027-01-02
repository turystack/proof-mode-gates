import { describe, expect, it } from 'vitest'

import { linksOf, readModule } from '@/module-links.js'

const module = (...lines: string[]) => readModule(lines.join('\n'))

describe('what a module says of the others', () => {
	it('tells a barrel from a module, and keeps the alias a name goes by', () => {
		const barrel = module(
			"'use client'",
			"export * from './order.js'",
			"export * as money from './money.js'",
			"export { cancel as cancelOrder, type Reason } from './cancel.js'",
			"export type { Order } from './order.types.js'",
			"// export { no } from './no.js'",
		)

		expect(barrel.isBarrel).toBe(true)
		expect(barrel.passes).toEqual([
			{
				imported: '*',
				module: './order.js',
				name: '*',
			},
			{
				imported: '*',
				module: './money.js',
				name: 'money',
			},
			{
				imported: 'cancel',
				module: './cancel.js',
				name: 'cancelOrder',
			},
		])
		expect(
			module("import './setup.js'", "export * from './a.js'"),
		).toMatchObject({
			isBarrel: false,
			whole: [
				'./setup.js',
			],
		})
	})

	it('passes on what it imports and then exports', () => {
		expect(
			module("import { a as b } from './a.js'", 'export { b as c }').passes,
		).toEqual([
			{
				imported: 'a',
				module: './a.js',
				name: 'c',
			},
		])
	})

	it('runs whole what it loads by hand, and a mocked module only when the real one is asked for', () => {
		expect(
			module(
				"const page = lazy(() => import('./page.js'))",
				"const old = require('./old.js')",
				"type Page = typeof import('./types.js')",
				"vi.mock('./client.js')",
			).whole,
		).toEqual([
			'./page.js',
			'./old.js',
		])
		expect(
			module(
				"vi.mock('./client.js', async (importOriginal) => importOriginal())",
			).whole,
		).toEqual([
			'./client.js',
		])
	})

	it('counts a default, a destructured value, and no type', () => {
		const { types, values } = module(
			'export const { a, b: renamed } = make()',
			'export default defineRoute({})',
			'export type Order = string',
			'export interface Line {}',
			'export const enum Kind { One }',
			'export function *each() {}',
		)

		expect(values).toEqual([
			'Kind',
			'each',
			'a',
			'renamed',
			'default',
		])
		expect(types).toEqual([
			'Order',
			'Line',
		])
	})
})

describe('who uses a value', () => {
	const FILES: Record<string, string> = {
		'apps/web/package.json': '{"name":"@acme/web"}',
		'apps/web/src/alias.ts': "import { total } from '~/money'",
		'apps/web/src/aliased.ts': "import { total } from '#money'",
		'apps/web/src/all.ts': "import * as money from './money.js'",
		'apps/web/src/barrel.ts': "export { total as sum } from './money.js'",
		'apps/web/src/based.ts': "import { total } from '$base/money'",
		'apps/web/src/exact.ts': "import { total } from 'money'",
		'apps/web/src/money.ts': 'export const total = 1\nexport const tax = 2',
		'apps/web/src/second.ts': "export * from '@/barrel'",
		'apps/web/src/tax.ts': "import { tax } from './money.js'",
		'apps/web/src/through.ts': "import { sum } from './second'",
		'apps/web/src/type.ts': "import type { total } from './money.js'",
		'apps/web/src/unknown.ts': "import { total } from './generated/index.js'",
		'apps/web/tsconfig.json':
			'{"extends":"../../tsconfig.base","compilerOptions":{"paths":{"~/*":["./src/*"],"money":["./src/money.ts"]}}}',
		'domains/sales/package.json':
			'{"name":"@acme/sales","exports":{".":"./dist/index.js","./testing":{"types":"./dist/testing/index.d.ts","default":"./dist/testing/index.js"}}}',
		'domains/sales/src/fake.ts': "import { money } from '@acme/web'",
		'domains/sales/src/testing/index.ts': 'export const fake = 1',
		'tsconfig.base.json':
			'{"compilerOptions":{"paths":{"$base/*":["./apps/web/src/*"]}}}',
	}
	const links = linksOf(
		{
			changed: [],
			files: Object.keys(FILES),
			read: async (file) => FILES[file] ?? '',
			workingDirectory: '/nowhere',
		},
		[
			{
				dir: 'apps/web',
				name: '@acme/web',
				scripts: {},
				uses: [],
			},
			{
				dir: 'domains/sales',
				name: '@acme/sales',
				scripts: {},
				uses: [],
			},
		],
		(file) => file.split('/').slice(0, 2).join('/'),
		(file) => file.includes('/src/'),
	)

	it('is found through aliases, barrels and another name, and never by a type', async () => {
		expect(
			(
				await links.usersOf('apps/web/src/money.ts', [
					'total',
				])
			).sort(),
		).toEqual([
			'apps/web/src/alias.ts',
			'apps/web/src/aliased.ts',
			'apps/web/src/all.ts',
			'apps/web/src/based.ts',
			'apps/web/src/exact.ts',
			'apps/web/src/through.ts',
			// Nothing on the disk answers for its import: the name alone does.
			'apps/web/src/unknown.ts',
		])
		expect(
			await links.usersOf('apps/web/src/money.ts', [
				'tax',
			]),
		).toEqual([
			'apps/web/src/all.ts',
			'apps/web/src/tax.ts',
		])
	})

	it('reads the source behind an entry of another package', async () => {
		expect(
			await links.resolve('apps/web/src/tax.ts', '@acme/sales/testing'),
		).toBe('domains/sales/src/testing/index.ts')
		expect(await links.resolve('apps/web/src/tax.ts', '@acme/sales')).toBe(
			'package:@acme/sales',
		)
		expect(await links.resolve('apps/web/src/tax.ts', 'zod')).toBeUndefined()
	})
})
