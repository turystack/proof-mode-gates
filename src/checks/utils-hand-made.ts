import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { packageOf } from '@/checks/project-root.js'
import { isProjectSource, isTestFile } from '@/checks/project-source.js'
import { closeOf, scan, splitTopLevel } from '@/checks/source.js'

// turystack-proof:pattern-data — the shapes below are the patterns being looked for, not uses of them.

const LIBRARY = '@turystack/utils'

const PROJECT_PACKAGE = /^(?:apps|domains|packages)\//

/** Mocks, fixtures and the harness of the tests: not production code. */
const TEST_SIDE =
	/(?:^|\/)(?:__mocks__|mocks?|fixtures?|e2e|testing|tests?)\/|\.(?:mocks?|fixtures?|database-case)\.[cm]?tsx?$/

/** Names that say one thing: a function called so is the helper, rewritten. */
export const DISTINCT_HELPERS = [
	'assertNever',
	'clamp',
	'debounce',
	'isEqual',
	'isRecord',
	'mapValues',
	'mapWithConcurrency',
	'omitUndefined',
]

/** Names other functions carry too: the helper is the one that takes a list or is generic. */
export const LIST_HELPERS = [
	'chunk',
	'compact',
	'countBy',
	'difference',
	'groupBy',
	'intersection',
	'keyBy',
	'maxBy',
	'minBy',
	'omit',
	'partition',
	'range',
	'sortBy',
	'sum',
	'sumBy',
	'unique',
	'uniqueBy',
]

/** Names a screen gives its handlers (`pick(spot)`, `toggle(keys)`): only a generic one is the helper. */
export const HANDLER_HELPERS = [
	'once',
	'pick',
	'toggle',
]

const TAKES_A_LIST =
	/^(?:readonly\s[\s\S]*|[\s\S]*\[\]|(?:Readonly)?(?:Array|Set|Record)\s*<[\s\S]*|Iterable\s*<[\s\S]*)$/

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

type Range = [
	number,
	number,
]

type Call = {
	arguments: Range[]
	close: number
	open: number
}

type Arrow = {
	body: string
	/** Each parameter without its type: `item`, `[key, value]`. */
	parameters: string[]
}

export type HandMadeHelper = {
	/** What is written, as the message opens. */
	found: string
	helper: string
	/** What the exchange changes, when it is not word for word. */
	note?: string
	offset: number
	/** The call to write in its place. */
	use: string
}

/** The call whose name ends at `at`, its type arguments skipped. */
function callAt(code: string, at: number): Call | undefined {
	const start = at + (/^\s*/.exec(code.slice(at, at + 200))?.[0].length ?? 0)
	const generic = code[start] === '<' ? closeOf(code, start) : start - 1

	if (code[start] === '<' && generic === -1) {
		return undefined
	}

	const open =
		generic +
		1 +
		(/^\s*/.exec(code.slice(generic + 1, generic + 201))?.[0].length ?? 0)
	const close = code[open] === '(' ? closeOf(code, open) : -1

	return close === -1
		? undefined
		: {
				arguments: splitTopLevel(code, open + 1, close),
				close,
				open,
			}
}

/** Every call `pattern` names, with the offset where the name starts. */
function callsNamed(
	code: string,
	pattern: RegExp,
): Array<
	Call & {
		offset: number
	}
> {
	return [
		...code.matchAll(pattern),
	].flatMap((match) => {
		const call = callAt(code, match.index + match[0].length)

		return call
			? [
					{
						...call,
						offset: match.index,
					},
				]
			: []
	})
}

/** A parameter without its type and default: `item: Item` → `item`. */
function bareParameter(text: string): string {
	const trimmed = text.trim()
	const pattern = trimmed.startsWith('[') || trimmed.startsWith('{')

	return pattern
		? trimmed.slice(0, closeOf(trimmed, 0) + 1)
		: (/^[\w$]+/.exec(trimmed)?.[0] ?? trimmed)
}

/** An arrow whose body is one expression; a block or an `async` one is not read. */
function arrowOf(text: string): Arrow | undefined {
	const code = text.trim()
	const single = /^([A-Za-z_$][\w$]*)\s*=>\s*/.exec(code)

	if (single) {
		const body = code.slice(single[0].length).trim()

		return body.startsWith('{')
			? undefined
			: {
					body,
					parameters: [
						single[1] ?? '',
					],
				}
	}

	const close = code.startsWith('(') ? closeOf(code, 0) : -1
	const head = /^\s*(?::[^=]*)?=>\s*/.exec(code.slice(close + 1))

	if (close === -1 || !head) {
		return undefined
	}

	const body = code.slice(close + 1 + head[0].length).trim()

	return body.startsWith('{')
		? undefined
		: {
				body,
				parameters: splitTopLevel(code, 1, close).map(([start, end]) =>
					bareParameter(code.slice(start, end)),
				),
			}
}

/** The arrow a call receives as its one argument. */
function onlyArrow(code: string, call: Call): Arrow | undefined {
	const [argument, ...others] = call.arguments

	return argument && others.length === 0
		? arrowOf(code.slice(...argument))
		: undefined
}

/** The elements of an array literal or pattern, holes kept: `[, value]` → `['', 'value']`. */
function elementsOf(text: string): string[] | undefined {
	const literal = text.replace(/\s+as\s+const$/, '')
	const whole =
		literal.startsWith('[') && closeOf(literal, 0) === literal.length - 1

	return whole
		? splitTopLevel(literal, 1, literal.length - 1).map(([start, end]) =>
				literal.slice(start, end).trim(),
			)
		: undefined
}

/** The names of the calls a chain makes before `at`: `value.split(',').map(trim)` → `map`, `split`. */
function callsBefore(code: string, at: number): string[] {
	const names: string[] = []
	let end = at

	while (true) {
		const before = code.slice(0, end).trimEnd()

		if (!before.endsWith(')')) {
			return names
		}

		let depth = 0
		let open = before.length - 1

		for (; open >= 0; open -= 1) {
			depth += ')]}'.includes(before[open] ?? '') ? 1 : 0
			depth -= '([{'.includes(before[open] ?? '') ? 1 : 0

			if (depth === 0) {
				break
			}
		}

		const name = /\.\s*([\w$]+)\s*$/.exec(before.slice(0, Math.max(open, 0)))

		if (!name) {
			return names
		}

		names.push(name[1] ?? '')
		end = name.index
	}
}

/** `.filter((item, index, all) => all.indexOf(item) === index)`. */
function handMadeUniqueByIndex(code: string): HandMadeHelper[] {
	return callsNamed(code, /\.\s*filter\b/g).flatMap((call) => {
		const arrow = onlyArrow(code, call)
		const [item = '', index = ''] = arrow?.parameters ?? []
		const [, sought, position] =
			/^[\w$.\s]+\.\s*indexOf\s*\(\s*([\w$]+)\s*\)\s*===?\s*([\w$]+)$/.exec(
				arrow?.body ?? '',
			) ?? []
		const keepsFirst =
			IDENTIFIER.test(item) &&
			IDENTIFIER.test(index) &&
			sought === item &&
			position === index

		return keepsFirst
			? [
					{
						found: 'a `.filter` by `indexOf` that drops the repeats',
						helper: 'unique',
						offset: call.offset,
						use: 'unique(list)',
					},
				]
			: []
	})
}

/** `[...new Set(list)]` and `Array.from(new Set(list))`. */
function handMadeUnique(code: string): HandMadeHelper[] {
	return callsNamed(code, /\bnew\s+Set\b/g).flatMap((call) => {
		const before = code.slice(0, call.offset).trimEnd()
		const after = code.slice(call.close + 1)
		const spread = /\[\s*\.\.\.$/.test(before) && /^\s*,?\s*\]/.test(after)
		const copied =
			/\bArray\s*\.\s*from\s*\($/.test(before) && /^\s*,?\s*\)/.test(after)
		const written = spread ? '[...new Set(…)]' : 'Array.from(new Set(…))'

		return call.arguments.length === 1 && (spread || copied)
			? [
					{
						found: `\`${written}\``,
						helper: 'unique',
						offset: call.offset,
						use: 'unique(list)',
					},
				]
			: []
	})
}

/** `.filter(Boolean)`, `.filter((item) => !!item)`, `.filter((item) => item !== null)`. */
function handMadeCompact(code: string): HandMadeHelper[] {
	return callsNamed(code, /\.\s*filter\b/g).flatMap((call) => {
		const [argument, ...others] = call.arguments
		const text =
			argument && others.length === 0 ? code.slice(...argument).trim() : ''
		const arrow = arrowOf(text)
		const [item = ''] = arrow?.parameters ?? []
		const asksTruth =
			text === 'Boolean' ||
			(arrow?.parameters.length === 1 &&
				IDENTIFIER.test(item) &&
				[
					`!!${item}`,
					`Boolean(${item})`,
				].includes(arrow.body.replace(/\s/g, '')))

		if (asksTruth) {
			// The pieces of a `split` are never missing: only `''` leaves, and `compact` keeps it.
			return callsBefore(code, call.offset).includes('split')
				? []
				: [
						{
							found: '`.filter(Boolean)`',
							helper: 'compact',
							note: "it drops `null` and `undefined` only, while `.filter(Boolean)` also drops `0`, `''` and `false`: a value that may be one of them becomes `undefined` first",
							offset: call.offset,
							use: 'compact(list)',
						},
					]
		}

		const isPresence =
			arrow?.parameters.length === 1 &&
			IDENTIFIER.test(item) &&
			arrow.body.split('&&').every((test) =>
				[
					`${item}!==null`,
					`${item}!==undefined`,
					`${item}!=null`,
					`${item}!=undefined`,
				].includes(test.replace(/\s/g, '')),
			)

		return isPresence
			? [
					{
						found: 'a `.filter` that drops the missing values',
						helper: 'compact',
						note: 'it drops `null` and `undefined`, both',
						offset: call.offset,
						use: 'compact(list)',
					},
				]
			: []
	})
}

/** The text outside every bracket: `total + (a ? b : c)` → `total + ( )`. */
function outsideBrackets(text: string): string {
	let depth = 0
	let out = ''

	for (const character of text) {
		depth -= ')]}'.includes(character) ? 1 : 0
		out += depth === 0 ? character : ' '
		depth += '([{'.includes(character) ? 1 : 0
	}

	return out
}

/** `.reduce((total, line) => total + line.amount, 0)`. */
function handMadeSum(code: string): HandMadeHelper[] {
	return callsNamed(code, /\.\s*reduce\b/g).flatMap((call) => {
		const [callback, initial, ...others] = call.arguments
		const startsAtZero =
			initial !== undefined &&
			others.length === 0 &&
			code.slice(...initial).trim() === '0'
		const arrow =
			callback && startsAtZero ? arrowOf(code.slice(...callback)) : undefined
		const [total = '', item = ''] = arrow?.parameters ?? []

		if (arrow?.parameters.length !== 2 || !IDENTIFIER.test(total)) {
			return []
		}

		const added = new RegExp(
			`^${total.replace(/\$/g, '\\$&')}\\s*\\+(?!\\+)\\s*([\\s\\S]+)$`,
		).exec(arrow.body)?.[1]
		const usesTotal = added?.split(/[^\w$]+/).includes(total) ?? true
		// `total + a ? b : c` and `total + a > b` are not a sum of one value per item.
		const isAnotherQuestion = /\?(?![.?])|&&|\|\||[<>]|==|!=/.test(
			outsideBrackets(added ?? '').replaceAll('??', ''),
		)

		if (usesTotal || isAnotherQuestion) {
			return []
		}

		const addsTheItem = added === item

		return [
			{
				found: 'a `.reduce` from 0 that only adds',
				helper: addsTheItem ? 'sum' : 'sumBy',
				offset: call.offset,
				use: addsTheItem ? 'sum(list)' : 'sumBy(list, (item) => item.amount)',
			},
		]
	})
}

/** `Object.fromEntries(Object.entries(x).map(…))` that keeps the keys, or drops the `undefined`. */
function handMadeRecord(code: string): HandMadeHelper[] {
	return callsNamed(code, /\bObject\s*\.\s*fromEntries\b/g).flatMap((call) => {
		const [argument, ...others] = call.arguments
		const text =
			argument && others.length === 0 ? code.slice(...argument).trim() : ''
		const entries = /^Object\s*\.\s*entries/.exec(text)
		const source = entries ? callAt(text, entries[0].length) : undefined
		const step = source
			? /^\s*\.\s*(filter|map)\b/.exec(text.slice(source.close + 1))
			: undefined
		const change =
			source && step
				? callAt(text, source.close + 1 + step[0].length)
				: undefined
		const arrow =
			change?.close === text.length - 1 ? onlyArrow(text, change) : undefined
		const names =
			arrow?.parameters.length === 1
				? elementsOf(arrow.parameters[0] ?? '')
				: undefined

		if (!arrow || !names) {
			return []
		}

		const [key = '', value = ''] = names

		if (step?.[1] === 'filter') {
			return IDENTIFIER.test(value) &&
				arrow.body.replace(/\s/g, '') === `${value}!==undefined`
				? [
						{
							found: 'an object rebuilt without its `undefined` keys',
							helper: 'omitUndefined',
							offset: call.offset,
							use: 'omitUndefined(record)',
						},
					]
				: []
		}

		const pair = elementsOf(arrow.body)
		const keepsKey =
			IDENTIFIER.test(key) && pair?.length === 2 && pair[0] === key

		return keepsKey
			? [
					{
						found: 'an object rebuilt with the same keys and other values',
						helper: 'mapValues',
						offset: call.offset,
						use: 'mapValues(record, (value, key) => …)',
					},
				]
			: []
	})
}

/** `new Map(list.map((item) => [item.key, item]))`. */
function handMadeKeyBy(code: string): HandMadeHelper[] {
	return callsNamed(code, /\bnew\s+Map\b/g).flatMap((call) => {
		const [argument, ...others] = call.arguments

		if (!argument || others.length > 0) {
			return []
		}

		const text = code.slice(...argument).trim()
		const last = callsNamed(text, /\.\s*map\b/g).find(
			({ close }) => close === text.length - 1,
		)
		const arrow = last ? onlyArrow(text, last) : undefined
		const [item = ''] = arrow?.parameters ?? []
		const pair = arrow ? elementsOf(arrow.body) : undefined
		const isKeyed =
			arrow?.parameters.length === 1 &&
			IDENTIFIER.test(item) &&
			pair?.length === 2 &&
			pair[1] === item

		if (!isKeyed) {
			return []
		}

		const onlyValues = /^\s*\.\s*values\s*\(/.test(code.slice(call.close + 1))

		return [
			onlyValues
				? {
						found: 'a `Map` built to drop the repeats of a key',
						helper: 'uniqueBy',
						note: 'it keeps the first of each key, not the last',
						offset: call.offset,
						use: 'uniqueBy(list, (item) => item.key)',
					}
				: {
						found: 'a `Map` of a list by a key',
						helper: 'keyBy',
						offset: call.offset,
						use: 'keyBy(list, (item) => item.key)',
					},
		]
	})
}

/** A function of the project with the name, and the shape, of a helper. */
function handMadeByName(code: string): HandMadeHelper[] {
	const found = new Map<string, HandMadeHelper>()
	const declarations = code.matchAll(
		/(?<![\w$.])(?:function\s+([\w$]+)|(?:const|let)\s+([\w$]+)\s*=\s*(?:async\s+)?(?:function\b\s*[\w$]*)?)\s*(?=[<(])/g,
	)

	for (const match of declarations) {
		const name = match[1] ?? match[2] ?? ''
		const at = match.index + match[0].length
		const list = callAt(code, at)

		if (!list) {
			continue
		}

		const after = code.slice(list.close + 1, list.close + 400)
		const isFunction =
			/\bfunction\b/.test(match[0]) || /^\s*(?::[^;{}=]*)?=>/.test(after)
		const generic = code[at] === '<'
		const [first] = list.arguments
		const type = first
			? /^\s*(?:\.\.\.)?\s*[\w$]+\??\s*:\s*([\s\S]+)$/
					.exec(code.slice(...first))?.[1]
					?.trim()
			: undefined
		const takesList = type !== undefined && TAKES_A_LIST.test(type)
		const isHelper =
			DISTINCT_HELPERS.includes(name) ||
			(LIST_HELPERS.includes(name) && (generic || takesList)) ||
			(HANDLER_HELPERS.includes(name) && generic)

		if (isFunction && isHelper && !found.has(name)) {
			found.set(name, {
				found: `a \`${name}\` of the project`,
				helper: name,
				note: 'one that does something else says so in its name',
				offset: match.index,
				use: name,
			})
		}
	}

	return [
		...found.values(),
	]
}

/** Every helper of the library `source` writes by hand; comments and strings are not read. */
export function handMadeHelpers(source: string): HandMadeHelper[] {
	const { code } = scan(source)

	return [
		handMadeUnique,
		handMadeUniqueByIndex,
		handMadeCompact,
		handMadeSum,
		handMadeRecord,
		handMadeKeyBy,
		handMadeByName,
	]
		.flatMap((read) => read(code))
		.sort((left, right) => left.offset - right.offset)
}

/** The manifest of the file's package when it does not declare the library. */
async function manifestWithoutLibrary(
	context: CheckContext,
	file: string,
): Promise<string | undefined> {
	const owner = packageOf(context, file)
	const manifest = owner ? `${owner}/package.json` : 'package.json'
	const declares =
		context.files.includes(manifest) &&
		(await context.read(manifest)).includes(`"${LIBRARY}"`)

	return declares ? undefined : manifest
}

/**
 * Backend `PRJ-22` — a generic helper comes from `@turystack/utils`.
 *
 * It reads the production code of `apps/`, `domains/` and `packages/`, both
 * layers, and refuses only the shapes that can be nothing else. A project
 * without the dependency is refused too: the message says where to add it.
 *
 * Limits: a loop that groups, counts or splits a list, a callback with a block
 * body, and a sort are not read.
 */
export const utilsHandMade: Check = {
	id: 'utils-hand-made',
	rules: [
		'PRJ-22',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter(
			(file) =>
				PROJECT_PACKAGE.test(file) &&
				isProjectSource(context, file) &&
				!isTestFile(file) &&
				!TEST_SIDE.test(file),
		)

		for (const file of files) {
			const source = await context.read(file)
			const helpers = handMadeHelpers(source)

			if (helpers.length === 0) {
				continue
			}

			const manifest = await manifestWithoutLibrary(context, file)
			const origin = manifest
				? `from \`${LIBRARY}\` (add it to \`${manifest}\`)`
				: `from \`${LIBRARY}\``

			for (const { found, note, offset, use } of helpers) {
				violations.push({
					file,
					line: lineOf(source, offset),
					message: `${found} — \`${use}\` ${origin}${note ? `; ${note}` : ''}`,
					rule: 'PRJ-22',
				})
			}
		}

		return conclude(
			'utils-hand-made',
			violations,
			files.length,
			'source file(s)',
		)
	},
}
