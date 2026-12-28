import type { Check, CheckContext, Violation } from '@/types.js'

import { contractCalls } from '@/checks/action-decisions.js'
import { conclude } from '@/checks/conclude.js'
import { isProjectSource } from '@/checks/project-source.js'

/**
 * `REP-L1` — every collection a route answers is a page.
 *
 * A route that answers a collection answers `{ data, meta }`, `meta` being a
 * page meta of `@turystack/query-dsl`: the `PaginationMeta` union of
 * `PaginatedResponseSchema` (`mode` in each variant), or the fixed-mode meta of
 * `PagePaginatedResponseSchema` (`limit`, `page`, `total_items`) or of
 * `CursorPaginatedResponseSchema` (`limit`, `has_more`). A bare array, or a `data`
 * array with no such `meta` beside it, is a list that grows without bound and
 * a consumer that cannot ask for the next page. A small join of ONE item —
 * `invoice.lines`, `product.photos` — is part of that item and stays
 * embedded: only the top of the body is judged.
 *
 * What is read is the OpenAPI document the API writes per audience
 * (`apps/<api>/openapi/<audience>.json`), `$ref`s resolved: it is the shape
 * the wire carries after every `.extend`, `.pick` and factory of the contract
 * ran, which a static reading of the TypeScript could only approximate. Every
 * operation, any method, every `2xx` response, every media type: a schema
 * that is an array at the top, or an object whose `data` is an array and
 * whose `meta` is absent or not a pagination meta, is a finding. A union at
 * the top is judged variant by variant, and so is a `data` whose non-null
 * variant is an array; a `$ref` that leads nowhere is a finding, never a pass.
 *
 * The documents are generated (`pnpm api:generate`), so a stale one would be
 * judged instead of the contract. Before judging, each route of the API's
 * contracts (`apps/<api>/src/controllers/…/<resource>.controller.contract.ts`, with
 * a literal `audience` and `operationId`; `V<n>` appended above version 1) must
 * be in its audience's document: one that is not is a finding that asks for
 * the regeneration. An operation only the document has is not judged stale —
 * a library publishes routes of its own (`files/sign-*`).
 */

const ID = 'list-paginated'
const RULE = 'REP-L1'

/** What the API writes: `apps/<api>/openapi/<audience>.json`. */
const API_SPEC = /^apps\/([^/]+)\/openapi\/([a-z][a-z0-9-]*)\.json$/

/** A route contract of an API: `apps/<api>/src/controllers/…/<resource>.controller.contract.ts`. */
const ROUTE_CONTRACT =
	/^apps\/([^/]+)\/src\/controllers\/.+\.controller\.contract\.ts$/

const METHODS = [
	'get',
	'post',
	'put',
	'patch',
	'delete',
	'head',
	'options',
]

type Json = Record<string, unknown>

function isObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parse(source: string): Json | undefined {
	try {
		const value: unknown = JSON.parse(source)

		return isObject(value) ? value : undefined
	} catch {
		return undefined
	}
}

/** A schema with its local `$ref`s followed; `undefined` when one leads nowhere. */
export function resolveSchema(
	schema: unknown,
	document: Json,
	seen: Set<string> = new Set(),
): Json | undefined {
	if (!isObject(schema)) {
		return undefined
	}

	const ref = schema.$ref

	if (typeof ref !== 'string') {
		return schema
	}

	if (!ref.startsWith('#/') || seen.has(ref)) {
		return undefined
	}

	seen.add(ref)

	let target: unknown = document

	for (const part of ref.slice(2).split('/')) {
		const key = part.replaceAll('~1', '/').replaceAll('~0', '~')

		target = isObject(target) ? target[key] : undefined
	}

	return resolveSchema(target, document, seen)
}

/** The variants of a union, or the schema alone. */
function variantsOf(schema: Json): unknown[] {
	const union = schema.oneOf ?? schema.anyOf

	return Array.isArray(union) ? union : []
}

/** The properties of an object schema, `allOf` parts merged. */
function propertiesOf(schema: Json, document: Json): Json {
	const own = isObject(schema.properties) ? schema.properties : {}
	const parts = Array.isArray(schema.allOf) ? schema.allOf : []
	let merged: Json = {}

	for (const part of parts) {
		const resolved = resolveSchema(part, document)

		if (resolved) {
			merged = {
				...merged,
				...propertiesOf(resolved, document),
			}
		}
	}

	return {
		...merged,
		...own,
	}
}

function isArraySchema(schema: Json, document: Json): boolean {
	const type = schema.type
	const typed =
		type === 'array' || (Array.isArray(type) && type.includes('array'))

	if (typed) {
		return true
	}

	// An `allOf` part or a union variant that is an array makes the value one
	// (`anyOf: [array, null]` is a nullable array in OpenAPI 3.1).
	const parts = [
		...(Array.isArray(schema.allOf) ? schema.allOf : []),
		...variantsOf(schema),
	]

	return parts.some((part) => {
		const resolved = resolveSchema(part, document)

		return resolved !== undefined && isArraySchema(resolved, document)
	})
}

/** A schema object whose `$ref` leads nowhere this document holds. */
function isBrokenRef(schema: unknown, document: Json): boolean {
	return (
		isObject(schema) &&
		typeof schema.$ref === 'string' &&
		resolveSchema(schema, document) === undefined
	)
}

const BROKEN_REF =
	'a `$ref` that leads nowhere in the document — its shape cannot be read; run `pnpm api:generate`'

/**
 * A page meta of query-dsl, in each variant: `limit` with `mode` (the
 * `PaginationMeta` union), with `page` and `total_items` (page mode) or with
 * `has_more` (cursor mode).
 */
export function isPaginationMeta(schema: unknown, document: Json): boolean {
	const resolved = resolveSchema(schema, document)

	if (!resolved) {
		return false
	}

	const variants = variantsOf(resolved)

	if (variants.length > 0) {
		return variants.every((variant) => isPaginationMeta(variant, document))
	}

	const properties = propertiesOf(resolved, document)

	const paged = 'page' in properties && 'total_items' in properties
	const moded = 'mode' in properties || 'has_more' in properties || paged

	return 'limit' in properties && moded
}

/** Why a response body is not a page, or `undefined` when it is fine. */
export function unpaginatedReason(
	schema: unknown,
	document: Json,
): string | undefined {
	if (isBrokenRef(schema, document)) {
		return BROKEN_REF
	}

	const resolved = resolveSchema(schema, document)

	if (!resolved) {
		return undefined
	}

	const variants = variantsOf(resolved)

	if (variants.length > 0) {
		for (const variant of variants) {
			const reason = unpaginatedReason(variant, document)

			if (reason !== undefined) {
				return reason
			}
		}

		return undefined
	}

	if (isArraySchema(resolved, document)) {
		return 'array at the top — a collection answers `{ data, meta }` from PaginatedResponseSchema'
	}

	const properties = propertiesOf(resolved, document)

	if (isBrokenRef(properties.data, document)) {
		return BROKEN_REF
	}

	const data = resolveSchema(properties.data, document)

	if (data === undefined || !isArraySchema(data, document)) {
		return undefined
	}

	if (properties.meta === undefined) {
		return '`data` without `meta` — a collection answers `{ data, meta }` from PaginatedResponseSchema, the meta of its page'
	}

	if (!isPaginationMeta(properties.meta, document)) {
		return '`data` without a page `meta` — the `meta` beside `data` is no page meta of query-dsl (`limit` with `mode`, with `page` and `total_items`, or with `has_more`)'
	}

	return undefined
}

export const listPaginated: Check = {
	id: 'list-paginated',
	rules: [
		RULE,
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let operations = 0
		let unreadable = 0
		const published = new Map<string, Set<string>>()
		const documents = new Map<string, string>()

		for (const file of [
			...context.files,
		].sort()) {
			const api = API_SPEC.exec(file)

			if (!api || api[1] === 'blueprint') {
				continue
			}

			const audience = api[2]
			const source = await context.read(file)
			const document = parse(source)

			if (!document) {
				unreadable += 1
				violations.push({
					file,
					message: `is not a JSON object — its responses cannot be read; run \`pnpm api:generate\``,
					rule: RULE,
				})
				continue
			}

			const paths = isObject(document.paths) ? document.paths : {}
			const ids = new Set<string>()

			published.set(`${api[1]}\u0000${audience}`, ids)
			documents.set(`${api[1]}\u0000${audience}`, file)

			for (const [path, item] of Object.entries(paths)) {
				if (!isObject(item)) {
					continue
				}

				for (const method of METHODS) {
					const operation = item[method]

					if (!isObject(operation)) {
						continue
					}

					operations += 1

					const operationId =
						typeof operation.operationId === 'string'
							? operation.operationId
							: '(no operationId)'

					ids.add(operationId)
					const responses = isObject(operation.responses)
						? operation.responses
						: {}

					for (const [status, response] of Object.entries(responses)) {
						if (!/^2(?:\d\d|XX)$/.test(status)) {
							continue
						}

						const resolvedResponse = resolveSchema(response, document)
						const content = isObject(resolvedResponse?.content)
							? resolvedResponse.content
							: {}
						let reason: string | undefined

						for (const media of Object.values(content)) {
							if (!isObject(media)) {
								continue
							}

							reason = unpaginatedReason(media.schema, document)

							if (reason !== undefined) {
								break
							}
						}

						if (reason === undefined) {
							continue
						}

						const at = source.indexOf(`"operationId": "${operationId}"`)

						violations.push({
							file,
							...(at === -1
								? {}
								: {
										line: source.slice(0, at).split('\n').length,
									}),
							message: `audience ${audience} · ${operationId} · ${method.toUpperCase()} ${path} (${status}): ${reason}`,
							rule: RULE,
						})
					}
				}
			}
		}

		for (const file of context.files) {
			const contract = ROUTE_CONTRACT.exec(file)

			if (!contract || !isProjectSource(context, file)) {
				continue
			}

			for (const call of contractCalls(file, await context.read(file))) {
				if (!call.audience || !call.operationId) {
					continue
				}

				const key = `${contract[1]}\u0000${call.audience}`
				const ids = published.get(key)
				const version = call.version ?? 1
				const operationId =
					version > 1 ? `${call.operationId}V${version}` : call.operationId

				if (ids === undefined || ids.has(operationId)) {
					continue
				}

				violations.push({
					file,
					line: call.line,
					message: `audience ${call.audience} · ${operationId} · ${call.method ?? 'GET'} ${call.path ?? '?'}: the contract declares it and ${documents.get(key)} does not — the document is stale and its responses are not the contract's; run \`pnpm api:generate\``,
					rule: RULE,
				})
			}
		}

		// A document that cannot be read is inspected and failed, never skipped.
		return conclude(
			ID,
			violations,
			operations + unreadable,
			'OpenAPI operation(s) or unreadable document(s)',
		)
	},
}
