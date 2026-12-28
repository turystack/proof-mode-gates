import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	closeOf,
	type ObjectEntry,
	objectEntries,
	scan,
	skipSpace,
} from '@/checks/source.js'

/**
 * `CTL-19` — a response answers the resource inline: the resource's own fields
 * at the root, its relations nested by name (`{ ...partner, location: {…} }`),
 * never an envelope that holds the resource and its relations side by side
 * (`{ partner: {…}, location: {…} }`). The one composite is the profile
 * (`GET <audience>/profile`, path exactly `profile`). A list's envelope
 * (`{ data, meta }` of the query DSL, `PaginatedResponseSchema(…)`, a
 * `{ data: [...] }` with no paging) is not a wrapper, and the outcome keys
 * (`required_actions`, `next_action`, `warnings`) beside the resource are not
 * an entity.
 *
 * Read: every `defineRoute({ … })` of `apps/api/src/controllers/**\/
 * *.controller.contract.ts` (tests, mocks and `e2e/` aside), its `path`,
 * `method` and `response`. The response is resolved in the same file: an
 * inline `z.object({ … })`, or a name declared there as `z.object({ … })` or
 * `<name>.extend({ … })` (its base resolved the same way, a few levels deep),
 * with `.meta(…)`, `.strict()`, `.describe(…)` chained.
 *
 * It is a wrapper when the root object has at least one key outside the
 * outcome family and every such key is an entity: its value is a name (with
 * `.nullable()`, `.optional()`, `.meta(…)`, `.pick(…)`, `.omit(…)`,
 * `.extend(…)`, `.partial(…)` chained, or inside `z.array(…)` / `.array()`)
 * whose stem — the name without `Response`, `Schema`, `Item` or `Result` —
 * ends with the key in camelCase (`partner` ↔ `partnerItem`, `location` ↔
 * `partnerLocationSchema.pick(…)`, and, inside an array, the plural:
 * `locations` ↔ `z.array(partnerLocationResponse)`). `data` is never an
 * entity. A `…Schema` is also how a field is named (`status:
 * orderStatusSchema`), so when the project has entity folders
 * (`domains/<d>/src/entities/<entity>/`) a `…Schema` counts only when its stem
 * is one of them; with none, every name counts.
 *
 * What it does not judge — each one reads as no finding:
 * - a response it cannot resolve in the file: an imported name, a factory
 *   call (`PaginatedResponseSchema(…)`), an `.extend(…)` over a base it
 *   cannot resolve or with an argument that is not an object literal, a
 *   `.pick`/`.omit` on the root, a spread in the root object;
 * - a key whose value is written in place (`partner: z.object({ … })`) or
 *   names something else (`to_do: z.array(cardResponse)`, `partner_id:
 *   z.string()`) — one such key and the root is a resource, not a wrapper;
 * - a `defineRoute` whose argument is not an object literal.
 */

const CONTRACT_FILE =
	/^apps\/api\/src\/controllers\/.+\.controller\.contract\.ts$/
const NOT_SOURCE =
	/(?:\.test\.tsx?$|\.spec\.tsx?$|\.mock\.ts$|\.d\.ts$|(?:^|\/)(?:e2e|mocks|__mocks__|testing|node_modules|dist)\/)/

const ENTITY_FOLDER = /^domains\/[^/]+\/src\/entities\/([^/]+)\//
const DEFINE_ROUTE = /(?<![\w$.])defineRoute\s*\(/g
const OBJECT_HEAD = /^z\s*\.\s*(?:object|strictObject|looseObject)\s*\(/
const ARRAY_HEAD = /^z\s*\.\s*array\s*\(/
const NAME = /^[A-Za-z_$][\w$]*/

/** The outcome keys that sit beside a resource without being one. */
const OUTCOME_KEYS = new Set([
	'next_action',
	'required_actions',
	'warnings',
])

/** Calls on an object schema that keep its keys. */
const KEEPS_KEYS = new Set([
	'describe',
	'meta',
	'nullable',
	'optional',
	'passthrough',
	'strict',
	'strip',
])

/** Calls on an entity's schema that keep it that entity. */
const KEEPS_ENTITY = new Set([
	'array',
	'describe',
	'extend',
	'meta',
	'nullable',
	'omit',
	'optional',
	'partial',
	'pick',
	'required',
	'strict',
])

const MAX_DEPTH = 4

type Root = Map<
	string,
	[
		number,
		number,
	]
>

type Call = {
	name: string
	/** Offset of the `(`. */
	open: number
	/** Offset of the `)`. */
	close: number
}

/** The `.name(…)` calls chained from `at`; `undefined` when one is a property read. */
function chainFrom(code: string, at: number, end: number): Call[] | undefined {
	const calls: Call[] = []
	let cursor = at

	for (;;) {
		cursor = skipSpace(code, cursor)

		if (cursor >= end || code[cursor] !== '.') {
			return calls
		}

		cursor = skipSpace(code, cursor + 1)
		const name = NAME.exec(code.slice(cursor, end))?.[0]

		if (!name) {
			return undefined
		}

		const open = skipSpace(code, cursor + name.length)

		if (code[open] !== '(') {
			return undefined
		}

		const close = closeOf(code, open)

		if (close < 0 || close >= end) {
			return undefined
		}

		calls.push({
			close,
			name,
			open,
		})
		cursor = close + 1
	}
}

function declarationOf(code: string, name: string): number | undefined {
	const declaration = new RegExp(
		`(?<![\\w$.])(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\s*(?::[^=]+)?=\\s*`,
	).exec(code)

	return declaration ? declaration.index + declaration[0].length : undefined
}

/** Where the expression starting at `at` ends: the first `,`/`;`/closing bracket at depth 0. */
function expressionEnd(code: string, at: number): number {
	let depth = 0

	for (let cursor = at; cursor < code.length; cursor += 1) {
		const character = code[cursor] ?? ''

		if (character === '=' && code[cursor + 1] === '>') {
			cursor += 1
			continue
		}

		if ('([{'.includes(character)) {
			depth += 1
		} else if (')]}'.includes(character)) {
			if (depth === 0) {
				return cursor
			}

			depth -= 1
		} else if (depth === 0 && (character === ',' || character === ';')) {
			return cursor
		} else if (
			depth === 0 &&
			character === '\n' &&
			/^\s*(?:export|const|let|var|function|class|import|type|interface)\b/.test(
				code.slice(cursor + 1, cursor + 40),
			)
		) {
			return cursor
		}
	}

	return code.length
}

function addEntries(root: Root, entries: ObjectEntry[]): Root | undefined {
	for (const entry of entries) {
		if (entry.key === undefined) {
			return undefined
		}

		root.set(entry.key, entry.value)
	}

	return root
}

/** The keys of the object schema the expression at `at` builds, or `undefined`. */
function rootOf(
	source: string,
	code: string,
	at: number,
	depth: number,
	seen: Set<string>,
): Root | undefined {
	const start = skipSpace(code, at)
	const end = expressionEnd(code, start)
	const head = code.slice(start, end)
	let root: Root | undefined
	let after: number
	const object = OBJECT_HEAD.exec(head)

	if (object) {
		const open = start + object[0].length - 1
		const brace = skipSpace(code, open + 1)
		const close = closeOf(code, open)

		if (code[brace] !== '{' || close < 0) {
			return undefined
		}

		root = addEntries(new Map(), objectEntries(source, code, brace))
		after = close + 1
	} else {
		const name = NAME.exec(head)?.[0]

		if (!name || seen.has(name) || depth >= MAX_DEPTH) {
			return undefined
		}

		const declared = declarationOf(code, name)

		if (declared === undefined) {
			return undefined
		}

		root = rootOf(
			source,
			code,
			declared,
			depth + 1,
			new Set([
				...seen,
				name,
			]),
		)
		after = start + name.length
	}

	const chain = chainFrom(code, after, end)

	if (!root || !chain) {
		return undefined
	}

	for (const call of chain) {
		if (KEEPS_KEYS.has(call.name)) {
			continue
		}

		const brace = skipSpace(code, call.open + 1)

		if (call.name !== 'extend' || code[brace] !== '{') {
			return undefined
		}

		root = addEntries(new Map(root), objectEntries(source, code, brace))

		if (!root) {
			return undefined
		}
	}

	return root
}

type Named = {
	name: string
	array: boolean
}

/**
 * The calls chained from `after` to `end` when every one keeps an entity and
 * nothing else follows them; `undefined` otherwise.
 */
function entityChain(
	code: string,
	after: number,
	end: number,
): Call[] | undefined {
	const chain = chainFrom(code, after, end)
	const last = chain?.at(-1)?.close ?? after - 1

	if (!chain || code.slice(last + 1, end).trim() !== '') {
		return undefined
	}

	return chain.every((call) => KEEPS_ENTITY.has(call.name)) ? chain : undefined
}

/** The entity a key's value names, when the value is a name and nothing else. */
function namedEntity(
	code: string,
	start: number,
	end: number,
): Named | undefined {
	const at = skipSpace(code, start)
	const text = code.slice(at, end)
	const array = ARRAY_HEAD.exec(text)

	if (array) {
		const open = at + array[0].length - 1
		const close = closeOf(code, open)

		if (close < 0 || close >= end) {
			return undefined
		}

		const inner = namedEntity(code, open + 1, close)

		if (!inner || !entityChain(code, close + 1, end)) {
			return undefined
		}

		return {
			array: true,
			name: inner.name,
		}
	}

	const name = NAME.exec(text)?.[0]

	if (!name || name === 'z') {
		return undefined
	}

	const chain = entityChain(code, at + name.length, end)

	if (!chain) {
		return undefined
	}

	return {
		array: chain.some((call) => call.name === 'array'),
		name,
	}
}

function camelOf(key: string): string {
	return key.replace(/_([a-z0-9])/g, (_, character: string) =>
		character.toUpperCase(),
	)
}

function stemOf(name: string): string {
	let stem = name

	for (;;) {
		const next = stem.replace(/(?<=.)(?:Response|Schema|Item|Result)$/, '')

		if (next === stem) {
			return stem
		}

		stem = next
	}
}

function singularsOf(word: string): string[] {
	if (/ies$/.test(word)) {
		return [
			word.replace(/ies$/, 'y'),
		]
	}

	if (/es$/.test(word)) {
		return [
			word.slice(0, -2),
			word.slice(0, -1),
		]
	}

	if (/s$/.test(word)) {
		return [
			word.slice(0, -1),
		]
	}

	return []
}

function endsWithWord(stem: string, word: string): boolean {
	if (word === '') {
		return false
	}

	return (
		stem === word ||
		stem.endsWith(`${word[0]?.toUpperCase() ?? ''}${word.slice(1)}`)
	)
}

/**
 * Whether `key: <value>` holds an entity named after the key.
 *
 * A `…Schema` is also how a field is named (`status: orderStatusSchema`,
 * `code: otpCodeSchema`), so when the project's entities are known — the
 * folders of `domains/<d>/src/entities/` — a `…Schema` counts only when its
 * stem is one of them (`partnerLocationSchema` → `partnerLocation`). A
 * contract's own view (`…Item`, `…Response`, `…Result`) or a bare name always
 * counts.
 */
export function isEntityKey(
	key: string,
	named: Named,
	entities: ReadonlySet<string> = new Set(),
): boolean {
	if (key === 'data') {
		return false
	}

	const stem = stemOf(named.name)
	const isFieldSchema =
		entities.size > 0 && /(?<=.)Schema$/.test(named.name) && !entities.has(stem)

	if (isFieldSchema) {
		return false
	}

	const word = camelOf(key)
	const words = named.array
		? [
				word,
				...singularsOf(word),
			]
		: [
				word,
			]

	return words.some((candidate) => endsWithWord(stem, candidate))
}

function literalText(
	source: string,
	value: [
		number,
		number,
	],
): string {
	return source
		.slice(value[0], value[1])
		.trim()
		.replace(/^['"`]|['"`]$/g, '')
}

function wrapperMessage(keys: string[]): string {
	const [first, ...rest] = keys
	const nested = rest.map((key) => `, ${key}: {...}`).join('')

	return `answers the resource wrapped in \`{ ${keys.join(', ')} }\` — a response is the resource itself at the root, its relations nested by name (\`{ ...${first}${nested} }\`), CTL-19; only GET profile is a composite`
}

/** The entity keys of a route's response when it is a wrapper, else `undefined`. */
export function wrappedKeys(
	source: string,
	code: string,
	at: number,
	entities: ReadonlySet<string> = new Set(),
): string[] | undefined {
	const root = rootOf(source, code, at, 0, new Set())

	if (!root) {
		return undefined
	}

	const keys = [
		...root.keys(),
	].filter((key) => !OUTCOME_KEYS.has(key))

	if (keys.length === 0) {
		return undefined
	}

	const everyEntity = keys.every((key) => {
		const value = root.get(key)
		const named = value ? namedEntity(code, value[0], value[1]) : undefined

		return named !== undefined && isEntityKey(key, named, entities)
	})

	return everyEntity ? keys : undefined
}

export const inlineResource: Check = {
	id: 'inline-resource',
	rules: [
		'CTL-19',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const contracts = context.files.filter(
			(file) => CONTRACT_FILE.test(file) && !NOT_SOURCE.test(file),
		)
		const entities = new Set(
			context.files.flatMap((file) => {
				const folder = ENTITY_FOLDER.exec(file)?.[1]

				return folder
					? [
							camelOf(folder.replace(/-/g, '_')),
						]
					: []
			}),
		)

		for (const file of contracts) {
			const source = await context.read(file)
			const { code } = scan(source)

			for (const call of code.matchAll(DEFINE_ROUTE)) {
				const brace = skipSpace(code, call.index + call[0].length)

				if (code[brace] !== '{') {
					continue
				}

				const entries = objectEntries(source, code, brace)
				const entry = (key: string) =>
					entries.find((candidate) => candidate.key === key)
				const response = entry('response')

				if (!response) {
					continue
				}

				const path = entry('path')
				const method = entry('method')
				const isProfile =
					path !== undefined &&
					method !== undefined &&
					literalText(source, path.value) === 'profile' &&
					literalText(source, method.value).toUpperCase() === 'GET'

				if (isProfile) {
					continue
				}

				const keys = wrappedKeys(source, code, response.value[0], entities)

				if (!keys) {
					continue
				}

				violations.push({
					file,
					line: lineOf(code, response.offset),
					message: wrapperMessage(keys),
					rule: 'CTL-19',
				})
			}
		}

		return conclude(
			'inline-resource',
			violations,
			contracts.length,
			'route contract(s)',
		)
	},
}
