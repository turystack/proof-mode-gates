// biome-ignore-all lint/suspicious/noTemplateCurlyInString: template literals held as text — the input under test

import { describe, expect, it } from 'vitest'

import { runChecks } from '@/checks/registry.js'

const USE_CASE =
	'domains/billing/src/use-cases/invoice/list-invoices/list-invoices.use-case.ts'
const SCHEMA = 'packages/database/src/database.schema.ts'

const TABLES = `
export const invoice = pgTable('invoice', {
  invoice_id: id('inv'),
  due_at: timestamp(),
  number: text(),
  status: text(),
  tolerance_minutes: integer(),
})
export const invoice_line = pgTable('invoice_line', {
  invoice_id: idRef('inv'),
  invoice_line_id: id('inl'),
  status: text(),
})
`

async function findingsOf(
	body: string,
	file = USE_CASE,
	schema: string | null = TABLES,
) {
	const sources: Record<string, string> = {
		[file]: body,
		...(schema === null
			? {}
			: {
					[SCHEMA]: schema,
				}),
	}
	const [result] = await runChecks(
		{
			changed: [],
			files: Object.keys(sources),
			read: async (path) => sources[path] ?? '',
			workingDirectory: '/virtual',
		},
		[
			'no-raw-sql-filter',
		],
	)

	return result?.violations.map((violation) => violation.message) ?? []
}

const EXISTENCE = 'related.<relation>.some'
const NEVER = 'never()'
const MINUTES = 'addMinutes(column, minutes)'
const SEARCH = 'matchesTerm(value, term, mode)'
const NAMES = 'writes names of the schema as text'

describe('REP-L6 · gate:no-raw-sql-filter', () => {
	it.each([
		[
			'an exists over another table',
			'sql`exists (select 1 from ${invoice_line} where ${invoice_line.invoice_id} = ${fields.invoice_id})`',
			EXISTENCE,
		],
		[
			'a not exists over several lines',
			'sql`not exists (\n  select 1\n    from ${invoice_line}\n   where ${invoice_line.invoice_id} = ${fields.invoice_id}\n)`',
			EXISTENCE,
		],
		[
			'the subquery given to the exists operator',
			'exists(sql`(select 1 from ${invoice_line} where ${invoice_line.invoice_id} = ${fields.invoice_id})`)',
			EXISTENCE,
		],
		[
			'an exists inside a longer condition',
			"sql`${fields.status} = 'open' and exists (select 1 from ${invoice_line})`",
			EXISTENCE,
		],
		[
			'an operator taken from the object of operators',
			'operators.sql`exists (select 1 from ${invoice_line})`',
			EXISTENCE,
		],
		[
			'false',
			'user_id === null ? sql`false` : eq(fields.user_id, user_id)',
			NEVER,
		],
		[
			'1 = 0',
			'or(...conditions) ?? sql` 1 = 0 `',
			NEVER,
		],
		[
			'make_interval over a column',
			'sql`${fields.due_at} + make_interval(mins => ${fields.tolerance_minutes}) < ${now}`',
			MINUTES,
		],
		[
			'an interval in minutes over a column',
			"sql`${fields.due_at} + interval '30 minutes' < ${now}`",
			MINUTES,
		],
		[
			'a column times an interval of one minute',
			"sql`${fields.due_at} + ${fields.tolerance_minutes} * interval '1 minute' < ${now}`",
			MINUTES,
		],
		[
			'ilike in the text',
			'sql`${fields.number} ilike ${pattern}`',
			SEARCH,
		],
		[
			'the ilike operator',
			'where: (fields, { ilike }) => ilike(fields.number, `%${term}%`)',
			SEARCH,
		],
		[
			'escapeLike building a pattern',
			'const pattern = `%${escapeLike(search.term)}%`',
			SEARCH,
		],
	])('refuses %s', async (_name, body, expected) => {
		const messages = await findingsOf(body)

		expect(messages).toHaveLength(1)
		expect(messages[0]).toContain(expected)
	})

	it.each([
		[
			'a table and its columns',
			'sql`(select count(*) from "invoice_line" where "invoice_line"."invoice_id" = ${fields.invoice_id}) > 1`',
			'invoice_line, invoice_line.invoice_id',
		],
		[
			'the columns of an alias',
			'sql`(select count(*) from ${invoice_line} as line where line.invoice_id = ${fields.invoice_id}) > 1`',
			'line.invoice_id',
		],
		[
			'a bare column in a statement',
			'raw(sql`select invoice_line_id from ${invoice_line}`)',
			'invoice_line_id',
		],
		[
			'a column in sql.raw',
			`sql.raw('"line"."invoice_id"')`,
			'line.invoice_id',
		],
	])('refuses %s written as text', async (_name, body, expected) => {
		const messages = await findingsOf(body)

		expect(messages).toHaveLength(1)
		expect(messages[0]).toContain(NAMES)
		expect(messages[0]).toContain(expected)
	})

	it.each([
		[
			'the operators',
			"where: (fields, { addMinutes, and, lt, never, related }) => and(related.lines.some((line, { eq }) => eq(line.status, 'paid')), lt(addMinutes(fields.due_at, 30), now), never())",
		],
		[
			'a raw lock',
			"raw(sql`select ${invoice.invoice_id} from ${invoice} where ${invoice.status} = 'open' for update skip locked limit 1`)",
		],
		[
			'an aggregation with typed columns',
			"sql`(select count(*) from ${invoice_line} where ${invoice_line.invoice_id} = ${fields.invoice_id} and ${invoice_line.status} = 'paid') < ${fields.tolerance_minutes}`",
		],
		[
			'a typed alias',
			"const later = alias(invoice, 'later')\nraw(sql`select distinct on (${later.status}) ${later.invoice_id} from ${invoice} as ${later}`)",
		],
		[
			'an exists of a whole statement',
			'raw(sql`select ${invoice.invoice_id} from ${invoice} where not exists (select 1 from ${invoice_line})`)',
		],
		[
			'a fragment a statement takes in by its name',
			'const open = sql`exists (select 1 from ${invoice_line})`\nraw(sql`select ${invoice.invoice_id} from ${invoice} where ${open}`)',
		],
		[
			'an exists that aggregates',
			'sql`exists (select 1 from ${invoice_line} group by ${invoice_line.invoice_id} having count(*) > 1)`',
		],
		[
			'an exists over the rows of a function',
			"sql`exists (select 1 from jsonb_array_elements(${fields.items}) as item where item ->> 'kind' = 'gear')`",
		],
		[
			'a condition in the order',
			'orderBy: (fields, { sql }) => [sql`exists (select 1 from ${invoice_line})`]',
		],
		[
			'minutes added to a value',
			"sql`${fields.due_at} < now() + interval '30 minutes' and ${fields.due_at} < ${now}::timestamptz + interval '5 minutes'`",
		],
		[
			'days added to a column',
			"sql`${fields.due_at} + interval '30 days' < ${now}`",
		],
		[
			'false among other words',
			'sql`coalesce(${fields.status} = ${status}, false)`',
		],
		[
			'a typed value that is false',
			'columns: { is_open: sql<boolean>`false` }',
		],
		[
			'escapeLike beside a plain like',
			'like(fields.number, `${escapeLike(term)}%`)',
		],
		[
			'a comment',
			'// sql`exists (select 1 from "invoice_line")` and escapeLike( were here\n/* ilike(fields.number, term) */\nconst total = 1',
		],
		[
			'a comment and a string of the SQL',
			"sql`${fields.status} = 'exists (select 1 from invoice_line)' -- from invoice_line ilike\n`",
		],
		[
			'a common string and an untagged template',
			"const text = 'exists (select 1 from invoice_line)'\nconst other = `from invoice_line where false ilike`",
		],
		[
			'the names the SQL gives itself',
			'raw(sql`with recent as (select ${invoice.invoice_id} as invoice_id from ${invoice}) select recent.invoice_id from recent`)',
		],
		[
			'the bare names an insert and a set take',
			"raw(sql`insert into ${invoice_line} (invoice_id, status) values (${id}, 'open') on conflict (invoice_id) do update set status = 'open'`)",
		],
	])('lets %s through', async (_name, body) => {
		expect(await findingsOf(body)).toEqual([])
	})

	it.each([
		'domains/billing/src/use-cases/invoice/list-invoices/list-invoices.test.ts',
		'domains/billing/src/adapters/ledger/ledger.adapter.ts',
		'domains/billing/src/migrations/fill-status.ts',
		'packages/database/src/seed.ts',
		'apps/api/src/health.controller.ts',
	])('does not read %s', async (file) => {
		expect(await findingsOf('sql`false`', file)).toEqual([])
	})

	it('reads a flow and the readers of a domain', async () => {
		for (const file of [
			'domains/~orchestration/src/flows/close-invoice/close-invoice.flow.ts',
			'domains/billing/src/database.readers.ts',
		]) {
			expect(await findingsOf('sql`false`', file)).toHaveLength(1)
		}
	})

	it('reports no name when the project has no schema to compare with', async () => {
		const body =
			'raw(sql`select "invoice_line"."invoice_id" from "invoice_line"`)'

		expect(await findingsOf(body, USE_CASE, null)).toEqual([])
	})
})
