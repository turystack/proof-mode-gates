import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { tableSort } from '@/checks/table-sort.js'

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

const TABLE =
	'apps/backoffice/src/features/platform/components/user-table/user-table.tsx'
const SHAPE =
	'apps/backoffice/src/features/platform/support/users/users.query.ts'
const CONTRACT =
	'apps/api/src/controllers/backoffice/iam/user/user.controller.contract.ts'

const SORTED_TABLE = [
	'const query = useListUsers(list)',
	'const sorting = tableSortOf(userListQuery, list, handleListChange)',
	"const columns = [{ key: 'name', selector: (row) => <Identity title={row.name} />, sorter: true }, { key: 'created_at', sorter: true }]",
	'return <Table columns={columns} onSortChange={sorting.onSortChange} pagination={pager} sort={sorting.sort} />',
].join('\n')

const SHAPE_SOURCE =
	"export const userListQuery = {\n  pagination: PaginationSchema(),\n  sort: SortSchema(['created_at', 'name'], { default: [] }),\n}"

const CONTRACT_SOURCE = [
	"export const platformUserListQuery = QuerySchema({\n  sort: SortSchema(['created_at', 'name']),\n})",
	"export const userBackofficeRoutes = [\n  defineRoute({\n    kind: 'list',\n    operationId: 'listUsers',\n    query: platformUserListQuery,\n  }),\n]",
].join('\n')

async function messages(files: Record<string, string>): Promise<string[]> {
	const result = await tableSort.run(contextOf(files))

	return result.violations.map((violation) => violation.message)
}

describe('table-sort', () => {
	it('passes a paged table sorting by its shape, the shape matching the contract', async () => {
		const result = await tableSort.run(
			contextOf({
				[CONTRACT]: CONTRACT_SOURCE,
				[SHAPE]: SHAPE_SOURCE,
				[TABLE]: SORTED_TABLE,
			}),
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('names a paged table the header cannot order', async () => {
		expect(
			await messages({
				[TABLE]: 'return <Table columns={columns} pagination={pager} />',
			}),
		).toEqual([
			expect.stringContaining('without sort and onSortChange'),
		])
	})

	it('names a sortable column the shape does not sort by, and a shape apart from the contract', async () => {
		expect(
			await messages({
				[CONTRACT]: CONTRACT_SOURCE.replace(
					"'created_at', 'name'",
					"'created_at'",
				),
				[SHAPE]: SHAPE_SOURCE,
				[TABLE]: SORTED_TABLE.replace(
					"{ key: 'created_at', sorter: true }",
					"{ key: 'email', sorter: true }",
				),
			}),
		).toEqual([
			expect.stringContaining("the column 'email' sorts"),
			expect.stringContaining("the contract's listUsers by created_at"),
		])
	})

	it('names a list route whose query declares no sort', async () => {
		expect(
			await messages({
				[CONTRACT]:
					"export const query = QuerySchema({\n  pagination: PaginationSchema(),\n})\nexport const routes = [\n  defineRoute({\n    kind: 'list',\n    operationId: 'listUsers',\n    query: query,\n  }),\n]",
			}),
		).toEqual([
			expect.stringContaining('declares no sort'),
		])
	})

	it('skips a tree with no paged table and no list route', async () => {
		const result = await tableSort.run(
			contextOf({
				'apps/console/src/features/home/components/home-overview/home-overview.tsx':
					'return <EmptyState />',
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('reads no table and no column in a comment, and keeps the line of the ones below it', async () => {
		const result = await tableSort.run(
			contextOf({
				[SHAPE]: `/* export const userListQuery = {} */\n${SHAPE_SOURCE}`,
				[TABLE]: `/*\n * <Table pagination={pager} />\n */\n// { key: 'ghost', sorter: true }\n${SORTED_TABLE.replace("{ key: 'created_at'", "{ key: 'email'")}`,
			}),
		)

		expect(
			result.violations.map(({ line, message }) => [
				line,
				message.slice(0, 24),
			]),
		).toEqual([
			[
				7,
				"the column 'email' sorts",
			],
		])
	})

	it('names sortable columns the table hands no shape for', async () => {
		expect(
			await messages({
				[SHAPE]: SHAPE_SOURCE,
				[TABLE]: SORTED_TABLE.replace(
					'tableSortOf(userListQuery, list, handleListChange)',
					'useSorting()',
				),
			}),
		).toEqual([
			expect.stringContaining('with no list shape to check them against'),
		])
	})

	it('reads the shape a function chooses, and holds it to the contract', async () => {
		const files = {
			[CONTRACT]: CONTRACT_SOURCE,
			[TABLE]: SORTED_TABLE.replace(
				'const sorting = tableSortOf(userListQuery,',
				'const userShape = userListQueryOf(situation)\nconst sorting = tableSortOf(userShape,',
			),
		}
		const chosen = (fields: string) =>
			`const byDate = { sort: SortSchema([${fields}]) }\nexport function userListQueryOf(situation: string) {\n  return situation === 'open' ? byDate : byDate\n}`

		expect(
			await messages({
				...files,
				[SHAPE]: chosen("'created_at', 'name'"),
			}),
		).toEqual([])
		expect(
			await messages({
				...files,
				[SHAPE]: chosen("'created_at', 'name', 'email'"),
			}),
		).toEqual([
			expect.stringContaining(
				"userListQueryOf sorts by created_at, name, email but the contract's listUsers by created_at, name",
			),
		])
	})

	it('leaves to other gates a route with no operationId or no query', async () => {
		const result = await tableSort.run(
			contextOf({
				[CONTRACT]:
					"export const routes = [\n  defineRoute({ kind: 'list', operationId: 'listUsers' }),\n  defineRoute({ kind: 'list', query: query }),\n]",
			}),
		)

		expect(result.state).toBe('skipped')
	})
})
