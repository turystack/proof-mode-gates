import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'

/**
 * `TBL-12` — a paged table sorts from its header, on the server, by exactly
 * the allow-list its contract declares (owner, roadmap 33 item 46).
 *
 * Read on both sides of the wire:
 * - a feature component that renders react-ui's `<Table` with `pagination`
 *   (a server list) hands it `sort` and `onSortChange`;
 * - each `sorter: true` column's `key` is a field the list's shape sorts by —
 *   the shape is the `*ListQuery` the component hands `tableSortOf(...)`,
 *   declared in a `*.query.ts` of the same app;
 * - that shape sorts by the same fields as the contract's list, found by the
 *   `operationId` the component reads (`listRolesQueryOptions`,
 *   `useListUsers`) under the app's audience in the API's route contracts;
 * - and every `kind: 'list'` route whose contract takes a query declares
 *   `sort: SortSchema(` in it: a list nobody can order is a list the table
 *   cannot offer to order.
 *
 * Which columns deserve a sort is a review item; the gate holds that what the
 * header offers is what the API accepts, and that the order is the server's.
 */

const FEATURE_SOURCE = /(?:^|\/)(apps\/[^/]+)\/src\/features\/.+\.tsx$/
const QUERY_MODULE = /(?:^|\/)apps\/[^/]+\/src\/features\/.+\.query\.ts$/
const CONTRACT =
	/(?:^|\/)apps\/api\/src\/controllers\/([a-z-]+)\/.+\.controller\.contract\.ts$/
const TABLE = /<Table\b/
const PAGINATION = /\bpagination=\{/
const SORT_PROP = /\bsort=\{/
const SORT_CHANGE = /\bonSortChange=\{/
const SORTER = /\bsorter:\s*true\b/g
const COLUMN_KEY = /\bkey:\s*'([^']+)'/g
const TABLE_SORT = /\btableSortOf\(\s*([A-Za-z_$][\w$]*)/
const READ = /\b(?:use([A-Z]\w*)\b|([a-z]\w*)QueryOptions\b)/g

/** Comments carry words, not code. */
function code(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
		.replace(
			/(^|[^:])\/\/[^\n]*/g,
			(match, lead: string) => lead + ' '.repeat(match.length - lead.length),
		)
}

/** The fields of the first `SortSchema([...])` after `from`, or undefined. */
function sortFieldsAt(source: string, from: number): string[] | undefined {
	const schema = source.indexOf('SortSchema(', from)

	if (schema === -1) {
		return undefined
	}

	const open = source.indexOf('[', schema)
	const close = source.indexOf(']', open)

	if (open === -1 || close === -1) {
		return undefined
	}

	return [
		...source.slice(open, close).matchAll(/'([^']+)'/g),
	].map((match) => match[1] as string)
}

/** The text of the object literal opened at `open` (a `{`), braces balanced. */
function objectAt(source: string, open: number): string {
	let depth = 0

	for (let at = open; at < source.length; at += 1) {
		const character = source[at]

		if (character === '{') {
			depth += 1
		} else if (character === '}') {
			depth -= 1

			if (depth === 0) {
				return source.slice(open, at + 1)
			}
		}
	}

	return source.slice(open)
}

/** `export const <name> = {` or `= QuerySchema({`: the declaration's body. */
function declaration(source: string, name: string): string | undefined {
	const start = new RegExp(
		`\\b(?:export\\s+)?const\\s+${name}\\s*(?::[^=]+)?=\\s*(?:QuerySchema\\()?\\{`,
	).exec(source)

	if (!start) {
		return undefined
	}

	return objectAt(source, start.index + start[0].length - 1)
}

const SHAPE_DEPTH = 4

/**
 * The sort fields of what `name` is, read through the file that declares it: a
 * shape chosen by a function (`eventListQueryOf(situation)`) or built by one
 * (`shapeOf('asc')`) orders by the same fields either way.
 */
function shapeFieldsOf(
	source: string,
	name: string,
	depth = 0,
): string[] | undefined {
	const start = new RegExp(
		`\\b(?:function\\s+${name}\\s*\\([^)]*\\)[^{]*|const\\s+${name}\\s*(?::[^=]+)?=\\s*)`,
	).exec(source)

	if (!start || depth > SHAPE_DEPTH) {
		return undefined
	}

	const from = start.index + start[0].length
	const text =
		source[from] === '{'
			? objectAt(source, from)
			: source.slice(from, source.indexOf('\n', from))
	const written = sortFieldsAt(text, 0)

	if (written) {
		return written
	}

	for (const [, inner] of text.matchAll(/(?<![\w$.'])([A-Za-z_$][\w$]*)/g)) {
		const fields =
			inner === name
				? undefined
				: shapeFieldsOf(source, inner as string, depth + 1)

		if (fields) {
			return fields
		}
	}

	return undefined
}

function lowerFirst(text: string): string {
	return text.charAt(0).toLowerCase() + text.slice(1)
}

type ContractList = {
	fields: string[] | undefined
	file: string
}

/** Every list route of each audience's contracts, by operationId, with its query's sort fields. */
async function contractLists(
	context: CheckContext,
	violations: Violation[],
): Promise<{
	byAudience: Map<string, Map<string, ContractList>>
	inspected: number
}> {
	const byAudience = new Map<string, Map<string, ContractList>>()
	let inspected = 0

	for (const file of context.files) {
		const match = CONTRACT.exec(file)

		if (!match) {
			continue
		}

		const audience = match[1] as string
		const source = code(await context.read(file))
		const lists = byAudience.get(audience) ?? new Map<string, ContractList>()

		for (const route of source.matchAll(/\bdefineRoute\(\s*\{/g)) {
			const body = objectAt(source, route.index + route[0].length - 1)
			const operation = /\boperationId:\s*'([^']+)'/.exec(body)?.[1]
			const query = /\bquery:\s*([A-Za-z_$][\w$]*)/.exec(body)?.[1]

			if (!operation || !query) {
				continue
			}

			const declared = declaration(source, query)
			const fields = declared ? sortFieldsAt(declared, 0) : undefined
			const listed = /\bkind:\s*'list'/.test(body)

			if (listed) {
				inspected += 1

				if (declared && !/\bsort:\s*SortSchema\(/.test(declared)) {
					violations.push({
						file,
						line: lineOf(source, route.index),
						message: `the list route ${operation} declares no sort: SortSchema([...]) in ${query} — every list says which fields it orders by`,
						rule: 'TBL-12',
					})
				}
			}

			lists.set(operation, {
				fields,
				file,
			})
		}

		byAudience.set(audience, lists)
	}

	return {
		byAudience,
		inspected,
	}
}

export const tableSort: Check = {
	id: 'table-sort',
	rules: [
		'TBL-12',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const contracts = await contractLists(context, violations)
		const shapes = new Map<string, Map<string, string[] | undefined>>()
		let inspected = contracts.inspected

		for (const file of context.files) {
			if (!QUERY_MODULE.test(file)) {
				continue
			}

			const app = /apps\/[^/]+/.exec(file)?.[0] ?? ''
			const source = code(await context.read(file))
			const named = shapes.get(app) ?? new Map<string, string[] | undefined>()

			for (const shape of source.matchAll(
				/\bexport\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g,
			)) {
				const body = objectAt(source, shape.index + shape[0].length - 1)

				named.set(shape[1] as string, sortFieldsAt(body, 0))
			}

			for (const [, chosen] of source.matchAll(
				/\bexport\s+function\s+([A-Za-z_$][\w$]*QueryOf)\s*\(/g,
			)) {
				named.set(chosen as string, shapeFieldsOf(source, chosen as string))
			}

			shapes.set(app, named)
		}

		for (const file of context.files) {
			const feature = FEATURE_SOURCE.exec(file)

			if (!feature || /\.test\.tsx$/.test(file)) {
				continue
			}

			const source = code(await context.read(file))
			const table = TABLE.exec(source)

			if (!table || !PAGINATION.test(source)) {
				continue
			}

			inspected += 1

			const line = lineOf(source, table.index)

			if (!SORT_PROP.test(source) || !SORT_CHANGE.test(source)) {
				violations.push({
					file,
					line,
					message:
						'renders a paged Table without sort and onSortChange — the header orders the list on the server (tableSortOf of web-ui)',
					rule: 'TBL-12',
				})
			}

			const app = feature[1] as string
			const handed = TABLE_SORT.exec(source)?.[1]
			const chosen = handed
				? new RegExp(
						`\\bconst\\s+${handed}\\s*=\\s*([A-Za-z_$][\\w$]*QueryOf)\\(`,
					).exec(source)?.[1]
				: undefined
			const shapeName = chosen ?? handed
			const shapeFields = shapeName
				? shapes.get(app)?.get(shapeName)
				: undefined
			const keys = new Set<string>()

			for (const sorter of source.matchAll(SORTER)) {
				const before = source.slice(0, sorter.index)
				const key = [
					...before.matchAll(COLUMN_KEY),
				].at(-1)?.[1]

				if (key) {
					keys.add(key)
				}

				if (key && shapeFields && !shapeFields.includes(key)) {
					violations.push({
						file,
						line: lineOf(source, sorter.index),
						message: `the column '${key}' sorts, but ${shapeName} sorts by ${shapeFields.join(', ')} — a header offers only what the API orders by`,
						rule: 'TBL-12',
					})
				}
			}

			if (keys.size > 0 && !shapeFields) {
				violations.push({
					file,
					line,
					message:
						'sorts columns with no list shape to check them against — hand the table tableSortOf(<list>ListQuery, …)',
					rule: 'TBL-12',
				})
			}

			const audience = /apps\/([^/]+)/.exec(app)?.[1] ?? ''
			const lists = contracts.byAudience.get(audience)
			const operations = new Set(
				[
					...source.matchAll(READ),
				].map((match) =>
					match[1] ? lowerFirst(match[1]) : (match[2] as string),
				),
			)

			for (const operation of operations) {
				const list = lists?.get(operation)

				if (!list?.fields || !shapeFields) {
					continue
				}

				const same =
					list.fields.length === shapeFields.length &&
					list.fields.every((field) => shapeFields.includes(field))

				if (!same) {
					violations.push({
						file,
						line,
						message: `${shapeName} sorts by ${shapeFields.join(', ')} but the contract's ${operation} by ${list.fields.join(', ')} — the table's sortable columns are the contract's allow-list`,
						rule: 'TBL-12',
					})
				}
			}
		}

		return conclude(
			'table-sort',
			violations,
			inspected,
			'paged table or list route(s)',
		)
	},
}
