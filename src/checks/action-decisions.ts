import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { isContractFile } from '@/checks/project-root.js'
import { stringOption } from '@/checks/route-shape.js'
import {
	closeOf,
	objectEntries,
	scan,
	skipSpace,
	splitTopLevel,
} from '@/checks/source.js'

/**
 * The decisions every action route of the contract states, read statically
 * from each `<name>.controller.contract.ts` (`CTL-9`, `ENT-9`, `ARC-CON-11`,
 * `ARC-ERR-9`).
 *
 * An action route is every custom method (`orders/{order_id}:cancel`,
 * `orders:bulk-cancel`) and every `DELETE` — the same reading as `actionOf` of
 * `@turystack/nestjs-server/contract`. On an item it states `impact` and
 * `can`; on anything else (a collection, a singleton) `impact` only, and a
 * `can` there is a finding. `defineRoute` and `defineContract` refuse the same
 * contract when it is loaded; these gates say it before anything runs, on the
 * routes written as literals, so a contract nobody loaded yet is not green by
 * silence.
 *
 * Schemas are read as text: a `response:` or `query:` that is an identifier is
 * followed to its `const` in any file of the contract (a route contract
 * beside a controller, or the API's `contract.ts`), three levels
 * deep, through `z.object`, `.extend`, `.pick`, `.omit`, `.merge`, `.and`,
 * `z.intersection` and `CanSchema`. `can` counts only at the response's top
 * level — of the item read, and of each item of the collection's list read —
 * with the verb as one of its keys. What cannot be followed — a schema
 * imported from outside the package, a value built at runtime, a union, a
 * chain deeper than three levels, a route whose options are spread or not
 * written out — is counted as unread, never passed and never failed; the
 * runtime refusal still holds it. Types (`allowed: boolean`) are the
 * runtime's to compare: text cannot tell `z.boolean()` from an alias of it.
 */

const TEST = /\.(?:test|spec|d)\.ts$/

/** `{order_id}`: a path param, named in snake_case. */
const PARAM = /^\{[a-z][a-z0-9]*(?:_[a-z0-9]+)*\}$/

/** How many definitions deep a schema is followed. */
const LEVELS = 3

const IMPACT_VALUES = new Set([
	'none',
	'read',
])

const CAN_VALUES = new Set([
	'guarded',
	'none',
])

/** A `defineRoute({ … })` of the contract, with what these gates read. */
export type ContractCall = {
	audience: string | null
	/** `''` when absent, `null` when not a literal. */
	can: string | null
	file: string
	/** `''` when absent, `null` when not a literal. */
	impact: string | null
	line: number
	method: string | null
	/** `''` when absent, `null` when not a literal. */
	operationId?: string | null
	path: string | null
	/** `''` when absent, `null` when not a literal; the route's own key, never a mock's. */
	tag?: string | null
	/** The `query:` expression as written, `undefined` when absent. */
	query?: string
	/** The `response:` expression as written, `undefined` when absent. */
	response?: string
	/** `1` when absent, `null` when not a number literal. */
	version: number | null
}

/** The verb as the wire keys it: `mark-paid` and `markPaid` are `mark_paid`. */
export function verbKey(verb: string): string {
	return verb
		.replaceAll(/([A-Z])/g, '_$1')
		.replaceAll('-', '_')
		.toLowerCase()
}

/** The action a route performs; the same reading as the runtime's `actionOf`. */
export function routeAction(
	method: string,
	path: string,
):
	| {
			key: string
			scope: 'collection' | 'item'
			target: string
	  }
	| undefined {
	const segments = path.split('/')
	const last = segments.at(-1) ?? ''
	const colon = last.indexOf(':')

	if (colon !== -1) {
		const target = last.slice(0, colon)
		const targetIsItem = PARAM.test(target)

		return {
			key: verbKey(last.slice(colon + 1)),
			scope: targetIsItem ? 'item' : 'collection',
			target: [
				...segments.slice(0, -1),
				target,
			].join('/'),
		}
	}

	if (method === 'DELETE') {
		const lastIsItem = PARAM.test(last)

		return {
			key: 'delete',
			scope: lastIsItem ? 'item' : 'collection',
			target: path,
		}
	}

	return undefined
}

/** The source text of one option of a written-out options object. */
function optionText(call: string, key: string): string | undefined {
	const scanned = scan(call)
	const brace = skipSpace(scanned.code, scanned.code.indexOf('(') + 1)

	if (scanned.code[brace] !== '{') {
		return undefined
	}

	const entry = objectEntries(call, scanned.code, brace).find(
		(candidate) => candidate.key === key,
	)

	return entry ? call.slice(entry.value[0], entry.value[1]).trim() : undefined
}

/** `version:` of a written-out options object: `1` when absent, `null` when unread. */
function versionOption(call: string): number | null {
	const text = optionText(call, 'version')

	if (text === undefined) {
		const written = stringOption(call, 'version', '')

		return written === null ? null : 1
	}

	const wholeNumber = /^\d+$/.test(text)

	return wholeNumber ? Number(text) : null
}

/** Every `defineRoute({ … })` of a contract file. */
export function contractCalls(file: string, source: string): ContractCall[] {
	const { code } = scan(source)
	const calls: ContractCall[] = []

	for (const match of code.matchAll(/\bdefineRoute\s*(?:<[^(]*>)?\s*\(/g)) {
		const open = (match.index ?? 0) + match[0].length - 1
		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		const call = source.slice(open, close + 1)

		calls.push({
			audience: stringOption(call, 'audience', ''),
			can: stringOption(call, 'can', ''),
			file,
			impact: stringOption(call, 'impact', ''),
			line: lineOf(source, match.index ?? 0),
			method: stringOption(call, 'method', ''),
			operationId: stringOption(call, 'operationId', ''),
			path: stringOption(call, 'path', ''),
			query: optionText(call, 'query'),
			response: optionText(call, 'response'),
			tag: stringOption(call, 'tag', ''),
			version: versionOption(call),
		})
	}

	return calls
}

/**
 * The end of a top-level statement that starts at `from`: a `;` or a line
 * break at bracket depth 0 whose next line starts in column 0 — a chained
 * `.extend(` is indented, the next declaration is not.
 */
function statementEnd(code: string, from: number): number {
	let depth = 0

	for (let at = from; at < code.length; at += 1) {
		const character = code[at]
		const openingBracket = '([{'.includes(character)

		if (openingBracket) {
			depth += 1
			continue
		}

		const closingBracket = ')]}'.includes(character)

		if (closingBracket) {
			depth -= 1
			continue
		}

		if (depth !== 0) {
			continue
		}

		if (character === ';') {
			return at
		}

		if (character === '\n') {
			const nextStartsStatement = /[^\s)\]}]/.test(code[at + 1] ?? '')

			if (nextStartsStatement) {
				return at
			}
		}
	}

	return code.length
}

/** Top-level `const NAME =` and `function NAME(` of the contract, by name. */
export function definitionsOf(sources: string[]): Map<string, string> {
	const definitions = new Map<string, string>()

	for (const source of sources) {
		const { code } = scan(source)

		for (const match of code.matchAll(
			/(?:^|\n)(?:export\s+)?(?:const|let|function)\s+([\w$]+)/g,
		)) {
			const start = (match.index ?? 0) + match[0].length

			definitions.set(match[1], source.slice(start, statementEnd(code, start)))
		}
	}

	return definitions
}

/**
 * An expression and every definition it names, three levels deep, as one
 * text — what `impactEnum` searches for the query's enum.
 */
function expand(expression: string, definitions: Map<string, string>): string {
	const seen = new Set<string>()
	let frontier = [
		expression,
	]
	let text = expression

	for (let level = 0; level < LEVELS; level += 1) {
		const next: string[] = []

		for (const piece of frontier) {
			for (const [name] of piece.matchAll(/[A-Za-z_$][\w$]*/g)) {
				const definition = definitions.get(name)

				if (definition === undefined) {
					continue
				}

				const expanded = seen.has(name)

				if (!expanded) {
					seen.add(name)
					next.push(definition)
					text += `\n${definition}`
				}
			}
		}

		frontier = next
	}

	return text
}

/**
 * The values of `action: z.enum([…])` in a query, or of the constant it names
 * (`z.enum(ORDER_ACTIONS)`); `null` when unread.
 */
export function impactEnum(
	query: string | undefined,
	definitions: Map<string, string>,
): string[] | null {
	if (query === undefined) {
		return []
	}

	const text = expand(query, definitions)
	const action =
		/\baction\s*:\s*(?:z\s*\.\s*enum\s*\(\s*(?:\[([^\]]*)\]|([\w$]+))|([\w$]+))/.exec(
			text,
		)

	if (!action) {
		return null
	}

	const [, inline, constant, schema] = action
	const list =
		inline ??
		(constant === undefined
			? /z\s*\.\s*enum\s*\(\s*\[([^\]]*)\]/.exec(
					definitions.get(schema ?? '') ?? '',
				)?.[1]
			: /^\s*=\s*\[([^\]]*)\]/.exec(definitions.get(constant) ?? '')?.[1])

	return list === undefined || list.includes('...')
		? null
		: [
				...list.matchAll(/['"]([^'"]+)['"]/g),
			].map((value) => value[1])
}

/** One top-level key of an object schema, as written. */
type Key = {
	optional: boolean
	/** Its value expression; `null` when it came through a key list (`.pick`). */
	value: string | null
}

/** The object a schema expression builds, read from its text. */
type Shape = {
	/** The head is `ActionImpactSchema()` and nothing changed its keys. */
	impact: boolean
	keys: Map<string, Key>
}

/** Methods that leave an object's keys as they are. */
const KEEPS_KEYS = new Set([
	'brand',
	'catch',
	'check',
	'default',
	'describe',
	'loose',
	'meta',
	'nullable',
	'nullish',
	'openapi',
	'optional',
	'passthrough',
	'readonly',
	'refine',
	'strict',
	'strip',
	'superRefine',
])

const IMPACT_KEYS = [
	'action',
	'blocking',
	'impacted',
	'notice',
	'reversible',
]

/** A `const`'s initializer, from what `definitionsOf` kept after its name. */
function initializer(definition: string): string | undefined {
	const assigned = /^\s*(?::[^=]*)?=\s*([\s\S]*)$/.exec(definition)

	return assigned?.[1]
		.trim()
		.replace(/\s+(?:as\s+const|satisfies\s+[\s\S]*)$/, '')
}

/** Whether a value expression ends optional: `.optional()`, `.nullish()`, `.default(…)`. */
function endsOptional(value: string): boolean {
	return /\.\s*(?:optional|nullish)\s*\(\s*\)\s*$|\.\s*default\s*\([\s\S]*\)\s*$/.test(
		value,
	)
}

/** The quoted strings of an array literal, or of the `const` it names. */
function stringList(
	expression: string,
	definitions: Map<string, string>,
): string[] | null {
	const text = expression.trim()
	const literal = /^\[([\s\S]*)\]$/.exec(text)
	const isIdentifier = /^[A-Za-z_$][\w$]*$/.test(text)
	const named = isIdentifier
		? initializer(definitions.get(text) ?? '')
		: undefined
	const list =
		literal?.[1] ?? (named ? /^\[([\s\S]*)\]$/.exec(named)?.[1] : undefined)

	return list === undefined
		? null
		: [
				...list.matchAll(/['"]([^'"]+)['"]/g),
			].map((value) => value[1])
}

function merged(left: Shape, right: Shape): Shape {
	return {
		impact: false,
		keys: new Map([
			...left.keys,
			...right.keys,
		]),
	}
}

/**
 * The object a schema expression builds — `'union'` for a union, `null` when
 * it cannot be read from the contract's text (unread, never judged). `depth`
 * counts the definitions followed: a name read past {@link LEVELS} is unread.
 */
export function shapeOf(
	expression: string,
	definitions: Map<string, string>,
	depth = 0,
): Shape | 'union' | null {
	if (depth > LEVELS) {
		return null
	}

	let source = expression.trim()

	for (;;) {
		const parenthesised = source.startsWith('(')

		if (!parenthesised) {
			break
		}

		const close = closeOf(scan(source).code, 0)

		if (close !== source.length - 1) {
			break
		}

		source = source.slice(1, -1).trim()
	}

	const { code } = scan(source)
	const args = (open: number) => {
		const close = closeOf(code, open)

		return close === -1
			? null
			: {
					close,
					values: splitTopLevel(code, open + 1, close).map(([from, to]) =>
						source.slice(from, to).trim(),
					),
				}
	}
	const entriesOf = (text: string): Shape | null => {
		const inner = scan(text)
		const brace = skipSpace(inner.code, 0)

		if (inner.code[brace] !== '{') {
			return null
		}

		let shape: Shape = {
			impact: false,
			keys: new Map(),
		}

		for (const entry of objectEntries(text, inner.code, brace)) {
			if (entry.spread !== undefined) {
				const spread = /^([A-Za-z_$][\w$]*)\s*\.\s*shape$/.exec(entry.spread)
				const from = spread ? shapeOf(spread[1], definitions, depth) : null

				if (from === null || from === 'union') {
					return null
				}

				shape = merged(shape, from)
				continue
			}

			if (entry.key === undefined) {
				return null
			}

			const value = text.slice(entry.value[0], entry.value[1]).trim()

			shape.keys.set(entry.key, {
				optional: endsOptional(value),
				value,
			})
		}

		return shape
	}
	const keyList = (text: string) =>
		[
			...text.matchAll(/([A-Za-z_$][\w$]*|['"][^'"]+['"])\s*:/g),
		].map((match) => match[1].replace(/^['"]|['"]$/g, ''))

	let shape: Shape | 'union' | null
	let at: number
	const zod = /^z\s*\.\s*(\w+)\s*\(/.exec(code)
	const call = /^([A-Za-z_$][\w$]*)\s*\(/.exec(code)
	const name = /^[A-Za-z_$][\w$]*/.exec(code)

	if (zod) {
		const read = args(zod[0].length - 1)

		if (!read) {
			return null
		}

		at = read.close + 1

		const objectSchema = [
			'looseObject',
			'object',
			'strictObject',
		].includes(zod[1])

		if (objectSchema) {
			shape = entriesOf(read.values[0] ?? '')
		} else if (zod[1] === 'intersection') {
			const [left, right] = read.values.map((value) =>
				shapeOf(value, definitions, depth),
			)

			shape =
				left && right && left !== 'union' && right !== 'union'
					? merged(left, right)
					: left === 'union' || right === 'union'
						? 'union'
						: null
		} else {
			const unionSchema = [
				'discriminatedUnion',
				'union',
				'xor',
			].includes(zod[1])

			if (!unionSchema) {
				return null
			}

			shape = 'union'
		}
	} else if (call) {
		const read = args(call[0].length - 1)

		if (!read) {
			return null
		}

		at = read.close + 1

		if (call[1] === 'ActionImpactSchema') {
			shape = {
				impact: true,
				keys: new Map(
					IMPACT_KEYS.map((key) => [
						key,
						{
							optional: false,
							value: null,
						},
					]),
				),
			}
		} else if (call[1] === 'CanSchema') {
			const verbs = stringList(read.values[0] ?? '', definitions)

			if (!verbs) {
				return null
			}

			shape = {
				impact: false,
				keys: new Map(
					verbs.map((verb) => [
						verb,
						{
							optional: false,
							value: 'VerdictSchema()',
						},
					]),
				),
			}
		} else {
			// A function of the package builds it at runtime: unread.
			return null
		}
	} else if (name) {
		const definition = initializer(definitions.get(name[0]) ?? '')

		if (definition === undefined) {
			return null
		}

		shape = shapeOf(definition, definitions, depth + 1)
		at = name[0].length
	} else {
		return null
	}

	for (;;) {
		const link = /^\s*\.\s*(\w+)\s*\(/.exec(code.slice(at))

		if (!link) {
			break
		}

		const read = args(at + link[0].length - 1)

		if (!read || shape === null) {
			return null
		}

		at = read.close + 1

		const keepsKeys = KEEPS_KEYS.has(link[1])

		if (keepsKeys) {
			continue
		}

		if (shape === 'union') {
			return null
		}

		const argument = read.values[0] ?? ''

		switch (link[1]) {
			case 'extend': {
				const shapeArg = /^([A-Za-z_$][\w$]*)\s*\.\s*shape$/.exec(argument)
				const added = shapeArg
					? shapeOf(shapeArg[1], definitions, depth)
					: entriesOf(argument)

				if (added === null || added === 'union') {
					return null
				}

				shape = merged(shape, added)
				break
			}
			case 'and':
			case 'merge': {
				const added = shapeOf(argument, definitions, depth)

				if (added === null) {
					return null
				}

				if (added === 'union') {
					return 'union'
				}

				shape = merged(shape, added)
				break
			}
			case 'pick':
			case 'omit': {
				const listed = new Set(keyList(argument))
				const keep = link[1] === 'pick'
				const kept: Shape = {
					impact: false,
					keys: new Map(),
				}

				for (const [key, value] of shape.keys) {
					const isListed = listed.has(key)

					if (isListed === keep) {
						kept.keys.set(key, value)
					}
				}

				shape = kept
				break
			}
			case 'partial':
			case 'required': {
				const optional = link[1] === 'partial'
				const listed = argument === '' ? null : new Set(keyList(argument))

				shape = {
					impact: false,
					keys: new Map(
						[
							...shape.keys,
						].map(([key, value]) => {
							let affected = listed === null

							if (listed !== null) {
								affected = listed.has(key)
							}

							return [
								key,
								affected
									? {
											...value,
											optional,
										}
									: value,
							]
						}),
					),
				}
				break
			}
			default:
				return null
		}
	}

	return shape
}

/**
 * What is wrong with how a response publishes `can.<key>`: `undefined` when it
 * holds `can` at its top level, required, with `<key>` a required key of it;
 * `null` when the response cannot be followed to its text (unread).
 */
export function canProblem(
	response: string | undefined,
	key: string,
	definitions: Map<string, string>,
): string | null | undefined {
	if (response === undefined) {
		return 'has no response'
	}

	const shape = shapeOf(response, definitions)

	if (shape === null || shape === 'union') {
		return null
	}

	const can = shape.keys.get('can')

	if (!can) {
		return `has no top-level can.${key}`
	}

	if (can.optional) {
		return 'has can optional — every read carries the verdicts'
	}

	const verdicts = can.value === null ? null : shapeOf(can.value, definitions)

	if (verdicts === null || verdicts === 'union') {
		return null
	}

	const verdict = verdicts.keys.get(key)

	if (!verdict) {
		return `has no can.${key}`
	}

	return verdict.optional ? `has can.${key} optional` : undefined
}

/**
 * The expression without its last call when that call is a method that keeps
 * an object's keys (`.meta({ id })`, `.describe('…')`); `undefined` otherwise.
 */
function withoutKeyKeepingTail(source: string): string | undefined {
	const { code } = scan(source)
	const endsInCall = code.endsWith(')')

	if (!endsInCall) {
		return undefined
	}

	let level = 0

	for (let index = code.length - 1; index >= 0; index -= 1) {
		if (code[index] === ')') {
			level += 1
			continue
		}

		if (code[index] !== '(') {
			continue
		}

		level -= 1

		if (level !== 0) {
			continue
		}

		const method = /\.\s*(\w+)\s*\($/.exec(code.slice(0, index + 1))
		const keepsKeys = method !== null && KEEPS_KEYS.has(method[1])

		return keepsKeys
			? source.slice(0, index + 1 - (method?.[0].length ?? 0)).trim()
			: undefined
	}

	return undefined
}

/** query-dsl's page envelopes: `{ data: <item>[], meta }`. */
const PAGE_ENVELOPES = new Set([
	'CursorPaginatedResponseSchema',
	'PagePaginatedResponseSchema',
	'PaginatedResponseSchema',
])

/**
 * The item expression of a list response — `orderItem` of
 * `PaginatedResponseSchema(orderItem)`, or `X` of a `data: z.array(X)` key —
 * followed through the contract's definitions {@link LEVELS} deep. `'none'`
 * when the response is read and is no list (no `data` array); `null` when it
 * cannot be followed (unread).
 */
export function listItemOf(
	response: string | undefined,
	definitions: Map<string, string>,
	depth = 0,
): string | 'none' | null {
	if (response === undefined) {
		return 'none'
	}

	if (depth > LEVELS) {
		return null
	}

	let source = response.trim()

	// Methods that keep the keys — `.meta({ id })` on the envelope — say
	// nothing about its items: peeled off the end, one at a time.
	for (;;) {
		const peeled = withoutKeyKeepingTail(source)

		if (peeled === undefined) {
			break
		}

		source = peeled
	}

	const { code } = scan(source)
	const call = /^([A-Za-z_$][\w$]*)\s*\(/.exec(code)

	if (call && PAGE_ENVELOPES.has(call[1])) {
		const open = call[0].length - 1
		const close = closeOf(code, open)

		if (close !== code.length - 1) {
			return null
		}

		const [item] = splitTopLevel(code, open + 1, close).map(([from, to]) =>
			source.slice(from, to).trim(),
		)

		return item ? item : null
	}

	const isName = /^[A-Za-z_$][\w$]*$/.test(code)

	if (isName) {
		const definition = initializer(definitions.get(code) ?? '')

		return definition === undefined
			? null
			: listItemOf(definition, definitions, depth + 1)
	}

	const shape = shapeOf(source, definitions, depth)

	if (shape === null || shape === 'union') {
		return null
	}

	const data = shape.keys.get('data')

	if (!data || data.optional || data.value === null) {
		return 'none'
	}

	const dataCode = scan(data.value).code
	const array = /^z\s*\.\s*array\s*\(/.exec(dataCode)

	// An array built some other way — a name, a helper — is not followed.
	if (!array) {
		return null
	}

	const open = array[0].length - 1
	const close = closeOf(dataCode, open)

	if (close === -1) {
		return null
	}

	const [item] = splitTopLevel(dataCode, open + 1, close).map(
		([from, to]) => data.value?.slice(from, to).trim() ?? '',
	)

	return item ? item : null
}

/**
 * The collection's list path of an item target — `orders` for
 * `orders/{order_id}` — or `undefined` when the target is not an item.
 */
export function listPathOf(target: string): string | undefined {
	const segments = target.split('/')
	const last = segments.at(-1) ?? ''
	const lastIsParam = PARAM.test(last)

	if (!lastIsParam || segments.length < 2) {
		return undefined
	}

	return segments.slice(0, -1).join('/')
}

/**
 * Whether a response publishes `can.<key>` at its top level: `true`, `false`,
 * or `null` when the response cannot be followed to its text.
 */
export function publishesCan(
	response: string | undefined,
	key: string,
	definitions: Map<string, string>,
): boolean | null {
	const problem = canProblem(response, key, definitions)

	return problem === null ? null : problem === undefined
}

/**
 * Whether an impact read answers `ActionImpactSchema()` as it is: `true`,
 * `false` (another object, an extended one or a union), or `null` when the
 * response cannot be followed to its text.
 */
export function answersImpact(
	response: string | undefined,
	definitions: Map<string, string>,
): boolean | null {
	if (response === undefined) {
		return false
	}

	const shape = shapeOf(response, definitions)

	if (shape === null) {
		return null
	}

	return shape !== 'union' && shape.impact
}

type Reading = {
	calls: ContractCall[]
	/**
	 * What a name means in one contract. Each audience declares its own, so two
	 * files may spell one name for two schemas: the file's own comes first.
	 */
	definitionsIn: (file: string) => Map<string, string>
	files: number
}

/** Where a domain keeps the closed lists a contract's enum is built from. */
const CONSTANTS = /^domains\/[^/]+\/src\/.+\.constants\.ts$/

async function readContract(context: CheckContext): Promise<Reading> {
	const files = context.files.filter((file) => {
		const contractFile = isContractFile(file)

		if (!contractFile) {
			return false
		}

		const testFile = TEST.test(file)

		return !testFile
	})
	const sources = await Promise.all(files.map((file) => context.read(file)))
	const constants = await Promise.all(
		context.files
			.filter((file) => CONSTANTS.test(file))
			.map((file) => context.read(file)),
	)
	const shared = definitionsOf([
		...constants,
		...sources,
	])
	const byFile = new Map(
		files.map((file, index) => [
			file,
			new Map([
				...shared,
				...definitionsOf([
					sources[index] ?? '',
				]),
			]),
		]),
	)

	return {
		calls: files.flatMap((file, index) =>
			contractCalls(file, sources[index] ?? ''),
		),
		definitionsIn: (file) => byFile.get(file) ?? shared,
		files: files.length,
	}
}

/**
 * The literal `GET <path>` sibling of an action, in its audience and version —
 * an unread audience or version matches any, so it is never a false red.
 */
function sibling(
	calls: ContractCall[],
	action: ContractCall,
	path: string,
): ContractCall | undefined {
	return calls.find(
		(call) =>
			call.method === 'GET' &&
			call.path === path &&
			(action.audience === null ||
				call.audience === null ||
				call.audience === action.audience) &&
			(action.version === null ||
				call.version === null ||
				call.version === action.version),
	)
}

function where(call: ContractCall): string {
	return `${call.method} ${call.audience ? `${call.audience}/` : ''}${call.version !== null && call.version !== 1 ? `v${call.version}/` : ''}${call.path}`
}

/**
 * Each literal action route of the contract, and how many routes could not be
 * read as one — options spread or not written out, a method or a path that is
 * not a string literal. Those are counted, never judged.
 */
function actionsOf(calls: ContractCall[]): {
	actions: Array<{
		action: NonNullable<ReturnType<typeof routeAction>>
		call: ContractCall
	}>
	unread: number
} {
	const actions: Array<{
		action: NonNullable<ReturnType<typeof routeAction>>
		call: ContractCall
	}> = []
	let unread = 0

	for (const call of calls) {
		if (call.method === null || call.path === null) {
			unread += 1
			continue
		}

		const action = routeAction(call.method, call.path)

		if (action) {
			actions.push({
				action,
				call,
			})
		}
	}

	return {
		actions,
		unread,
	}
}

/**
 * `ARC-CON-11` — every action route declares `impact`, a collection's too;
 * `CTL-9` — `'read'` has its sibling `GET <target>/impact`, answering
 * `ActionImpactSchema()`, whose `?action=` enum holds the verb.
 */
export const actionImpact: Check = {
	id: 'action-impact',
	rules: [
		'ARC-CON-11',
		'CTL-9',
	],
	async run(context: CheckContext) {
		const { calls, definitionsIn, files } = await readContract(context)
		const violations: Violation[] = []
		const { actions, unread: unreadRoutes } = actionsOf(calls)
		let unread = unreadRoutes

		for (const { action, call } of actions) {
			if (call.impact === null) {
				unread += 1
				continue
			}

			const knownImpact = IMPACT_VALUES.has(call.impact)

			if (!knownImpact) {
				violations.push({
					file: call.file,
					line: call.line,
					message: `${where(call)} is an action route and declares no \`impact\` — 'read' when '${action.key}' reaches more than its target or cannot be undone (with GET ${action.target}/impact?action=${action.key} beside it), 'none' when it reaches nothing but its target`,
					rule: 'ARC-CON-11',
				})
				continue
			}

			if (call.impact !== 'read') {
				continue
			}

			const read = sibling(calls, call, `${action.target}/impact`)

			if (!read) {
				violations.push({
					file: call.file,
					line: call.line,
					message: `${where(call)} declares impact: 'read', and the contract has no GET ${action.target}/impact on its audience and version — declare it, answering ActionImpactSchema() with the scenarios default, notice, blocked and irreversible`,
					rule: 'CTL-9',
				})
				continue
			}

			const answers = answersImpact(read.response, definitionsIn(read.file))

			if (answers === false) {
				violations.push({
					file: read.file,
					line: read.line,
					message: `GET ${action.target}/impact answers something other than ActionImpactSchema() of @turystack/fields — the confirmation of '${action.key}' reads that shape exactly, so answer it as it is: no union, no extension`,
					rule: 'CTL-9',
				})
				continue
			}

			const accepted = impactEnum(read.query, definitionsIn(read.file))

			if (answers === null || accepted === null) {
				unread += 1
				continue
			}

			const acceptsAction = accepted.includes(action.key)

			if (!acceptsAction) {
				violations.push({
					file: read.file,
					line: read.line,
					message: `GET ${action.target}/impact does not accept ?action=${action.key}, and ${where(call)} declares impact: 'read' — add '${action.key}' to its query's action enum`,
					rule: 'CTL-9',
				})
			}
		}

		return conclude(
			'action-impact',
			violations,
			calls.length,
			`contract route(s) across ${files} file(s)`,
			` · ${actions.length} action route(s)${unread > 0 ? ` · ${unread} not literal` : ''}`,
		)
	},
}

/**
 * `ENT-9` — every action route on an item declares `can`, and none on a
 * collection does; `ARC-ERR-9` — `'guarded'` has the item's `GET` publishing
 * `can.<verb>` at its top level, the verdict the authority owes; and when the
 * collection has its list `GET`, each item of that page publishes it too
 * (`ENT-9`), read from `PaginatedResponseSchema(<item>)` or `data: z.array(<item>)`.
 */
export const entityCan: Check = {
	id: 'entity-can',
	rules: [
		'ARC-ERR-9',
		'ENT-9',
	],
	async run(context: CheckContext) {
		const { calls, definitionsIn, files } = await readContract(context)
		const violations: Violation[] = []
		const { actions, unread: unreadRoutes } = actionsOf(calls)
		let unread = unreadRoutes

		for (const { action, call } of actions) {
			if (call.can === null) {
				unread += 1
				continue
			}

			if (action.scope === 'collection') {
				if (call.can !== '') {
					violations.push({
						file: call.file,
						line: call.line,
						message: `${where(call)} declares \`can\`, and '${action.key}' acts on ${action.target}, not on one record — no read could publish can.${action.key}; leave it out, and let a rule that refuses it answer as the write's catalogue error`,
						rule: 'ENT-9',
					})
				}

				continue
			}

			const knownCan = CAN_VALUES.has(call.can)

			if (!knownCan) {
				violations.push({
					file: call.file,
					line: call.line,
					message: `${where(call)} is an action route and declares no \`can\` — 'guarded' when a business rule may block '${action.key}', so GET ${action.target} publishes can.${action.key}; 'none' when nothing but permission does`,
					rule: 'ENT-9',
				})
				continue
			}

			if (call.can !== 'guarded') {
				continue
			}

			const read = sibling(calls, call, action.target)

			if (!read) {
				violations.push({
					file: call.file,
					line: call.line,
					message: `${where(call)} declares can: 'guarded', and the contract has no GET ${action.target} on its audience and version to publish can.${action.key}`,
					rule: 'ARC-ERR-9',
				})
				continue
			}

			const problem = canProblem(
				read.response,
				action.key,
				definitionsIn(read.file),
			)

			if (problem === null) {
				unread += 1
			} else if (problem !== undefined) {
				violations.push({
					file: read.file,
					line: read.line,
					message: `the response of GET ${action.target} ${problem}, and ${where(call)} declares can: 'guarded' — extend it at its top level with \`can: CanSchema(['${action.key}'])\` of @turystack/fields, filled by the entity's verdicts`,
					rule: 'ARC-ERR-9',
				})
			}

			// Every record of the collection's list carries the same verdict, so
			// a row's menu renders the action from the page it already holds.
			const listPath = listPathOf(action.target)
			const list =
				listPath === undefined ? undefined : sibling(calls, call, listPath)

			if (!list) {
				continue
			}

			const item = listItemOf(list.response, definitionsIn(list.file))

			if (item === null) {
				unread += 1
				continue
			}

			if (item === 'none') {
				violations.push({
					file: list.file,
					line: list.line,
					message: `the response of GET ${listPath} is no page of items — answer PaginatedResponseSchema(<item>) of @turystack/query-dsl, each item carrying can.${action.key}, since ${where(call)} declares can: 'guarded'`,
					rule: 'ENT-9',
				})
				continue
			}

			const itemProblem = canProblem(item, action.key, definitionsIn(list.file))

			if (itemProblem === null) {
				unread += 1
				continue
			}

			if (itemProblem !== undefined) {
				violations.push({
					file: list.file,
					line: list.line,
					message: `each item of GET ${listPath} ${itemProblem}, and ${where(call)} declares can: 'guarded' — page the item's response, \`PaginatedResponseSchema(<item with can: CanSchema(['${action.key}'])>)\`, the use-case mapping each row's verdicts from one read over the page`,
					rule: 'ENT-9',
				})
			}
		}

		return conclude(
			'entity-can',
			violations,
			calls.length,
			`contract route(s) across ${files} file(s)`,
			` · ${actions.length} action route(s)${unread > 0 ? ` · ${unread} not literal` : ''}`,
		)
	},
}

export const ACTION_DECISION_CHECKS: Check[] = [
	actionImpact,
	entityCan,
]
