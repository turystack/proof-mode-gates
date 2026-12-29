import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { isDatabaseSchema } from '@/checks/database-files.js'
import { isProjectSource, isTestFile } from '@/checks/project-source.js'
import { closeOf, scan } from '@/checks/source.js'

/**
 * Where a product's bootstrap data lives, and in how many languages it is
 * written (backend `PRJ-18`).
 *
 * An entity's `*.constants.ts` holds the invariants of the domain — a limit,
 * a reserved key, a closed set — the values its rules read at run time. The
 * rows a seed writes (the platform's policies, the shipped roles, the default
 * terms) are not invariants: they are content, read once by the seed, and
 * they live in the domain's `support/<domain>.seed.data.ts`, typed in
 * `support/<domain>.seed.types.ts`. And every i18n field a seed writes carries
 * its curated texts in every content locale, written with
 * `I18nService.writeCuratedTexts` — never left to the machine translator.
 */

const ENTITY_CONSTANTS =
	/^(?:.*\/)?domains\/[^/]+\/src\/entities\/(?:[^/]+\/)*[^/]+\.constants\.ts$/

const ENTITY_TYPES =
	/^(?:.*\/)?domains\/[^/]+\/src\/entities\/(?:[^/]+\/)*[^/]+\.types\.ts$/

/** A seed and its own files: `support/<domain>.seed.ts`, `.seed.data.ts`, `.seed.types.ts`. */
const SEED_FILE =
	/^(?:.*\/)?domains\/[^/]+\/src\/support\/[^/]+\.seed(?:\.[a-z]+)?\.ts$/

const SEED_WRITER = /^(?:.*\/)?domains\/[^/]+\/src\/support\/[^/]+\.seed\.ts$/

/** A barrel only re-exports: a name it lists is not a use of it. */
const BARREL = /(?:^|\/)index\.tsx?$/

const EXPORTED_CONSTANT =
	/(?:^|\n)[ \t]*export\s+const\s+([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)\b/g

const SEED_NAME = /_SEEDS?$/

const SEED_TYPE = /\b([A-Z][A-Za-z0-9]*Seed)\b/g

const EXPORTED_SEED_TYPE =
	/(?:^|\n)[ \t]*export\s+(?:type|interface)\s+([A-Z][A-Za-z0-9]*Seed)\b/g

/**
 * A key of written content — what a person reads, not a rule: a text or a
 * text per locale (`name: 'Flexível'`, `` body: `…` ``, `name: { en: … }`).
 * `name: true` in a relation spec is not one.
 */
const CONTENT_KEY =
	/(?:^|[\s{,])(?:name|description|title|body|label|text)\s*:\s*['"`{]/

type Finding = {
	at: number
	message: string
}

/** The initializer of `export const NAME …= <value>`, from the `=`, or `undefined`. */
function initializerOf(
	code: string,
	from: number,
):
	| {
			open: number
			close: number
	  }
	| undefined {
	const equals = code.indexOf('=', from)
	const statementEnd = code.indexOf('\nexport ', from)

	if (equals === -1 || (statementEnd !== -1 && equals > statementEnd)) {
		return undefined
	}

	const open = code.slice(equals + 1).search(/\S/) + equals + 1
	const opener = code[open]

	if (opener !== '[' && opener !== '{') {
		return undefined
	}

	const close = closeOf(code, open)

	return close === -1
		? undefined
		: {
				close,
				open,
			}
}

/** Seed data inside one entity constants file, by name, by type and by shape. */
function constantsFindings(
	source: string,
	seedOnly: (name: string) => boolean,
): Finding[] {
	const { code } = scan(source)
	const findings: Finding[] = []

	for (const match of code.matchAll(EXPORTED_CONSTANT)) {
		const name = match[1]
		const at = match.index + match[0].indexOf('export')
		const seedNamed = SEED_NAME.test(name)

		if (seedNamed) {
			findings.push({
				at,
				message: `\`${name}\` is seed data in an entity's constants — the rows a seed writes live in the domain's \`support/<domain>.seed.data.ts\`, read by the seed and its tests; the constants keep the invariants the rules read`,
			})
			continue
		}

		const initializer = initializerOf(code, at)
		const content =
			initializer !== undefined &&
			CONTENT_KEY.test(code.slice(initializer.open, initializer.close))

		if (content && seedOnly(name)) {
			findings.push({
				at,
				message: `\`${name}\` holds written content (a name, a description, a body) that only a seed reads — it is bootstrap data, not an invariant: move it to the domain's \`support/<domain>.seed.data.ts\`; a value a rule reads at run time (a key, a fixed id) stays here`,
			})
		}
	}

	for (const match of code.matchAll(SEED_TYPE)) {
		findings.push({
			at: match.index,
			message: `\`${match[1]}\` types seed data inside an entity's constants — the seed's rows and their type live in \`support/<domain>.seed.data.ts\` and \`support/<domain>.seed.types.ts\``,
		})
	}

	return findings
}

/** A `*Seed` type declared in an entity's types file. */
function typesFindings(source: string): Finding[] {
	const { code } = scan(source)

	return [
		...code.matchAll(EXPORTED_SEED_TYPE),
	].map((match) => ({
		at: match.index + match[0].indexOf('export'),
		message: `\`${match[1]}\` is the type of a seed's rows — it lives in the domain's \`support/<domain>.seed.types.ts\`, beside the data it types, not among the entity's types`,
	}))
}

/** Every file that names `name` as a word, outside barrels and the file that declares it. */
function usersOf(
	name: string,
	declaredIn: string,
	sources: Map<string, string>,
): string[] {
	const word = new RegExp(`\\b${name}\\b`)

	return [
		...sources,
	]
		.filter(
			([file, code]) =>
				file !== declaredIn && !BARREL.test(file) && word.test(code),
		)
		.map(([file]) => file)
}

/**
 * Backend `PRJ-18` — seed data lives in the domain's `support/`, not in an
 * entity's constants.
 *
 * Read in every `domains/<domain>/src/entities/**`: in a `*.constants.ts`, an
 * exported constant named `*_SEED`/`*_SEEDS`, any `*Seed` type it names, and
 * an exported list or object holding written content (`name:`,
 * `description:`, `title:`, `body:`, `label:`, `text:`) that no code outside
 * the seed and the tests reads; in a `*.types.ts`, an exported `*Seed` type.
 * A catalogue the rules read at run time (a permission catalogue a use-case
 * lists, a role key a guard compares) is an invariant and is not a finding.
 */
export const seedDataPlacement: Check = {
	id: 'seed-data-placement',
	rules: [
		'PRJ-18',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const constantsFiles = context.files.filter((file) =>
			ENTITY_CONSTANTS.test(file),
		)
		const typesFiles = context.files.filter((file) => ENTITY_TYPES.test(file))
		let users: Map<string, string> | undefined

		const readers = async (): Promise<Map<string, string>> => {
			if (users) {
				return users
			}

			const found = new Map<string, string>()

			for (const file of context.files) {
				const source = isProjectSource(context, file) && !isTestFile(file)

				if (source) {
					found.set(file, scan(await context.read(file)).code)
				}
			}

			users = found

			return found
		}

		for (const file of constantsFiles) {
			const source = await context.read(file)
			const known = await readers()
			const seedOnly = (name: string) => {
				const using = usersOf(name, file, known)

				return using.length > 0 && using.every((user) => SEED_FILE.test(user))
			}

			for (const finding of constantsFindings(source, seedOnly)) {
				violations.push({
					file,
					line: lineOf(source, finding.at),
					message: finding.message,
					rule: 'PRJ-18',
				})
			}
		}

		for (const file of typesFiles) {
			const source = await context.read(file)

			for (const finding of typesFindings(source)) {
				violations.push({
					file,
					line: lineOf(source, finding.at),
					message: finding.message,
					rule: 'PRJ-18',
				})
			}
		}

		return conclude(
			'seed-data-placement',
			violations,
			constantsFiles.length + typesFiles.length,
			'entity constants and types file(s)',
		)
	},
}

const TABLE_OPEN =
	/(?:^|\n)[ \t]+([a-z][a-z0-9_]*)\s*:\s*schema\s*\.\s*table\s*\(/g

const I18N_FIELD = /\b([a-z][a-z0-9_]*)\s*:\s*schema\s*\.\s*i18nText\s*\(/g

/** `table → its i18n fields`, read from the project's database schema. */
export function i18nFieldsOf(source: string): Map<string, string[]> {
	const { code } = scan(source)
	const tables = [
		...code.matchAll(TABLE_OPEN),
	]
	const fields = new Map<string, string[]>()

	tables.forEach((table, index) => {
		const start = table.index
		const end = tables[index + 1]?.index ?? code.length
		const names = [
			...code.slice(start, end).matchAll(I18N_FIELD),
		].map((field) => field[1])

		if (names.length > 0) {
			fields.set(table[1], names)
		}
	})

	return fields
}

const INJECTED_REPOSITORY =
	/@InjectRepository\(\s*(['"])([a-z][a-z0-9_]*)\1\s*\)\s*(?:(?:private|protected|public|readonly)\s+)*([A-Za-z_$][\w$]*)/g

const REPOSITORY_WRITE =
	/\bthis\s*\.\s*([A-Za-z_$][\w$]*)\s*\.\s*(insert|insertMany|update|updateById|updateMany|upsert|upsertMany)\s*\(/g

const CURATED_WRITE = /\bwriteCuratedTexts\s*\(\s*(['"])([a-z][a-z0-9_]*)\1/g

export type UncuratedWrite = {
	at: number
	field: string
	table: string
}

/**
 * The i18n fields a seed writes through a repository without giving them
 * their curated texts: each `insert`/`update…`/`upsert…` naming an i18n field
 * of its table, when no `writeCuratedTexts('<table>', …)` in the same file
 * names that field.
 */
export function uncuratedWrites(
	source: string,
	i18nFields: Map<string, string[]>,
): UncuratedWrite[] {
	const { code } = scan(source)
	const repositories = new Map<string, string>()

	for (const match of source.matchAll(INJECTED_REPOSITORY)) {
		repositories.set(match[3], match[2])
	}

	const curated = new Map<string, Set<string>>()

	for (const match of source.matchAll(CURATED_WRITE)) {
		const table = match[2]
		const open = match.index + match[0].indexOf('(')
		const close = closeOf(code, open)
		const call = code.slice(open, close === -1 ? code.length : close)
		const named = curated.get(table) ?? new Set<string>()

		for (const field of i18nFields.get(table) ?? []) {
			const keyed = new RegExp(`(?:^|[\\s{,])${field}\\s*:`).test(call)

			if (keyed) {
				named.add(field)
			}
		}

		curated.set(table, named)
	}

	const found: UncuratedWrite[] = []

	for (const match of code.matchAll(REPOSITORY_WRITE)) {
		const table = repositories.get(match[1])
		const fields = table === undefined ? undefined : i18nFields.get(table)

		if (table === undefined || fields === undefined) {
			continue
		}

		const open = match.index + match[0].length - 1
		const close = closeOf(code, open)
		const call = code.slice(open, close === -1 ? code.length : close)

		for (const field of fields) {
			const written = new RegExp(`(?:^|[\\s{,])${field}\\s*[:,}\\n]`).test(call)
			const given = curated.get(table)?.has(field) ?? false

			if (written && !given) {
				found.push({
					at: match.index,
					field,
					table,
				})
			}
		}
	}

	return found
}

/**
 * Backend `PRJ-18` — every i18n field a seed writes carries its curated texts
 * in every content locale.
 *
 * The table → i18n field map is read from the project's database schema
 * (`packages/<name>/src/*.schema.ts` or `packages/<name>/src/schema/`, every
 * `schema.i18nText(` of a `schema.table(`); a seed that writes tables in a
 * project where none is found is a finding. In each `domains/<domain>/src/support/<domain>.seed.ts`,
 * a repository write (`insert`, `insertMany`, `update…`, `upsert…`) whose
 * argument names an i18n field of its table is a finding unless a
 * `writeCuratedTexts('<table>', …, { <field>: … })` in the same seed names
 * that field: the platform's own content is written in every locale, typed
 * so that a missing one is a compile error, and never waits on the machine
 * translator.
 *
 * Read by name, per file: a write whose row is built in a variable
 * (`insert(row)`) is not seen, and one `writeCuratedTexts` naming the field
 * covers every write of it in that seed — review owns the rest.
 */
export const seedI18nCurated: Check = {
	id: 'seed-i18n-curated',
	rules: [
		'PRJ-18',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const schemas = context.files.filter(isDatabaseSchema)
		const i18nFields = new Map<string, string[]>()
		let tables = 0

		for (const file of schemas) {
			const source = await context.read(file)

			tables += [
				...scan(source).code.matchAll(TABLE_OPEN),
			].length

			for (const [table, fields] of i18nFieldsOf(source)) {
				i18nFields.set(table, fields)
			}
		}

		const seeds = context.files.filter(
			(file) => SEED_WRITER.test(file) && !isTestFile(file),
		)

		for (const file of seeds) {
			const source = await context.read(file)

			// With no table read, no field is known to be translated: silence here
			// would be a gate that lost its target, not a seed that is right.
			if (tables === 0 && source.search(INJECTED_REPOSITORY) !== -1) {
				violations.push({
					file,
					message:
						'the seed writes tables, and no `schema.table(…)` was found in packages/<name>/src/*.schema.ts or packages/<name>/src/schema/ — which of its fields are translated cannot be read',
					rule: 'PRJ-18',
				})
			}

			for (const write of uncuratedWrites(source, i18nFields)) {
				violations.push({
					file,
					line: lineOf(source, write.at),
					message: `the seed writes \`${write.table}.${write.field}\`, an i18n field, and never gives it its curated texts — the platform's content goes in every content locale with \`I18nService.writeCuratedTexts('${write.table}', id, { ${write.field}: { sourceLocale, texts } })\`, texts typed over the content locales, never left to the machine translator`,
					rule: 'PRJ-18',
				})
			}
		}

		return conclude(
			'seed-i18n-curated',
			violations,
			i18nFields.size === 0 ? 0 : seeds.length,
			'seed file(s)',
			i18nFields.size === 0 ? ' — no i18n field in the database schema' : '',
		)
	},
}

export const SEED_DATA_CHECKS: Check[] = [
	seedDataPlacement,
	seedI18nCurated,
]
