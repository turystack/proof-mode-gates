import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { isTestFile } from '@/checks/project-source.js'
import { i18nFieldsOf } from '@/checks/seed-data.js'
import { closeOf, objectEntries, scan } from '@/checks/source.js'

/**
 * Frontend `TXT-10` — what the API answers translated is shown as it came.
 *
 * A field stored as `i18nText` (a role's name, a policy's name, an event
 * kind's name) leaves the API already in the reader's locale. A UI catalogue
 * that words those same rows again (`iam.shippedRoles.owner.name`) is a
 * second copy of the database's content: it drifts from the seed, it is
 * translated twice, and the screen stops showing what the API answered.
 *
 * Read statically, so it only sees the rows a seed writes. In every
 * `domains/<domain>/src/support/<domain>.seed.data.ts`, an object literal
 * with an entry holding texts per locale (`name: { 'pt-br': …, en: … }`) is
 * a seeded row, with its texts and, when it has one, its `key` — read as
 * written or, for a named constant (`key: OWNER_ROLE_KEY`), from the
 * `export const` that declares it in that domain. Every row of one exported
 * list is one group. With a database schema in the project, only a field
 * the schema declares as `i18nText` counts.
 *
 * A UI catalogue — any `src/i18n/**` of an app or a package, and a test copy
 * of one (`support/test/messages.ts`) — fails when one of its objects words
 * **two or more** rows of the same group and at least one of those words
 * **is** a seeded text, in any locale. An entry words a row by its key
 * (`owner`, or `groupSession` for `group_session`) holding a text or an
 * object naming one of the row's fields, or by its text alone
 * (`flexible: 'Flexível'` for a policy with no key). One row alone is never a
 * finding, and neither is a map whose keys match but whose words are none of
 * the seed's (`persona: { owner: 'Sou dono', provider: 'Dou aula' }`): a
 * closed enum or copy that shares a word with a key. A code catalogue the
 * API does not translate (permissions read from the constants) has no seeded
 * group to match.
 */

const SEED_DATA =
	/^(?:.*\/)?domains\/([^/]+)\/src\/support\/[^/]+\.seed\.data\.ts$/

const DATABASE_SCHEMA = /(?:^|\/)packages\/[^/]+\/src\/[^/]*\.schema\.ts$/

const UI_CATALOGUE =
	/^(?:.*\/)?(?:apps|packages)\/[^/]+\/src\/(?:i18n\/.+|support\/test\/messages)\.tsx?$/

const EXPORTED_LIST =
	/(?:^|\n)[ \t]*export\s+const\s+([A-Za-z_$][\w$]*)\b[^=]*=\s*/g

const EXPORTED_STRING =
	/(?:^|\n)[ \t]*export\s+const\s+([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=\s*(['"])([^'"\n]+)\2/g

const LOCALE_KEY = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/

const KEY_LITERAL = /^\s*(['"])([^'"\n]+)\1\s*$/

const KEY_IDENTIFIER = /^\s*([A-Z][A-Z0-9_]*)\s*$/

const PLAIN_TEXT = /^\s*(['"`])((?:(?!\1)[^\\\n]|\\.)*)\1\s*,?\s*$/

export type SeededRow = {
	/** `<seed data file>#<exported list>` — the rows a catalogue would mirror together. */
	group: string
	/** The row's `key`; `undefined` for a row with none (a policy). */
	key?: string
	/** The fields the row carries texts per locale for. */
	fields: string[]
	/** Every text of those fields, in every locale, as written. */
	texts: string[]
}

/** The object literals inside `[open, close)` of the code, by their `{`. */
function objectsWithin(code: string, open: number, close: number): number[] {
	const found: number[] = []

	for (let at = open; at < close; at += 1) {
		if (code[at] === '{') {
			found.push(at)
		}
	}

	return found
}

/** Where the value at `[start, end)` starts. */
function valueStart(code: string, start: number, end: number): number {
	return code.slice(start, end).search(/\S/) + start
}

/** The text of a plain string or template literal (no `${…}`), else `undefined`. */
function plainTextOf(written: string): string | undefined {
	const match = PLAIN_TEXT.exec(written)
	const interpolated = match?.[1] === '`' && (match[2] ?? '').includes('${')

	return match && !interpolated ? match[2] : undefined
}

/** A text as compared: trimmed and in lower case. */
function comparable(text: string): string {
	return text.trim().toLowerCase()
}

/** `groupSession` → `group_session`; a snake key is left as it is. */
function snakeOf(key: string): string {
	return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
}

/** The texts of an object of two or more locale keys, or `undefined` when it is not one. */
function textsPerLocale(
	source: string,
	code: string,
	start: number,
	end: number,
): string[] | undefined {
	const open = valueStart(code, start, end)

	if (code[open] !== '{') {
		return undefined
	}

	const entries = objectEntries(source, code, open)
	const perLocale =
		entries.length >= 2 &&
		entries.every(
			(entry) => entry.key !== undefined && LOCALE_KEY.test(entry.key),
		)

	if (!perLocale) {
		return undefined
	}

	return entries.flatMap((entry) => {
		const text = plainTextOf(source.slice(entry.value[0], entry.value[1]))

		return text === undefined
			? []
			: [
					text,
				]
	})
}

/**
 * The rows a seed data file writes, each with its key (when it has one), its
 * translated fields and their texts. `constants` resolves a key written as a
 * named constant.
 */
export function seededRowsOf(
	file: string,
	source: string,
	constants: ReadonlyMap<string, string>,
	i18nFields?: ReadonlySet<string>,
): SeededRow[] {
	const { code } = scan(source)
	const rows: SeededRow[] = []

	for (const match of code.matchAll(EXPORTED_LIST)) {
		const name = match[1] ?? ''
		const open = (match.index ?? 0) + match[0].length

		if (code[open] !== '[' && code[open] !== '{') {
			continue
		}

		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		for (const object of objectsWithin(code, open, close)) {
			const entries = objectEntries(source, code, object)
			const keyEntry = entries.find((entry) => entry.key === 'key')
			const written =
				keyEntry === undefined
					? ''
					: source.slice(keyEntry.value[0], keyEntry.value[1])
			const literal = KEY_LITERAL.exec(written)?.[2]
			const named = KEY_IDENTIFIER.exec(written)?.[1]
			const key =
				literal ?? (named === undefined ? undefined : constants.get(named))
			const fields: string[] = []
			const texts: string[] = []

			for (const entry of entries) {
				const field = entry.key
				const counts =
					field !== undefined &&
					field !== 'key' &&
					(i18nFields === undefined || i18nFields.has(field))
				const perLocale = counts
					? textsPerLocale(source, code, entry.value[0], entry.value[1])
					: undefined

				if (field !== undefined && perLocale !== undefined) {
					fields.push(field)
					texts.push(...perLocale)
				}
			}

			const unresolved = keyEntry !== undefined && key === undefined

			if (fields.length > 0 && !unresolved) {
				rows.push({
					fields,
					group: `${file}#${name}`,
					...(key !== undefined && {
						key,
					}),
					texts,
				})
			}
		}
	}

	return rows
}

export type MirroredGroup = {
	at: number
	group: string
	/** The rows worded, by key, else by their first text. */
	keys: string[]
}

type Group = {
	byKey: Map<string, SeededRow>
	byText: Map<string, SeededRow>
	fields: Set<string>
}

function groupsOf(rows: readonly SeededRow[]): Map<string, Group> {
	const groups = new Map<string, Group>()

	for (const row of rows) {
		const group = groups.get(row.group) ?? {
			byKey: new Map(),
			byText: new Map(),
			fields: new Set(),
		}

		if (row.key !== undefined) {
			group.byKey.set(row.key, row)
		}

		for (const text of row.texts) {
			group.byText.set(comparable(text), row)
		}

		for (const field of row.fields) {
			group.fields.add(field)
		}

		groups.set(row.group, group)
	}

	return groups
}

function labelOf(row: SeededRow): string {
	return row.key ?? row.texts[0] ?? '?'
}

/**
 * The objects of a UI catalogue that word two or more rows of one seeded
 * group, at least one of them in a seeded text.
 */
export function mirroredGroupsOf(
	source: string,
	rows: readonly SeededRow[],
): MirroredGroup[] {
	const { code } = scan(source)
	const groups = groupsOf(rows)
	const found: MirroredGroup[] = []

	for (const object of objectsWithin(code, 0, code.length)) {
		const entries = objectEntries(source, code, object)

		for (const [name, group] of groups) {
			const worded = new Set<SeededRow>()
			let seededText = false

			for (const entry of entries) {
				const open = valueStart(code, entry.value[0], entry.value[1])
				const isObject = code[open] === '{'
				const inner = isObject ? objectEntries(source, code, open) : []
				const own = isObject
					? undefined
					: plainTextOf(source.slice(entry.value[0], entry.value[1]))
				const texts = isObject
					? inner.flatMap((field) => {
							const named =
								field.key !== undefined && group.fields.has(field.key)
							const text = named
								? plainTextOf(source.slice(field.value[0], field.value[1]))
								: undefined

							return text === undefined
								? []
								: [
										text,
									]
						})
					: own === undefined
						? []
						: [
								own,
							]
				const byKey =
					entry.key === undefined
						? undefined
						: (group.byKey.get(entry.key) ??
							group.byKey.get(snakeOf(entry.key)))
				const carriesText =
					own !== undefined ||
					inner.some(
						(field) =>
							field.key !== undefined &&
							(byKey?.fields ?? []).includes(field.key),
					)

				if (byKey && carriesText) {
					worded.add(byKey)
				}

				for (const text of texts) {
					const row = group.byText.get(comparable(text))

					if (row) {
						worded.add(row)
						seededText = true
					}
				}
			}

			if (worded.size >= 2 && seededText) {
				found.push({
					at: object,
					group: name,
					keys: [
						...worded,
					]
						.map(labelOf)
						.sort(),
				})
			}
		}
	}

	return found
}

/** `NAME → 'value'` of every exported string constant in the files given. */
async function stringConstantsOf(
	files: readonly string[],
	context: CheckContext,
): Promise<Map<string, string>> {
	const constants = new Map<string, string>()

	for (const file of files) {
		const source = await context.read(file)
		const { code } = scan(source)

		for (const match of source.matchAll(EXPORTED_STRING)) {
			const at = (match.index ?? 0) + match[0].indexOf('export')
			// A declaration inside a comment is blanked out of the code.
			const isCode = code.slice(at, at + 6) === 'export'

			if (isCode) {
				constants.set(match[1] ?? '', match[3] ?? '')
			}
		}
	}

	return constants
}

export const uiContentMirror: Check = {
	id: 'ui-content-mirror',
	rules: [
		'TXT-10',
	],
	async run(context: CheckContext) {
		const schemas = context.files.filter((file) => DATABASE_SCHEMA.test(file))
		const i18nFields = new Set<string>()

		for (const file of schemas) {
			for (const fields of i18nFieldsOf(await context.read(file)).values()) {
				for (const field of fields) {
					i18nFields.add(field)
				}
			}
		}

		const rows: SeededRow[] = []
		const seedFiles = context.files.filter(
			(file) => SEED_DATA.test(file) && !isTestFile(file),
		)

		for (const file of seedFiles) {
			const domain = SEED_DATA.exec(file)?.[1] ?? ''
			const domainFiles = context.files.filter(
				(candidate) =>
					candidate.includes(`domains/${domain}/src/`) &&
					/\.ts$/.test(candidate) &&
					!isTestFile(candidate),
			)
			const constants = await stringConstantsOf(domainFiles, context)

			rows.push(
				...seededRowsOf(
					file,
					await context.read(file),
					constants,
					schemas.length > 0 ? i18nFields : undefined,
				),
			)
		}

		const catalogues = context.files.filter((file) => UI_CATALOGUE.test(file))
		const violations: Violation[] = []

		for (const file of catalogues) {
			const source = await context.read(file)

			for (const mirrored of mirroredGroupsOf(source, rows)) {
				const [seedFile, list] = mirrored.group.split('#')

				violations.push({
					file,
					line: lineOf(source, mirrored.at),
					message: `words the rows ${mirrored.keys.map((key) => `\`${key}\``).join(', ')} of \`${list}\` (${seedFile}) — their translated fields come from the API already in the reader's locale (i18nText): show the field the API answered (\`role.name\`, \`role.description\`) as it came and drop these entries; a closed enum's label stays here, a database row's words never`,
					rule: 'TXT-10',
				})
			}
		}

		return conclude(
			'ui-content-mirror',
			violations,
			rows.length === 0 ? 0 : catalogues.length,
			'UI catalogue file(s)',
			rows.length === 0 ? ' — no seeded row with translated fields' : '',
		)
	},
}
