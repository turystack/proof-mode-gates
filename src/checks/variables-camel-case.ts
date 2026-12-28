import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { continuesAcrossNewline, type Declaration } from '@/checks/naming.js'
import { camelFromSnake, isProjectSource } from '@/checks/project-source.js'
import {
	closeOf,
	readDecorators,
	scan,
	skipSpace,
	splitTopLevel,
} from '@/checks/source.js'

/** `product_limit`: lowercase words joined by `_`. `UPPER_CASE` and `_private` are not. */
const SNAKE_CASE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/

/** A name with a `_` inside, in any case after its first letter: `store_ID` too. */
const UNDERSCORED = /^[a-z][A-Za-z0-9]*(_[A-Za-z0-9]+)+$/

/** `store_id` and `store_ID` → `storeId`; `totalBRL_net` → `totalBRLNet`. */
const camelOf = (name: string) =>
	camelFromSnake(
		name.replace(/_[A-Z0-9]+(?=_|$)/g, (word) => word.toLowerCase()),
	).replaceAll('_', '')

/** The keyword of a declaration — never the `const` of `as const`, nor a member's name. */
const VARIABLE_KEYWORD = /(?<![\w$.]|\bas\s+)(?:const|let|var)(?=\s|[[{])/g

/** What follows a further declarator of the same statement: `let a = 1, b = 2`. */
const AFTER_DECLARATOR = /^\s*(?:=(?![=>])|!?:|[,;]|$)|^[^\S\n]*\n(?!\s*>)/

/** A pattern has a type or a value; a generic's `{ … }` argument has neither. */
const AFTER_PATTERN = /^\s*(?:=(?![=>])|:)/

/** Words whose parenthesis holds an expression, not a parameter list. */
const EXPRESSION_KEYWORDS = new Set([
	'await',
	'for',
	'if',
	'return',
	'switch',
	'typeof',
	'while',
	'with',
])

export type BoundName = Declaration & {
	kind: 'parameter' | 'variable'
	/** A key an object pattern takes out of a record, renamed or not. */
	taken: boolean
}

/** The key an object pattern's entry opens with, quoted or not: `store_id`, `'store_id'`. */
function keyAt(source: string, at: number): string | undefined {
	return /^(['"]?)([\w$]+)\1/.exec(source.slice(at, at + 200))?.[2]
}

/** Every name the binding at `[start, end)` declares, and every snake_case key it takes, at any depth. */
function bindingNames(
	source: string,
	code: string,
	start: number,
	end: number,
	kind: BoundName['kind'],
): BoundName[] {
	const at = skipSpace(code, start)
	const opensPattern = code[at] === '{' || code[at] === '['

	if (!opensPattern) {
		const name = /^[A-Za-z_$][\w$]*/.exec(code.slice(at, end))?.[0]

		return name === undefined
			? []
			: [
					{
						kind,
						name,
						offset: at,
						taken: false,
					},
				]
	}

	const close = closeOf(code, at)

	if (close === -1) {
		return []
	}

	const object = code[at] === '{'

	return splitTopLevel(code, at + 1, close).flatMap(([from, to]) => {
		const first = skipSpace(code, from)

		if (code.startsWith('...', first)) {
			return bindingNames(source, code, first + 3, to, kind)
		}

		if (!object) {
			return bindingNames(source, code, first, to, kind)
		}

		// A computed key (`[key]: local`) is an expression: the name follows its `]`.
		const computed = code[first] === '['
		const keyEnd = computed ? closeOf(code, first) + 1 : first
		const separator = keyEnd + code.slice(keyEnd, to).search(/[:=]/)
		const renamed = separator >= keyEnd && code[separator] === ':'
		const key = computed ? undefined : keyAt(source, first)
		const local = renamed ? skipSpace(code, separator + 1) : first
		const nested = code[local] === '{' || code[local] === '['
		const takesKey = key !== undefined && SNAKE_CASE.test(key)
		const taken: BoundName[] = takesKey
			? [
					{
						kind,
						name: key,
						offset: first,
						taken: true,
					},
				]
			: []

		return takesKey && !nested
			? taken
			: [
					...taken,
					...bindingNames(source, code, local, to, kind),
				]
	})
}

/** Where the binding at `at` ends: past its name, or past its pattern's bracket. */
function bindingEnd(code: string, at: number): number {
	const opensPattern = code[at] === '{' || code[at] === '['

	if (opensPattern) {
		const close = closeOf(code, at)

		return close === -1 ? code.length : close + 1
	}

	return at + (/^[\w$]*/.exec(code.slice(at, at + 200))?.[0].length ?? 0)
}

/** The offset of the next declarator of the statement, or `undefined` at its end. */
function nextDeclarator(code: string, from: number): number | undefined {
	let annotation = /^\s*!?:/.test(code.slice(from, from + 40))
	let angles = 0
	let at = from

	while (at < code.length) {
		const character = code[at]
		const opens = '([{'.includes(character)

		if (opens) {
			const close = closeOf(code, at)

			if (close === -1) {
				return undefined
			}

			at = close + 1
			continue
		}

		if (character === '=' && code[at + 1] === '>') {
			at += 2
			continue
		}

		if (annotation && character === '=') {
			annotation = false
		} else if (annotation && character === '<') {
			angles += 1
		} else if (annotation && character === '>') {
			angles -= 1
		}

		const closes = ')]};'.includes(character)
		const lineEnds = character === '\n' && !continuesAcrossNewline(code, at)

		if (closes || lineEnds) {
			return undefined
		}

		if (character === ',' && (!annotation || angles === 0)) {
			const next = skipSpace(code, at + 1)
			const end = bindingEnd(code, next)
			const pattern = '{['.includes(code[next] ?? ' ')
			const follows = pattern ? AFTER_PATTERN : AFTER_DECLARATOR
			const declares = end > next && follows.test(code.slice(end))

			if (declares) {
				return next
			}
		}

		at += 1
	}

	return undefined
}

/** What every `const`, `let` and `var` of the file declares, each declarator of the statement. */
function variableNames(source: string, code: string): BoundName[] {
	const names: BoundName[] = []

	for (const match of code.matchAll(VARIABLE_KEYWORD)) {
		let at: number | undefined = skipSpace(code, match.index + match[0].length)

		while (at !== undefined) {
			const end = bindingEnd(code, at)

			names.push(...bindingNames(source, code, at, end, 'variable'))
			at = nextDeclarator(code, end)
		}
	}

	return names
}

/** Do the parentheses at `[open, close]` hold parameters, whatever their elements look like? */
function isParameterList(code: string, open: number, close: number): boolean {
	const before = code.slice(Math.max(0, open - 200), open).trimEnd()
	const after = code.slice(close + 1, close + 400)
	const callee = /([\w$]+)\s*(?:<[^()]*>)?$/.exec(before)?.[1]
	const declared = /\bfunction\s*\*?\s*[\w$]*\s*(?:<[^()]*>)?$/.test(before)
	const annotated = /^\s*:[^;{}=]*=>/.test(after)
	const opensExpression = /[=(,:[{]$|\basync$/.test(before)
	const arrow = /^\s*=>/.test(after) || (annotated && opensExpression)
	const named = callee !== undefined && !EXPRESSION_KEYWORDS.has(callee)
	const method = named && /^\s*\{/.test(after)

	return declared || arrow || method
}

/**
 * Every parameter of the file: of a function, a method, a constructor, a
 * callback, and of a signature inside a type.
 *
 * An element written `name: Type` or `{ … }: Type` between parentheses is a
 * parameter wherever it stands — an argument of a call cannot be. One without
 * a type counts only where a body or an arrow follows the list.
 */
function parameterNames(source: string, code: string): BoundName[] {
	const names: BoundName[] = []

	for (const match of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=>/g)) {
		names.push({
			kind: 'parameter',
			name: match[1],
			offset: match.index,
			taken: false,
		})
	}

	for (const match of code.matchAll(/\(/g)) {
		const open = match.index
		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		const list = isParameterList(code, open, close)

		for (const [start, end] of splitTopLevel(code, open + 1, close)) {
			const [, decorated] = readDecorators(source, code, start)
			const modifiers =
				/^\s*(?:(?:public|private|protected|readonly|override)\s+)*(?:\.\.\.)?/.exec(
					code.slice(decorated, end),
				)?.[0].length ?? 0
			const at = skipSpace(code, decorated + modifiers)
			const after = bindingEnd(code, at)
			const rest = code.slice(after, end)
			const typed = after > at && /^\s*\??:/.test(rest)
			const defaulted = /^\s*=(?![=>])/.test(rest)
			// `<A, { … }>` splits on the comma of its generic: what follows is a `>`.
			const bare = rest.trim() === ''
			const method =
				defaulted && /^\s*:[^;{}=]*\{/.test(code.slice(close + 1, close + 400))

			if (typed || method || (list && (bare || defaulted))) {
				names.push(...bindingNames(source, code, at, after, 'parameter'))
			}
		}
	}

	return names
}

/** Every name the file binds — variables and parameters — and every key a pattern takes. */
export function boundNames(source: string): BoundName[] {
	const { code } = scan(source)

	return [
		...variableNames(source, code),
		...parameterNames(source, code),
	].sort((left, right) => left.offset - right.offset)
}

/**
 * Backend `PRJ-20` — a variable and a parameter are camelCase, and a snake_case
 * key is read where it lives, never destructured: not renamed, and not beside a
 * rest, since `omit(input, ['partner_id'])` drops a key from a record.
 *
 * It reads production code and tests of both layers. An object key, a type's
 * member and a property access are the data's own spelling and are never read.
 *
 * Limits: an assignment pattern (`({ store_id } = order)`) is not read, nor is
 * a parameter with neither type nor default whose method declares what it
 * returns.
 */
export const variablesCamelCase: Check = {
	id: 'variables-camel-case',
	rules: [
		'PRJ-20',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => isProjectSource(context, file))

		for (const file of files) {
			const source = await context.read(file)

			for (const { kind, name, offset, taken } of boundNames(source)) {
				const isUnderscored = UNDERSCORED.test(name)

				if (!isUnderscored) {
					continue
				}

				const message = taken
					? `the key \`${name}\` is destructured — read it from its record (\`record.${name}\`), never take it out; to drop it from the record, \`omit(record, ['${name}'])\` of \`@turystack/utils\``
					: `the ${kind} \`${name}\` is snake_case — call it \`${camelOf(name)}\`; snake_case stays only in a key of data (\`{ ${name}: ${camelOf(name)} }\`)`

				violations.push({
					file,
					line: lineOf(source, offset),
					message,
					rule: 'PRJ-20',
				})
			}
		}

		return conclude(
			'variables-camel-case',
			violations,
			files.length,
			'source file(s)',
		)
	},
}
