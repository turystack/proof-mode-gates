import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { isDatabaseSchema } from '@/checks/database-files.js'
import { operationKind } from '@/checks/operation-files.js'
import { isProjectSource, upperFirst } from '@/checks/project-source.js'
import {
	closeOf,
	objectEntries,
	scan,
	skipSpace,
	splitTopLevel,
} from '@/checks/source.js'

const SCHEMA_TABLE = /(?:^|\n)[ \t]+(\w+)\s*:\s*schema\s*\.\s*table\s*\(/g
const SCHEMA_KEY = /\b(\w+)\s*:\s*schema\s*\.\s*id\s*\(/
const INJECTED_REPOSITORY =
	/@InjectRepository\(\s*(['"])(\w+)\1\s*,?\s*\)\s*(?:(?:private|protected|public|readonly)\s+)*([A-Za-z_$][\w$]*)/g
const REPOSITORY_FIND =
	/\bthis\s*\.\s*(\w+)\s*\.\s*(findById|findFirstOrThrow|findFirst)\s*(?:<[^()]*>)?\s*\(/g
const USE_CASE_FIND = /\bthis\s*\.\s*(find\w+)UseCase\s*\.\s*execute\s*\(/g
const REPOSITORY_CALL = /\bthis\s*\.\s*\w*[rR]epository\s*\.\s*\w+/g
const BINDING =
	/(?:\b(?:const|let|var)\s+|[;{}\n]\s*)([\w$]+)\s*(?::[^=;{}\n]*)?=\s*await\s+$/

/** The keys of `findFirst` and `findFirstOrThrow` that `findByIdOrThrow` takes too, and the order one row does not have. */
const EXPRESSIBLE = new Set([
	'columns',
	'extras',
	'lock',
	'orderBy',
	'reader',
	'unscoped',
	'where',
	'with',
	'withDeleted',
])

/** `table → its key column`; undefined for a table whose key is not a `schema.id`. */
type TableKeys = Map<string, string | undefined>

async function tableKeys(context: CheckContext): Promise<TableKeys> {
	const keys: TableKeys = new Map()
	const files = context.files.filter(
		(file) =>
			(isDatabaseSchema(file) ||
				/(?:^|\/)database\/(?:.*\/)?[\w-]+\.schema\.ts$/.test(file)) &&
			isProjectSource(context, file),
	)

	for (const file of files) {
		const { code } = scan(await context.read(file))
		const tables = [
			...code.matchAll(SCHEMA_TABLE),
		]

		tables.forEach((table, index) => {
			const body = code.slice(table.index, tables[index + 1]?.index)

			keys.set(table[1] ?? '', SCHEMA_KEY.exec(body)?.[1])
		})
	}

	return keys
}

/** Whether a column is the table's key; by its name when the schema was not read. */
function isKey(keys: TableKeys, table: string, column: string): boolean {
	return keys.has(table)
		? keys.get(table) === column
		: column.endsWith('_id') && `_${table}_id`.endsWith(`_${column}`)
}

/**
 * The one column a `where` compares, when that is all it does:
 * `(fields, { eq }) => eq(fields.order_id, id)` or `{ order_id: id }`.
 */
function onlyColumnOf(
	source: string,
	code: string,
	[from, to]: [
		number,
		number,
	],
): string | undefined {
	const start = skipSpace(code, from)

	if (code[start] === '{') {
		const entries = objectEntries(source, code, start)
		const [entry] = entries
		const isValue =
			entry?.key !== undefined &&
			!/^\s*[{[]/.test(code.slice(entry.value[0], entry.value[1]))

		return entries.length === 1 && isValue ? entry?.key : undefined
	}

	const comparison = /^(?:\([^()]*\)\s*=>\s*(?:\{\s*return\s+)?)?eq\s*\(/.exec(
		code.slice(start, to),
	)
	const open = start + (comparison?.[0].length ?? 0) - 1
	const close = comparison ? closeOf(code, open) : -1
	const isWhole = close !== -1 && /^[\s;},]*$/.test(code.slice(close + 1, to))

	if (!isWhole) {
		return undefined
	}

	const [column] = splitTopLevel(code, open + 1, close)

	return column
		? /(?:^|\.)\s*(\w+)\s*$/.exec(code.slice(column[0], column[1]).trim())?.[1]
		: undefined
}

type Find = {
	/** Offset of the call's `(`. */
	open: number
	index: number
	method: string
	repository: string
}

/** The reads of the file that ask for one row by its id and by nothing else. */
function findsById(source: string, code: string, keys: TableKeys): Find[] {
	const tables = new Map(
		[
			...source.matchAll(INJECTED_REPOSITORY),
		].map((match) => [
			match[3] ?? '',
			match[2] ?? '',
		]),
	)

	return [
		...code.matchAll(REPOSITORY_FIND),
	].flatMap((match) => {
		const [whole, repository = '', method = ''] = match
		const table = tables.get(repository)
		const find = {
			index: match.index,
			method,
			open: match.index + whole.length - 1,
			repository,
		}

		if (table === undefined) {
			return []
		}

		if (method === 'findById') {
			return [
				find,
			]
		}

		const argument = skipSpace(code, find.open + 1)
		const entries =
			code[argument] === '{' ? objectEntries(source, code, argument) : []
		const isExpressible = entries.every(
			({ key }) => key !== undefined && EXPRESSIBLE.has(key),
		)
		const where = entries.find(({ key }) => key === 'where')
		const column =
			where && isExpressible
				? onlyColumnOf(source, code, where.value)
				: undefined

		return column !== undefined && isKey(keys, table, column)
			? [
					find,
				]
			: []
	})
}

/** `findFirstOrThrow` already throws: by the id alone, it is `findByIdOrThrow` written longer. */
const throwsItself = ({ method }: Find) => method === 'findFirstOrThrow'

/** Whether a condition asks only if the name is absent: `!order`, `order === undefined`. */
function asksAbsence(condition: string, name: string): boolean {
	const absent = new RegExp(
		`^(?:!\\s*${name}|${name}\\s*===?\\s*(?:undefined|null)|(?:undefined|null)\\s*===?\\s*${name})$`,
	)

	return condition.split('||').every((part) => absent.test(part.trim()))
}

/**
 * The name a call's result goes to, when the same block throws on its absence
 * before anything else is made of that absence.
 */
function thrownWhenAbsent(
	code: string,
	index: number,
	open: number,
): string | undefined {
	const close = closeOf(code, open)
	const from = Math.max(0, index - 400)
	const bound = BINDING.exec(code.slice(from, index))?.[1]
	const isWhole = /^\s*(?:;|\n|$)/.test(code.slice(close + 1))
	const isContinued = /^\s*(?:[.?&|=<>[]|as\b)/.test(code.slice(close + 1))

	if (close === -1 || !bound || !isWhole || isContinued) {
		return undefined
	}

	const name = bound.replaceAll('$', '\\$')
	const treated = new RegExp(
		`!\\s*${name}\\b(?!\\s*[.(])|(?<![.\\w$])${name}\\s*(?:=(?![=>])|[=!]==?\\s*(?:undefined|null)\\b|\\?\\?|\\|\\||&&|\\?(?![.?]))`,
	)
	const named = [
		...code
			.slice(close + 1)
			.matchAll(/\bconst\s+([\w$]+)\s*=\s*([^;\n]+?)\s*(?=;|\n)/g),
	].find(([, , value = '']) => asksAbsence(value, name))
	let depth = 0

	for (let at = close + 1; at < code.length && depth >= 0; at += 1) {
		const character = code[at] ?? ''

		if ('({['.includes(character)) {
			depth += 1
		} else if (')}]'.includes(character)) {
			depth -= 1
		}

		const guard =
			depth === 0 && /[\s;}]/.test(code[at - 1] ?? '')
				? /^if\s*\(/.exec(code.slice(at, at + 40))
				: null

		if (!guard) {
			continue
		}

		const asked = at + guard[0].length - 1
		const answered = closeOf(code, asked)
		const condition = code.slice(asked + 1, answered)
		const isNamed =
			named !== undefined &&
			close + 1 + named.index < at &&
			condition.trim() === named[1]
		const isGuard = isNamed || asksAbsence(condition, name)

		if (!isGuard) {
			continue
		}

		const isThrown = /^\s*(?:\{\s*)?throw\b(?!\s+await\b)/.test(
			code.slice(answered + 1),
		)
		const between = code.slice(close + 1, at)
		const isTreated = treated.test(
			isNamed ? between.replace(named[0], '') : between,
		)

		return isThrown && !isTreated ? bound : undefined
	}

	return undefined
}

/** The only key of the call's first argument: `execute({ spot_id }, options)`. */
function onlyInputOf(
	source: string,
	code: string,
	open: number,
): string | undefined {
	const argument = skipSpace(code, open + 1)
	const entries =
		code[argument] === '{' ? objectEntries(source, code, argument) : []

	return entries.length === 1 ? entries[0]?.key : undefined
}

/**
 * Backend `UC-18` — a record that must exist is read by its id with
 * `findByIdOrThrow`, never with a find followed by `if (!record) throw` nor
 * with a `findFirstOrThrow` that asks nothing but the id.
 *
 * It reads the use-cases, orchestrators, flows and steps of `domains/`. A
 * finding is a `findById`, or a `findFirst` whose `where` is only the table's
 * key, kept in a variable the same block then throws on when absent; or a
 * `findFirstOrThrow` whose `where` is only that key, wherever it is. The key
 * comes from the project's database schema (`schema.id`), or from the table's
 * name when the schema does not declare it. In what composes use-cases, the
 * same holds of `find<Entity>UseCase.execute({ <entity>_id })` when that
 * use-case only reads by the id: the caller wants the `get<Entity>UseCase`.
 *
 * A `where` with another condition is not a finding, nor a guard that asks
 * something else too (`!order || order.isClosed()`), nor an absence the code
 * treats before it throws.
 *
 * Limits: a find inside a `Promise.all`, a ternary, or a private method that
 * returns it is not followed to its throw, and the key of a table keyed by
 * another record's id (`schema.idRef(…).primaryKey()`) is not taken as one.
 */
export const findByIdOrThrow: Check = {
	id: 'find-by-id-or-throw',
	rules: [
		'UC-18',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const keys = await tableKeys(context)
		const files = context.files.filter(
			(file) =>
				file.startsWith('domains/') &&
				operationKind(file) !== undefined &&
				isProjectSource(context, file),
		)

		const useCaseFiles = (operation: string) =>
			files.filter(
				(file) =>
					operationKind(file) === 'use-case' &&
					file.split('/').at(-2)?.replaceAll('-', '') ===
						operation.toLowerCase(),
			)

		const readsOnlyById = async (operation: string) => {
			const sources = await Promise.all(
				useCaseFiles(operation).map((file) => context.read(file)),
			)

			return (
				sources.length > 0 &&
				sources.every((source) => {
					const { code } = scan(source)
					const calls = [
						...code.matchAll(REPOSITORY_CALL),
					]

					const [find] = findsById(source, code, keys)

					return calls.length === 1 && find !== undefined && !throwsItself(find)
				})
			)
		}

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)

			for (const find of findsById(source, code, keys)) {
				if (throwsItself(find)) {
					violations.push({
						file,
						line: lineOf(source, find.index),
						message: `\`${find.repository}.findFirstOrThrow\` filters by the id alone — \`${find.repository}.findByIdOrThrow(id, notFound, options)\` is that read; \`findFirstOrThrow\` is for an id plus another condition`,
						rule: 'UC-18',
					})
					continue
				}

				const name = thrownWhenAbsent(code, find.index, find.open)

				if (name !== undefined) {
					violations.push({
						file,
						line: lineOf(source, find.index),
						message: `\`${name}\` is read with \`${find.repository}.${find.method}\` and thrown by hand when absent — \`${find.repository}.findByIdOrThrow(id, () => new <the same error>)\` does both`,
						rule: 'UC-18',
					})
				}
			}

			for (const match of code.matchAll(USE_CASE_FIND)) {
				const [whole, operation = ''] = match
				const open = match.index + whole.length - 1
				const name = thrownWhenAbsent(code, match.index, open)
				const input = onlyInputOf(source, code, open)
				const isById =
					name !== undefined &&
					input?.endsWith('_id') === true &&
					(await readsOnlyById(operation))

				if (isById) {
					const getter = `get${upperFirst(operation.slice('find'.length))}`

					violations.push({
						file,
						line: lineOf(source, match.index),
						message: `\`${name}\` comes from \`${operation}UseCase\` and is thrown by hand when absent — call \`${getter}UseCase\`, which reads with \`findByIdOrThrow\``,
						rule: 'UC-18',
					})
				}
			}
		}

		return conclude(
			'find-by-id-or-throw',
			violations,
			files.length,
			'operation(s)',
		)
	},
}
