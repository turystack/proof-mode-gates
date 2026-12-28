import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { scan } from '@/checks/source.js'

/**
 * A route contract's body or response field that the entity already has,
 * declared again with a schema of its own: `name: RequiredStringSchema(…)`
 * beside `organizationSchema`, whose `name` is the column. The contract
 * starts from the entity — `organizationSchema.pick({ name: true })`,
 * `organizationSchema.shape.name` — and `@turystack/fields` or bare zod only
 * write a field the entity lacks.
 *
 * Read per contract file: the columns are those of every entity schema of
 * the domains the file imports (`domains/<domain>/src/entities/**\/*.schema.ts`,
 * the keys of the `<entity>Schema` each file is named for). A field of a `z.object({…})` or
 * `.extend({…})` inside an exported `…Body`, `…Response` or `…Item` whose
 * name is such a column fails unless its value reads a schema imported from
 * that domain. Queries, path parameters and headers are the query grammar's
 * and the URL's, and are not read.
 */

const CONTRACT_FILE =
	/^apps\/api\/src\/controllers\/.+\.controller\.contract\.ts$/
const ENTITY_SCHEMA_FILE = /^domains\/([^/]+)\/src\/entities\/.+\.schema\.ts$/
const WIRE_NAME = /(?:Body|Response|Item)$/
const OBJECT_OPENER = /(?:\bz\s*\.object|\.extend)\(\s*\{/g
const EXPORTED = /export const (\w+)\s*=/g
const DECLARED = /^(?:export )?const (\w+)\s*(?::[^=]+)?=/gm
const IMPORT = /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'([^']+)'/g

type Field = {
	key: string
	start: number
	value: string
}

/** The top-level keys of the object literal whose `{` is at `open`. */
export function fieldsOf(code: string, open: number): Field[] {
	const fields: Field[] = []
	let depth = 0
	let entryStart = open + 1

	const flush = (end: number) => {
		const entry = code.slice(entryStart, end)
		const match = /^\s*([A-Za-z_$][\w$]*)\s*:/.exec(entry)

		if (match?.[1]) {
			fields.push({
				key: match[1],
				start: entryStart + (match.index ?? 0) + entry.indexOf(match[1]),
				value: entry.slice(match[0].length).trim(),
			})
		}
	}

	for (let at = open + 1; at < code.length; at += 1) {
		const character = code[at]

		if (character === '{' || character === '(' || character === '[') {
			depth += 1
		} else if (character === '}' || character === ')' || character === ']') {
			if (depth === 0) {
				flush(at)

				return fields
			}

			depth -= 1
		} else if (character === ',' && depth === 0) {
			flush(at)
			entryStart = at + 1
		}
	}

	return fields
}

function exportedNameAt(code: string, index: number): string | undefined {
	let name: string | undefined

	for (const match of code.matchAll(EXPORTED)) {
		if (match.index > index) {
			break
		}

		name = match[1]
	}

	return name
}

function identifiersOf(code: string): string[] {
	return code.match(/[A-Za-z_$][\w$]*/g) ?? []
}

/** `import { a, b as c } from '…'`: the local name, with the one it came from. */
function importedNames(clause: string): {
	local: string
	origin: string
}[] {
	return clause
		.split(',')
		.map((name) =>
			name
				.trim()
				.replace(/^type\s+/, '')
				.split(/\s+as\s+/),
		)
		.flatMap(([origin, local]) =>
			origin
				? [
						{
							local: (local ?? origin).trim(),
							origin: origin.trim(),
						},
					]
				: [],
		)
}

/** The module constants of a file, each with the code that initialises it. */
function constantsOf(code: string): Map<string, string> {
	const declared = [
		...code.matchAll(DECLARED),
	]

	return new Map(
		declared.map((match, position) => [
			match[1] ?? '',
			code.slice(match.index + match[0].length, declared[position + 1]?.index),
		]),
	)
}

/**
 * Every name of the file that is born from a domain: what it imports from one,
 * and the constants — here or in another module of the API — built from it.
 */
async function namesFromDomain(
	context: CheckContext,
	source: string,
	isDomain: (specifier: string) => boolean,
	visited: ReadonlySet<string> = new Set(),
): Promise<Set<string>> {
	const names = new Set<string>()

	for (const match of source.matchAll(IMPORT)) {
		const specifier = match[2] ?? ''
		const imported = importedNames(match[1] ?? '')

		if (isDomain(specifier)) {
			for (const { local } of imported) {
				names.add(local)
			}

			continue
		}

		const file = `apps/api/src/${specifier.slice(2).replace(/\.js$/, '')}.ts`
		const isModule =
			specifier.startsWith('@/') &&
			!visited.has(file) &&
			context.files.includes(file)

		if (!isModule) {
			continue
		}

		const born = await namesFromDomain(
			context,
			await context.read(file),
			isDomain,
			new Set([
				...visited,
				file,
			]),
		)

		for (const { local, origin } of imported) {
			if (born.has(origin)) {
				names.add(local)
			}
		}
	}

	const constants = constantsOf(scan(source).code)
	let grew = true

	while (grew) {
		grew = false

		for (const [name, value] of constants) {
			const born =
				!names.has(name) &&
				!/\bz\s*\.object\(/.test(value) &&
				identifiersOf(value).some((identifier) => names.has(identifier))

			if (born) {
				names.add(name)
				grew = true
			}
		}
	}

	return names
}

/**
 * The columns an object can be copying: those of the entities it names itself —
 * the base it extends, the fields it already takes from one. An object that
 * names none is held against every entity of the domains the file imports.
 */
function columnsAgainst(
	object: string,
	entities: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
	const named = [
		...entities.keys(),
	].filter((schema) => new RegExp(`\\b${schema}\\b`).test(object))
	const held =
		named.length > 0
			? named
			: [
					...entities.keys(),
				]

	return new Set(
		held.flatMap((schema) => [
			...(entities.get(schema) ?? []),
		]),
	)
}

export const contractEntityFields: Check = {
	id: 'contract-entity-fields',
	rules: [
		'CTL-L3',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const entitiesByDomain = new Map<string, Map<string, Set<string>>>()

		for (const file of context.files) {
			const domain = ENTITY_SCHEMA_FILE.exec(file)?.[1]

			if (!domain || file.endsWith('.test.ts')) {
				continue
			}

			const { code } = scan(await context.read(file))
			const entities =
				entitiesByDomain.get(domain) ?? new Map<string, Set<string>>()
			const entity = (file.split('/').at(-1) ?? '')
				.replace(/\.schema\.ts$/, '')
				.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
			const table = new RegExp(
				`export const ${entity}Schema\\s*=\\s*z\\s*\\.object\\(\\s*\\{`,
			).exec(code)

			if (table) {
				entities.set(
					`${entity}Schema`,
					new Set(
						fieldsOf(code, table.index + table[0].length - 1).map(
							({ key }) => key,
						),
					),
				)
			}

			entitiesByDomain.set(domain, entities)
		}

		const domainOf = (specifier: string) => {
			const local = specifier.startsWith('.') || specifier.startsWith('@/')

			return local ? undefined : specifier.split('/').at(-1)
		}
		const isDomain = (specifier: string) =>
			entitiesByDomain.has(domainOf(specifier) ?? '')

		const contracts = context.files.filter((file) => CONTRACT_FILE.test(file))

		for (const file of contracts) {
			const source = await context.read(file)
			const { code } = scan(source)
			const entities = new Map<string, Set<string>>()

			for (const match of source.matchAll(IMPORT)) {
				const domain = domainOf(match[2] ?? '') ?? ''

				for (const [schema, columns] of entitiesByDomain.get(domain) ?? []) {
					entities.set(schema, columns)
				}
			}

			if (entities.size === 0) {
				continue
			}

			const born = await namesFromDomain(context, source, isDomain)

			for (const opener of code.matchAll(OBJECT_OPENER)) {
				const exported = exportedNameAt(code, opener.index)

				if (!exported || !WIRE_NAME.test(exported)) {
					continue
				}

				const open = opener.index + opener[0].length - 1
				const fields = fieldsOf(code, open)
				const base = opener[0].startsWith('.extend')
					? code.slice(code.lastIndexOf('=', opener.index), opener.index)
					: ''
				const own = fields
					.filter(({ value }) => !value.includes('{'))
					.map(({ value }) => value)
				const columns = columnsAgainst(
					[
						base,
						...own,
					].join('\n'),
					entities,
				)

				for (const field of fields) {
					if (!columns.has(field.key)) {
						continue
					}

					const fromEntity = identifiersOf(field.value).some((identifier) =>
						born.has(identifier),
					)

					if (fromEntity) {
						continue
					}

					violations.push({
						file,
						line: lineOf(code, field.start),
						message: `\`${field.key}\` is a column of the domain's entity but is declared here with a schema of its own — start from the entity (\`<entity>Schema.pick({ ${field.key}: true })\` or \`<entity>Schema.shape.${field.key}\`); @turystack/fields or zod only write a field the entity lacks`,
						rule: 'CTL-L3',
					})
				}
			}
		}

		return conclude(
			'contract-entity-fields',
			violations,
			contracts.length,
			'route contract(s)',
		)
	},
}
