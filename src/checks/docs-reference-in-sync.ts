import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'
import { blueprintOf } from '@/checks/project-root.js'

const ID = 'docs-reference-in-sync'
const RULE = 'DOC-9'

/** What the API writes: `apps/<api>/openapi/<audience>.json`. */
const API_SPEC = /^apps\/([^/]+)\/openapi\/([a-z][a-z0-9-]*)\.json$/
/** The package whose `document` script writes the AsyncAPI document. */
const EVENTS_PACKAGE = 'packages/events/package.json'
const OPERATION_ATTRIBUTE = /<ApiReference\s+operation="([^"]+)"/g
const CHANNEL_ATTRIBUTE = /<ApiReference\s+channel="([^"]+)"/g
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
const REGENERATE = 'run `pnpm api:generate`, which rewrites it from the code'

type Json = Record<string, unknown>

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

/** Every `operationId` of an OpenAPI document, as written in it. */
function operationIdsOf(document: Json): string[] {
	const paths = isObject(document.paths) ? document.paths : {}

	return Object.values(paths).flatMap((item) => {
		const itemIsObject = isObject(item)

		if (!itemIsObject) {
			return []
		}

		return METHODS.flatMap((method) => {
			const operation = item[method]
			const operationIsObject = isObject(operation)

			if (!operationIsObject || typeof operation.operationId !== 'string') {
				return []
			}

			return [
				operation.operationId,
			]
		})
	})
}

/** The name an event goes by: the channel's title, its address, or its key. */
function eventName(key: string, channel: unknown): string {
	const channelIsObject = isObject(channel)

	if (!channelIsObject) {
		return key
	}

	if (typeof channel.title === 'string' && channel.title) {
		return channel.title
	}

	if (typeof channel.address === 'string' && channel.address) {
		return channel.address
	}

	return key
}

function normalized(source: string): string {
	return source.replaceAll('\r\n', '\n')
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * `DOC-9` — what the code generates is never written by hand, and never left
 * behind.
 *
 * The blueprint shows the API and the events as the code generates them:
 * `pnpm api:generate` copies each `apps/<api>/openapi/<audience>.json` into
 * `<blueprint>/public/openapi/`, `packages/events` writes
 * `public/asyncapi/events.json`, and `docs:sync` rewrites the API Reference,
 * one page per event and the Events Overview's table from them. A copy edited
 * by hand, an example spec nobody replaced or a sync nobody ran shows routes
 * and events the product does not have, and the docs stops being the source of
 * truth exactly where it claims to be generated.
 *
 * An audience declared ahead of its routes publishes a document with no
 * operation, and the sync skips it: there is no API of it to show yet.
 *
 * Read against the files, not by running the sync: a spec that differs from
 * the API's, an audience the API does not write, an operation or an event with
 * no page, a page whose operation or event is gone, a merged reference missing
 * an operation, and an Overview table missing an event. Whether the AsyncAPI
 * document itself matches the catalogue in `packages/events` is the document
 * script's to say; this check reads what it wrote.
 */
export const docsReferenceInSync: Check = {
	id: 'docs-reference-in-sync',
	rules: [
		'DOC-9',
	],
	async run(context: CheckContext) {
		const blueprint = blueprintOf(context)
		/** The blueprint's copy, which `docs:sync --from` writes. */
		const blueprintSpec = new RegExp(
			`^${escapeRegExp(blueprint.public)}/openapi/([^/]+)\\.json$`,
		)
		const referenceFile = `${blueprint.public}/api-reference.json`
		const asyncApiFile = `${blueprint.public}/asyncapi/events.json`
		const apiReferencePages = `${blueprint.content}/api-reference/`
		const eventsPages = `${blueprint.content}/events/`
		const eventsOverview = `${eventsPages}index.mdx`
		const hasBlueprint = context.files.some((file) =>
			file.startsWith(`${blueprint.root}/`),
		)

		if (!hasBlueprint) {
			return conclude(ID, [], 0, 'generated reference(s)')
		}

		const violations: Violation[] = []
		const flag = (file: string, message: string) =>
			violations.push({
				file,
				message,
				rule: RULE,
			})
		const apiSpecs = new Map<string, string>()
		const blueprintSpecs = new Map<string, string>()

		for (const file of context.files) {
			const api = API_SPEC.exec(file)

			if (api && api[1] !== 'blueprint' && !apiSpecs.has(api[2] ?? '')) {
				apiSpecs.set(api[2] ?? '', file)
			}

			const copy = blueprintSpec.exec(file)

			if (copy) {
				blueprintSpecs.set(copy[1] ?? '', file)
			}
		}

		let inspected = 0

		for (const [audience, source] of [
			...apiSpecs,
		].sort()) {
			inspected += 1

			const copy = blueprintSpecs.get(audience)
			const document = parse(await context.read(source))
			const declaredAhead =
				document !== undefined &&
				isObject(document.paths) &&
				Object.keys(document.paths).length === 0

			if (!copy && declaredAhead) {
				continue
			}

			if (!copy) {
				flag(
					`${blueprint.root}/public/openapi/${audience}.json`,
					`is missing — ${source} has the ${audience} audience and the blueprint shows no API for it; ${REGENERATE}`,
				)
				continue
			}

			const same =
				normalized(await context.read(copy)) ===
				normalized(await context.read(source))

			if (!same) {
				flag(
					copy,
					`differs from ${source} — the blueprint shows a contract the API does not publish; ${REGENERATE}`,
				)
			}
		}

		const expected = new Map<string, string>()

		for (const [audience, copy] of [
			...blueprintSpecs,
		].sort()) {
			inspected += 1

			const written = apiSpecs.has(audience)

			if (!written) {
				flag(
					copy,
					`is an audience no app writes (no apps/<api>/openapi/${audience}.json) — an example or a leftover; ${REGENERATE}`,
				)
			}

			const document = parse(await context.read(copy))

			if (!document) {
				flag(copy, 'is not a JSON object — docs:sync cannot read it')
				continue
			}

			for (const operationId of operationIdsOf(document)) {
				expected.set(`${audience}.${operationId}`, copy)
			}
		}

		const pages = context.files
			.filter(
				(file) => file.startsWith(apiReferencePages) && file.endsWith('.mdx'),
			)
			.sort()
		const paged = new Set<string>()

		for (const page of pages) {
			const source = await context.read(page)

			for (const match of source.matchAll(OPERATION_ATTRIBUTE)) {
				const operation = match[1] ?? ''

				paged.add(operation)

				const known = expected.has(operation)

				if (!known) {
					flag(
						page,
						`shows operation ${JSON.stringify(operation)}, which no spec in ${blueprint.root}/public/openapi has — a page of an example or of a route that is gone; ${REGENERATE}`,
					)
				}
			}
		}

		for (const [operation, copy] of expected) {
			const hasPage = paged.has(operation)

			if (!hasPage) {
				flag(
					`${apiReferencePages}${operation.slice(0, operation.indexOf('.'))}/`,
					`operation ${JSON.stringify(operation)} of ${copy} has no page in the API Reference; ${REGENERATE}`,
				)
			}
		}

		if (expected.size > 0) {
			const hasReference = context.files.includes(referenceFile)
			const reference = hasReference
				? parse(await context.read(referenceFile))
				: undefined
			const merged = new Set(reference ? operationIdsOf(reference) : [])

			for (const operation of expected.keys()) {
				const isMerged = merged.has(operation)

				if (!isMerged) {
					flag(
						referenceFile,
						`lacks operation ${JSON.stringify(operation)} — the operation pages render from this file; ${REGENERATE}`,
					)
				}
			}
		}

		const hasAsyncApi = context.files.includes(asyncApiFile)
		const channels = new Map<string, string>()

		if (hasAsyncApi) {
			inspected += 1

			const document = parse(await context.read(asyncApiFile))

			if (!document) {
				flag(asyncApiFile, 'is not a JSON object — docs:sync cannot read it')
			}

			const declared = isObject(document?.channels) ? document.channels : {}

			for (const [key, channel] of Object.entries(declared)) {
				channels.set(key, eventName(key, channel))
			}
		} else if (context.files.includes(EVENTS_PACKAGE)) {
			inspected += 1
			flag(
				asyncApiFile,
				`is missing — ${EVENTS_PACKAGE} declares the project's events and the Events tab shows none; ${REGENERATE}`,
			)
		}

		const eventPages = context.files
			.filter(
				(file) =>
					file.startsWith(eventsPages) &&
					file.endsWith('.mdx') &&
					file !== eventsOverview,
			)
			.sort()
		const eventsPaged = new Set<string>()

		for (const page of eventPages) {
			const source = await context.read(page)

			for (const match of source.matchAll(CHANNEL_ATTRIBUTE)) {
				const channel = match[1] ?? ''

				eventsPaged.add(channel)

				const known = channels.has(channel)

				if (!known) {
					flag(
						page,
						`shows event channel ${JSON.stringify(channel)}, which ${asyncApiFile} does not declare — a page of an example or of an event that is gone; ${REGENERATE}`,
					)
				}
			}
		}

		const hasOverview = context.files.includes(eventsOverview)
		const overview = hasOverview ? await context.read(eventsOverview) : ''

		for (const [key, name] of channels) {
			const hasPage = eventsPaged.has(key)

			if (!hasPage) {
				flag(
					eventsPages,
					`event ${JSON.stringify(name)} has no page in the Events tab; ${REGENERATE}`,
				)
			}

			const listed = overview.includes(`[\`${name}\`](`)

			if (!listed) {
				flag(
					eventsOverview,
					`does not list event ${JSON.stringify(name)} in its Eventos table — docs:sync writes one row per event between its markers; ${REGENERATE}`,
				)
			}
		}

		return conclude(ID, violations, inspected, 'generated reference(s)')
	},
}
