import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	closingBracket,
	declaresTables,
	domainPrefixes,
	endOfString,
	entityTablesOf,
	externalIdOf,
	instantNameMessage,
	isConfigSchema,
	isInstantName,
	isInstantType,
	isModelSource,
	isPrimaryKeyName,
	objectKeys,
	parseModelTables,
	weakEntityKeys,
} from '@/checks/model-naming.js'
import { blueprintOf } from '@/checks/project-root.js'

/**
 * The groups `ENT-5` and `SCH-8` put a row's fields in, top to bottom.
 *
 * Three decisions a reader of the law would otherwise have to guess:
 *
 * - **Important and less important are one group.** Which of two business
 *   fields matters more is a judgement no name carries, so the check does not
 *   pretend to make it; the order inside the group is left to review.
 * - **`provider` + `provider_<object>_id` are business fields, not keys.** An
 *   id another system issued points at no row in this schema (`TAB-12`), so it
 *   sits with the fields that describe the row, beside the `provider` that
 *   names its issuer. When `provider` *is* a table here, `provider_id` is a
 *   foreign key like any other.
 * - **Every instant is a timestamp.** `TAB-5` names every instant `_at`, and
 *   the model writes them all in the last group — `expires_at`, `paid_at`,
 *   `last_signed_in_at` below the status, beside `created_at`. Inside the group
 *   the business instants come first, then `created_at`, `updated_at`,
 *   `deleted_at`, then the audit trio `created_by`, `updated_by`, `deleted_by`,
 *   in the order `ENT-5` and the modeling skill write them. Among the business
 *   instants themselves, the order is left to review.
 */
export const GROUPS = [
	'the primary key',
	'a foreign key',
	'a field',
	'a boolean',
	'the status',
	'a timestamp',
	'an audit column',
] as const

/** Written the way the law writes it, for every message. */
export const ORDER =
	'PK → FKs (+ Identity) → fields → booleans (`is_`/`has_`) → status → timestamps (`*_at`, then `created_at`, `updated_at`, `deleted_at`) → `created_by`, `updated_by`, `deleted_by`'

const LIFECYCLE: Record<string, number> = {
	created_at: 6.1,
	created_by: 7,
	deleted_at: 6.3,
	deleted_by: 7.2,
	updated_at: 6.2,
	updated_by: 7.1,
}

export type OrderedField = {
	/**
	 * Declared a foreign key by the source itself — the `<type> → \`user\`` type
	 * of a model table. Code has no such marker, so there the name decides.
	 */
	isForeignKey?: boolean
	isPrimaryKey?: boolean
	line: number
	name: string
}

export type OrderedModel = {
	fields: OrderedField[]
	/** The table the fields belong to, when the source names it. */
	name: string | null
}

export type Placement = {
	/** 1-indexed position in {@link GROUPS}. */
	group: number
	/** The Identity field's foreign key, when this field is a hydrated join. */
	identityOf?: string
	/** Group, plus the written order inside the last two. */
	rank: number
}

/**
 * Whether an `_id` names another system's record rather than a row here:
 * `provider_<object>_id` and `<role>_provider_<object>_id` (`externalIdOf`).
 */
export function isExternalId(
	name: string,
	tables: Set<string>,
	prefixes: readonly string[] = [],
): boolean {
	const external = externalIdOf(name, tables, new Map(), prefixes)

	return external !== null
}

/**
 * Whether `field` is the model's primary key: the one the source marks, or —
 * when nothing is marked — the field named for the table, `<table>_id`, or the
 * short `<table minus its domain prefix>_id` of a prefixed table
 * (`iam_user.user_id`). The short form counts only when the model has no
 * `<table>_id`: in an unprefixed pivot (`role_permission`) `permission_id` is a
 * foreign key, and `role_permission_id` is the key. `prefixes` are the
 * project's domain prefixes (`domainPrefixes`): a multi-word domain drops its
 * whole prefix, `billing_catalog_product.product_id`. `weakKeys` is each weak
 * entity's table and its key (`weakEntityKeys`): `billing_catalog_price` of
 * `ProductPrice` is keyed by `product_price_id`, which no form of the table's
 * name spells.
 */
export function isModelPrimaryKey(
	field: OrderedField,
	model: OrderedModel,
	prefixes: readonly string[] = [],
	weakKeys: ReadonlyMap<string, string> = new Map(),
): boolean {
	if (field.isPrimaryKey) {
		return true
	}

	if (model.name === null) {
		return false
	}

	if (field.name === `${model.name}_id`) {
		return true
	}

	if (field.name === weakKeys.get(model.name)) {
		return true
	}

	const marked = model.fields.some((other) => other.isPrimaryKey)

	if (marked) {
		return false
	}

	const fullKey = model.fields.some(
		(other) => other.name === `${model.name}_id`,
	)

	if (fullKey) {
		return false
	}

	return isPrimaryKeyName(field.name, model.name, prefixes)
}

function isForeignKey(
	field: OrderedField,
	model: OrderedModel,
	tables: Set<string>,
	prefixes: readonly string[] = [],
	weakKeys: ReadonlyMap<string, string> = new Map(),
): boolean {
	const primaryKey = isModelPrimaryKey(field, model, prefixes, weakKeys)

	if (primaryKey) {
		return false
	}

	if (field.isForeignKey === true) {
		return true
	}

	const endsInId = field.name.endsWith('_id')

	if (!endsInId) {
		return false
	}

	const externalId = isExternalId(field.name, tables, prefixes)

	return !externalId
}

/** Where one field belongs, read from its name and what the source says of it. */
export function placementOf(
	field: OrderedField,
	model: OrderedModel,
	tables: Set<string> = new Set(),
	prefixes: readonly string[] = [],
	weakKeys: ReadonlyMap<string, string> = new Map(),
): Placement {
	const { name } = field

	const primaryKey = isModelPrimaryKey(field, model, prefixes, weakKeys)

	if (primaryKey) {
		return {
			group: 1,
			rank: 1,
		}
	}

	const lifecycle = LIFECYCLE[name]

	if (lifecycle !== undefined) {
		return {
			group: Math.floor(lifecycle),
			rank: lifecycle,
		}
	}

	const isTimestamp = name.endsWith('_at')

	if (isTimestamp) {
		return {
			group: 6,
			rank: 6,
		}
	}

	let isStatus = name === 'status'

	if (!isStatus) {
		isStatus = name.endsWith('_status')
	}

	if (isStatus) {
		return {
			group: 5,
			rank: 5,
		}
	}

	let isFlag = name.startsWith('is_')

	if (!isFlag) {
		isFlag = name.startsWith('has_')
	}

	if (isFlag) {
		return {
			group: 4,
			rank: 4,
		}
	}

	const foreignKey = isForeignKey(field, model, tables, prefixes, weakKeys)

	if (foreignKey) {
		return {
			group: 2,
			rank: 2,
		}
	}

	const key = model.fields.find((other) => other.name === `${name}_id`)
	let keyIsForeign = false

	if (key) {
		keyIsForeign = isForeignKey(key, model, tables, prefixes, weakKeys)
	}

	if (key && keyIsForeign) {
		return {
			group: 2,
			identityOf: key.name,
			rank: 2,
		}
	}

	return {
		group: 3,
		rank: 3,
	}
}

export type OrderFinding = {
	line: number
	message: string
	name: string
}

/**
 * Every field that sits below one it should precede, and every Identity that
 * has wandered from its foreign key.
 *
 * A field is reported against the latest-ranked field above it, so one field
 * added in the wrong place is one finding — not one per field it passed.
 */
export function orderFindings(
	model: OrderedModel,
	tables: Set<string> = new Set(),
	prefixes: readonly string[] = [],
	weakKeys: ReadonlyMap<string, string> = new Map(),
): OrderFinding[] {
	const findings: OrderFinding[] = []
	let latest:
		| {
				field: OrderedField
				placement: Placement
		  }
		| undefined

	for (const [index, field] of model.fields.entries()) {
		const placement = placementOf(field, model, tables, prefixes, weakKeys)

		if (latest && placement.rank < latest.placement.rank) {
			const same = placement.group === latest.placement.group

			findings.push({
				line: field.line,
				message: same
					? `\`${field.name}\` comes after \`${latest.field.name}\` — the last group is written: other instants (\`*_at\`), then \`created_at\`, \`updated_at\`, \`deleted_at\`, then \`created_by\`, \`updated_by\`, \`deleted_by\``
					: `\`${field.name}\` is ${GROUPS[placement.group - 1]} and sits below \`${latest.field.name}\`, ${GROUPS[latest.placement.group - 1]} — the order is ${ORDER}`,
				name: field.name,
			})
		}

		if (
			placement.identityOf &&
			model.fields[index - 1]?.name !== placement.identityOf
		) {
			findings.push({
				line: field.line,
				message: `\`${field.name}\` is the Identity hydrated from \`${placement.identityOf}\` and sits right after it — the join is read with its key, not found somewhere else in the row`,
				name: field.name,
			})
		}

		if (!latest || placement.rank >= latest.placement.rank) {
			latest = {
				field,
				placement,
			}
		}
	}

	return findings
}

/** `billingBuyerSchema` → `billing_buyer`, `UserEntity` → `user`. */
export function snakeOf(identifier: string): string {
	return identifier
		.replace(/(?:Schema|Entity)$/, '')
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
		.toLowerCase()
}

/** A Zod row object, with the variable it is bound to when there is one. */
const ZOD_MODEL =
	/(?:\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*)?\bz\.(?:strictObject|object|looseObject)\(\s*\{/g

/**
 * The models a `*.schema.ts` or Drizzle file declares.
 *
 * A Drizzle file is read through {@link parseModelTables}, which knows the
 * table names and the primary key (`.primaryKey()`, or `schema.id('<prefix>')`,
 * which is one by itself). A Zod object is named by its variable —
 * `membershipSchema` is the `membership` row — because `parseModelTables`
 * leaves a Zod object nameless, and without a name the primary key can only be
 * guessed.
 */
export function schemaModels(source: string): OrderedModel[] {
	const drizzleTables = declaresTables(source)

	if (drizzleTables) {
		return parseModelTables(source).map((table) => ({
			fields: table.columns,
			name: table.name,
		}))
	}

	const models: OrderedModel[] = []

	for (const match of source.matchAll(ZOD_MODEL)) {
		const open = match.index + match[0].length - 1

		models.push({
			fields: objectKeys(source, open).map((key) => ({
				line: lineOf(source, key.index),
				name: key.name,
			})),
			name: match[1] ? snakeOf(match[1]) : null,
		})
	}

	return models
}

/** A property declaration at the top of a class body. */
const PROPERTY =
	/^(?:(?:readonly|private|public|protected|declare|override)\s+)*([A-Za-z_$][\w$]*)[!?]?\s*:\s*[^\s(]/

/**
 * The fields each class in an entity file declares, in declaration order.
 *
 * Only the class body's own top level is read. Methods, `static` constants and
 * anything inside a method or a type annotation are skipped, so a `{ a: 1 }`
 * in a method body is never mistaken for a field.
 */
export function entityModels(source: string): OrderedModel[] {
	const models: OrderedModel[] = []

	for (const match of source.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)[^{]*\{/g)) {
		const open = match.index + match[0].length - 1
		const close = closingBracket(source, open)

		if (close === -1) {
			continue
		}

		const fields: OrderedField[] = []
		let atLineStart = true

		for (let index = open + 1; index < close; index++) {
			const character = source[index]

			if (character === '\n') {
				atLineStart = true
				continue
			}

			if (
				atLineStart &&
				(character === ' ' || character === '\t' || character === '\r')
			) {
				continue
			}

			if (atLineStart) {
				atLineStart = false
				const end = source.indexOf('\n', index)
				const line = source.slice(index, end === -1 ? close : end)
				const isStatic = /^static\b/.test(line)
				const property = isStatic ? null : PROPERTY.exec(line)

				if (property) {
					fields.push({
						line: lineOf(source, index),
						name: property[1],
					})
				}
			}

			if (character === "'" || character === '"' || character === '`') {
				index = endOfString(source, index)
			} else if (character === '/' && source[index + 1] === '/') {
				const end = source.indexOf('\n', index)
				index = (end === -1 ? close : end) - 1
			} else if (character === '/' && source[index + 1] === '*') {
				const end = source.indexOf('*/', index + 2)
				index = end === -1 ? close : end + 1
			} else if (character === '{' || character === '(' || character === '[') {
				const end = closingBracket(source, index)

				if (end === -1) {
					break
				}

				index = end
			}
		}

		models.push({
			fields,
			name: snakeOf(match[1]),
		})
	}

	return models
}

export type MarkdownFinding = {
	line: number
	message: string
	rule: string
}

const COLUMN_HEADER =
	/^\|\s*Column\s*\|\s*Type\s*\|\s*Null\s*\|\s*Meaning\s*\|\s*$/
const TABLE_HEADING = /^#{2,4}\s+`([a-z][a-z0-9_]*)`\s*$/
const ANY_HEADING = /^#{1,4}\s/
const SEPARATOR = /^\|[\s|:-]+\|$/

function cellsOf(row: string): string[] {
	return row
		.trim()
		.replace(/^\||\|$/g, '')
		.split(/(?<!\\)\|/)
		.map((cell) => cell.trim())
}

type JsonBlock = {
	body: string
	/** 1-indexed line of the first line inside the fence. */
	line: number
}

/**
 * `ENT-5`/`SCH-8` on the canonical model, `TAB-5` on its instant columns, and
 * the example row against its table.
 *
 * The model file is where the schema, the entity and the migration are copied
 * from, so an order broken here is broken everywhere downstream. Its tables are
 * read from the `| Column | Type | Null | Meaning |` header down, named by the
 * `### \`table\`` heading above them; a type written `<type> → \`user\`` is a
 * foreign key by declaration.
 *
 * Every ```` ```json ```` block between that table and the next heading is its
 * example row, and it must carry exactly the table's columns, in the table's
 * order. An example that drops a column or adds one is the first place a reader
 * learns the model wrong.
 */
export function modelMarkdownFindings(source: string): MarkdownFinding[] {
	const findings: MarkdownFinding[] = []
	const lines = source.split('\n')
	let heading: string | null = null

	for (let index = 0; index < lines.length; index++) {
		const text = lines[index]
		const named = TABLE_HEADING.exec(text)

		if (named) {
			heading = named[1]
			continue
		}

		const otherHeading = ANY_HEADING.test(text)

		if (otherHeading) {
			heading = null
			continue
		}

		const columnHeader = COLUMN_HEADER.test(text)

		if (!columnHeader) {
			continue
		}

		const headerLine = index + 1
		const fields: OrderedField[] = []
		let row = index + 1

		const separator = SEPARATOR.test(lines[row] ?? '')

		if (separator) {
			row++
		}

		for (; row < lines.length; row++) {
			const tableRow = lines[row].startsWith('|')

			if (!tableRow) {
				break
			}

			const [column = '', type = ''] = cellsOf(lines[row])
			const name = /^`([^`]+)`$/.exec(column)?.[1]

			if (!name) {
				continue
			}

			fields.push({
				isForeignKey: type.includes('→'),
				line: row + 1,
				name,
			})

			const instantType = isInstantType(type)

			if (instantType && !isInstantName(name)) {
				findings.push({
					line: row + 1,
					message: instantNameMessage(name),
					rule: 'TAB-5',
				})
			}
		}

		const model: OrderedModel = {
			fields,
			name: heading,
		}

		for (const finding of orderFindings(model)) {
			findings.push({
				line: finding.line,
				message: finding.message,
				rule: 'ENT-5',
			})
		}

		const blocks: JsonBlock[] = []
		let cursor = row

		for (; cursor < lines.length; cursor++) {
			const line = lines[cursor]

			const nextHeading = ANY_HEADING.test(line)

			if (nextHeading) {
				break
			}

			const nextTable = COLUMN_HEADER.test(line)

			if (nextTable) {
				break
			}

			const opensJson = /^```json\s*$/.test(line)

			if (opensJson) {
				const end = lines.findIndex((candidate, at) => {
					if (at <= cursor) {
						return false
					}

					return /^```\s*$/.test(candidate)
				})
				const stop = end === -1 ? lines.length : end

				blocks.push({
					body: lines.slice(cursor + 1, stop).join('\n'),
					line: cursor + 2,
				})
				cursor = stop
			}
		}

		const label = heading ? `\`${heading}\`` : 'this table'

		if (blocks.length === 0) {
			findings.push({
				line: headerLine,
				message: `${label} has no JSON example — the example row is how a reader sees the columns filled in, and it is compared against the table`,
				rule: 'MODEL',
			})
			index = cursor - 1
			continue
		}

		for (const block of blocks) {
			findings.push(...exampleFindings(block, fields, label))
		}

		index = cursor - 1
	}

	return findings
}

function exampleFindings(
	block: JsonBlock,
	fields: OrderedField[],
	label: string,
): MarkdownFinding[] {
	let parsed: unknown

	try {
		parsed = JSON.parse(block.body)
	} catch {
		return [
			{
				line: block.line,
				message: `the example under ${label} is not valid JSON — it cannot be compared against the table, and a reader copying it gets an error`,
				rule: 'MODEL',
			},
		]
	}

	const notOneRow: MarkdownFinding[] = [
		{
			line: block.line,
			message: `the example under ${label} is not one row — it is compared column by column against the table, so it is a single JSON object`,
			rule: 'MODEL',
		},
	]

	if (parsed === null || typeof parsed !== 'object') {
		return notOneRow
	}

	const isList = Array.isArray(parsed)

	if (isList) {
		return notOneRow
	}

	const keys = Object.keys(parsed)
	const columns = fields.map((field) => field.name)
	const lineOfKey = (key: string) => {
		const at = block.body
			.split('\n')
			.findIndex((line) => line.includes(`"${key}":`))

		return at === -1 ? block.line : block.line + at
	}
	const findings: MarkdownFinding[] = []

	for (const column of columns.filter((one) => !keys.includes(one))) {
		findings.push({
			line: block.line,
			message: `the example under ${label} has no \`${column}\` — the example row carries every column the table lists`,
			rule: 'MODEL',
		})
	}

	for (const key of keys.filter((one) => !columns.includes(one))) {
		findings.push({
			line: lineOfKey(key),
			message: `the example under ${label} carries \`${key}\`, which the table does not list — a field in the example is a column in the table`,
			rule: 'MODEL',
		})
	}

	if (findings.length > 0) {
		return findings
	}

	const at = keys.findIndex((key, index) => key !== columns[index])

	if (at !== -1) {
		findings.push({
			line: lineOfKey(keys[at]),
			message: `the example under ${label} lists \`${keys[at]}\` where the table lists \`${columns[at]}\` — the example row follows the table's order, so the two read against each other line by line`,
			rule: 'MODEL',
		})
	}

	return findings
}

/**
 * `ENT-5`, `SCH-8` — a row's fields are written in one order everywhere.
 *
 * The model table, the Drizzle table, the Zod schema and the entity describe
 * the same row four times. Written in the same order, they are read against
 * each other in one pass, top to bottom, and a column added in the wrong group
 * shows up before anyone compares files line by line. Written in four orders,
 * every review of one of them is a search through the others.
 */
export const modelFieldOrder: Check = {
	id: 'model-field-order',
	rules: [
		'ENT-5',
		'SCH-8',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const parsed: {
			file: string
			models: OrderedModel[]
			rule: string
		}[] = []
		/** Drizzle tables only: a Zod variable's name is not a table. */
		const tables = new Set<string>()

		for (const file of context.files) {
			const testOrDeclaration = /\.(?:test|spec|d)\.ts$/.test(file)

			if (testOrDeclaration) {
				continue
			}

			const isEntity = /\.entity\.ts$/.test(file)

			if (!isEntity) {
				const modelSource = isModelSource(file)

				if (!modelSource) {
					continue
				}
			}

			const source = await context.read(file)

			if (!isEntity) {
				const configSchema = isConfigSchema(file, source)

				if (configSchema) {
					continue
				}
			}

			const models = isEntity ? entityModels(source) : schemaModels(source)
			let drizzleTables = false

			if (!isEntity) {
				drizzleTables = declaresTables(source)
			}

			if (drizzleTables) {
				for (const model of models) {
					if (model.name) {
						tables.add(model.name)
					}
				}
			}

			const hasFields = models.some((model) => model.fields.length > 0)

			if (hasFields) {
				parsed.push({
					file,
					models,
					rule: isEntity ? 'ENT-5' : 'SCH-8',
				})
			}
		}

		const prefixes = domainPrefixes(context.files, blueprintOf(context).domains)
		const weakKeys = weakEntityKeys(
			(await entityTablesOf(context)).entities,
			prefixes,
		)

		for (const { file, models, rule } of parsed) {
			for (const model of models) {
				for (const finding of orderFindings(
					model,
					tables,
					prefixes,
					weakKeys,
				)) {
					violations.push({
						file,
						line: finding.line,
						message: finding.message,
						rule,
					})
				}
			}
		}

		return conclude(
			'model-field-order',
			violations,
			parsed.length,
			'model file(s)',
		)
	},
}
