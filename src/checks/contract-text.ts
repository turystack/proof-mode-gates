import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'

const ID = 'contract-text'

/** What the API writes: `apps/<api>/openapi/<audience>.json`. */
const API_SPEC = /^apps\/([^/]+)\/openapi\/([a-z][a-z0-9-]*)\.json$/

/** Where the text of a route or a field is written by hand. */
const TEXT_SOURCE =
	/^(?:apps\/[^/]+\/src\/controllers\/.+\.controller\.contract\.ts|domains\/[^/]+\/src\/.+\.schema\.ts)$/

const METHODS = [
	'delete',
	'get',
	'head',
	'options',
	'patch',
	'post',
	'put',
	'trace',
]

/** The longest a summary reads: verb + entity, a qualifier at most. */
export const SUMMARY_MAX_WORDS = 6

/** The longest a route's description reads: one short sentence. */
export const ROUTE_DESCRIPTION_MAX = 100

/** The longest a field's description reads: what it is, in a few words. */
export const FIELD_DESCRIPTION_MAX = 60

/** A word of a summary in Title Case: a capital or a digit first. */
const TITLE_WORD = /^[A-Z0-9][A-Za-z0-9-]*$/

/**
 * A scope said in words: who reads, whose it is, where it lives. The route's
 * audience and the session's tenant already say it.
 */
const SCOPE_QUALIFIER =
	/\b(?:of|for|in|to) the (?:organi[sz]ation|partner|platform|session|operators?|workspace|team|person|(?:global )?catalogue|catalog)\b|\bfor operators\b/i

/** A catalogue code (`billing.plan_feature_missing`): it belongs to the response of its status. */
const ERROR_CODE = /\b[a-z][a-z0-9]*\.[a-z][a-z0-9]*_[a-z0-9_]+\b/

type Json = Record<string, unknown>

type Finding = {
	message: string
	rule: 'CTL-6' | 'SCH-4'
	text: string
}

function isObject(value: unknown): value is Json {
	if (typeof value !== 'object' || value === null) {
		return false
	}

	const isArray = Array.isArray(value)

	return !isArray
}

function parse(source: string): Json | undefined {
	try {
		const parsed: unknown = JSON.parse(source)
		const parsedIsObject = isObject(parsed)

		return parsedIsObject ? parsed : undefined
	} catch {
		return undefined
	}
}

/** How many sentences a text has: a stop followed by a space and more text. */
function sentencesOf(text: string): number {
	const stops = text.trim().match(/[.;!?](?=\s+\S)/g) ?? []

	return stops.length + 1
}

/** What a text says it should not: a scope in words or an error code. */
function wordingOf(text: string): string | undefined {
	const scope = SCOPE_QUALIFIER.exec(text)?.[0]

	if (scope) {
		return `says the scope in words ('${scope}'): the audience and the session already say it`
	}

	const code = ERROR_CODE.exec(text)?.[0]

	if (code) {
		return `names the error code '${code}': it belongs to the response of its status`
	}

	return undefined
}

function summaryFindings(summary: unknown, where: string): Finding[] {
	if (typeof summary !== 'string' || summary.trim() === '') {
		return [
			{
				message: `${where}: no summary — verb + entity in Title Case ('List Invoices', 'Pay Invoice')`,
				rule: 'CTL-6',
				text: '',
			},
		]
	}

	const findings: Finding[] = []
	const words = summary.trim().split(/\s+/)
	const isTitle = words.every((word) => TITLE_WORD.test(word))

	if (!isTitle || words.length > SUMMARY_MAX_WORDS) {
		findings.push({
			message: `${where}: summary '${summary}' — verb + entity in Title Case, at most ${SUMMARY_MAX_WORDS} words ('List Invoices', 'Get Invoice Impact')`,
			rule: 'CTL-6',
			text: summary,
		})
	}

	const wording = wordingOf(summary)

	if (wording) {
		findings.push({
			message: `${where}: summary ${wording}`,
			rule: 'CTL-6',
			text: summary,
		})
	}

	return findings
}

function routeDescriptionFindings(
	description: unknown,
	where: string,
): Finding[] {
	if (typeof description !== 'string' || description.trim() === '') {
		return [
			{
				message: `${where}: no description — one short sentence of what it does ('Pays an open invoice.')`,
				rule: 'CTL-6',
				text: '',
			},
		]
	}

	const findings: Finding[] = []
	const sentences = sentencesOf(description)
	const isLong = description.length > ROUTE_DESCRIPTION_MAX

	if (sentences > 1 || isLong) {
		findings.push({
			message: `${where}: description of ${description.length} characters and ${sentences} sentence(s) — one sentence of at most ${ROUTE_DESCRIPTION_MAX} characters; rules, refusals and effects belong to the docs`,
			rule: 'CTL-6',
			text: description,
		})
	}

	const wording = wordingOf(description)

	if (wording) {
		findings.push({
			message: `${where}: description ${wording}`,
			rule: 'CTL-6',
			text: description,
		})
	}

	return findings
}

function fieldFindings(description: string, where: string): Finding[] {
	const findings: Finding[] = []

	if (description.length > FIELD_DESCRIPTION_MAX) {
		findings.push({
			message: `${where}: description of ${description.length} characters — what it is in at most ${FIELD_DESCRIPTION_MAX} ('Due date', 'Units available'); rules belong to the docs`,
			rule: 'SCH-4',
			text: description,
		})
	}

	const wording = wordingOf(description)

	if (wording) {
		findings.push({
			message: `${where}: description ${wording}`,
			rule: 'SCH-4',
			text: description,
		})
	}

	return findings
}

/**
 * Every description of a schema and of what it nests — properties, items,
 * variants — each with where it sits. A `$ref` is not followed: the schema it
 * names is judged once, among the components.
 */
function schemaDescriptions(
	schema: unknown,
	where: string,
	into: Array<{
		description: string
		where: string
	}>,
): void {
	if (!isObject(schema)) {
		return
	}

	if (typeof schema.description === 'string') {
		into.push({
			description: schema.description,
			where,
		})
	}

	if (isObject(schema.properties)) {
		for (const [name, property] of Object.entries(schema.properties)) {
			schemaDescriptions(property, `${where}.${name}`, into)
		}
	}

	if (isObject(schema.items)) {
		schemaDescriptions(schema.items, `${where}[]`, into)
	}

	if (isObject(schema.additionalProperties)) {
		schemaDescriptions(schema.additionalProperties, `${where}{}`, into)
	}

	for (const key of [
		'allOf',
		'anyOf',
		'oneOf',
	]) {
		const variants = schema[key]

		if (!Array.isArray(variants)) {
			continue
		}

		for (const variant of variants) {
			schemaDescriptions(variant, where, into)
		}
	}
}

/** The schemas a body carries, request and responses, by media type. */
function bodySchemas(operation: Json): unknown[] {
	const bodies: unknown[] = []
	const request = isObject(operation.requestBody)
		? operation.requestBody
		: undefined
	const responses = isObject(operation.responses)
		? Object.values(operation.responses)
		: []

	for (const body of [
		request,
		...responses,
	]) {
		if (!isObject(body) || !isObject(body.content)) {
			continue
		}

		for (const media of Object.values(body.content)) {
			if (isObject(media)) {
				bodies.push(media.schema)
			}
		}
	}

	return bodies
}

/** Every finding of one document, each with where it sits in it. */
function documentFindings(document: Json): Array<
	Finding & {
		where: string
	}
> {
	const found: Array<
		Finding & {
			where: string
		}
	> = []
	const paths = isObject(document.paths) ? document.paths : {}

	for (const [path, item] of Object.entries(paths)) {
		if (!isObject(item)) {
			continue
		}

		for (const method of METHODS) {
			const operation = item[method]

			if (!isObject(operation)) {
				continue
			}

			const where = `${method.toUpperCase()} ${path}`

			for (const finding of [
				...summaryFindings(operation.summary, where),
				...routeDescriptionFindings(operation.description, where),
			]) {
				found.push({
					...finding,
					where,
				})
			}

			const fields: Array<{
				description: string
				where: string
			}> = []

			for (const schema of bodySchemas(operation)) {
				schemaDescriptions(schema, `${where} body`, fields)
			}

			for (const field of fields) {
				for (const finding of fieldFindings(field.description, field.where)) {
					found.push({
						...finding,
						where: field.where,
					})
				}
			}
		}
	}

	const components = isObject(document.components) ? document.components : {}
	const schemas = isObject(components.schemas) ? components.schemas : {}
	const fields: Array<{
		description: string
		where: string
	}> = []

	for (const [name, schema] of Object.entries(schemas)) {
		schemaDescriptions(schema, name, fields)
	}

	for (const field of fields) {
		for (const finding of fieldFindings(field.description, field.where)) {
			found.push({
				...finding,
				where: field.where,
			})
		}
	}

	return found
}

/** A text as a string literal holds it, so it can be found in the source. */
function literalOf(text: string): string {
	return JSON.stringify(text).slice(1, -1).replaceAll("'", "\\'")
}

/**
 * Where a text is written by hand: the first route contract or entity schema
 * holding its opening words, with the line. A text the libraries write is in
 * none of them and stays on the document.
 */
function sourceOf(
	text: string,
	sources: ReadonlyArray<{
		file: string
		source: string
	}>,
):
	| {
			file: string
			line: number
	  }
	| undefined {
	const opening = text.slice(0, 40)

	if (opening.length < 8) {
		return undefined
	}

	const needles = [
		opening,
		literalOf(opening),
	]

	for (const { file, source } of sources) {
		for (const needle of needles) {
			const at = source.indexOf(needle)

			if (at !== -1) {
				return {
					file,
					line: source.slice(0, at).split('\n').length,
				}
			}
		}
	}

	return undefined
}

/**
 * Backend `CTL-6` and `SCH-4` — the contract's text is terse.
 *
 * A route's `summary` is verb + entity in Title Case (`List Invoices`, `Get
 * Invoice Impact`, at most six words) and its `description` one sentence of
 * what it does (`Pays an open invoice.`, at most 100 characters). A field's
 * description says what the field is (`Due date`, at most 60 characters).
 * None of them says the scope in words (`of the organization`, `for
 * operators`) nor names an error code: the audience and the session already
 * say the first, and the response of its status lists the second. A rule, a
 * refusal or an effect written there is the docs' — the blueprint's rules and
 * acceptance criteria — and a long text in the reference hides the shape a
 * reader came for.
 *
 * What is read is the OpenAPI document the API writes per audience
 * (`apps/<api>/openapi/<audience>.json`, the blueprint's copy aside): every
 * operation's summary and description, and every description of a schema the
 * bodies carry or the components hold, properties, items and variants
 * included. A parameter is not judged: its text is the filter's grammar the
 * query DSL writes (operators, allowed values). Each finding points to the
 * route contract or entity schema that holds the text, when one does, and is
 * reported once however many audiences publish it.
 */
export const contractText: Check = {
	id: 'contract-text',
	rules: [
		'CTL-6',
		'SCH-4',
	],
	async run(context: CheckContext) {
		const documents = context.files.filter((file) => {
			const api = API_SPEC.exec(file)

			return api !== null && api[1] !== 'blueprint'
		})

		if (documents.length === 0) {
			return conclude(ID, [], 0, 'OpenAPI document(s)')
		}

		const sources = await Promise.all(
			context.files
				.filter(
					(file) =>
						TEXT_SOURCE.test(file) && !/\.(?:test|spec|d)\.ts$/.test(file),
				)
				.map(async (file) => ({
					file,
					source: await context.read(file),
				})),
		)
		const violations: Violation[] = []
		const reported = new Set<string>()

		for (const file of documents) {
			const document = parse(await context.read(file))

			if (!document) {
				violations.push({
					file,
					message: 'is not an OpenAPI document — run `pnpm api:generate`',
					rule: 'CTL-6',
				})
				continue
			}

			for (const finding of documentFindings(document)) {
				const source = finding.text
					? sourceOf(finding.text, sources)
					: undefined
				const key = source
					? `${source.file}:${source.line}:${finding.message.replace(/^[^:]*: /, '')}`
					: `${file}:${finding.message}`

				if (reported.has(key)) {
					continue
				}

				reported.add(key)
				violations.push({
					file: source?.file ?? file,
					line: source?.line,
					message: source
						? `${finding.message} (published in ${file})`
						: finding.message,
					rule: finding.rule,
				})
			}
		}

		return conclude(ID, violations, documents.length, 'OpenAPI document(s)')
	},
}
