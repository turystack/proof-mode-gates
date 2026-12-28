import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	boundNames,
	variablesCamelCase,
} from '@/checks/variables-camel-case.js'

// turystack-proof:pattern-data — the dirty sources below are deliberate violations, held as data so the check can be proved to fire on them.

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

async function refused(source: string, file = 'domains/order/src/order.ts') {
	const result = await variablesCamelCase.run(
		contextOf({
			[file]: source,
		}),
	)

	return result.violations.map(
		(violation) =>
			`${violation.line}:${/`([^`]+)`/.exec(violation.message)?.[1]}`,
	)
}

describe('PRJ-20 · a name is camelCase, a snake_case key is never destructured', () => {
	it.each([
		[
			'const',
			'const order_limit = await read()',
			[
				'1:order_limit',
			],
		],
		[
			'let and var, typed or not',
			'let store_id: string\nvar page_2 = 1\nlet total_items!: number',
			[
				'1:store_id',
				'2:page_2',
				'3:total_items',
			],
		],
		[
			'an exported const',
			'export const order_schema = z.object({})',
			[
				'1:order_schema',
			],
		],
		[
			'every declarator of the statement',
			'let first = read(a, b_c),\n\tsecond_page: Map<string, number> = x,\n\tthird_page',
			[
				'2:second_page',
				'3:third_page',
			],
		],
		[
			'the variable of a loop',
			'for (const order_item of items) {}\nfor (let page_index = 0, page_end = 3; ; ) {}',
			[
				'1:order_item',
				'2:page_index',
				'2:page_end',
			],
		],
		[
			'a destructuring, on one line or many',
			'const { store_id, name } = context\nconst {\n\ttotal_items,\n} = page',
			[
				'1:store_id',
				'3:total_items',
			],
		],
		[
			'a default, a rename to snake_case and a rest',
			'const { page_size = 10, a: local_name = {}, b: c_d, ...other_fields } = query',
			[
				'1:page_size',
				'1:local_name',
				'1:c_d',
				'1:other_fields',
			],
		],
		[
			'a nested pattern, an array and a computed or quoted key',
			"const { store: { owner_id }, 'x-y': header_value, [key_name]: picked_value } = a\nconst [first_row, , { row_id }, ...other_rows] = rows",
			[
				'1:owner_id',
				'1:header_value',
				'1:picked_value',
				'2:first_row',
				'2:row_id',
				'2:other_rows',
			],
		],
		[
			'a declaration inside a template literal expression',
			`run(\`\${list.map((item) => { const item_id = item.id; return item_id })}\`)`,
			[
				'1:item_id',
			],
		],
		[
			'a key taken out of a record, renamed or not, at any depth',
			"const { store_id: storeId, 'page_size': pageSize = 1, last_order: { id } } = a",
			[
				'1:store_id',
				'1:page_size',
				'1:last_order',
			],
		],
		[
			'a key a rest drops, renamed or not',
			'const { secret_hash, ...rest } = row\nconst { partner_id: partnerId, ...review } = input\nconst { owner: { user_id: userId }, ...third } = row\nconst read = ({ store_id: storeId, ...others }: Input) => others',
			[
				'1:secret_hash',
				'2:partner_id',
				'3:user_id',
				'4:store_id',
			],
		],
		[
			'the parameters of a function, a method and a constructor',
			'function read(store_id: string, page_size = 10): number {}\nclass A {\n\tconstructor(@Inject(TOKEN) private readonly order_service: Service) {}\n\tasync list(user_id?: string, ...other_ids: string[]): Promise<void> {}\n\tpage(page_index = 0): Promise<void> {}\n}',
			[
				'1:store_id',
				'1:page_size',
				'3:order_service',
				'4:user_id',
				'4:other_ids',
				'5:page_index',
			],
		],
		[
			'the parameters of a callback, typed or not',
			'items.map((order_item) => order_item.id)\nitems.map(row_item => 1)\nconst find = async (user_id): Promise<void> => {}\nitems.map(async (first_row, index_of) => {})',
			[
				'1:order_item',
				'2:row_item',
				'3:user_id',
				'4:first_row',
				'4:index_of',
			],
		],
		[
			'a destructured parameter, renamed or not',
			'const find = ({ store_id }: Input) => store_id\nitems.map(({ user_id: userId }) => userId)\nfunction read({ page_size }: { page_size: number }) {}',
			[
				'1:store_id',
				'2:user_id',
				'3:page_size',
			],
		],
		[
			'a parameter named inside a type',
			'type Find = (user_id: string) => void\ninterface Reader { read(store_id: string): Promise<void> }',
			[
				'1:user_id',
				'2:store_id',
			],
		],
		[
			'a name with a word in upper case',
			'const store_ID = 1\nconst totalBRL_net = 2',
			[
				'1:store_ID',
				'2:totalBRL_net',
			],
		],
		[
			'a caught error',
			'try {} catch (first_error) {}',
			[
				'1:first_error',
			],
		],
	])('refuses %s', async (_, source, expected) => {
		expect(await refused(source)).toEqual(expected)
	})

	it.each([
		[
			'camelCase, PascalCase, UPPER_CASE and a leading underscore',
			'const orderLimit = 1\nconst OrderCard = 2\nconst MAX_ORDER_ITEMS = 3\nconst _unused = 4\nconst iso8601 = 5',
		],
		[
			'a destructuring of camelCase keys, renamed or not',
			'const { storeId, size: pageSize = 10, owner: { id }, [key_name]: picked } = context\nconst read = ({ name }: Input) => name',
		],
		[
			'a key dropped by the helper, and a camelCase rest',
			"const review = omit(input, ['partner_id'])\nconst { storeId, ...others } = input",
		],
		[
			'an object key, a type member and a property access',
			'const order = { store_id: storeId, totals: { total_items: 1 } }\ntype Order = { store_id: string }\nconst id = order.store_id\norder.total_items = 2',
		],
		[
			'the type and the default beside a name',
			'const { a }: { store_id: string } = x\nconst { b = other_value.store_id } = y\nconst c: Record<string, { store_id: string }> = {}',
		],
		[
			'a camelCase parameter',
			'class A { constructor(private readonly orderRepository: Repository<"order">) {}\n read(userId: string, { name }: Input) {} }\nitems.map((item) => item.store_id)',
		],
		[
			'the arguments of a call and the test of a condition',
			'run(order_limit, other.store_id)\nif (store_id) {}\nfor (;page_index;) {}\nconst a = open ? read(store_id) : {}\nconst b = open ? (store_id) : () => 1',
		],
		[
			'the generic of a parameter',
			'function read(owner: Extract<\n\tOwner,\n\t{ user_id: string }\n>, plan: Plan) {}',
		],
		[
			'a type member and an index signature',
			'type A = { store_id: string, read(id: string): { user_id: string }, [some_key: string]: unknown }',
		],

		[
			'a word in a comment, a string or after `as const`',
			"// const store_id = 1\nconst text = 'let store_id = 1'\nconst list = [1] as const\nstore_id = 2",
		],
		[
			'the commas of a call, a generic or the next statement',
			'const a = read(b, c_d)\nconst e = new Map<string, f_g>()\nconst h: Pair<string, i_j, k> = l\nconst p = new Map<\n\tstring,\n\t{ q_r: string }\n>()\nconst s = make<\n\tstring,\n\tt_u\n>()\nrun(m), n_o = 1',
		],
	])('lets %s pass', async (_, source) => {
		expect(await refused(source)).toEqual([])
	})

	it('reads tests, the frontend and the backend, and skips generated code', async () => {
		const source = 'const store_id = 1'
		const result = await variablesCamelCase.run(
			contextOf({
				'apps/api/src/order.controller.ts': source,
				'apps/console/src/~sdk/order.ts': source,
				'apps/console/src/features/order/card.tsx': source,
				'apps/console/src/routeTree.gen.ts': source,
				'domains/order/dist/order.ts': source,
				'domains/order/src/order.test.ts': source,
				'packages/database/drizzle/schema.ts': source,
			}),
		)

		expect(
			result.violations.map(({ file, rule }) => `${file} ${rule}`),
		).toEqual([
			'apps/api/src/order.controller.ts PRJ-20',
			'apps/console/src/features/order/card.tsx PRJ-20',
			'domains/order/src/order.test.ts PRJ-20',
		])
		expect(result.state).toBe('fail')
	})

	it('says the name to write, and the key that keeps the data', async () => {
		const result = await variablesCamelCase.run(
			contextOf({
				'src/a.ts':
					'const { store_id: storeId } = x\nconst order_limit = 1\nconst find = (user_id: string) => 1',
			}),
		)

		expect(result.violations.map(({ message }) => message)).toEqual([
			"the key `store_id` is destructured — read it from its record (`record.store_id`), never take it out; to drop it from the record, `omit(record, ['store_id'])` of `@turystack/utils`",
			'the variable `order_limit` is snake_case — call it `orderLimit`; snake_case stays only in a key of data (`{ order_limit: orderLimit }`)',
			'the parameter `user_id` is snake_case — call it `userId`; snake_case stays only in a key of data (`{ user_id: userId }`)',
		])
	})

	it('says a camelCase name for one with a word in upper case', async () => {
		const result = await variablesCamelCase.run(
			contextOf({
				'src/a.ts': 'const store_ID = 1',
			}),
		)

		expect(result.violations[0]?.message).toContain('call it `storeId`')
	})

	it('keeps the offset of each name and of each key taken', () => {
		const source = 'const { a: b_c, d_e: f } = x'

		expect(boundNames(source)).toEqual([
			{
				kind: 'variable',
				name: 'b_c',
				offset: source.indexOf('b_c'),
				taken: false,
			},
			{
				kind: 'variable',
				name: 'd_e',
				offset: source.indexOf('d_e'),
				taken: true,
			},
		])
	})
})
