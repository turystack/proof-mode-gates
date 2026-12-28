import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { camelFromSnake } from '@/checks/project-source.js'
import {
	DISTINCT_HELPERS,
	HANDLER_HELPERS,
	handMadeHelpers,
	LIST_HELPERS,
	utilsHandMade,
} from '@/checks/utils-hand-made.js'

// turystack-proof:pattern-data — the dirty sources below are deliberate violations, held as data so the check can be proved to fire on them.

const UTILS_SOURCE = join(
	dirname(fileURLToPath(import.meta.url)),
	'../../../utils/src',
)

function helpersIn(source: string) {
	return handMadeHelpers(source).map(({ helper }) => helper)
}

async function run(files: Record<string, string>) {
	return await utilsHandMade.run({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})
}

describe('PRJ-22 · a helper of @turystack/utils is never written by hand', () => {
	it.each([
		[
			'unique',
			'const ids = [...new Set(lines.map((line) => line.id))]',
		],
		[
			'unique',
			'const ids = [\n\t...new Set<string>([\n\t\t...first,\n\t\t...second,\n\t]),\n].sort()',
		],
		[
			'unique',
			'const ids = Array.from(new Set(all))',
		],
		[
			'compact',
			'const parts = [city, region].filter(Boolean).join(", ")',
		],
		[
			'compact',
			'const parts = list.filter((part) => part !== null)',
		],
		[
			'compact',
			'const parts = list\n\t.map(read)\n\t.filter(part => part != undefined)',
		],
		[
			'compact',
			'const parts = list.filter(\n\t(part): part is Part => part !== undefined && part !== null,\n)',
		],
		[
			'sumBy',
			'const total = lines.reduce((total, line) => total + line.amount, 0)',
		],
		[
			'sumBy',
			'const total = lines.reduce<number>(\n\t(sum: number, { amount }: Line) => sum + Math.round((amount ?? 0) * 100),\n\t0,\n)',
		],
		[
			'sumBy',
			'const total = STATUSES.reduce((sum, status) => sum + (by[status] ?? 0), 0)',
		],
		[
			'sum',
			'const total = amounts.reduce((sum, amount) => sum + amount, 0)',
		],
		[
			'omitUndefined',
			'const defined = Object.fromEntries(\n\tObject.entries(changes).filter(([, value]) => value !== undefined),\n)',
		],
		[
			'omitUndefined',
			'const defined = Object.fromEntries(Object.entries(changes).filter(([_key, value]) => value !== undefined))',
		],
		[
			'mapValues',
			'const doubled = Object.fromEntries(\n\tObject.entries(prices ?? {}).map(([key, value]) => [\n\t\tkey,\n\t\tvalue * 2,\n\t]),\n)',
		],
		[
			'keyBy',
			'const byId = new Map(\n\trows.map((row) => [\n\t\trow.id,\n\t\trow,\n\t]),\n)',
		],
		[
			'keyBy',
			'const byId = new Map<string, Row>(rows.filter(isOpen).map((row) => [row.id, row] as const))',
		],
		[
			'uniqueBy',
			'const people = [...new Map(all.map((person) => [person.id, person])).values()]',
		],
		[
			'unique',
			'const ids = all.filter((id, index, list) => list.indexOf(id) === index)',
		],
		[
			'compact',
			'const parts = list.filter((part) => !!part)',
		],
		[
			'compact',
			'const parts = list.filter((part) => Boolean(part))',
		],
	])('refuses a hand-made %s: %s', (helper, source) => {
		expect(helpersIn(source)).toEqual([
			helper,
		])
	})

	it.each([
		[
			'a set to look up, to measure or to grow',
			'const held = new Set(granted)\nconst count = new Set(ids).size\nconst seen = [...new Set(ids).add(id)]\nconst both = [...new Set(ids), last]\nrun(...new Set(ids))',
		],
		[
			'a copy of a set with a mapper',
			'const labels = Array.from(new Set(ids), (id) => id.trim())',
		],
		[
			'a filter that asks the item, or keeps one kind of missing value for a reason of its own',
			'list.filter((item) => item.storage !== undefined)\nlist.filter((item) => item !== null && item.isOpen())\nlist.filter((item) => item === null)\nlist.filter((item, index) => index !== null)\nlist.filter((item) => other !== null)\nlist.filter((item) => !!other)\nlist.filter((item, index) => others.indexOf(item) === other)',
		],
		[
			'the pieces of a split, where only the empty text leaves',
			"const ids = (query.ids ?? '').split(',').filter(Boolean)\nconst words = name\n\t.split(/\\s+/u)\n\t.map((word) => word.trim())\n\t.filter(Boolean)",
		],
		[
			'a filter of the database, of drizzle and of zod',
			'const rows = await database.select().from(order).where(and(isNotNull(order.id), eq(order.id, id)))\nconst open = count().filter(isNull(order.closed_at))\nconst schema = z.array(z.string()).transform((items) => items.length).refine((items) => items !== null)',
		],
		[
			'a reduce that does more than add',
			"list.reduce((total, item) => total + item.amount, start)\nlist.reduce((text, item) => text + item.name, '')\nlist.reduce((hash, item) => (hash + item.code) % 97, 0)\nlist.reduce((total, item) => total * item.rate, 0)\nlist.reduce((total, item) => total + item.amount / total, 0)\nlist.reduce((total, item, index) => total + item.amount * index, 0)\nlist.reduce((total, item) => total + item.amount > 9 ? 1 : 0, 0)\nlist.reduce((last, item) => (item.at > last ? item.at : last), 0)",
		],
		[
			'entries that change the key, keep some, or come from a list',
			'Object.fromEntries(Object.entries(labels).map(([key, value]) => [value, key]))\nObject.fromEntries(Object.entries(labels).map(([key, value]) => [nameOf(key), value]))\nObject.fromEntries(keys.map((key) => [key, labels[key]]))\nObject.fromEntries(Object.entries(labels).filter(([key]) => key !== undefined))\nObject.fromEntries(Object.entries(labels).filter(([, value]) => value !== null))\nObject.fromEntries(Object.entries(labels).filter(([, value]) => value !== undefined).map(([key, value]) => [value, key]))',
		],
		[
			'a map of something else than the item',
			'new Map(rows.map((row) => [row.id, row.name]))\nnew Map(rows.map((row, index) => [index, row]))\nnew Map([["a", 1]])\nnew Map<string, Row>()\nnew Map(rows.map(entryOf))',
		],
		[
			'the shapes in a comment and in a string',
			"// [...new Set(ids)]\nconst text = 'list.filter(Boolean)'",
		],
	])('lets %s pass', (_, source) => {
		expect(helpersIn(source)).toEqual([])
	})

	it.each([
		'export function debounce(callback: () => void, wait: number) {}',
		'const clamp = (value: number, low: number, high: number): number => value',
		'function groupBy<Item>(items: Item[], key: (item: Item) => string) {}',
		'const unique = <T,>(items: T[]) => items',
		'const sum = (amounts: readonly number[]) => 0',
		'function chunk(ids: string[], size: number): string[][] {}',
		'function pick<Source, Key extends keyof Source>(source: Source, keys: Key[]) {}',
	])(
		'refuses a function that is a helper by name and by shape: %s',
		(source) => {
			expect(helpersIn(source)).toHaveLength(1)
		},
	)

	it.each([
		'function pick(next: Spot) {}',
		'async function toggle(keys: string[], ticked: boolean) {}',
		'function unique(): number {}',
		'const range = { from, to }',
		'const sum = first + second',
		'const isRecord = isPlainObject(value)',
		'const once = this.provider_invoice_id === null',
		'function sortBy(column: string) {}',
		"import { omit } from '@turystack/utils'\nconst review = omit(input, ['partner_id'])",
		'class Slot { static pick(list: Slot[]) {} }',
	])('lets a homonym and a use pass: %s', (source) => {
		expect(helpersIn(source)).toEqual([])
	})

	it('knows every helper of the library', ({ skip }) => {
		skip(!existsSync(UTILS_SOURCE), 'the library is not checked out here')

		const published = readdirSync(UTILS_SOURCE, {
			withFileTypes: true,
		})
			.filter((entry) => entry.isDirectory())
			.flatMap(({ name }) => [
				...readFileSync(join(UTILS_SOURCE, name, 'index.ts'), 'utf8').matchAll(
					/^export \* from '\.\/([\w-]+)\.js'/gm,
				),
			])
			.map(([, file = '']) => camelFromSnake(file.replaceAll('-', '_')))

		expect(
			[
				...DISTINCT_HELPERS,
				...HANDLER_HELPERS,
				...LIST_HELPERS,
			].sort(),
		).toEqual(published.sort())
	})

	it('reads production code of both layers, and nothing of the tests', async () => {
		const source = 'const ids = [...new Set(all)]'
		const { violations } = await run({
			'apps/api/e2e/support/harness.ts': source,
			'apps/console/src/features/order/order-list.tsx': source,
			'apps/console/src/routeTree.gen.ts': source,
			'domains/order/src/entities/order/order.mock.ts': source,
			'domains/order/src/order.database-case.ts': source,
			'domains/order/src/order.test.ts': source,
			'domains/order/src/support/test/order.fixtures.ts': source,
			'domains/order/src/use-cases/order/list-orders/list-orders.use-case.ts':
				source,
			'packages/web-ui/src/support/list.ts': source,
			'src/lists/unique.ts': source,
		})

		expect(violations.map(({ file, rule }) => `${file} ${rule}`)).toEqual([
			'apps/console/src/features/order/order-list.tsx PRJ-22',
			'domains/order/src/use-cases/order/list-orders/list-orders.use-case.ts PRJ-22',
			'packages/web-ui/src/support/list.ts PRJ-22',
		])
	})

	it('names the helper, and the manifest that does not declare the library', async () => {
		const { state, violations } = await run({
			'apps/api/package.json': '{"dependencies":{"@turystack/utils":"^0.1.0"}}',
			'apps/api/src/list.ts': '\nconst ids = [...new Set(all)]',
			'domains/order/package.json': '{}',
			'domains/order/src/list.ts': 'const parts = all.filter(Boolean)',
		})

		expect(state).toBe('fail')
		expect(
			violations.map(({ line, message }) => `${line}: ${message}`),
		).toEqual([
			'2: `[...new Set(…)]` — `unique(list)` from `@turystack/utils`',
			"1: `.filter(Boolean)` — `compact(list)` from `@turystack/utils` (add it to `domains/order/package.json`); it drops `null` and `undefined` only, while `.filter(Boolean)` also drops `0`, `''` and `false`: a value that may be one of them becomes `undefined` first",
		])
	})
})
