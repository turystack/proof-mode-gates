import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	blueprintOf,
	blueprintPaths,
	chooseBlueprint,
	isContractSchema,
	isEntitySchema,
	isGeneratedSdk,
	isSchemaSource,
} from '@/checks/project-root.js'
import { importsOf, objectEntries, scan } from '@/checks/source.js'

/**
 * A name the model layer accepts: lower snake_case, digits allowed after the
 * first character.
 *
 * Deliberately not "anything without an uppercase letter" — that would accept
 * `user__id` and `_user_id`, which read as typos and sort badly next to the
 * column they mirror.
 */
export function isSnakeCase(name: string): boolean {
	return /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(name)
}

/**
 * Field declarations inside a canonical schema.
 *
 * A key only counts when its value is a schema — `z.…` or a `…Schema`
 * reference. That is what separates a field from the options objects Zod takes
 * everywhere else: `.meta({ description: '…' })` carries a string, so it is
 * never mistaken for a column, and a Zod option that happens to be camel case
 * cannot fail a law about the data model.
 */
const SCHEMA_FIELD =
	/^[ \t]*([A-Za-z_$][\w$]*)[ \t]*:[ \t]*(?:z\.|[A-Za-z_$][\w$]*Schema\b)/gm

/**
 * Property declarations on an entity.
 *
 * Methods are excluded by requiring something other than `(` after the colon,
 * so `isActive(): boolean` is read as behaviour rather than as a field.
 */
const ENTITY_FIELD =
	/^[ \t]+(?:readonly[ \t]+|private[ \t]+|public[ \t]+)*([A-Za-z_$][\w$]*)[!?]?[ \t]*:[ \t]*[^(\s]/gm

/** Every `z.enum([…])` literal, with its values still quoted. */
const ENUM_BLOCK = /z\.enum\(\s*\[([^\]]*)\]/g

/** One quoted value inside an enum block. */
const ENUM_VALUE = /'([^']*)'|"([^"]*)"/g

export type Offender = {
	line: number
	name: string
}

/** Model field names in `source` that are not snake_case, where `isField` holds. */
export function offendingFields(
	source: string,
	pattern: RegExp,
	isField: (offset: number) => boolean = () => true,
): Offender[] {
	const offenders: Offender[] = []
	pattern.lastIndex = 0

	for (const match of source.matchAll(pattern)) {
		const name = match[1]
		const snakeCase = isSnakeCase(name)

		if (snakeCase || !isField(match.index)) {
			continue
		}

		offenders.push({
			line: lineOf(source, match.index),
			name,
		})
	}

	return offenders
}

const TYPE_HEAD = /\b(?:class|interface|type)\s+\w+[^;]*$/
/** What stands before the `{` of an object type: `buyer: {`, `null | {`, `Array<{`. */
const NESTED_TYPE = /[:|&<,]\s*$/

/**
 * Whether an offset of an entity file is a member of a type: a class, an
 * interface or a type alias, or an object type nested in one of its fields. A
 * parameter of a method, an option passed to a library and a local are the
 * code's own names, camelCase like the rest of the code.
 */
function typeMembersOf(source: string): (offset: number) => boolean {
	const { code } = scan(source)

	return (offset) => {
		const open: number[] = []
		let statement = 0

		for (let index = 0; index < offset; index++) {
			const character = code[index] ?? ''

			if ('([{'.includes(character)) {
				open.push(index)
			} else if (')]}'.includes(character)) {
				open.pop()

				if (open.length === 0) {
					statement = index + 1
				}
			}
		}

		const [outer, ...inner] = open

		return (
			outer !== undefined &&
			code[outer] === '{' &&
			TYPE_HEAD.test(code.slice(statement, outer)) &&
			inner.every(
				(index) =>
					code[index] === '{' && NESTED_TYPE.test(code.slice(0, index)),
			)
		)
	}
}

/** The contract of a provider's endpoint: `controllers/webhooks/…`. */
const WEBHOOK_CONTRACT =
	/\/controllers\/webhooks\/.+\.controller\.contract\.ts$/
const TOP_LEVEL_NAME = /^(?:export\s+)?const\s+(\w+)/gm

/**
 * Whether an offset of a webhook's contract is ours to name. The body and the
 * headers of the request are the provider's, spelled as it sends them; what
 * the route answers, and any schema of the file it reaches, is ours.
 */
function ownFieldsOf(source: string): (offset: number) => boolean {
	const { code } = scan(source)
	const declared = [
		...code.matchAll(TOP_LEVEL_NAME),
	].map((match, index, all) => ({
		name: match[1] ?? '',
		start: match.index,
		text: code.slice(match.index, all[index + 1]?.index ?? code.length),
	}))
	const reachedFrom = (text: string, reached = new Set<string>()) => {
		for (const { name, text: body } of declared) {
			if (!reached.has(name) && new RegExp(`\\b${name}\\b`).test(text)) {
				reached.add(name)
				reachedFrom(body, reached)
			}
		}

		return reached
	}
	const received = new Set<string>()
	const answered = new Set<string>()

	for (const match of code.matchAll(/\bdefineRoute\s*\(\s*\{/g)) {
		const open = match.index + match[0].length - 1

		for (const { key, value } of objectEntries(source, code, open)) {
			const text = code.slice(value[0], value[1])

			if (key === 'body' || key === 'headers') {
				reachedFrom(text, received)
			} else if (key === 'response') {
				reachedFrom(text, answered)
			}
		}
	}

	return (offset) => {
		const owner =
			declared.filter(({ start }) => start <= offset).at(-1)?.name ?? ''

		return !received.has(owner) || answered.has(owner)
	}
}

/** Closed-set values in `source` that are not lower snake_case. */
export function offendingEnumValues(source: string): Offender[] {
	const offenders: Offender[] = []

	for (const block of source.matchAll(ENUM_BLOCK)) {
		for (const value of block[1].matchAll(ENUM_VALUE)) {
			const name = value[1] ?? value[2]
			const snakeCase = isSnakeCase(name)

			if (snakeCase) {
				continue
			}

			offenders.push({
				line: lineOf(source, block.index + block[0].indexOf(name)),
				name,
			})
		}
	}

	return offenders
}

/**
 * Whether a file is the environment's schema rather than the data model's.
 *
 * `ARC-TOP-6` names it: config is validated at boot from `config.schema.ts`
 * through `defineConfigSchema`. It shares the `.schema.ts` suffix with the
 * model, but its keys are environment variables — `DATABASE_URL`, `PORT` —
 * whose spelling the operating system owns, not the column. Reading it as a
 * model fails every project on a law it was never subject to. The name catches
 * the convention, the call catches a config schema filed under another name.
 */
export function isConfigSchema(file: string, source = ''): boolean {
	const namedConfigSchema = /(?:^|\/)config\.schema\.ts$/.test(file)

	if (namedConfigSchema) {
		return true
	}

	return /\bdefineConfigSchema\(/.test(source)
}

/**
 * A column value that holds an instant: a Drizzle `timestamp(…)`, or a Zod
 * `z.date()`, `z.coerce.date()`, `z.iso.datetime()`, `z.string().datetime()`.
 *
 * A Drizzle `date(…)` is a calendar day, not an instant, and stays out.
 */
const INSTANT_VALUE =
	/^\s*(?:(?:[A-Za-z_$][\w$]*\s*\.\s*)?timestamp\s*\(|z\s*\.\s*(?:coerce\s*\.\s*)?date\s*\(|z\s*\.\s*iso\s*\.\s*datetime\s*\(|z\s*\.\s*string\s*\(\s*\)\s*\.\s*datetime\s*\()/

export function isInstantValue(value: string): boolean {
	return INSTANT_VALUE.test(value)
}

/** A column type, as a model table writes it, that holds an instant. */
export function isInstantType(type: string): boolean {
	return /^timestamp(?:tz)?\b/i.test(type.trim())
}

/** Whether a column name says it holds an instant. */
export function isInstantName(name: string): boolean {
	return name.endsWith('_at')
}

/**
 * Instant columns of a Drizzle table or an entity schema whose name does not
 * end in `_at`.
 *
 * A route contract's objects are left out: a query's `from`/`until` is a
 * filter on the wire, not a column of the row.
 */
export function offendingInstants(source: string): Offender[] {
	const offenders: Offender[] = []

	for (const table of parseModelTables(source)) {
		for (const column of table.columns) {
			if (!column.isInstant) {
				continue
			}

			const instantName = isInstantName(column.name)

			if (instantName) {
				continue
			}

			const snakeCase = isSnakeCase(column.name)

			if (!snakeCase) {
				continue
			}

			offenders.push({
				line: column.line,
				name: column.name,
			})
		}
	}

	return offenders
}

/** The `TAB-5` message for an instant whose name does not end in `_at`. */
export function instantNameMessage(name: string): string {
	return `\`${name}\` holds an instant and is not named \`_at\` — every instant is \`<event>_at\` (\`sign_in_unlocks_at\`, \`expires_at\`), so a reader knows the type from the name and the field sits with the timestamps`
}

/**
 * `TAB-5` — the schema key and the entity property carry the column's name,
 * and an instant is named `_at`.
 *
 * The case used to change between the layers: snake in SQL, camel in
 * TypeScript, with the ORM converting in the middle. It read as free, and it
 * was not. A conversion in the middle means the name a person greps for is not
 * the name the database holds, so a column can only be followed by knowing the
 * rule — and anything that reads the row by key rather than through the typed
 * builder has to guess which side of the conversion it is on. Every place that
 * guessed wrong failed silently: a stale key matches nothing and throws
 * nothing.
 *
 * One spelling, all the way down, is what makes the model file, the schema, the
 * entity and the row line up under grep.
 *
 * What is not the model's is left out: a method's parameter and a library's
 * option in an entity file, and the body a provider posts to its webhook, which
 * keeps the provider's spelling.
 *
 * An instant named anything but `_at` — `sign_in_locked_until` — is read as a
 * field: it is ordered with the business fields, and its type has to be looked
 * up. The Drizzle table and the entity schema declare the type, so the name is
 * checked against it there.
 */
export const modelFieldCase: Check = {
	id: 'model-field-case',
	rules: [
		'TAB-5',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const isEntity = /\.entity\.ts$/.test(file)

			if (!isEntity) {
				const schemaSource = isSchemaSource(file)

				if (!schemaSource) {
					return false
				}
			}

			const configSchema = isConfigSchema(file)

			return !configSchema
		})
		let inspected = 0

		for (const file of files) {
			const source = await context.read(file)

			const configSchema = isConfigSchema(file, source)

			if (configSchema) {
				continue
			}

			inspected++
			const schemaSource = isSchemaSource(file)
			const offenders = schemaSource
				? offendingFields(
						source,
						SCHEMA_FIELD,
						WEBHOOK_CONTRACT.test(file) ? ownFieldsOf(source) : undefined,
					)
				: offendingFields(source, ENTITY_FIELD, typeMembersOf(source))

			for (const offender of offenders) {
				violations.push({
					file,
					line: offender.line,
					message: `\`${offender.name}\` is not snake_case — the schema key and the entity property carry the column's name exactly, so one spelling follows the field from the model file to the row`,
					rule: 'TAB-5',
				})
			}

			if (!schemaSource) {
				continue
			}

			let declaresRow = declaresTables(source)

			if (!declaresRow) {
				declaresRow = isEntitySchema(file)
			}

			if (!declaresRow) {
				continue
			}

			for (const offender of offendingInstants(source)) {
				violations.push({
					file,
					line: offender.line,
					message: instantNameMessage(offender.name),
					rule: 'TAB-5',
				})
			}
		}

		return conclude(
			'model-field-case',
			violations,
			inspected,
			'schema/entity file(s)',
		)
	},
}

/**
 * `TAB-10` — the values of a closed set are written the way every other value
 * in the row is written.
 *
 * The set is data, not a constant: it is compared in SQL, indexed, read in
 * `psql` and shipped in the contract. Shouting it marks it as a thing apart
 * from the column beside it, which it is not — and it puts a second convention
 * inside a single row for no gain the reader can use.
 */
export const modelEnumCase: Check = {
	id: 'model-enum-case',
	rules: [
		'TAB-10',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const schemaSource = isSchemaSource(file)

			if (!schemaSource) {
				return false
			}

			const configSchema = isConfigSchema(file)

			return !configSchema
		})
		let inspected = 0

		for (const file of files) {
			const source = await context.read(file)

			const configSchema = isConfigSchema(file, source)

			if (configSchema) {
				continue
			}

			inspected++

			for (const offender of offendingEnumValues(source)) {
				violations.push({
					file,
					line: offender.line,
					message: `\`${offender.name}\` is not lower snake_case — a closed-set value is data in the row, written like every other value in it`,
					rule: 'TAB-10',
				})
			}
		}

		return conclude('model-enum-case', violations, inspected, 'schema file(s)')
	},
}

/**
 * Offset of the bracket that closes the one at `open`, or `-1`.
 *
 * Strings, template literals and comments are skipped, so a `}` inside a
 * default value or a `sql` template never closes the table early.
 */
export function closingBracket(source: string, open: number): number {
	let depth = 0

	for (let index = open; index < source.length; index++) {
		const character = source[index]

		if (character === "'" || character === '"' || character === '`') {
			index = endOfString(source, index)
			continue
		}

		if (character === '/' && source[index + 1] === '/') {
			const end = source.indexOf('\n', index)
			index = end === -1 ? source.length : end
			continue
		}

		if (character === '/' && source[index + 1] === '*') {
			const end = source.indexOf('*/', index + 2)
			index = end === -1 ? source.length : end + 1
			continue
		}

		if (character === '{' || character === '(' || character === '[') {
			depth++
		} else if (character === '}' || character === ')' || character === ']') {
			depth--

			if (depth === 0) {
				return index
			}
		}
	}

	return -1
}

export function endOfString(source: string, start: number): number {
	const quote = source[start]

	for (let index = start + 1; index < source.length; index++) {
		if (source[index] === '\\') {
			index++
		} else if (source[index] === quote) {
			return index
		}
	}

	return source.length
}

export type ObjectKey = {
	/** Offset of the key's first character. */
	index: number
	name: string
	/** The text after the colon, up to the comma that ends the entry. */
	value: string
}

/** Leading whitespace and comments, then a bare or quoted key and its colon. */
const ENTRY_KEY =
	/^(?:\s|\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(?:([A-Za-z_$][\w$]*)|'([^']+)'|"([^"]+)")\s*:/

/**
 * The keys declared directly inside the object literal whose `{` is at `open`.
 *
 * Nested objects are not descended into: `schema.timestamp({ withTimezone })`
 * is a column's value, and its option bag is not a column.
 */
export function objectKeys(source: string, open: number): ObjectKey[] {
	const close = closingBracket(source, open)

	if (close === -1) {
		return []
	}

	const keys: ObjectKey[] = []
	let start = open + 1

	const take = (end: number) => {
		const entry = source.slice(start, end)
		const match = ENTRY_KEY.exec(entry)

		if (match) {
			const name = match[1] ?? match[2] ?? match[3]

			keys.push({
				index: start + match[0].lastIndexOf(name),
				name,
				value: entry.slice(match[0].length),
			})
		}

		start = end + 1
	}

	for (let index = open + 1; index < close; index++) {
		const character = source[index]

		if (character === "'" || character === '"' || character === '`') {
			index = endOfString(source, index)
		} else if (character === '/' && source[index + 1] === '/') {
			const end = source.indexOf('\n', index)
			index = end === -1 ? close : end
		} else if (character === '/' && source[index + 1] === '*') {
			const end = source.indexOf('*/', index + 2)
			index = end === -1 ? close : end + 1
		} else if (character === '{' || character === '(' || character === '[') {
			index = closingBracket(source, index)

			if (index === -1) {
				return keys
			}
		} else if (character === ',') {
			take(index)
		}
	}

	take(close)

	return keys
}

/**
 * How a key column is declared by the schema builder of
 * `@turystack/nestjs-database`: `schema.id('inv')`, the table's own prefixed
 * key, or `schema.idRef('org')`, a column holding another table's id. The
 * standalone `id('inv')` / `idRef('org')` of `@turystack/nestjs-database/postgresql`
 * read the same. `prefix` is null when it is not written as a literal.
 */
export type ColumnId = {
	kind: 'id' | 'idRef'
	prefix: string | null
}

export type ModelColumn = {
	/** Declared with `schema.id(…)` or `schema.idRef(…)`, when it is. */
	id?: ColumnId
	/** Whether its value declares an instant (`isInstantValue`). */
	isInstant?: boolean
	isPrimaryKey: boolean
	line: number
	name: string
}

/**
 * One table, or one Zod object standing for a row.
 *
 * `name` is null for a Zod object: its variable name is not a table name, so
 * the primary-key law cannot be read from it and is left to the Drizzle side.
 */
export type ModelTable = {
	columns: ModelColumn[]
	/**
	 * The foreign keys a Drizzle table declares, in its config
	 * (`schema.foreignKey({ columns, foreignColumns })`) or on a column
	 * (`.references(() => tables.account.account_id)`). Absent on a Zod row.
	 */
	foreignKeys?: ModelForeignKey[]
	name: string | null
}

/**
 * One foreign key: the columns of this table and the table and columns they
 * point at. `table` is the name written before the column
 * (`tables.account.account_id` → `account`); it names a declared table on a
 * `defineDatabaseSchema` schema, and may be a variable on a plain `pgTable`.
 */
export type ModelForeignKey = {
	columns: string[]
	foreignColumns: string[]
	table: string | null
}

/** A `defineDatabaseSchema` entry: `order: schema.table({` or `.table('order', {`. */
const DATABASE_TABLE =
	/([A-Za-z_$][\w$]*)\s*:\s*[A-Za-z_$][\w$]*\.table\(\s*(?:(['"])([^'"]+)\2\s*,\s*)?\{/g

/** A plain Drizzle table: `pgTable('order', {`. */
const DRIZZLE_TABLE =
	/\b(?:pg|mysql|sqlite)Table\(\s*(['"])([^'"]+)\1\s*,\s*\{/g

/** A Zod object literal. */
const ZOD_OBJECT = /\bz\.(?:strictObject|object|looseObject)\(\s*\{/g

/**
 * `uuid('order_id')` — Drizzle's explicit column name, when it is given. Read
 * on a Drizzle table only: the first string of a Zod value
 * (`PrefixedIdSchema('inv')`, `z.literal('paid')`) is no column name.
 */
const COLUMN_NAME = /^\s*[A-Za-z_$][\w$.]*\(\s*(['"])([^'"]+)\1/

/**
 * `schema.id('inv')`, `schema.idRef('org')`, the standalone `id('inv')` — the
 * first call of the value. Its string is a prefix, never a column name.
 */
const ID_COLUMN =
	/^\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)?(id|idRef)\s*\(\s*(?:(['"])([^'"]*)\2)?/

/** How a Drizzle column value declares a key, when it uses the id builders. */
export function columnIdOf(value: string): ColumnId | undefined {
	const match = ID_COLUMN.exec(value)

	if (!match) {
		return undefined
	}

	return {
		kind: match[1] === 'id' ? 'id' : 'idRef',
		prefix: match[3] ?? null,
	}
}

/** Whether `source` declares database tables rather than Zod objects. */
export function declaresTables(source: string): boolean {
	return /\bdefineDatabaseSchema\(|\b(?:pg|mysql|sqlite)Table\(/.test(source)
}

function columnsOf(
	source: string,
	open: number,
	drizzle: boolean,
): ModelColumn[] {
	return objectKeys(source, open).map((key) => {
		const id = drizzle ? columnIdOf(key.value) : undefined
		const explicitName =
			drizzle && id === undefined ? COLUMN_NAME.exec(key.value)?.[2] : undefined
		const column: ModelColumn = {
			isInstant: isInstantValue(key.value),
			// `schema.id(…)` is the primary key by itself: no `.primaryKey()` follows it.
			isPrimaryKey: id?.kind === 'id' || /\.primaryKey\(/.test(key.value),
			line: lineOf(source, key.index),
			name: explicitName ?? key.name,
		}

		if (id !== undefined) {
			column.id = id
		}

		return column
	})
}

/** `tables.account.account_id` → the table (`account`) and the column. */
function columnReference(text: string): {
	column: string
	table: string | null
} | null {
	const parts = text.trim().split(/\s*\.\s*/)
	const column = parts.at(-1)

	if (column === undefined || !/^[A-Za-z_$][\w$]*$/.test(column)) {
		return null
	}

	return {
		column,
		table: parts.length >= 2 ? (parts.at(-2) ?? null) : null,
	}
}

/** The references listed in `columns: [ … ]` or `foreignColumns: [ … ]`. */
function referencesIn(body: string, key: string): string[] {
	const list = new RegExp(`\\b${key}\\s*:\\s*\\[([^\\]]*)\\]`).exec(body)?.[1]

	if (list === undefined) {
		return []
	}

	return list
		.split(',')
		.map((one) => one.trim())
		.filter((one) => one !== '')
}

/**
 * The foreign keys of the table whose column object opens at `open`, inside
 * the call whose `(` is at `call`: each `foreignKey({ columns, foreignColumns })`
 * of its config, and each column's `.references(() => …)`. A column is read by
 * its name in the database (`text('account_id')` behind `accountId`).
 */
export function foreignKeysOf(
	source: string,
	open: number,
	call: number,
): ModelForeignKey[] {
	const keys = objectKeys(source, open)
	const columnName = new Map<string, string>()
	const foreignKeys: ModelForeignKey[] = []

	for (const key of keys) {
		const id = columnIdOf(key.value)
		const explicit =
			id === undefined ? COLUMN_NAME.exec(key.value)?.[2] : undefined
		const name = explicit ?? key.name

		columnName.set(key.name, name)

		const inline = /\.references\(\s*\(\s*\)\s*=>\s*([A-Za-z_$][\w$.\s]*)/.exec(
			key.value,
		)?.[1]
		const target = inline === undefined ? null : columnReference(inline)

		if (target !== null) {
			foreignKeys.push({
				columns: [
					name,
				],
				foreignColumns: [
					target.column,
				],
				table: target.table,
			})
		}
	}

	const columnsClose = closingBracket(source, open)
	const callClose = closingBracket(source, call)

	if (columnsClose === -1 || callClose === -1) {
		return foreignKeys
	}

	const config = source.slice(columnsClose + 1, callClose)

	for (const match of config.matchAll(/\bforeignKey\(\s*\{/g)) {
		const start = (match.index ?? 0) + match[0].length - 1
		const end = closingBracket(config, start)
		const body = config.slice(start, end === -1 ? config.length : end + 1)
		const columns = referencesIn(body, 'columns').map((one) => {
			const property = columnReference(one)?.column ?? one

			return columnName.get(property) ?? property
		})
		const targets = referencesIn(body, 'foreignColumns').map(columnReference)
		const tablesNamed = new Set(targets.map((one) => one?.table ?? null))
		const [only = null] = tablesNamed
		const table = tablesNamed.size === 1 ? only : null

		foreignKeys.push({
			columns,
			foreignColumns: targets.map((one) => one?.column ?? ''),
			table,
		})
	}

	return foreignKeys
}

/**
 * Every table a Drizzle schema declares, or every row object a Zod schema file
 * declares.
 *
 * A file that is neither — a config schema, a DTO without `z.object` — yields
 * nothing, and the check counts it as not inspected rather than as clean.
 */
export function parseModelTables(source: string): ModelTable[] {
	const tables: ModelTable[] = []

	const drizzleTables = declaresTables(source)

	if (drizzleTables) {
		const patterns: [
			RegExp,
			(match: RegExpMatchArray) => string,
		][] = [
			[
				DATABASE_TABLE,
				(match) => match[3] ?? match[1],
			],
			[
				DRIZZLE_TABLE,
				(match) => match[2],
			],
		]

		for (const [pattern, nameOf] of patterns) {
			for (const match of source.matchAll(pattern)) {
				const open = match.index + match[0].length - 1
				const call = match.index + match[0].lastIndexOf('(')

				const table: ModelTable = {
					columns: columnsOf(source, open, true),
					name: nameOf(match),
				}
				const foreignKeys = foreignKeysOf(source, open, call)

				if (foreignKeys.length > 0) {
					table.foreignKeys = foreignKeys
				}

				tables.push(table)
			}
		}

		return tables
	}

	for (const match of source.matchAll(ZOD_OBJECT)) {
		tables.push({
			columns: columnsOf(source, match.index + match[0].length - 1, false),
			name: null,
		})
	}

	return tables
}

/**
 * Vendors whose name has ended up in an id column. Short on purpose: it names
 * the payment and identity providers a product actually integrates, and a word
 * that is also a common noun (`square`, `meta`) stays out so a real table is
 * never read as a vendor.
 */
export const VENDOR_NAMES = [
	'adyen',
	'apple',
	'asaas',
	'auth0',
	'braintree',
	'chargebee',
	'clerk',
	'cognito',
	'facebook',
	'firebase',
	'github',
	'google',
	'hubspot',
	'iugu',
	'mercado_pago',
	'mercadopago',
	'microsoft',
	'okta',
	'paddle',
	'pagarme',
	'pagseguro',
	'paypal',
	'recurly',
	'salesforce',
	'sendgrid',
	'shopify',
	'stripe',
	'twilio',
]

/**
 * Words that make a `_url` column a file this product stores, rather than a
 * link to somewhere else.
 *
 * Narrow on purpose. `TAB-13` decides a stored file's column by its storage
 * context's visibility: a public file keeps its full URL in the project's own
 * storage (`<purpose>_url`), a private one its key (`<purpose>_storage_key`).
 * A column name only proves it is a file when it names the file itself.
 * `website_url`, `callback_url`, `redirect_url` are links and stay legal, and
 * so do `receipt_url`, `invoice_url` and `download_url`: a provider hands
 * those out as hosted pages, and the name cannot tell them from a stored file.
 * A stored file behind one of those names is left to review.
 */
export const STORED_FILE_WORDS = [
	'attachment',
	'audio',
	'avatar',
	'document',
	'file',
	'image',
	'logo',
	'media',
	'pdf',
	'photo',
	'picture',
	'presigned',
	'signed',
	'thumbnail',
	'upload',
	'video',
]

/** A storage context's visibility, by its name in `defineStorageContexts`. */
export type StorageVisibilities = ReadonlyMap<string, 'private' | 'public'>

/**
 * The visibility of each context the project's catalogue declares: every
 * `defineStorageContexts({ … })` of a project source, each key read with its
 * `visibility` (`'PUBLIC'` / `'PRIVATE'` read as lowercase). A context with no
 * visibility it can read is left out.
 */
export function storageVisibilitiesOf(
	source: string,
): Map<string, 'private' | 'public'> {
	const visibilities = new Map<string, 'private' | 'public'>()
	const call = /defineStorageContexts\s*\(\s*\{/g

	for (const match of source.matchAll(call)) {
		const open = (match.index ?? 0) + match[0].length - 1

		for (const key of objectKeys(source, open)) {
			const visibility = /visibility\s*:\s*['"](public|private)['"]/i.exec(
				key.value,
			)?.[1]

			if (visibility) {
				visibilities.set(
					key.name,
					visibility.toLowerCase() as 'private' | 'public',
				)
			}
		}
	}

	return visibilities
}

/**
 * The visibilities of the contexts a column's stem names: the context named
 * as the stem, or ending in `_<stem>` (`logo` → `partner_logo`, `avatar` →
 * `user_avatar`).
 */
export function visibilitiesOfStem(
	stem: string,
	visibilities: StorageVisibilities,
): Set<'private' | 'public'> {
	const found = new Set<'private' | 'public'>()

	for (const [name, visibility] of visibilities) {
		if (name === stem || name.endsWith(`_${stem}`)) {
			found.add(visibility)
		}
	}

	return found
}

function storedFileIn(stem: string): string | null {
	return (
		STORED_FILE_WORDS.find((word) => `_${stem}_`.includes(`_${word}_`)) ?? null
	)
}

export type KeyFinding = {
	line: number
	message: string
	name: string
	rule: string
}

/**
 * A prefixed table's name without its domain: `iam_user` → `user`,
 * `billing_invoice` → `invoice`. Null for a one-word table (`order`), which has
 * no prefix to drop.
 *
 * Every table carries its domain prefix and every column does not, so the
 * primary key is either the full `<table>_id` or this short name plus `_id`
 * (TAB-2). Which form a table took is read from its declared primary key; the
 * name alone cannot tell a domain prefix from a first word.
 *
 * `prefixes` are the project's domain prefixes (`domainPrefixes`). A domain
 * named in more than one word keeps every word in its prefix —
 * `billing_catalog_product` → `product` under `billing-catalog` — so the
 * longest prefix the table starts with is dropped. A table no known prefix
 * starts with, or a project whose domains are not read, drops its first
 * segment as before.
 */
export function shortTableName(
	table: string,
	prefixes: readonly string[] = [],
): string | null {
	let longest = ''

	for (const prefix of prefixes) {
		const startsWith =
			table.length > prefix.length + 1 && table.startsWith(`${prefix}_`)

		if (startsWith && prefix.length > longest.length) {
			longest = prefix
		}
	}

	if (longest !== '') {
		return table.slice(longest.length + 1)
	}

	const at = table.indexOf('_')

	if (at === -1) {
		return null
	}

	return table.slice(at + 1)
}

/**
 * The table prefixes of the project's domains: every folder under `domains/`
 * (the code) and under the docs' `content/domains/`, in snake case —
 * `billing-catalog` → `billing_catalog`. A folder whose name starts with `_`
 * is no domain, and neither is `~orchestration`. Empty when the project declares no domain, and the short name
 * of a table then drops its first segment.
 */
export function domainPrefixes(
	files: readonly string[],
	docsDomains: string = blueprintPaths(
		chooseBlueprint(undefined, (folder) =>
			files.some((file) => file.startsWith(`${folder}/`)),
		),
	).domains,
): string[] {
	const prefixes = new Set<string>()

	for (const root of [
		'domains/',
		`${docsDomains}/`,
	]) {
		for (const file of files) {
			if (!file.startsWith(root)) {
				continue
			}

			const parts = file.slice(root.length).split('/')
			const folder = parts[0]

			if (parts.length < 2 || folder === '' || /^[_~]/.test(folder)) {
				continue
			}

			prefixes.add(folder.replaceAll('-', '_'))
		}
	}

	return [
		...prefixes,
	].sort()
}

/**
 * `TAB-2` — the names a table's primary key may take: `<table>_id`, or the
 * entity's name without the domain prefix, `<short name>_id`
 * (`iam_user.user_id`, `billing_invoice.invoice_id`,
 * `billing_catalog_product.product_id`). The full form stays for a short name
 * that would be ambiguous across domains (`billing_event.billing_event_id`).
 */
export function isPrimaryKeyName(
	name: string,
	table: string,
	prefixes: readonly string[] = [],
): boolean {
	if (name === `${table}_id`) {
		return true
	}

	const short = shortTableName(table, prefixes)

	return short !== null && name === `${short}_id`
}

/**
 * `TAB-2`, `TAB-19` — the key a weak entity's table carries: the entity's
 * whole name plus `_id` (`billing_catalog_price` of `ProductPrice` →
 * `product_price_id`, `custody_tag_sequence` of `CustodyTagSequence` →
 * `custody_tag_sequence_id`, `partner_member` of `PartnerMember` →
 * `partner_member_id`).
 *
 * `entity` is the entity's name in snake case, read from its folder under
 * `entities/` (`entityTablesOf`). The entity is weak when its name is not the
 * table's short name: its context is a word the table's domain prefix does not
 * account for, or the prefix itself (`custody_tag_sequence`, where the context
 * is written once). Null for a strong aggregate — its name is the table's
 * short name (`iam_user` of `User`), and `TAB-2` keeps either of its two
 * forms — and for a one-word table, which has no prefix to tell a context by.
 * A weak entity whose name is already the table's short name
 * (`custody_sea_session_stay` of `SeaSessionStay`) reads as strong: its
 * `<short>_id` is its whole name already.
 */
export function weakEntityKey(
	table: string,
	entity: string,
	prefixes: readonly string[] = [],
): string | null {
	const short = shortTableName(table, prefixes)

	if (short === null || entity === short) {
		return null
	}

	return `${entity}_id`
}

/** Every weak entity's table and the key it carries (`weakEntityKey`). */
export function weakEntityKeys(
	entities: ReadonlyMap<string, RegisteredEntity>,
	prefixes: readonly string[] = [],
): Map<string, string> {
	const keys = new Map<string, string>()

	for (const [table, { entity }] of entities) {
		const key = weakEntityKey(table, entity, prefixes)

		if (key !== null) {
			keys.set(table, key)
		}
	}

	return keys
}

/**
 * A table that extends one parent 1:1 (`TAB-2`, `TAB-20`): its row exists
 * only beside the parent's and shares its key.
 */
export type ExtensionTable = {
	/** The extension's own primary-key column. */
	column: string
	/** The parent's primary key, the name the extension's key may carry. */
	key: string
	parent: string
	/** The parent's id prefix, which the extension's key holds. */
	prefix: string
}

/**
 * Every extension table, read from its structure and never from a list: a
 * table whose one primary-key column is `schema.idRef('<p>').primaryKey()`
 * and is, alone, a foreign key to the one primary key of another table, keyed
 * `schema.id('<p>')` with the same prefix (`account_settings.account_id` →
 * `account.account_id`). The key holds the parent's id, so the row is 1:1 with
 * its parent and is reached by the parent's id.
 *
 * An `idRef` primary key with no such foreign key, or whose foreign key
 * points at a table of another prefix, a composite key or a non-key column,
 * is no extension: the key rules read it as any other table's.
 */
export function extensionTables(
	tables: readonly ModelTable[],
): Map<string, ExtensionTable> {
	const byName = new Map<string, ModelTable>()

	for (const table of tables) {
		if (table.name !== null) {
			byName.set(table.name, table)
		}
	}

	const soleKey = (table: ModelTable) => {
		const keys = table.columns.filter((column) => column.isPrimaryKey)

		return keys.length === 1 ? keys[0] : undefined
	}
	const extensions = new Map<string, ExtensionTable>()

	for (const table of byName.values()) {
		const key = soleKey(table)
		const prefix = key?.id?.kind === 'idRef' ? key.id.prefix : null

		if (key === undefined || prefix === null) {
			continue
		}

		for (const foreignKey of table.foreignKeys ?? []) {
			const onKey =
				foreignKey.columns.length === 1 && foreignKey.columns[0] === key.name
			const parent =
				foreignKey.table === null ? undefined : byName.get(foreignKey.table)

			if (!onKey || parent === undefined || parent === table) {
				continue
			}

			const parentKey = soleKey(parent)
			const sameKey =
				parentKey !== undefined &&
				parentKey.id?.kind === 'id' &&
				parentKey.id.prefix === prefix &&
				foreignKey.foreignColumns.length === 1 &&
				foreignKey.foreignColumns[0] === parentKey.name

			if (sameKey && parent.name !== null) {
				extensions.set(table.name ?? '', {
					column: key.name,
					key: parentKey.name,
					parent: parent.name,
					prefix,
				})
				break
			}
		}
	}

	return extensions
}

/**
 * The name a reference to a weak entity's table should carry instead of
 * `name`: the same role, ending in the entity's key (`scheduled_price_id` →
 * `scheduled_product_price_id`). Null when `name` already ends in that key, or
 * ends in none of the names the table's key may still go by (`oldKeysOf`).
 */
function renamedReference(
	name: string,
	key: string,
	olds: readonly string[],
): string | null {
	if (namesKey(name, key)) {
		return null
	}

	for (const old of olds) {
		if (old !== key && namesKey(name, old)) {
			return `${name.slice(0, name.length - old.length)}${key}`
		}
	}

	return null
}

/**
 * The names a weak entity's table key may still go by, its own key aside:
 * its declared key, `<table>_id`, `<short>_id`.
 */
function oldKeysOf(
	table: string,
	primaryKeys: ReadonlyMap<string, string>,
	prefixes: readonly string[],
): string[] {
	const short = shortTableName(table, prefixes)
	const olds = [
		primaryKeys.get(table),
		`${table}_id`,
		short === null ? undefined : `${short}_id`,
	]

	return olds.filter((one): one is string => one !== undefined)
}

/** Whether `name` is `<key>` or `<role>_<key>`. */
function namesKey(name: string, key: string): boolean {
	return name === key || name.endsWith(`_${key}`)
}

/**
 * The table a foreign key points at: `<table>_id` or `<role>_<table>_id`
 * first, across every table; then the short key of a prefixed table — `user_id`
 * points at `iam_user` when no table is named `user` and `iam_user`'s key is
 * `user_id` (a foreign key carries exactly the name of the key it points at).
 *
 * `primaryKeys` is each table's declared key, when it is known: a table whose
 * key kept the full name (`billing_event.billing_event_id`) is not reached by
 * the short one (`event_id`). A table with no known key accepts either.
 *
 * `weakKeys` is each weak entity's table and its key (`weakEntityKeys`): that
 * key reaches its table even before the table is renamed
 * (`product_price_id` → `billing_catalog_price`).
 */
export function referencedTable(
	name: string,
	tables: Set<string>,
	primaryKeys: Map<string, string> = new Map(),
	prefixes: readonly string[] = [],
	weakKeys: ReadonlyMap<string, string> = new Map(),
): string | null {
	for (const table of tables) {
		if (namesKey(name, `${table}_id`)) {
			return table
		}
	}

	for (const [table, key] of weakKeys) {
		if (tables.has(table) && namesKey(name, key)) {
			return table
		}
	}

	for (const table of tables) {
		const viaShortKey = pointsAtShortKey(
			name,
			table,
			tables,
			primaryKeys,
			prefixes,
		)

		if (viaShortKey) {
			return table
		}
	}

	return null
}

/**
 * Whether `name` reaches `table` through its short key (`user_id` →
 * `iam_user`): the table is prefixed, no table is named its short name, and
 * its declared key, when known, is the short one.
 */
function pointsAtShortKey(
	name: string,
	table: string,
	tables: Set<string>,
	primaryKeys: Map<string, string>,
	prefixes: readonly string[] = [],
): boolean {
	const short = shortTableName(table, prefixes)

	if (short === null || tables.has(short)) {
		return false
	}

	const key = `${short}_id`
	const declared = primaryKeys.get(table)

	if (declared !== undefined && declared !== key) {
		return false
	}

	return namesKey(name, key)
}

function vendorIn(
	name: string,
	tables: Set<string>,
	prefixes: readonly string[] = [],
): string | null {
	for (const vendor of VENDOR_NAMES) {
		const namesVendor = `_${name}_`.includes(`_${vendor}_`)

		if (!namesVendor) {
			continue
		}

		const isTable = declaresEntityTable(tables, vendor, prefixes)

		if (!isTable) {
			return vendor
		}
	}

	return null
}

const EXTERNAL_ADVICE =
	"an id issued by another system is `provider_<object>_id`, naming the provider's record (`provider_customer_id`, `provider_invoice_id`), with `provider` beside it naming the system (`<role>_provider` + `<role>_provider_<object>_id` when the row holds two)"

export type ExternalId = {
	/** The provider's record, `invoice` in `provider_invoice_id`; null for a bare `provider_id`. */
	object: string | null
	/** The column that names the issuing system: `provider`, or `<role>_provider`. */
	partner: string
}

const EXTERNAL_ID = /^(?:(.+?)_)?provider(?:_(.+))?$/

/**
 * `TAB-12` — the parts of an id another system issued: `provider_<object>_id`,
 * or `<role>_provider_<object>_id` when the row holds two systems. The role
 * `provider` is kept for these, so `provider_user_id` is the provider's user,
 * never a foreign key to `user`. Null when the name is no external id, or when
 * it points at a table of the schema whose name holds `provider` — beside a
 * `provider`, `service_provider` or `provider_account` table, `provider_id`,
 * `buyer_service_provider_id` and `payment_provider_account_id` are ordinary
 * foreign keys.
 */
export function externalIdOf(
	name: string,
	tables: Set<string>,
	primaryKeys: Map<string, string> = new Map(),
	prefixes: readonly string[] = [],
): ExternalId | null {
	const endsInId = name.endsWith('_id')

	if (!endsInId) {
		return null
	}

	for (const table of tables) {
		const namesProvider = table.includes('provider')

		if (!namesProvider) {
			continue
		}

		let pointsAtTable = namesKey(name, `${table}_id`)

		if (!pointsAtTable) {
			pointsAtTable = pointsAtShortKey(
				name,
				table,
				tables,
				primaryKeys,
				prefixes,
			)
		}

		if (pointsAtTable) {
			return null
		}
	}

	const stem = name.slice(0, -'_id'.length)
	const match = EXTERNAL_ID.exec(stem)

	if (!match) {
		return null
	}

	const [, role, object] = match

	return {
		object: object ?? null,
		partner: role ? `${role}_provider` : 'provider',
	}
}

/**
 * The key-naming findings for one table.
 *
 * `tables` is every table the project's schemas declare. When it is empty —
 * a project with Zod schemas and no Drizzle file the check can read — a
 * foreign key cannot be told from a stray id, and that rule stays silent
 * rather than guessing.
 */
export function keyNamingFindings(
	table: ModelTable,
	tables: Set<string>,
	primaryKeys: Map<string, string> = new Map(),
	prefixes: readonly string[] = [],
	weakKeys: ReadonlyMap<string, string> = new Map(),
	storageVisibilities: StorageVisibilities = new Map(),
	extensions: ReadonlyMap<string, ExtensionTable> = new Map(),
): KeyFinding[] {
	const findings: KeyFinding[] = []
	const names = new Set(table.columns.map((column) => column.name))

	for (const column of table.columns) {
		const { line, name } = column
		const push = (rule: string, message: string) =>
			findings.push({
				line,
				message,
				name,
				rule,
			})

		if (column.isPrimaryKey && table.name !== null) {
			// A 1:1 extension may carry its parent's key (`extensionTables`).
			const extension = extensions.get(table.name)

			if (extension !== undefined && name === extension.key) {
				continue
			}

			const weakKey = weakKeys.get(table.name)

			if (weakKey !== undefined) {
				if (name !== weakKey) {
					push(
						'TAB-2',
						`\`${name}\` is the primary key of \`${table.name}\`, the table of the weak entity \`${weakKey.slice(0, -'_id'.length)}\` — a weak entity's key is its whole name, \`${weakKey}\`, and every foreign key that points at it carries that name (TAB-2, TAB-19)`,
					)
				}

				continue
			}

			const keyName = isPrimaryKeyName(name, table.name, prefixes)

			if (!keyName) {
				const short = shortTableName(table.name, prefixes)
				const shortForm =
					short === null
						? ''
						: ` or the entity's name without the domain prefix, \`${short}_id\``

				push(
					'TAB-2',
					`\`${name}\` is the primary key of \`${table.name}\` — the primary key carries the table's name, \`${table.name}_id\`${shortForm}, so every foreign key that points at it reads the same`,
				)
			}

			continue
		}

		const snakeCase = isSnakeCase(name)

		if (!snakeCase) {
			continue
		}

		let holdsSecret = name === 'secret'

		if (!holdsSecret) {
			holdsSecret = name.endsWith('_secret')
		}

		if (holdsSecret) {
			push(
				'TAB-13',
				`\`${name}\` holds a secret in the row — a secret lives in the secret store and the row points at it: \`${name === 'secret' ? '<purpose>_secret' : name}_name\` (TAB-13); a value that is only compared is a hash (TAB-8)`,
			)
			continue
		}

		const storesUrl = name.endsWith('_url')

		if (storesUrl) {
			const stem = name.slice(0, -'_url'.length)
			const word = storedFileIn(stem)
			const visibilities = visibilitiesOfStem(stem, storageVisibilities)
			const publicFile = visibilities.has('public')

			// The provider's own document, served by it: `invoice_pdf_url` beside
			// `provider_invoice_id` is a link, not a file this product holds.
			const object = stem.slice(0, -`_${word ?? ''}`.length)
			const hosted = names.has(`provider_${object}_id`)

			if (word && !publicFile && !hosted) {
				const declared = visibilities.has('private')
					? `its storage context is private — a private file is \`${stem}_storage_key\`, read through sign-download and never stored as a URL`
					: `no public storage context of the catalogue names it — a private file is \`${stem}_storage_key\`; a public one keeps its URL only when its context (\`<owner>_${stem}\`) declares \`visibility: 'public'\``

				push(
					'STG-1',
					`\`${name}\` stores a URL to a file this product holds (\`${word}\`) and ${declared} (STG-1, TAB-13, ARC-SEC-7)`,
				)
			}

			continue
		}

		const storesKey = name.endsWith('_storage_key')

		if (storesKey) {
			const stem = name.slice(0, -'_storage_key'.length)
			const visibilities = visibilitiesOfStem(stem, storageVisibilities)
			const onlyPublic =
				visibilities.has('public') && !visibilities.has('private')

			if (onlyPublic) {
				push(
					'STG-1',
					`\`${name}\` keeps the key of a file whose storage context is public — a public file keeps its full URL in the project's storage, \`${stem}_url\`, read as stored (STG-1, TAB-13)`,
				)
			}

			continue
		}

		let externalId = name === 'external_id'

		if (!externalId) {
			externalId = name.endsWith('_external_id')
		}

		if (externalId) {
			push(
				'TAB-12',
				`\`${name}\` does not say which system issued it — ${EXTERNAL_ADVICE}`,
			)
			continue
		}

		let reference = name === 'ref'

		if (!reference) {
			reference = name.endsWith('_ref')
		}

		if (reference) {
			push(
				'TAB-12',
				`\`${name}\` is a reference with no stated target — a row in this schema is \`<table>_id\` (TAB-2, TAB-11); ${EXTERNAL_ADVICE}`,
			)
			continue
		}

		const endsInId = name.endsWith('_id')

		if (!endsInId) {
			continue
		}

		const vendor = vendorIn(name, tables, prefixes)

		if (vendor) {
			push(
				'TAB-12',
				`\`${name}\` puts the vendor \`${vendor}\` in a column name — the vendor is a value of \`provider\`, not part of a name: ${EXTERNAL_ADVICE}`,
			)
			continue
		}

		const external = externalIdOf(name, tables, primaryKeys, prefixes)

		if (external) {
			const { object, partner } = external

			if (!object) {
				push(
					'TAB-12',
					`\`${name}\` does not say which of the provider's records it holds — name it: \`${partner}_<object>_id\` (\`${partner}_customer_id\`, \`${partner}_invoice_id\`), so two ids from one provider never fight over one name`,
				)
			}

			const partnerBeside = names.has(partner)

			if (!partnerBeside) {
				push(
					'TAB-12',
					`\`${name}\` has no \`${partner}\` beside it — an external id means nothing without the system that issued it, so \`${partner}\` (a closed set) sits on the same row`,
				)
			}

			continue
		}

		const pointsAtTable = referencedTable(
			name,
			tables,
			primaryKeys,
			prefixes,
			weakKeys,
		)
		const weakTargets =
			pointsAtTable === null
				? [
						...weakKeys,
					].filter(([target]) => tables.has(target))
				: weakKeys.has(pointsAtTable)
					? [
							[
								pointsAtTable,
								weakKeys.get(pointsAtTable) ?? '',
							] as const,
						]
					: []
		const stale = weakTargets
			.map(([target, key]) => ({
				key,
				renamed: renamedReference(
					name,
					key,
					oldKeysOf(target, primaryKeys, prefixes),
				),
				target,
			}))
			.find((one) => one.renamed !== null)

		if (stale) {
			push(
				'TAB-2',
				`\`${name}\` points at \`${stale.target}\`, the table of the weak entity \`${stale.key.slice(0, -'_id'.length)}\`, whose key is its whole name, \`${stale.key}\` — a foreign key carries exactly the name of the key it points at: \`${stale.renamed}\` (TAB-2, TAB-19)`,
			)
			continue
		}

		if (pointsAtTable) {
			continue
		}

		if (tables.size === 0) {
			continue
		}

		const stem = name.slice(0, -'_id'.length)
		const hasRole = stem.includes('_')

		push(
			hasRole ? 'TAB-11' : 'TAB-15',
			hasRole
				? `\`${name}\` names no table in the schema — a foreign key is \`<table>_id\`, or \`<role>_<table>_id\` when the row needs the role (\`buyer_organization_id\`, \`actor_user_id\`); ${EXTERNAL_ADVICE}`
				: `\`${name}\` names no table in the schema, and \`_id\` ends only a key (TAB-15) — a foreign key carries the name of the key it points at, \`<table>_id\` (TAB-2); any other identifier is \`<thing>_number\` or \`<thing>_code\` (\`tax_number\`); ${EXTERNAL_ADVICE}`,
		)
	}

	return findings
}

/**
 * Where a model is declared: `*.schema.ts`, `schema.ts`, a file under a
 * `schema/` folder, which is how Drizzle projects split their tables.
 */
const MODEL_FILE = /(?:^|\/)(?:[\w.-]+\.)?schema\.ts$|\/schema\/[\w.-]+\.ts$/

export function isModelSource(file: string): boolean {
	const generated = isGeneratedSdk(file)

	if (generated) {
		return false
	}

	const modelFile = MODEL_FILE.test(file)

	if (modelFile) {
		return true
	}

	return isContractSchema(file)
}

/**
 * The table a domain's entity schema stands for, read from its file:
 * `domains/order/src/order.schema.ts` is the row of `order`,
 * `entities/order-item/order-item.schema.ts` the row of `order_item`. Null for
 * any other model source — a route contract's objects are shapes on the wire,
 * not one table's row.
 */
export function entitySchemaTable(file: string): string | null {
	const entitySchema = isEntitySchema(file)

	if (!entitySchema) {
		return null
	}

	const stem = /([^/]+)\.schema\.ts$/.exec(file)?.[1] ?? ''

	return stem.replaceAll('-', '_')
}

/**
 * Whether the table an entity schema stands for is declared: `user` under its
 * own name, or prefixed by its domain (`iam_user`).
 */
export function declaresEntityTable(
	declared: Set<string>,
	entityTable: string,
	prefixes: readonly string[] = [],
): boolean {
	if (declared.has(entityTable)) {
		return true
	}

	for (const table of declared) {
		if (shortTableName(table, prefixes) === entityTable) {
			return true
		}
	}

	return false
}

/** A table a domain registers, and the entity it is the row of. */
export type RegisteredEntity = {
	/** The domain folder: `billing-catalog`. */
	domain: string
	/** The entity's name in snake case, from its folder: `product_price`. */
	entity: string
	table: string
}

/** `entities/<folder>/` of an entity file. */
const ENTITY_FOLDER = /(?:^|\/)entities\/([a-z0-9-]+)\//

/**
 * An entity's name in snake case: its folder under `entities/`
 * (`entities/product-price/` → `product_price`), or its class when the file
 * sits elsewhere (`ProductPrice` → `product_price`).
 */
export function entityNameOf(entityFile: string, entityClass: string): string {
	const folder = ENTITY_FOLDER.exec(entityFile)?.[1]

	if (folder !== undefined) {
		return folder.replaceAll('-', '_')
	}

	return entityClass
		.replace(/Entity$/, '')
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
		.toLowerCase()
}

/** A domain's table registry: `domains/<domain>/src/database.tables.ts`. */
export const TABLES_FILE =
	/^((?:.*\/)?domains\/[^/]+\/src)\/database\.tables\.ts$/

/** `domains/<domain>/src` of a file inside a domain. */
const DOMAIN_SRC = /^((?:.*\/)?domains\/[^/]+\/src)\//

/** `<table>: { entity: <Class>` inside `defineDatabaseTables(…, { … })`. */
export const TABLE_ENTITY =
	/['"]?([a-z][a-z0-9_]*)['"]?\s*:\s*\{[^{}]*?\bentity\s*:\s*([A-Za-z_$][\w$]*)/g

/**
 * The file a domain import names: `@/entities/x/x.entity.js` under the
 * domain's `src/`, or a relative path — `.js` read as `.ts`, a folder as its
 * `index.ts`. Null when no file of the project answers.
 */
function domainModuleFile(
	from: string,
	sourceRoot: string,
	specifier: string,
	files: ReadonlySet<string>,
): string | null {
	let base: string

	if (specifier.startsWith('@/')) {
		base = `${sourceRoot}/${specifier.slice(2)}`
	} else if (specifier.startsWith('.')) {
		const segments = from.split('/').slice(0, -1)

		for (const part of specifier.split('/')) {
			if (part === '..') {
				segments.pop()
			} else if (part !== '.') {
				segments.push(part)
			}
		}

		base = segments.join('/')
	} else {
		return null
	}

	const stem = base.replace(/\.[cm]?[jt]sx?$/, '')

	for (const candidate of [
		`${stem}.ts`,
		`${stem}/index.ts`,
	]) {
		if (files.has(candidate)) {
			return candidate
		}
	}

	return null
}

/**
 * Which table each entity schema is the row of, read where the domain says
 * it: `database.tables.ts` maps a table to its entity class
 * (`billing_catalog_price: { entity: ProductPrice }`), the class's file
 * imports its schema. A weak entity named for its context
 * (`product-price` → `billing_catalog_price`) is found there, never by its
 * folder's name. `roots` are the domains that declare a registry at all.
 */
export async function entityTablesOf(context: CheckContext): Promise<{
	entities: Map<string, RegisteredEntity>
	roots: Set<string>
	tables: Map<string, string>
}> {
	const files = new Set(context.files)
	const entities = new Map<string, RegisteredEntity>()
	const roots = new Set<string>()
	const tables = new Map<string, string>()

	for (const file of context.files) {
		const sourceRoot = TABLES_FILE.exec(file)?.[1]

		if (sourceRoot === undefined) {
			continue
		}

		roots.add(sourceRoot)
		const source = await context.read(file)
		const imports = importsOf(source)

		for (const match of source.matchAll(TABLE_ENTITY)) {
			const [, table, entityClass] = match
			const binding = imports.find((one) => one.local === entityClass)

			if (!binding) {
				continue
			}

			const entityFile = domainModuleFile(
				file,
				sourceRoot,
				binding.module,
				files,
			)

			if (entityFile === null) {
				continue
			}

			if (!entities.has(table)) {
				entities.set(table, {
					domain: sourceRoot.split('/').at(-2) ?? '',
					entity: entityNameOf(entityFile, entityClass ?? ''),
					table,
				})
			}

			const schemaFile = await schemaOfEntity(
				entityFile,
				sourceRoot,
				files,
				context,
			)

			if (schemaFile !== null && !tables.has(schemaFile)) {
				tables.set(schemaFile, table)
			}
		}
	}

	return {
		entities,
		roots,
		tables,
	}
}

/**
 * The schema an entity class is built on: the entity schema its file imports
 * (the one in its own folder first), or the sibling `<name>.schema.ts`.
 */
async function schemaOfEntity(
	entityFile: string,
	sourceRoot: string,
	files: ReadonlySet<string>,
	context: CheckContext,
): Promise<string | null> {
	const folder = entityFile.split('/').slice(0, -1).join('/')
	const source = await context.read(entityFile)
	const imported = importsOf(source)
		.filter((one) => /\.schema(?:\.[cm]?[jt]s)?$/.test(one.module))
		.map((one) => domainModuleFile(entityFile, sourceRoot, one.module, files))
		.filter((one): one is string => one !== null && isEntitySchema(one))
	const own = imported.find((one) => one.startsWith(`${folder}/`))

	if (own !== undefined) {
		return own
	}

	if (imported[0] !== undefined) {
		return imported[0]
	}

	const sibling = entityFile.replace(/\.entity\.ts$/, '.schema.ts')

	return sibling !== entityFile && files.has(sibling) ? sibling : null
}

/** A model file and the tables (or Zod rows) it declares. */
export type ParsedModel = {
	file: string
	tables: ModelTable[]
}

/** Everything the key gates read of a project's model, read once. */
export type ModelReading = {
	/** Every table the project's Drizzle schemas declare. */
	declared: Set<string>
	/** Each 1:1 extension table and the parent whose key it shares (`extensionTables`). */
	extensions: Map<string, ExtensionTable>
	parsed: ParsedModel[]
	/** The project's domain prefixes (`domainPrefixes`). */
	prefixes: string[]
	/** Each table's declared primary key. */
	primaryKeys: Map<string, string>
	registry: Awaited<ReturnType<typeof entityTablesOf>>
	/** Each weak entity's table and its key (`weakEntityKeys`). */
	weakKeys: Map<string, string>
}

/**
 * Every model source of the project — `*.schema.ts`, a `schema/` folder, the
 * contract — parsed into its tables or Zod rows; tests, declarations and the
 * config schema aside.
 */
/** Every storage context the project declares, read from its project sources. */
export async function storageCatalogueOf(
	context: CheckContext,
): Promise<Map<string, 'private' | 'public'>> {
	const catalogue = new Map<string, 'private' | 'public'>()

	for (const file of context.files) {
		const source =
			/\.[cm]?tsx?$/.test(file) &&
			!/\.(?:test|spec|d)\.tsx?$/.test(file) &&
			!/(?:^|\/)(?:node_modules|dist)\//.test(file)

		if (!source) {
			continue
		}

		const text = await context.read(file)

		if (!text.includes('defineStorageContexts(')) {
			continue
		}

		for (const [name, visibility] of storageVisibilitiesOf(text)) {
			catalogue.set(name, visibility)
		}
	}

	return catalogue
}

export async function readModel(context: CheckContext): Promise<ModelReading> {
	const parsed: ParsedModel[] = []

	for (const file of context.files) {
		const modelSource = isModelSource(file)

		if (!modelSource) {
			continue
		}

		const testOrDeclaration = /\.(?:test|spec|d)\.ts$/.test(file)

		if (testOrDeclaration) {
			continue
		}

		const source = await context.read(file)

		const configSchema = isConfigSchema(file, source)

		if (configSchema) {
			continue
		}

		const tables = parseModelTables(source)

		if (tables.length > 0) {
			parsed.push({
				file,
				tables,
			})
		}
	}

	const declared = new Set(
		parsed.flatMap((one) =>
			one.tables.flatMap((table) =>
				table.name
					? [
							table.name,
						]
					: [],
			),
		),
	)

	const primaryKeys = new Map<string, string>()

	for (const one of parsed) {
		for (const table of one.tables) {
			const key = table.columns.find((column) => column.isPrimaryKey)

			if (table.name !== null && key) {
				primaryKeys.set(table.name, key.name)
			}
		}
	}

	const prefixes = domainPrefixes(context.files, blueprintOf(context).domains)
	const registry = await entityTablesOf(context)
	const weakKeys = weakEntityKeys(registry.entities, prefixes)
	const extensions = extensionTables(parsed.flatMap((one) => one.tables))

	return {
		declared,
		extensions,
		parsed,
		prefixes,
		primaryKeys,
		registry,
		weakKeys,
	}
}

/**
 * `TAB-2`, `TAB-11`, `TAB-12`, `TAB-13`, `TAB-15` — a key's name says what it
 * points at, and `_id` names nothing but a key. A file column that disagrees
 * with its storage context's visibility (a URL to a private file, the key of a
 * public one) is filed under `STG-1`, the storage model's law that names the
 * column per visibility; a secret held in the row stays `TAB-13`.
 *
 * An id column is read far more often than it is written, and almost always by
 * someone who did not write it: a join in an incident, a support query, a
 * migration a year later. Every name here is chosen so that reader can follow
 * the column without asking. `<table>_id` points at that table, a role prefix
 * says which of two, `provider` + `provider_<object>_id` says whose system
 * issued it and which of its records,
 * and `_secret_name` says the value is elsewhere. The names this refuses —
 * `external_id`, `customer_ref`, `stripe_id`, `webhook_secret` — are each a
 * question the reader has to take to whoever wrote them.
 *
 * An entity schema is judged once its table exists. The contract comes first
 * (roadmap item 21): `turystack add domain order` writes `order.schema.ts` with
 * `order_id` in the Design, and the `order` table follows in the data phase.
 * Until then `order_id` names a table that does not exist yet, and every key
 * of that row would be judged against a schema that is not written — so the
 * file waits, and the summary counts it. When the project declares no table
 * at all — Zod schemas and no Drizzle file the check can read — nothing can be
 * told about which tables exist, and the schemas are read as before.
 *
 * Which table a schema is the row of is read from the domain's
 * `database.tables.ts` (table → entity class → the schema it is built on), and
 * only when the domain does not say, from the schema's own name. A domain
 * that declares no registry while others do keeps its rows elsewhere (a chat
 * held in another store): its schemas have no table, and are counted as such
 * rather than as waiting for one.
 *
 * The same registry names each table's entity, by its folder under
 * `entities/`. A weak entity (`turystack-modeling-pattern` › `TAB-19`) — one
 * whose name is not its table's short name, `ProductPrice` on
 * `billing_catalog_price` — keys its table with its whole name,
 * `product_price_id`, and every foreign key that points at it carries that
 * name (`scheduled_product_price_id`); the short forms `price_id` and
 * `billing_catalog_price_id` are findings, each with the name it should
 * carry. A strong aggregate keeps either form `TAB-2` gives it.
 *
 * A 1:1 extension of one parent (`extensionTables`) — its key
 * `schema.idRef('<p>').primaryKey()` and a foreign key from that column to
 * the parent's `schema.id('<p>')` key — may carry the parent's key name
 * (`account_settings.account_id`); the structure proves it, no list does.
 */
export const modelKeyNaming: Check = {
	id: 'model-key-naming',
	rules: [
		'STG-1',
		'TAB-2',
		'TAB-11',
		'TAB-12',
		'TAB-13',
		'TAB-15',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const {
			declared,
			extensions,
			parsed,
			prefixes,
			primaryKeys,
			registry,
			weakKeys,
		} = await readModel(context)
		const storageVisibilities = await storageCatalogueOf(context)
		let awaitingTable = 0
		let withoutTable = 0

		for (const { file, tables } of parsed) {
			const schemaTable = entitySchemaTable(file)

			if (schemaTable !== null && declared.size > 0) {
				const registered = registry.tables.get(file)
				const tableExists =
					registered === undefined
						? declaresEntityTable(declared, schemaTable, prefixes)
						: declared.has(registered)

				if (!tableExists) {
					const sourceRoot = DOMAIN_SRC.exec(file)?.[1]
					const domainHasNoRegistry =
						registered === undefined &&
						registry.roots.size > 0 &&
						sourceRoot !== undefined &&
						!registry.roots.has(sourceRoot)

					if (domainHasNoRegistry) {
						withoutTable += 1
					} else {
						awaitingTable += 1
					}

					continue
				}
			}

			for (const table of tables) {
				for (const finding of keyNamingFindings(
					table,
					declared,
					primaryKeys,
					prefixes,
					weakKeys,
					storageVisibilities,
					extensions,
				)) {
					violations.push({
						file,
						line: finding.line,
						message: finding.message,
						rule: finding.rule,
					})
				}
			}
		}

		const awaiting =
			awaitingTable > 0
				? ` · ${awaitingTable} entity schema(s) before their table, not judged yet`
				: ''
		const tableless =
			withoutTable > 0
				? ` · ${withoutTable} entity schema(s) with no table (their domain declares no database.tables.ts), not judged`
				: ''

		return conclude(
			'model-key-naming',
			violations,
			parsed.length,
			'model file(s)',
			declared.size > 0
				? ` · ${declared.size} table(s)${awaiting}${tableless}`
				: parsed.length > 0
					? ' · no Drizzle table read, foreign keys not checked'
					: '',
		)
	},
}

/** A prefix the key builders accept: two to four lowercase letters. */
export const ID_PREFIX = /^[a-z]{2,4}$/

/**
 * The prefixes the stack's own tables hold (`RESERVED_ID_PREFIXES` of
 * `@turystack/nestjs-database`), each with the table that owns it. A project
 * table that takes one is refused at boot, so it is refused here first.
 */
export const RESERVED_ID_PREFIXES: Readonly<Record<string, string>> = {
	idk: 'idempotency_record',
	obx: 'outbox_event',
	tre: 'test_run_entry',
}

/** Where a table's own key is declared, and the prefix it holds. */
export type TableIdPrefix = {
	file: string
	line: number
	/** Null when the key is not `schema.id(…)`, or its prefix is not a literal. */
	prefix: string | null
}

/**
 * Each table's own-key prefix, read from its `schema.id('<prefix>')`; a 1:1
 * extension's is its parent's, the prefix its `idRef` key holds
 * (`extensionTables`).
 */
export function tableIdPrefixes(
	parsed: readonly ParsedModel[],
): Map<string, TableIdPrefix> {
	const found = new Map<string, TableIdPrefix>()
	const extensions = extensionTables(parsed.flatMap((one) => one.tables))

	for (const { file, tables } of parsed) {
		for (const table of tables) {
			if (table.name === null) {
				continue
			}

			const key = table.columns.find((column) => column.isPrimaryKey)

			if (key === undefined) {
				continue
			}

			found.set(table.name, {
				file,
				line: key.line,
				prefix:
					key.id?.kind === 'id'
						? key.id.prefix
						: (extensions.get(table.name)?.prefix ?? null),
			})
		}
	}

	return found
}

const ID_ADVICE =
	"a prefixed id (`<prefix>_` + 24 base62 characters, sortable by creation) the table's repository generates on insert"

/**
 * The key-prefix findings of one table: its own key, its foreign keys, and
 * the prefix it holds against the prefixes every other table holds.
 *
 * `owners` is each prefix and the first table that took it; a table that
 * takes a prefix already owned is a finding naming both.
 */
export function keyPrefixFindings(
	table: ModelTable,
	reading: Pick<
		ModelReading,
		'declared' | 'prefixes' | 'primaryKeys' | 'weakKeys'
	> &
		Partial<Pick<ModelReading, 'extensions'>>,
	idPrefixes: ReadonlyMap<string, TableIdPrefix>,
	owners: Map<string, string>,
): KeyFinding[] {
	const findings: KeyFinding[] = []

	if (table.name === null) {
		return findings
	}

	const tableName = table.name
	const { declared, prefixes, primaryKeys, weakKeys } = reading
	const extensions = reading.extensions ?? new Map<string, ExtensionTable>()
	const ownedPrefixes = new Set(
		[
			...idPrefixes.values(),
		].flatMap((one) =>
			one.prefix === null
				? []
				: [
						one.prefix,
					],
		),
	)

	for (const column of table.columns) {
		const { line, name } = column
		const push = (message: string) =>
			findings.push({
				line,
				message,
				name,
				rule: 'TAB-20',
			})
		const endsInId = name.endsWith('_id')

		if (!endsInId) {
			continue
		}

		if (column.isPrimaryKey) {
			// A 1:1 extension holds its parent's id: `idRef` of the parent's prefix.
			if (extensions.has(tableName)) {
				continue
			}

			if (column.id?.kind !== 'id') {
				push(
					`\`${name}\` is the key of \`${tableName}\` and is not declared with \`schema.id('<prefix>')\` — a table's own key is ${ID_ADVICE}, typed \`PrefixedId<'<prefix>'>\`; a uuid or a text key written by hand is not one, and a natural key is a scoped unique, never the key (TAB-20). Only a 1:1 extension of one parent keys its rows with the parent's id: \`schema.idRef('<parent prefix>').primaryKey()\` plus \`schema.foreignKey(…)\` from that column to the parent's \`schema.id('<parent prefix>')\` key`,
				)
				continue
			}

			const prefix = column.id.prefix

			if (prefix === null) {
				continue
			}

			const validPrefix = ID_PREFIX.test(prefix)

			if (!validPrefix) {
				push(
					`\`${tableName}\` keys its rows with the prefix \`${prefix}\` — a prefix is two to four lowercase letters (\`inv\`, \`usr\`, \`org\`), the first thing a reader of an id sees of its table (TAB-20)`,
				)
				continue
			}

			const reservedFor = RESERVED_ID_PREFIXES[prefix]

			if (reservedFor !== undefined && reservedFor !== tableName) {
				push(
					`\`${tableName}\` takes the prefix \`${prefix}\`, which the stack keeps for \`${reservedFor}\` — two tables never share a prefix, so an id names its table; pick another (TAB-20)`,
				)
				continue
			}

			const owner = owners.get(prefix)

			if (owner !== undefined && owner !== tableName) {
				push(
					`\`${tableName}\` and \`${owner}\` both key their rows with the prefix \`${prefix}\` — a prefix names one table, so an id read in a log or a support ticket says which row it is; give one of them another (TAB-20)`,
				)
				continue
			}

			owners.set(prefix, tableName)
			continue
		}

		const snakeCase = isSnakeCase(name)

		if (!snakeCase) {
			continue
		}

		const external = externalIdOf(name, declared, primaryKeys, prefixes)

		if (external) {
			continue
		}

		const target = referencedTable(
			name,
			declared,
			primaryKeys,
			prefixes,
			weakKeys,
		)
		const reference = column.id?.kind === 'idRef' ? column.id : undefined

		if (target === null) {
			const unowned =
				reference !== undefined &&
				reference.prefix !== null &&
				ownedPrefixes.size > 0 &&
				!ownedPrefixes.has(reference.prefix) &&
				RESERVED_ID_PREFIXES[reference.prefix] === undefined

			if (unowned) {
				push(
					`\`${name}\` is \`schema.idRef('${reference?.prefix}')\`, and no table keys its rows with \`${reference?.prefix}\` — a reference holds the prefix of the table it points at (TAB-20)`,
				)
			}

			continue
		}

		const targetPrefix = idPrefixes.get(target)?.prefix ?? null
		const expected = targetPrefix ?? `<${target}'s prefix>`

		if (reference === undefined) {
			push(
				`\`${name}\` points at \`${target}\` and is not declared with \`schema.idRef('${expected}')\` — a foreign key holds the prefixed id of the row it points at, typed \`PrefixedId<'${expected}'>\`, with the constraint declared by \`schema.foreignKey(…)\` (TAB-20)`,
			)
			continue
		}

		const wrongPrefix =
			reference.prefix !== null &&
			targetPrefix !== null &&
			reference.prefix !== targetPrefix

		if (wrongPrefix) {
			push(
				`\`${name}\` is \`schema.idRef('${reference.prefix}')\`, but it points at \`${target}\`, whose key is \`schema.id('${targetPrefix}')\` — a reference holds the prefix of the table it points at: \`schema.idRef('${targetPrefix}')\` (TAB-20)`,
			)
		}
	}

	return findings
}

/** The ledger `@turystack/nestjs-testing` keeps of what a test run wrote. */
const TEST_LEDGER = new Set([
	'test_run',
	'test_run_entry',
])

/**
 * `TAB-2` — a table's own key is `schema.id('<prefix>')` and a foreign key is
 * `schema.idRef('<prefix>')` of the table it points at.
 *
 * An id is read far from its table: in a log line, a support ticket, a URL, a
 * webhook payload. A Stripe-style prefix (`inv_…`, `usr_…`) says which table
 * it belongs to before anyone looks it up, the time-ordered body sorts it by
 * creation, and the repository generates it on insert, so no write builds one
 * by hand. That only holds when every table declares its key through the
 * builder, every reference holds the prefix of the table it points at, and no
 * two tables share a prefix — each one a refusal at boot of
 * `@turystack/nestjs-database`, read here before the boot.
 *
 * A `<table>_id` primary key declared `schema.uuid().primaryKey()` or
 * `schema.text().primaryKey()` is a finding; a key not ending in `_id` is the
 * name law's (`gate:model-key-naming`). A foreign key is a column
 * `gate:model-key-naming` reads as pointing at a table of the schema; it is
 * `schema.idRef('<that table's prefix>')`, and a wrong prefix names both. A
 * prefix is two to four lowercase letters, owned by one table, and never one
 * the stack keeps (`obx`, `tre`, `idk`). An `idRef` whose prefix no table
 * owns is a finding. An id issued by another system (`provider_<object>_id`)
 * is text and is not read.
 *
 * A 1:1 extension of one parent (`extensionTables`) keys its rows with the
 * parent's id: `schema.idRef('<p>').primaryKey()` with a foreign key from that
 * column to the parent's `schema.id('<p>')` key. Its key claims no prefix of
 * its own, and a reference to it holds the parent's. An `idRef` key with no
 * such foreign key, or another prefix than its parent's, stays a finding.
 */
export const modelKeyPrefix: Check = {
	id: 'model-key-prefix',
	rules: [
		'TAB-20',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const reading = await readModel(context)
		const idPrefixes = tableIdPrefixes(reading.parsed)
		const owners = new Map<string, string>()
		let inspected = 0

		for (const { file, tables } of reading.parsed) {
			for (const table of tables) {
				// A test run names itself, with the time it started: its id is what
				// `@turystack/nestjs-testing` writes, and no product row points at it.
				if (table.name === null || TEST_LEDGER.has(table.name)) {
					continue
				}

				inspected += 1

				for (const finding of keyPrefixFindings(
					table,
					reading,
					idPrefixes,
					owners,
				)) {
					violations.push({
						file,
						line: finding.line,
						message: finding.message,
						rule: finding.rule,
					})
				}
			}
		}

		return conclude('model-key-prefix', violations, inspected, 'table(s)')
	},
}

/** `PrefixedIdSchema('inv')` — the prefix a Zod id field holds. */
const PREFIXED_ID_SCHEMA = /^PrefixedIdSchema\s*\(\s*(['"])([^'"]*)\1/

/** A value written in place that is not a prefixed id: `z.uuid()`, `z.string()`, `IdSchema()`. */
const ID_WRITTEN_IN_PLACE = /^(?:z\s*\.|IdSchema\s*\()/

/**
 * The table an entity schema is the row of: the one its domain's
 * `database.tables.ts` names, or the one its file is named for (`order`, or
 * `iam_user` for `user.schema.ts`). Null for any other schema file, and for
 * an entity schema whose table is not declared yet.
 */
export function rowTableOf(
	file: string,
	reading: Pick<ModelReading, 'declared' | 'prefixes' | 'registry'>,
): string | null {
	const registered = reading.registry.tables.get(file)

	if (registered !== undefined) {
		return reading.declared.has(registered) ? registered : null
	}

	const stem = entitySchemaTable(file)

	if (stem === null) {
		return null
	}

	if (reading.declared.has(stem)) {
		return stem
	}

	for (const table of reading.declared) {
		if (shortTableName(table, reading.prefixes) === stem) {
			return table
		}
	}

	return null
}

/**
 * `SCH-3` — the id fields of a Zod schema hold the prefixes of their tables:
 * the row's own key is `PrefixedIdSchema('<its table's prefix>')`, and a
 * foreign key written as `PrefixedIdSchema('<prefix>')` holds the prefix of
 * the table it points at.
 *
 * The schema mirrors the table, and the prefix is part of what it mirrors: an
 * entity schema whose id is `z.uuid()` refuses every id the repository
 * generates, and one holding another table's prefix answers `wrong_id_prefix`
 * to every right id. Read in the domains' entity schemas and the route
 * contracts, against the `schema.id('<prefix>')` of each table
 * (`gate:model-key-prefix`); a field that references its owner
 * (`organizationSchema.shape.organization_id`) carries the owner's prefix and
 * is not read, and a foreign key written in place with `z.…` is
 * `gate:id-schema-owner`'s. A table whose key has no literal prefix yet is
 * not judged.
 */
export const entityIdPrefix: Check = {
	id: 'entity-id-prefix',
	rules: [
		'SCH-3',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const reading = await readModel(context)
		const idPrefixes = tableIdPrefixes(reading.parsed)
		const known = [
			...idPrefixes.values(),
		].some((one) => one.prefix !== null)

		if (!known) {
			return conclude(
				'entity-id-prefix',
				[],
				0,
				'id field(s)',
				' — no table declares its key with schema.id yet',
			)
		}

		let judged = 0

		for (const file of context.files) {
			const contractSchema = isContractSchema(file)

			if (!contractSchema) {
				continue
			}

			const test = /\.(?:test|spec|d)\.ts$/.test(file)

			if (test) {
				continue
			}

			const source = await context.read(file)
			const rowTable = rowTableOf(file, reading)
			const rowKey =
				rowTable === null ? undefined : reading.primaryKeys.get(rowTable)

			for (const object of source.matchAll(ZOD_OBJECT)) {
				const open = object.index + object[0].length - 1

				for (const key of objectKeys(source, open)) {
					const endsInId = key.name.endsWith('_id')

					if (!endsInId) {
						continue
					}

					const value = key.value.trim()
					const written = PREFIXED_ID_SCHEMA.exec(value)?.[2]
					const line = lineOf(source, key.index)
					const ownKey = rowTable !== null && key.name === rowKey

					if (ownKey) {
						const expected = idPrefixes.get(rowTable)?.prefix ?? null

						if (expected === null) {
							continue
						}

						judged += 1

						if (written !== undefined && written !== expected) {
							violations.push({
								file,
								line,
								message: `\`${key.name}\` is \`PrefixedIdSchema('${written}')\`, but \`${rowTable}\` keys its rows with \`schema.id('${expected}')\` — the schema mirrors the table: \`PrefixedIdSchema('${expected}')\``,
								rule: 'SCH-3',
							})
							continue
						}

						const inPlace = ID_WRITTEN_IN_PLACE.test(value)

						if (written === undefined && inPlace) {
							violations.push({
								file,
								line,
								message: `\`${key.name}\` is the id of \`${rowTable}\`, written \`${value.slice(0, 40)}\` — the table keys its rows with \`schema.id('${expected}')\`, so the schema's id is \`PrefixedIdSchema('${expected}')\` (\`@turystack/fields\`), which refuses another table's id and types the field \`PrefixedId<'${expected}'>\``,
								rule: 'SCH-3',
							})
						}

						continue
					}

					if (written === undefined) {
						continue
					}

					const target = referencedTable(
						key.name,
						reading.declared,
						reading.primaryKeys,
						reading.prefixes,
						reading.weakKeys,
					)

					if (target === null) {
						continue
					}

					const expected = idPrefixes.get(target)?.prefix ?? null

					if (expected === null) {
						continue
					}

					judged += 1

					if (written !== expected) {
						violations.push({
							file,
							line,
							message: `\`${key.name}\` is \`PrefixedIdSchema('${written}')\`, but it points at \`${target}\`, whose key is \`schema.id('${expected}')\` — an id field holds the prefix of its table: \`PrefixedIdSchema('${expected}')\`, or the owner's field itself`,
							rule: 'SCH-3',
						})
					}
				}
			}
		}

		return conclude(
			'entity-id-prefix',
			violations,
			judged,
			'id field(s) with a known table prefix',
		)
	},
}

export const MODEL_NAMING_CHECKS: Check[] = [
	entityIdPrefix,
	modelEnumCase,
	modelFieldCase,
	modelKeyNaming,
	modelKeyPrefix,
]
