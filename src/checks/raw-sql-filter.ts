import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { isModelSource, parseModelTables } from '@/checks/model-naming.js'
import { isTestFile } from '@/checks/project-source.js'
import { closeOf, type Literal, scan } from '@/checks/source.js'

// turystack-proof:pattern-data — the SQL below is what is being looked for, never sent to a database.

/**
 * `REP-L6` — a filter is said with the repository's operators, and what is
 * left in `sql` names its tables and columns by the schema.
 *
 * The SQL is read, not searched: each `sql` template gives its own text — the
 * `${…}` left out, the strings and the comments of the SQL blanked — so a word
 * in a comment, in a message or in a quoted value is never a finding.
 *
 * What `related`, `never` and `addMinutes` cannot reach is not asked of them:
 * a whole statement and the fragments it is built from, a value of an
 * `orderBy` or of the data written, a `targetWhere`, a `query()` builder, a
 * subquery that aggregates, limits or reads the rows of a function. There only
 * the names are read. A name is a finding when the schema of the project
 * declares it, so a common table expression, an alias of a column and a table
 * of the engine pass.
 */

const RULE = 'REP-L6'

const DOMAIN_SOURCE = /^domains\/[^/]+\/src\/.+\.ts$/
const ASIDE =
	/\.d\.ts$|\.adapter\.ts$|\.(?:fixtures?|mock)\.ts$|\/(?:adapters?|e2e|fixtures|migrations?|mocks?|tests?|testing)\//

/** The sentinel a `${…}` becomes: a private-use character, so no SQL has it and a pattern can ask for one. */
const HOLE = '\ue000'

type Hole = {
	end: number
	expression: string
	start: number
}

type Template = {
	end: number
	holes: Hole[]
	isRaw: boolean
	/** `const name = sql…`, for a fragment another template takes in. */
	owner?: string
	start: number
	/** Same length as the source of the template: strings and comments blanked. */
	text: string
	/** The same, with the strings kept: an interval says its unit in one. */
	written: string
}

type Range = readonly [
	number,
	number,
]

export type SqlSchema = {
	columns: ReadonlySet<string>
	tables: ReadonlySet<string>
}

export type RawSqlFinding = {
	at: number
	message: string
}

const blank = (text: string) => text.replace(/[^\n]/g, ' ')

const isWithin = (at: number, ranges: readonly Range[]) =>
	ranges.some(([start, end]) => at >= start && at < end)

/** A literal's own text, each `${…}` a run of {@link HOLE}. */
function readLiteral(
	source: string,
	code: string,
	literal: Literal,
): Pick<Template, 'holes' | 'text' | 'written'> {
	const holes: Hole[] = []
	const start = literal.start + 1
	const end = literal.end - 1
	let written = ''
	let at = start

	while (at < end) {
		const opensHole =
			literal.kind === 'template' &&
			source[at] === '$' &&
			source[at + 1] === '{'

		if (source[at] === '\\') {
			written += '  '
			at += 2
			continue
		}

		if (!opensHole) {
			written += source[at]
			at += 1
			continue
		}

		const close = closeOf(code, at + 1)
		const stop = close === -1 ? end : close + 1

		holes.push({
			end: stop,
			expression: source.slice(at + 2, stop - 1).trim(),
			start: at,
		})
		written += HOLE.repeat(stop - at)
		at = stop
	}

	return {
		holes,
		text: written.replace(
			/'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\//g,
			(match) => blank(match),
		),
		written,
	}
}

/** Every `sql` template and every `sql.raw('…')` of a source. */
function templatesOf(source: string): Template[] {
	const { code, literals } = scan(source)

	return literals.flatMap((literal) => {
		const before = code.slice(Math.max(0, literal.start - 300), literal.start)
		const isTagged =
			literal.kind === 'template' &&
			/(?<![\w$])sql\s*(?:<[^`;()]*>)?\s*$/.test(before)
		const isRaw = /(?<![\w$])sql\s*\.\s*raw\s*\(\s*$/.test(before)

		if (!isTagged && !isRaw) {
			return []
		}

		const owner =
			/\b(?:const|let)\s+([\w$]+)\s*(?::[^=;]+)?=\s*(?:\([^()]*\)\s*=>\s*)?sql\s*(?:<[^`;()]*>)?\s*$/.exec(
				before,
			)?.[1]

		return [
			{
				...readLiteral(source, code, literal),
				end: literal.end,
				isRaw,
				owner,
				start: literal.start,
			},
		]
	})
}

/** The templates that are a statement, or a fragment one takes in by its name. */
function statementsOf(templates: readonly Template[]): Set<Template> {
	const statements = new Set(
		templates.filter((template) => {
			const opensWithVerb =
				/^\s*(?:delete|explain|insert|lock|merge|select|update|with)\b/i.test(
					template.text,
				)
			const isSubquery = /^[\s(]*\(\s*select\b(?!\s+1\s+from\b)/i.test(
				template.text,
			)

			return opensWithVerb || isSubquery
		}),
	)

	for (const statement of statements) {
		const taken = statement.holes.map((hole) => hole.expression).join(' ')
		const names = new Set(taken.match(/[A-Za-z_$][\w$]*/g))

		for (const template of templates) {
			const isNamed = template.owner !== undefined && names.has(template.owner)
			const isInside = statement.holes.some(
				(hole) => template.start > hole.start && template.end < hole.end,
			)

			// A set visits what is added while it is walked: a fragment of a fragment too.
			if (isNamed || isInside) {
				statements.add(template)
			}
		}
	}

	return statements
}

/** What no `where` operator reaches: values written, ordering, a query builder. */
const VALUE_PROPERTY =
	/\b(?:columns|data|extras|groupBy|orderBy|set|setWhere|targetWhere)\s*:/g
const BUILDER_CALL =
	/\.\s*(?:fullJoin|groupBy|having|innerJoin|leftJoin|orderBy|rightJoin|select|set|where)\s*\(/g

function valueRanges(code: string): Range[] {
	const ranges: Range[] = []

	for (const match of code.matchAll(BUILDER_CALL)) {
		const open = match.index + match[0].length - 1

		ranges.push([
			open,
			closeOf(code, open),
		])
	}

	for (const match of code.matchAll(VALUE_PROPERTY)) {
		const start = match.index + match[0].length
		let depth = 0
		let end = start

		for (; end < code.length; end += 1) {
			const character = code[end] ?? ''
			const isOpening = '([{'.includes(character)
			const isClosing = ')]}'.includes(character)

			depth += isOpening ? 1 : isClosing ? -1 : 0

			if (depth < 0 || (depth === 0 && character === ',')) {
				break
			}
		}

		ranges.push([
			start,
			end,
		])
	}

	return ranges
}

const EXISTENCE =
	/(?:\b(not\s+)?exists\s*|^\s*)(\()\s*select\s+1\s+from\s+(lateral\b|\(|"?\w+"?\s*\(|)/gi
/** What a subquery does that a relation's condition cannot say. */
const BEYOND_A_RELATION =
	/\b(?:group\s+by|having|lateral|limit|offset|union|intersect|except|over\s*\(|jsonb?_\w+\s*\(|unnest\s*\(|generate_series\s*\()/i

/** Whether the text asks if a row of another table is there. */
function existenceIn(text: string): boolean {
	return [
		...text.matchAll(EXISTENCE),
	].some((match) => {
		const open = match.index + match[0].indexOf('(')
		const close = closeOf(text, open)
		const body = text.slice(open, close === -1 ? text.length : close)
		const readsATable = match[3] === ''

		return readsATable && !BEYOND_A_RELATION.test(body)
	})
}

const IMPOSSIBLE = /^[\s(]*(?:false|1\s*=\s*0|0\s*=\s*1|1\s*<>\s*1)[\s)]*$/i

/** Names a value of the call comes from, never a row. */
const INPUT = new Set([
	'config',
	'context',
	'input',
	'options',
	'params',
	'query',
	'reader',
	'request',
	'scope',
	'this',
])

/** `fields.due_at`, `tables.order.due_at` — a column, and not `now` nor `input.due_at`. */
function namesColumn(expression: string, schema: SqlSchema): boolean {
	const path = /^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)+$/.test(
		expression,
	)
		? expression.split(/\s*\.\s*/)
		: []
	const [root = ''] = path
	const isDeclared =
		schema.columns.size === 0 || schema.columns.has(path.at(-1) ?? '')

	return path.length > 1 && !INPUT.has(root) && isDeclared
}

const MINUTES =
	/(\ue000+|"?\w+"?\s*\.\s*"?\w+"?)\s*(?:\+\s*make_interval\s*\(\s*mins\s*=>|[+-]\s*interval\s*'\s*\d+\s*min(?:ute)?s?\s*'|\+\s*[^+;]{1,120}?\*\s*interval\s*'\s*1?\s*min(?:ute)?s?\s*')/gi

/** Whether minutes are added to a column. */
function minutesIn(template: Template, schema: SqlSchema): boolean {
	return [
		...template.written.matchAll(MINUTES),
	].some((match) => {
		const isCode = template.text[match.index] === match[0][0]
		const at = template.start + 1 + match.index
		const last = at + (match[1]?.length ?? 0)
		const hole = template.holes.find(
			({ end, start }) => start < last && end >= last,
		)
		const isColumn = hole ? namesColumn(hole.expression, schema) : true

		return isCode && isColumn
	})
}

const NOT_AN_ALIAS =
	/^(?:as|cross|for|full|group|having|inner|join|lateral|left|limit|natural|on|order|right|set|union|using|where|window)$/i
const SOURCE =
	/(?<!distinct\s)\b(?:from|join|into|update|using)\s+(?:only\s+)?(?:(\ue000+)|(?:"?public"?\s*\.\s*)?"?(\w+)"?)(?!\s*\()(?:\s+(?:as\s+)?"?(\w+)"?)?/gi

type Names = {
	/** Aliases, and the tables written without one. */
	aliases: Set<string>
	/** Names the SQL itself gives: a column's alias, a CTE, the columns of a function's rows. */
	given: Set<string>
}

/** What the SQL of a file calls its tables and its own columns. */
function namesOf(templates: readonly Template[], schema: SqlSchema): Names {
	const aliases = new Set<string>()
	const given = new Set<string>()

	for (const template of templates) {
		const { text } = template

		for (const match of text.matchAll(/\bas\s+"?(\w+)"?/gi)) {
			given.add(match[1] ?? '')
		}

		for (const match of text.matchAll(
			/(?:\bas|\bwith|,)\s+"?(\w+)"?\s*(\()|(?:\bwith|\brecursive|,)\s+"?(\w+)"?\s+as\s+(?:not\s+)?(?:materialized\s+)?\(/gi,
		)) {
			const open = match[2] ? match.index + match[0].length - 1 : -1
			const listed = open === -1 ? '' : text.slice(open, closeOf(text, open))
			const isColumnList = /^\(\s*"?\w+"?(?:\s+\w+)?\s*(?:,|$)/.test(listed)

			given.add(match[3] ?? '')

			if (isColumnList) {
				for (const column of listed.matchAll(/[(,]\s*"?(\w+)"?/g)) {
					given.add(column[1] ?? '')
				}
			}
		}
	}

	for (const template of templates) {
		for (const match of template.text.matchAll(SOURCE)) {
			const [, hole, name = '', alias = ''] = match
			const at = template.start + 1 + match.index + match[0].indexOf(HOLE)
			const expression = hole
				? template.holes.find(({ start }) => start === at)?.expression
				: undefined
			const typed = /^(?:[\w$]+\s*\.\s*)*([\w$]+)$/.exec(expression ?? '')?.[1]
			const table = hole ? typed : name
			const isTable =
				table !== undefined && schema.tables.has(table) && !given.has(table)
			const hasAlias = alias !== '' && !NOT_AN_ALIAS.test(alias)

			if (isTable) {
				aliases.add(hasAlias ? alias : table)
			}
		}
	}

	return {
		aliases,
		given,
	}
}

/** The tables and columns of the schema a text writes by name. */
function writtenNames(
	template: Template,
	schema: SqlSchema,
	{ aliases, given }: Names,
): string[] {
	const { isRaw, text } = template
	const found = new Set<string>()

	for (const match of text.matchAll(SOURCE)) {
		const name = match[2] ?? ''
		const isTable = schema.tables.has(name) && !given.has(name)

		if (isTable) {
			found.add(name)
		}
	}

	for (const match of text.matchAll(
		/(?<![\w".:])"?(\w+)"?\s*\.\s*"?(\w+)"?(?!\s*[(.])/g,
	)) {
		const [, owner = '', column = ''] = match
		// `sql.raw` holds the pieces of a reference whose table is written elsewhere.
		const isQuotedPiece = isRaw && match[0].startsWith('"')
		const isRow =
			isQuotedPiece || aliases.has(owner) || schema.tables.has(owner)
		const isColumn = schema.columns.has(column)

		if (isRow && isColumn) {
			found.add(`${owner}.${column}`)
		}
	}

	// `insert into t (a, b)`, `on conflict (a)` and `set a =` take a bare name:
	// a typed column renders with its table there, which Postgres refuses.
	const bare = isRaw
		? ''
		: text
				.replace(
					/\b(?:into\s+(?:\ue000+|"?\w+"?)|conflict)\s*\([^()]*\)/gi,
					blank,
				)
				.replace(
					/\bset\b[\s\S]*?(?=\b(?:from|returning|where)\b|$)/gi,
					(clause) => clause.replace(/"?\w+"?\s*=(?!>)/g, blank),
				)

	for (const match of bare.matchAll(
		/(?<![\w".:$]|\bas\s|\bas\s")("?)(\w+)\1(?!\w|"|\s*(?:[(.]|=>))/gi,
	)) {
		const [, quote, name = ''] = match
		// One plain word (`status`, `name`) may be a function's row or a type.
		const isTelling = quote === '"' || name.includes('_')
		const isColumn = schema.columns.has(name) && !given.has(name)
		const isAlias = aliases.has(name) || schema.tables.has(name)

		if (isTelling && isColumn && !isAlias) {
			found.add(name)
		}
	}

	return [
		...found,
	]
}

const MESSAGES = {
	existence:
		'asks in SQL whether a row of another table is there — use `related.<relation>.some(…)` or `related.<relation>.none(…)` of the `where`; it joins by the declared relation and leaves the removed rows out',
	impossible:
		'a condition that never matches is written in SQL — use `never()` of the `where`',
	minutes:
		'adds minutes to a column in SQL — use `addMinutes(column, minutes)` of the `where`; the minutes are a number or another column',
	search:
		'searches text with a hand-written `ilike` — use `matchesTerm(value, term, mode)`, or `searchCondition(columns, search)` for several columns, of `@turystack/nestjs-database/postgresql`: accents and case never count and the term is literal',
} as const

/** Every hand-written filter, and every name of the schema written as text, in a source. */
export function rawSqlFindings(
	source: string,
	schema: SqlSchema,
): RawSqlFinding[] {
	const { code } = scan(source)
	const templates = templatesOf(source)
	const statements = statementsOf(templates)
	const names = namesOf(templates, schema)
	const values = valueRanges(code)
	const found: RawSqlFinding[] = []

	for (const template of templates) {
		const { start, text } = template
		const isFilter =
			!template.isRaw && !statements.has(template) && !isWithin(start, values)
		const isPartOfAnother = templates.some((other) =>
			other.holes.some((hole) => start > hole.start && start < hole.end),
		)
		const isTypedValue = code[code.slice(0, start).trimEnd().length - 1] === '>'
		const report = (message: string) =>
			found.push({
				at: start,
				message,
			})

		if (isFilter && existenceIn(text)) {
			report(MESSAGES.existence)
		}

		if (
			isFilter &&
			IMPOSSIBLE.test(text) &&
			!isPartOfAnother &&
			!isTypedValue
		) {
			report(MESSAGES.impossible)
		}

		if (isFilter && minutesIn(template, schema)) {
			report(MESSAGES.minutes)
		}

		if (/\bilike\b/i.test(text)) {
			report(MESSAGES.search)
		}

		const written = writtenNames(template, schema, names)

		if (written.length > 0) {
			const shown = written.slice(0, 5).join(', ')
			const more = written.length > 5 ? ` and ${written.length - 5} more` : ''

			report(
				`writes names of the schema as text (${shown}${more}) — take the table and the column from the schema (\`\${tables.order}\`, \`\${fields.order_id}\`; a second reading of a table is a typed \`alias(…)\`), so a renamed one fails the build`,
			)
		}
	}

	// `escapeLike` beside a plain `like` is a code or a phone, which has no accent.
	const hasPlainLike =
		/(?<![\w$])like\s*\(/.test(code) ||
		templates.some((template) => /\blike\b/i.test(template.text))

	for (const match of code.matchAll(
		/(?<![\w$])(?:(?:i|notI)like|(escapeLike))\s*\(/g,
	)) {
		const isAllowed = match[1] !== undefined && hasPlainLike

		if (!isAllowed) {
			found.push({
				at: match.index,
				message: MESSAGES.search,
			})
		}
	}

	return found.sort((left, right) => left.at - right.at)
}

/** The tables and columns the project's Drizzle schema declares. */
async function schemaOf(context: CheckContext): Promise<SqlSchema> {
	const columns = new Set<string>()
	const tables = new Set<string>()

	for (const file of context.files.filter(isModelSource)) {
		const declared = parseModelTables(await context.read(file))

		for (const table of declared) {
			if (table.name === null) {
				continue
			}

			tables.add(table.name)

			for (const column of table.columns) {
				columns.add(column.name)
			}
		}
	}

	return {
		columns,
		tables,
	}
}

export const noRawSqlFilter: Check = {
	id: 'no-raw-sql-filter',
	rules: [
		RULE,
	],
	async run(context: CheckContext) {
		const schema = await schemaOf(context)
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const isDomain = DOMAIN_SOURCE.test(file)
			const isAside = ASIDE.test(file) || isTestFile(file)

			return isDomain && !isAside
		})

		for (const file of files) {
			const source = await context.read(file)

			for (const { at, message } of rawSqlFindings(source, schema)) {
				violations.push({
					file,
					line: lineOf(source, at),
					message,
					rule: RULE,
				})
			}
		}

		return conclude(
			'no-raw-sql-filter',
			violations,
			files.length,
			'domain source file(s)',
		)
	},
}
