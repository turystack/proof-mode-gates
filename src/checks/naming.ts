import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	isContractSchema,
	isReactUiProject,
	projectName,
} from '@/checks/project-root.js'
import {
	camelFromSnake,
	isProjectSource,
	pascalFromKebab,
	ruleFor,
	upperFirst,
	wordsOf,
} from '@/checks/project-source.js'
import {
	classesOf,
	closeOf,
	parametersOf,
	rootName,
	scan,
	splitTopLevel,
} from '@/checks/source.js'

/**
 * The naming and reading laws of the acme review (owner, 2026-11-08).
 *
 * Each of them was a sentence in a skill, bound to `manual`, and each was
 * broken in the first generated project: a call inside an `if`, a dependency
 * injected as `clock`, a component called `NameSetting`, `'acme is healthy'`.
 * A law nobody checks is a law the next generator forgets, so each one here is
 * the mechanical half of a law the skills name.
 */

const KEYWORDS_BEFORE_PARENTHESIS = new Set([
	'as',
	'await',
	'catch',
	'extends',
	'for',
	'function',
	'if',
	'in',
	'infer',
	'instanceof',
	'keyof',
	'new',
	'of',
	'readonly',
	'return',
	'satisfies',
	'switch',
	'typeof',
	'void',
	'while',
	'yield',
])

/** Offset of the bracket opening the one closing at `close`, in scanned code. */
export function openOf(code: string, close: number): number {
	const pairs: Record<string, string> = {
		')': '(',
		']': '[',
		'}': '{',
	}
	const closing = code[close]
	const opening = pairs[closing]

	if (!opening) {
		return -1
	}

	let depth = 0

	for (let at = close; at >= 0; at -= 1) {
		const character = code[at]
		const isClosing = ')]}'.includes(character)
		const isOpening = '([{'.includes(character)

		if (isClosing) {
			depth += 1
		} else if (isOpening) {
			depth -= 1

			if (depth === 0) {
				return at
			}
		}
	}

	return -1
}

const OPERAND_KEYWORDS = new Set([
	'case',
	'do',
	'else',
	'return',
	'throw',
	'yield',
])

/**
 * Does the expression go on past the newline at `newline`? Without semicolons
 * a newline ends a statement unless the line before ends in an operator or the
 * line after opens with one (`.`, `?.`, `&&`, `||`, `?`, `:`, a closing bracket).
 */
export function continuesAcrossNewline(code: string, newline: number): boolean {
	const before = code.slice(0, newline).trimEnd()
	const after = code.slice(newline + 1).trimStart()
	const last = before.at(-1) ?? ''
	const operatorBefore = '&|=(,?:!+-*/<>[{'.includes(last)
	const operatorAfter = /^(?:\.|\?|:|&&|\|\||\)|\]|\})/.test(after)

	return operatorBefore || operatorAfter
}

/**
 * Where the operand ending just before `end` starts: walking back over
 * balanced brackets, it stops at what cannot be inside one expression — an
 * open bracket, a comma, an assignment, an arrow, another logical operator,
 * a ternary's `?`/`:`, or `return`.
 */
export function operandStart(code: string, end: number): number {
	let at = end - 1

	while (at >= 0) {
		const character = code[at]
		const previous = code[at - 1]
		const next = code[at + 1]

		const newline = character === '\n'
		const continues = newline ? continuesAcrossNewline(code, at) : true

		if (!continues) {
			return at + 1
		}

		const closingBracket = ')]}'.includes(character)

		if (closingBracket) {
			const opening = openOf(code, at)

			if (opening === -1) {
				return at + 1
			}

			at = opening - 1
			continue
		}

		// `a.get(b)?.c` is one operand: the `?` of an optional chain is not a
		// ternary's, and stopping at it left the call before it unread.
		const optionalChain =
			character === '?' && next === '.' && !/\d/.test(code[at + 2] ?? '')

		if (optionalChain) {
			at -= 1
			continue
		}

		const separator = '([{,;?:'.includes(character)

		if (separator) {
			return at + 1
		}

		if (character === '>' && previous === '=') {
			return at + 1
		}

		if (character === '=') {
			const partOfComparison = '=!<>'.includes(previous)
			const comparison = partOfComparison || next === '='

			if (!comparison) {
				return at + 1
			}

			at -= 1
			continue
		}

		const logical =
			(character === '&' && previous === '&') ||
			(character === '|' && previous === '|')

		if (logical) {
			return at + 1
		}

		const wordCharacter = /[\w$]/.test(character)

		if (wordCharacter) {
			const before = code.slice(0, at + 1)
			const start = at + 1 - (/[\w$]+$/.exec(before)?.[0].length ?? 1)

			const word = code.slice(start, at + 1)
			const keyword = OPERAND_KEYWORDS.has(word)

			if (keyword) {
				return at + 1
			}

			at = start - 1
			continue
		}

		at -= 1
	}

	return 0
}

/** Is the `?` at `at` a ternary's — not `?.`, `??`, or an optional `x?:`/`x?)`? */
export function isTernary(code: string, at: number): boolean {
	const next = code[at + 1]
	const previous = code[at - 1]
	const decimal = /\d/.test(code[at + 2] ?? '')
	const optionalChain = next === '.' && !decimal
	const nullish = next === '?' || previous === '?'

	if (optionalChain || nullish) {
		return false
	}

	let depth = 0
	let pending = 0

	for (let index = at + 1; index < code.length; index += 1) {
		const character = code[index]

		if (character === '=' && code[index + 1] === '>') {
			index += 1
			continue
		}

		const openingBracket = '([{'.includes(character)
		const closingBracket = ')]}'.includes(character)

		if (openingBracket) {
			depth += 1
			continue
		}

		if (closingBracket) {
			if (depth === 0) {
				return false
			}

			depth -= 1
			continue
		}

		if (depth > 0) {
			continue
		}

		if (character === ';' || character === ',') {
			return false
		}

		const innerTernary =
			character === '?' &&
			code[index + 1] !== '.' &&
			code[index + 1] !== '?' &&
			code[index - 1] !== '?'

		if (innerTernary) {
			pending += 1
			continue
		}

		if (character === ':') {
			const directlyAfter = index === at + 1

			if (directlyAfter) {
				return false
			}

			if (pending === 0) {
				return true
			}

			pending -= 1
		}
	}

	return false
}

/** Offsets of every `await` in `[from, to)` of scanned code. */
function awaitsIn(code: string, from: number, to: number): number[] {
	return [
		...code.slice(from, to).matchAll(/(?<![\w$.])await\b/g),
	].map((match) => from + match.index)
}

/** Where a ternary's test starts: past every operand of the `&&`/`||` chain before the `?`. */
function testStart(code: string, question: number): number {
	let from = operandStart(code, question)

	while (true) {
		const operator = code.slice(0, from).search(/(?:&&|\|\|)\s*$/)

		if (operator === -1) {
			return from
		}

		from = operandStart(code, operator)
	}
}

/** The `[from, to)` ranges of scanned code that are conditions. */
export function conditionRanges(code: string): Array<
	[
		number,
		number,
	]
> {
	const ranges: Array<
		[
			number,
			number,
		]
	> = []

	for (const match of code.matchAll(/\b(?:if|while)\s*\(/g)) {
		const open = match.index + match[0].length - 1
		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		ranges.push([
			open + 1,
			close,
		])
	}

	for (const match of code.matchAll(/\?/g)) {
		const at = match.index
		const ternary = isTernary(code, at)

		if (!ternary) {
			continue
		}

		ranges.push([
			testStart(code, at),
			at,
		])
	}

	// A `for` header and a `switch` discriminant are not on the law's list: a
	// ternary inside them is not a condition of it.
	const headers: Array<
		[
			number,
			number,
		]
	> = []

	for (const match of code.matchAll(/\b(?:for|switch)\s*(?:await\s*)?\(/g)) {
		const open = match.index + match[0].length - 1
		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		headers.push([
			open + 1,
			close,
		])
	}

	return ranges.filter(([from, to]) => {
		const insideHeader = headers.some(
			([start, end]) => from >= start && to <= end,
		)

		return !insideHeader
	})
}

/**
 * `PRJ-7` (backend) / `STR-5` (frontend) — no awaited call inside a condition.
 *
 * `if (!(await otp.verifyCode(input.code)))` hides work in the test: a query, a
 * request, a moment where another writer gets in. Named first —
 * `const valid = await otpService.verifyCode(input.code)` — the step is a line
 * of its own and the condition reads as the decision it is (Fowler: Extract
 * Variable). A question already named by its method (`user.isActive()`,
 * `seats.has(id)`) reads in place and is not a finding. Every condition
 * counts: `if`, `while` and a ternary's test. An `&&` that only spares the call
 * (`const paid = open && (await charge())`) already names the result, and a
 * `for` header and a `switch` discriminant are not on the law's list.
 */
export const callInCondition: Check = {
	id: 'call-in-condition',
	rules: [
		'PRJ-7',
		'STR-5',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => isProjectSource(context, file))

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)
			const seen = new Set<number>()

			// One finding per condition: the first await in it nobody reported yet.
			// A condition holding two is one condition to rewrite, and a
			// ternary inside an `if` is the same condition read twice.
			for (const [from, to] of conditionRanges(code)) {
				const awaits = awaitsIn(code, from, to)
				const first = awaits.find((at) => !seen.has(at))

				for (const at of awaits) {
					seen.add(at)
				}

				if (first === undefined) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, first),
					message: `an awaited call inside a condition (\`${source
						.slice(from, to)
						.trim()
						.replace(/\s+/g, ' ')
						.slice(
							0,
							80,
						)}\`) — name its result first (\`const valid = …\`) and test the name`,
					rule: ruleFor(context, file, {
						backend: 'PRJ-7',
						frontend: 'STR-5',
					}),
				})
			}
		}

		return conclude(
			'call-in-condition',
			violations,
			files.length,
			'source file(s)',
		)
	},
}

/**
 * The abbreviations no declaration may carry. The owner's list (item 20) plus
 * the ones the same review found beside them — `db`, `ms` (`timeoutMs`),
 * `deps`, `cwd`, `char` came out of the library sweep, and `ttl`, `del`,
 * `incr`, `decr` out of the cache's own API; `t` (the i18n
 * function), `_` and `z` are library idioms and stay.
 */
export const FORBIDDEN_ABBREVIATIONS = new Set([
	'arr',
	'btn',
	'cb',
	'cfg',
	'char',
	'conf',
	'ctx',
	'cwd',
	'db',
	'decr',
	'del',
	'deps',
	'e',
	'el',
	'err',
	'ev',
	'evt',
	'fn',
	'i',
	'idx',
	'incr',
	'j',
	'k',
	'mgr',
	'ms',
	'msg',
	'num',
	'obj',
	'opts',
	'pwd',
	'repo',
	'req',
	'res',
	'str',
	'svc',
	'tmp',
	'ttl',
	'tx',
	'usr',
	'val',
])

export type Declaration = {
	name: string
	offset: number
}

/** Names bound by a `{ … }` or `[ … ]` pattern whose bracket opens at `open`. */
function patternNames(code: string, open: number): Declaration[] {
	const close = closeOf(code, open)

	if (close === -1) {
		return []
	}

	const names: Declaration[] = []

	for (const [start, end] of splitTopLevel(code, open + 1, close)) {
		const text = code.slice(start, end)
		const alias = /^\s*[\w$]+\s*:\s*([A-Za-z_$][\w$]*)\s*(?:=|$)/.exec(text)
		const shorthand = /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)\s*(?:=|$)/.exec(text)
		const found = alias ?? shorthand

		if (!found) {
			continue
		}

		const name = found[1]

		names.push({
			name,
			offset: start + text.indexOf(name, text.indexOf(found[0].trim())),
		})
	}

	return names
}

/**
 * The `{ … }` of every `import { … }` and `export { … } from`: the names
 * there are someone else's (`import { type INestApplication }`), not
 * declarations of this file.
 */
function moduleSpecifierRanges(code: string): Array<
	[
		number,
		number,
	]
> {
	const ranges: Array<
		[
			number,
			number,
		]
	> = []

	for (const match of code.matchAll(/\b(?:import|export)\s+(?:type\s+)?\{/g)) {
		const open = match.index + match[0].length - 1
		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		ranges.push([
			open,
			close,
		])
	}

	return ranges
}

/** The names a file declares with `type`, `interface`, `class` or `enum` — imported names excluded. */
export function typeNames(code: string): Declaration[] {
	const imported = moduleSpecifierRanges(code)
	const names: Declaration[] = []

	for (const match of code.matchAll(
		/\b(?:type|interface|class|enum)\s+([A-Za-z_$][\w$]*)/g,
	)) {
		const offset = match.index + match[0].length - match[1].length
		const isImported = imported.some(
			([open, close]) => offset > open && offset < close,
		)

		if (isImported) {
			continue
		}

		names.push({
			name: match[1],
			offset,
		})
	}

	return names
}

const ARROW_AFTER_PARAMETERS = /^\s*(?::\s*[^;{}=]*?)?=>/
const BODY_AFTER_PARAMETERS = /^\s*(?::\s*[^;{}=]*?)?\{/

/** Every name the file declares: variables, functions, parameters, catch bindings. */
export function declaredNames(source: string): Declaration[] {
	const scanned = scan(source)
	const { code } = scanned
	const names: Declaration[] = []

	for (const match of code.matchAll(
		/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g,
	)) {
		names.push({
			name: match[1],
			offset: match.index + match[0].length - match[1].length,
		})
	}

	for (const match of code.matchAll(/\b(?:const|let|var)\s*([{[])/g)) {
		const open = match.index + match[0].length - 1

		names.push(...patternNames(code, open))
	}

	for (const match of code.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)/g)) {
		names.push({
			name: match[1],
			offset: match.index + match[0].length - match[1].length,
		})
	}

	for (const match of code.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/g)) {
		names.push({
			name: match[1],
			offset: match.index + match[0].length - match[1].length,
		})
	}

	for (const match of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=>/g)) {
		names.push({
			name: match[1],
			offset: match.index,
		})
	}

	for (const match of code.matchAll(/\(/g)) {
		const open = match.index
		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		const after = code.slice(close + 1, close + 400)
		const arrow = ARROW_AFTER_PARAMETERS.test(after)
		const before = code.slice(Math.max(0, open - 60), open)
		const callee = /([\w$]+)\s*(?:<[^<>]*>)?\s*$/.exec(before)?.[1]
		const reserved = KEYWORDS_BEFORE_PARENTHESIS.has(callee ?? '')
		const keyword = reserved && callee !== 'function'
		const bodyFollows = BODY_AFTER_PARAMETERS.test(after)
		const method = callee !== undefined && !keyword && bodyFollows
		const declaresParameters = arrow || method

		if (!declaresParameters) {
			continue
		}

		for (const parameter of parametersOf(source, code, [
			open + 1,
			close,
		])) {
			const pattern = code.slice(parameter.offset).search(/\S/)
			const bracket = code[parameter.offset + pattern]
			const opensPattern = '{['.includes(bracket)
			const destructured = parameter.name === '' && opensPattern

			if (destructured) {
				names.push(...patternNames(code, parameter.offset + pattern))
				continue
			}

			if (parameter.name === '') {
				continue
			}

			names.push({
				name: parameter.name,
				offset: code.indexOf(parameter.name, parameter.offset),
			})
		}
	}

	for (const declared of typeNames(code)) {
		names.push(declared)
	}

	for (const declared of classesOf(source, scanned)) {
		for (const member of declared.members) {
			names.push({
				name: member.name,
				offset: member.nameOffset,
			})
		}
	}

	return names
}

/** `reqId` → `['req', 'id']`: the words of a name, lowercased. */
export function nameWords(name: string): string[] {
	return name
		.replace(/^[_$]+/, '')
		.split(/[_$-]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
		.filter((word) => word !== '')
		.map((word) => word.toLowerCase())
}

/**
 * Product and protocol names whose letters look like an abbreviation:
 * `DynamoDBClient`, `MongoDB`, an S3 event's `eTag`. They are the thing's
 * name, written as its owner writes it.
 */
const PROPER_NOUNS =
	/(Dynamo|Mongo|Indexed|Couch|Duck|Influx|Level|Rocks|Cockroach)DB|(^|[^A-Za-z])(?:e|E)Tag/g

/**
 * The forbidden abbreviation a name carries, as a word of its own.
 *
 * A single capital letter inside a compound name is a letter, not a word:
 * `stemEndsWithE` tests the letter E, and `IHandler`'s `I` is the interface
 * prefix — reported by its own reading (`interfacePrefixIn`), not as `i`.
 */
export function abbreviationIn(name: string): string | undefined {
	const written = name
		.replace(PROPER_NOUNS, '$1Product')
		.replace(/^[_$]+/, '')
		.split(/[_$-]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
		.filter((word) => word !== '')
	const compound = written.length > 1

	return written
		.filter((word) => {
			const letter = /^[A-Z]$/.test(word)

			return !(compound && letter)
		})
		.map((word) => word.toLowerCase())
		.find((word) => FORBIDDEN_ABBREVIATIONS.has(word))
}

/**
 * `IHandler`, `IPublisherAdapter`: the Hungarian `I` of an interface. The
 * type says what it is without it (`EventHandler`, `PublisherAdapter`).
 * `IPv4Address` names the protocol and passes.
 */
export function interfacePrefixIn(name: string): boolean {
	const prefixed = /^I[A-Z][a-z]/.test(name)
	const protocol = /^IPv\d/.test(name)

	return prefixed && !protocol
}

/** `Param`/`Params` as a word of a type's name: `ParamStyle`, `FieldIssueParams`. */
export function parameterAbbreviationIn(name: string): string | undefined {
	const words = name
		.split(/[_$-]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
		.filter((word) => word !== '')

	return words.find((word) => /^Params?$/i.test(word))
}

/** The abbreviations a CSS class reads by: the list less the Tailwind tokens (`ms-2`, `border-e`). */
const CSS_CLASS_ABBREVIATIONS = new Set(
	[
		...FORBIDDEN_ABBREVIATIONS,
	].filter((word) => word.length > 1 && word !== 'ms'),
)

const CLASS_TOKEN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/

/**
 * The CSS classes a string holds, as far as the gate can tell. Right after
 * `className=` / `class=` (or inside `cn(`/`clsx(`/`cx(`) every token is a
 * class. Elsewhere only a `tv()` slot is read — two or more class-shaped
 * tokens led by the kebab-case derived class (`STY-L5`:
 * `'pagination-page-button inline-flex size-9'`) — and only that first token.
 * A lone `'req-1'` is a test id and a sentence is copy: neither is read.
 */
export function classTokensOf(text: string, codeBefore: string): string[] {
	const tokens = text.trim().split(/\s+/)
	const attribute =
		/\b(?:className|class)\s*=\s*\{?\s*$|\b(?:cn|clsx|cx|classNames)\s*\([^()]*$/.test(
			codeBefore,
		)

	if (attribute) {
		return tokens
	}

	const classShaped = tokens.every((token) =>
		/^[a-z0-9@!:/[\].%-]+$/i.test(token),
	)
	const ledByDerivedClass = CLASS_TOKEN.test(tokens[0])
	const slot = tokens.length >= 2 && classShaped && ledByDerivedClass

	return slot
		? [
				tokens[0],
			]
		: []
}

/**
 * The abbreviated CSS classes a string literal holds: a kebab-case token
 * (`pagination-page-btn`) with a forbidden word among its parts. Single
 * letters and `ms` are left out — they are Tailwind's logical sides
 * (`border-e`, `ms-2`), not abbreviations this project wrote.
 */
export function cssClassAbbreviations(text: string): Array<{
	token: string
	abbreviation: string
}> {
	const found: Array<{
		token: string
		abbreviation: string
	}> = []

	for (const token of text.split(/\s+/)) {
		const kebab = CLASS_TOKEN.test(token)

		if (!kebab) {
			continue
		}

		const abbreviation = token
			.split('-')
			.find((word) => CSS_CLASS_ABBREVIATIONS.has(word))

		if (abbreviation !== undefined) {
			found.push({
				abbreviation,
				token,
			})
		}
	}

	return found
}

const NOT_A_KEY = new Set([
	'case',
	'default',
])

/**
 * The keys a file writes in its own object literals and object types:
 * `{ opts: … }`, `type Props = { btn?: … }`. An object literal handed to a
 * call (`spawn(command, { cwd })`, `defineConfig({ … })`) is not read — its
 * keys are the callee's contract — nor a destructuring pattern, whose keys
 * are the source's names.
 */
export function objectKeys(code: string): Declaration[] {
	const enclosing = new Int32Array(code.length).fill(-1)
	const stack: number[] = []

	for (let at = 0; at < code.length; at += 1) {
		enclosing[at] = stack[stack.length - 1] ?? -1
		const character = code[at]

		if (character === '{' || character === '(' || character === '[') {
			stack.push(at)
		} else if (character === '}' || character === ')' || character === ']') {
			stack.pop()
		}
	}

	const previousSignificant = (offset: number): number => {
		let at = offset - 1

		while (at >= 0) {
			const blank = /\s/.test(code[at])

			if (!blank) {
				break
			}

			at -= 1
		}

		return at
	}

	const isCall = (parenthesis: number): boolean => {
		const before = previousSignificant(parenthesis)

		if (before < 0) {
			return false
		}

		const callee = /[\w$)>\]]/.test(code[before])
		const keyword = /\b(?:if|while|for|switch|catch|function)$/.test(
			code.slice(Math.max(0, before - 8), before + 1),
		)

		return callee && !keyword
	}

	// An object literal handed to a call, at any depth of objects and arrays
	// inside the argument: `defineConfig({ test: { env: { … } } })`.
	const isCallArgument = (open: number): boolean => {
		const before = previousSignificant(open)
		const parent = enclosing[open]

		if (before < 0 || parent === -1) {
			return false
		}

		const separator = code[before]
		const container = code[parent]

		if (container === '(' && (separator === '(' || separator === ',')) {
			return isCall(parent)
		}

		if (container === '[' && (separator === '[' || separator === ',')) {
			return isCallArgument(parent)
		}

		if (container === '{' && separator === ':') {
			return isCallArgument(parent)
		}

		return false
	}

	const keys: Declaration[] = []

	for (const match of code.matchAll(
		/(?<=^|[{,;])[ \t]*\n?[ \t]*([A-Za-z_$][\w$]*)[ \t]*\??[ \t]*:(?!:)/gm,
	)) {
		const name = match[1]
		const offset = match.index + match[0].indexOf(name)
		const open = enclosing[offset]
		const keyword = NOT_A_KEY.has(name)

		if (open === -1 || code[open] !== '{' || keyword) {
			continue
		}

		const before = previousSignificant(open)
		const annotatedOrValue = before >= 0 && code[before] === ':'

		if (!annotatedOrValue) {
			const close = closeOf(code, open)
			const after = close === -1 ? '' : code.slice(close + 1, close + 40)
			const declarator = /\b(?:const|let|var)\s*$/.test(
				code.slice(Math.max(0, open - 12), open),
			)
			const assigned = /^\s*=(?![=>])/.test(after)

			if (declarator || assigned) {
				continue
			}
		}

		const handedToCall = isCallArgument(open)

		if (handedToCall) {
			continue
		}

		keys.push({
			name,
			offset,
		})
	}

	return keys
}

const NOT_A_DEPENDENCY = new Set([
	'Array',
	'Date',
	'Map',
	'Partial',
	'Promise',
	'Readonly',
	'ReadonlyArray',
	'Record',
	'Set',
])

const DEPENDENCY_ROLE =
	/(?:Service|Repository|UseCase|Orchestrator|Adapter|Client|Gateway|Port|Publisher|Provider|Factory|Handler|Logger|Sender|Store)$/

const MOCK_WRAPPERS = /^(?:Mocked|MockedObject|DeepMocked|MockProxy)\s*</

/**
 * The name a dependency of type `type` carries: the type's own name, in
 * lowerCamel — `Repository<'user_session'>` is `userSessionRepository`,
 * `ClockService` is `clockService`, a mock is named after what it mocks.
 * A qualified name that ends in the type's name (`auditLogger: Logger`) is the
 * type's name with its context, and passes.
 */
export function dependencyName(type: string):
	| {
			exact: string
			suffix: string
			/**
			 * A prefixed table's repository may also be named after the entity,
			 * without the domain prefix: `Repository<'iam_user'>` is
			 * `iamUserRepository` or `userRepository` (TAB-2).
			 */
			short?: {
				exact: string
				suffix: string
			}
	  }
	| undefined {
	let written = type.trim()
	let wrapped = MOCK_WRAPPERS.test(written)

	while (wrapped) {
		written = written.slice(written.indexOf('<') + 1, written.lastIndexOf('>'))
		wrapped = MOCK_WRAPPERS.test(written)
	}

	const table = /^\w*Repository\s*<\s*['"](\w+)['"]\s*>$/.exec(written.trim())

	if (table) {
		const pascal = upperFirst(camelFromSnake(table[1]))
		const prefix = table[1].indexOf('_')
		const shortTable = prefix === -1 ? null : table[1].slice(prefix + 1)

		return {
			exact: `${camelFromSnake(table[1])}Repository`,
			suffix: `${pascal}Repository`,
			...(shortTable === null
				? {}
				: {
						short: {
							exact: `${camelFromSnake(shortTable)}Repository`,
							suffix: `${upperFirst(camelFromSnake(shortTable))}Repository`,
						},
					}),
		}
	}

	const root = rootName(written) ?? ''
	const typeLike = /^[A-Z]/.test(root)
	const builtin = NOT_A_DEPENDENCY.has(root)
	// Judged by role: a type whose name says it is a collaborator. A wrapper
	// (`ConfigType<typeof x>`, `NodePgDatabase<…>`) names a shape, and the field
	// it types is named by its context.
	const collaborator = DEPENDENCY_ROLE.test(root)

	if (!typeLike || builtin || !collaborator) {
		return undefined
	}

	// An interface written with the `I` prefix names the same thing without it:
	// `paymentAdapter: IPaymentAdapter` is the whole name.
	const prefixed = /^I[A-Z]/.test(root)
	const name = prefixed ? root.slice(1) : root

	return {
		exact: name.charAt(0).toLowerCase() + name.slice(1),
		suffix: name,
	}
}

/** Does `name` say the dependency of `type` in full? */
export function namesDependency(name: string, type: string): boolean {
	const expected = dependencyName(type)

	if (!expected) {
		return true
	}

	const lowerName = name.toLowerCase()
	const forms = expected.short
		? [
				expected,
				expected.short,
			]
		: [
				expected,
			]

	return forms.some((form) => {
		const exact = lowerName === form.exact.toLowerCase()
		const endsWithType = lowerName.endsWith(form.suffix.toLowerCase())
		const qualified = name.length > form.suffix.length && endsWithType

		return exact || qualified
	})
}

const INJECTED_PARAMETER =
	/(?:\b(?:public|private|protected)\s+(?:readonly\s+)?|\breadonly\s+)([A-Za-z_$][\w$]*)\??\s*:/

/** Constructor parameters that inject (an accessibility or `readonly` modifier), and typed mocks. */
export function injectedDependencies(source: string): Array<
	Declaration & {
		type: string
	}
> {
	const scanned = scan(source)
	const { code } = scanned
	const found: Array<
		Declaration & {
			type: string
		}
	> = []

	for (const declared of classesOf(source, scanned)) {
		for (const member of declared.members) {
			const injectDecorated = member.decorators.some((decorator) =>
				/^@Inject/.test(decorator),
			)
			const injectedField =
				member.kind === 'property' &&
				member.type !== undefined &&
				injectDecorated

			if (injectedField) {
				const table = /^@InjectRepository\s*\(\s*['"](\w+)['"]/.exec(
					member.decorators.join(' '),
				)

				found.push({
					name: member.name,
					offset: member.nameOffset,
					type: table ? `Repository<'${table[1]}'>` : (member.type ?? ''),
				})
				continue
			}

			const range =
				member.kind === 'constructor' ? member.parameters : undefined

			if (!range) {
				continue
			}

			for (const [start, end] of splitTopLevel(code, range[0], range[1])) {
				const text = code.slice(start, end)
				const injected = INJECTED_PARAMETER.exec(text)

				if (!injected) {
					continue
				}

				const typeStart = start + injected.index + injected[0].length
				const written = source.slice(typeStart, end)
				const defaultAt = written.search(/(?<![=!<>])=(?![=>])/)
				const annotated = (
					defaultAt === -1 ? written : written.slice(0, defaultAt)
				).trim()
				// `@InjectRepository('user') readonly user: TableRepository` names its
				// table in the decorator: the dependency is `Repository<'user'>`.
				const decorator = /@InjectRepository\s*\(\s*['"](\w+)['"]/.exec(
					source.slice(start, typeStart),
				)
				const type = decorator ? `Repository<'${decorator[1]}'>` : annotated

				found.push({
					name: injected[1],
					offset: start + injected.index + injected[0].lastIndexOf(injected[1]),
					type,
				})
			}
		}
	}

	for (const match of code.matchAll(
		/\b(?:let|const)\s+([A-Za-z_$][\w$]*)\s*:\s*((?:Mocked|MockedObject|DeepMocked|MockProxy)\s*<)/g,
	)) {
		const open = match.index + match[0].length - 1
		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		const typeStart = match.index + match[0].length - match[2].length

		found.push({
			name: match[1],
			offset: match.index + match[0].indexOf(match[1]),
			type: source.slice(typeStart, close + 1),
		})
	}

	return found
}

/**
 * `PRJ-8` (backend) / `STR-6` (frontend) — a name is never abbreviated.
 *
 * The readings, all mechanical: a declaration, an object key (of a literal
 * or an object type the file writes) or a CSS class whose words hold one on
 * the forbidden list (`tx`, `ctx`, `req`, `e`, `opts`, `db`, `timeoutMs`…);
 * a type, interface or class named with the `I` prefix or the word
 * `Param`/`Params`; and an injected dependency or a typed mock whose name is
 * not its type's — `clock: ClockService`, `user: Repository<'user'>`. The
 * last replaces the rule of 2026-10-23 that named a table's repository after
 * the table.
 *
 * Limits: an object literal handed to a call is not read (its keys are the
 * callee's contract — `spawn(command, { cwd })`), so a key passed straight to
 * a function of the project's own under-reports; a name imported is never
 * judged here — it is judged where it is declared.
 */
export const fullNames: Check = {
	id: 'full-names',
	rules: [
		'PRJ-8',
		'STR-6',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => isProjectSource(context, file))

		for (const file of files) {
			const source = await context.read(file)
			const rule = ruleFor(context, file, {
				backend: 'PRJ-8',
				frontend: 'STR-6',
			})
			const reported = new Set<number>()

			for (const declaration of declaredNames(source)) {
				const abbreviation = abbreviationIn(declaration.name)
				const already = reported.has(declaration.offset)

				if (abbreviation === undefined || already) {
					continue
				}

				reported.add(declaration.offset)
				violations.push({
					file,
					line: lineOf(source, declaration.offset),
					message: `\`${declaration.name}\` carries the abbreviation \`${abbreviation}\` — write the whole word the context means (\`transaction\`, \`context\`, \`request\`, \`error\`, \`index\`, \`options\`…)`,
					rule,
				})
			}

			const scanned = scan(source)

			for (const key of objectKeys(scanned.code)) {
				const abbreviation = abbreviationIn(key.name)
				const already = reported.has(key.offset)

				if (abbreviation === undefined || already) {
					continue
				}

				reported.add(key.offset)
				violations.push({
					file,
					line: lineOf(source, key.offset),
					message: `the key \`${key.name}\` carries the abbreviation \`${abbreviation}\` — a property is named in whole words too (\`options\`, \`button\`)`,
					rule,
				})
			}

			for (const declared of typeNames(scanned.code)) {
				const prefixed = interfacePrefixIn(declared.name)
				const parameter = parameterAbbreviationIn(declared.name)

				if (prefixed) {
					violations.push({
						file,
						line: lineOf(source, declared.offset),
						message: `\`${declared.name}\` carries the interface prefix \`I\` — the type says what it is without it (\`${declared.name.slice(1)}\`)`,
						rule,
					})
				}

				if (parameter !== undefined) {
					violations.push({
						file,
						line: lineOf(source, declared.offset),
						message: `\`${declared.name}\` carries the abbreviation \`${parameter}\` — write \`Parameter\`/\`Parameters\` (\`QueryParameters\`)`,
						rule,
					})
				}
			}

			for (const literal of scanned.literals) {
				const isTemplatePart =
					literal.kind === 'template' && literal.interpolated
				const isText = literal.kind === 'string' || literal.kind === 'template'

				if (!isText || isTemplatePart) {
					continue
				}

				const classes = classTokensOf(
					literal.text.slice(1, -1),
					scanned.code.slice(Math.max(0, literal.start - 40), literal.start),
				)

				for (const found of cssClassAbbreviations(classes.join(' '))) {
					violations.push({
						file,
						line: lineOf(source, literal.start),
						message: `the class \`${found.token}\` carries the abbreviation \`${found.abbreviation}\` — a CSS class is named in whole words too`,
						rule,
					})
				}
			}

			const pathAbbreviation = file
				.replace(/\.[^/.]+$/, '')
				.split('/')
				.flatMap((segment) => segment.split(/[.\-_]+/))
				.find((word) => FORBIDDEN_ABBREVIATIONS.has(word.toLowerCase()))

			if (pathAbbreviation !== undefined) {
				violations.push({
					file,
					message: `the path carries the abbreviation \`${pathAbbreviation}\` — a file or folder is named in whole words too`,
					rule,
				})
			}

			for (const dependency of injectedDependencies(source)) {
				const complete = namesDependency(dependency.name, dependency.type)

				if (complete) {
					continue
				}

				const expected = dependencyName(dependency.type)

				violations.push({
					file,
					line: lineOf(source, dependency.offset),
					message: `\`${dependency.name}: ${dependency.type}\` names the dependency by less than its type — call it \`${expected?.exact}\``,
					rule,
				})
			}
		}

		return conclude('full-names', violations, files.length, 'source file(s)')
	},
}

/**
 * The nouns that say what a component is, never whose: a name that ends in
 * one of them needs a subject in front.
 */
export const GENERIC_COMPONENT_NOUNS = new Set([
	'Actions',
	'Badge',
	'Badges',
	'Card',
	'Detail',
	'Details',
	'Dialog',
	'Form',
	'List',
	'Menu',
	'Modal',
	'Panel',
	'Picker',
	'Section',
	'Setting',
	'Settings',
	'Sheet',
	'Summary',
	'Switcher',
	'Table',
	'Toolbar',
	'Verification',
])

/** The subject a piece of the app itself carries: it is nobody's data. */
const APPLICATION_SUBJECT = 'Application'

/**
 * A component folder of a product: an app's, or `packages/web-ui`'s, whose
 * `src` is the apps' tree (`features/<subject>/components`, `ui`, `layouts`).
 */
const COMPONENT_FOLDER =
	/^(?:apps\/[^/]+|packages\/web-ui)\/src\/(?:features\/[^/]+\/components|ui|layouts)\/([a-z0-9-]+)\/\1\.tsx$/

/** Entity names of the contract: every exported `z.object` of a schema file, PascalCase. */
export async function contractEntities(
	context: CheckContext,
): Promise<Set<string>> {
	const entities = new Set<string>()

	for (const file of context.files.filter(isContractSchema)) {
		const { code } = scan(await context.read(file))

		for (const match of code.matchAll(
			/\bexport\s+const\s+([A-Za-z_$][\w$]*)Schema\s*=\s*z\s*\.\s*(?:object|strictObject|looseObject)\s*\(/g,
		)) {
			entities.add(upperFirst(match[1]))
		}
	}

	return entities
}

/** Folders that say where a screen is, never whose data it shows. */
const PLACES = new Set([
	'account',
	'accounts',
	'home',
	'settings',
	'support',
	'ui',
])

/** The entities without their domain's prefix, and what each feature of the apps is about. */
function productSubjects(
	context: CheckContext,
	entities: Set<string>,
): Set<string> {
	const subjects = new Set<string>()
	const domains = new Set<string>()

	for (const file of context.files) {
		const domain = /^domains\/([a-z0-9-]+)\/src\//.exec(file)?.[1]
		const feature = /^apps\/[^/]+\/src\/features\/([a-z0-9-]+)\//.exec(
			file,
		)?.[1]

		if (domain) {
			domains.add(pascalFromKebab(domain))
		}

		if (feature && !PLACES.has(feature)) {
			subjects.add(pascalFromKebab(feature.replace(/s$/, '')))
		}
	}

	for (const entity of entities) {
		for (const domain of domains) {
			const own = entity.slice(domain.length)

			if (entity.startsWith(domain) && /^[A-Z]/.test(own)) {
				subjects.add(own)
			}
		}
	}

	return subjects
}

/** Does `subject` open with one of `entities` (or its plural), on a word boundary? */
export function opensWithEntity(
	subject: string,
	entities: Set<string>,
): boolean {
	for (const entity of [
		...entities,
		APPLICATION_SUBJECT,
	]) {
		for (const spelling of [
			`${entity}s`,
			entity,
		]) {
			const opens = subject.startsWith(spelling)
			const boundary = /^(?:$|[A-Z])/.test(subject.slice(spelling.length))

			if (opens && boundary) {
				return true
			}
		}
	}

	return false
}

/**
 * `COM-11` — a component's name carries its subject.
 *
 * `NameSetting`, `AccountMenu`, `LocaleSwitcher`: each says what the piece is
 * and not whose it is, and the moment a second app or a second entity needs a
 * setting the name means two things. The testable half: a name that ends in a
 * generic noun opens with an entity of the contract (an exported `z.object` of
 * a schema file, singular or plural) or with `Application`. Which entity is the
 * right owner — `UserSessionList` over `SessionList` — stays review.
 *
 * Two more names are a subject. An entity without the domain it is prefixed
 * with (`CancellationPolicyTable`, of `EventCancellationPolicy`), and what a
 * feature is about, the folder it lives in (`features/orders` → `OrderTable`):
 * that is the product's word for the thing. A kind of an entity is one too:
 * `SaleInvoiceTable` ends its subject in `Invoice`. `account`, `home` and `settings`
 * are places, and say nothing of whose.
 */
export const componentSubject: Check = {
	id: 'component-subject',
	rules: [
		'COM-11',
	],
	async run(context: CheckContext) {
		const library = await isReactUiProject(context)

		if (library) {
			return conclude('component-subject', [], 0, 'project component(s)')
		}

		const entities = await contractEntities(context)

		if (entities.size === 0) {
			return conclude(
				'component-subject',
				[],
				0,
				'component(s) judged',
				' — no entity schema in a domain to judge a subject against',
			)
		}

		for (const subject of productSubjects(context, entities)) {
			entities.add(subject)
		}

		const violations: Violation[] = []
		let judged = 0

		for (const file of context.files) {
			const folder = COMPONENT_FOLDER.exec(file)

			if (!folder) {
				continue
			}

			const name = pascalFromKebab(folder[1])
			const words = wordsOf(name)
			const noun = words.at(-1) ?? ''
			const generic = GENERIC_COMPONENT_NOUNS.has(noun)

			if (!generic) {
				continue
			}

			judged += 1

			const subject = words.slice(0, -1).join('')
			const kindOfEntity = [
				...entities,
			].some((entity) => subject.endsWith(entity))
			const named = kindOfEntity || opensWithEntity(subject, entities)

			if (named) {
				continue
			}

			violations.push({
				file,
				message: `\`${name}\` says what it is (${noun}) and not whose — open it with the entity it belongs to (\`User${name}\`, \`Organization${name}\`…) or \`Application\` for a piece of the app itself`,
				rule: 'COM-11',
			})
		}

		return conclude(
			'component-subject',
			violations,
			judged,
			'component(s) ending in a generic noun',
		)
	},
}

/** The project's slug: the root manifest's `name`, without its scope. */
export async function projectSlug(
	context: CheckContext,
): Promise<string | undefined> {
	const name = await projectName(context)
	const slug = name?.replace(/^@[^/]+\//, '')
	const slugShape = /^[a-z][a-z0-9-]*$/.test(slug ?? '')
	const usable = slug !== undefined && slugShape

	return usable ? slug : undefined
}

/** Does human text `text` write `slug` in lowercase, as a word of its own? */
export function writesSlugInLowercase(
	text: string,
	slug: string,
	human = false,
): boolean {
	const sentence = /\s/.test(text.trim())

	if (!sentence && !human) {
		return false
	}

	const escaped = slug.replace(/[-]/g, '\\-')
	const loose = new RegExp(
		`(?<![\\w@./:\\-])${escaped}(?![\\w@/:\\-]|\\.[a-z0-9])`,
	)

	return loose.test(text)
}

/**
 * `PRJ-10` (backend) / `TXT-7` (frontend) — human text names the project in
 * Title Case.
 *
 * The slug is an identifier: `@acme/iam`, `acme.localhost`, a database, a
 * test e-mail. In a sentence a person reads — a health message, a page title —
 * it is the product's name, and `acme is healthy` reads like a typo. Read from
 * string literals with a space in them, and from the text of `index.html`.
 */
export const projectNameCase: Check = {
	id: 'project-name-case',
	rules: [
		'PRJ-10',
		'TXT-7',
	],
	async run(context: CheckContext) {
		const slug = await projectSlug(context)

		if (!slug) {
			return conclude(
				'project-name-case',
				[],
				0,
				'file(s)',
				' — the root package.json names no project slug',
			)
		}

		const violations: Violation[] = []
		const sources = context.files.filter((file) =>
			isProjectSource(context, file),
		)
		const pages = context.files.filter((file) =>
			/^apps\/[^/]+\/index\.html$/.test(file),
		)

		for (const file of sources) {
			const source = await context.read(file)

			for (const literal of scan(source).literals) {
				const text = literal.text.slice(1, -1)
				const writesLowercase = writesSlugInLowercase(text, slug)
				const lowercase = literal.kind !== 'regex' && writesLowercase

				if (!lowercase) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, literal.start),
					message: `human text writes the project as \`${slug}\` — in a sentence it is the product's name, \`${upperFirst(slug)}\`; the lowercase slug is for identifiers`,
					rule: ruleFor(context, file, {
						backend: 'PRJ-10',
						frontend: 'TXT-7',
					}),
				})
			}
		}

		for (const file of pages) {
			const source = await context.read(file)

			for (const match of source.matchAll(/>([^<>]+)</g)) {
				// A page's text is human text even as one word: `<title>acme</title>`.
				const lowercase = writesSlugInLowercase(match[1], slug, true)

				if (!lowercase) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, match.index),
					message: `the page's text writes the project as \`${slug}\` — write \`${upperFirst(slug)}\``,
					rule: 'TXT-7',
				})
			}
		}

		return conclude(
			'project-name-case',
			violations,
			sources.length + pages.length,
			'file(s)',
		)
	},
}

export const NAMING_CHECKS: Check[] = [
	callInCondition,
	componentSubject,
	fullNames,
	projectNameCase,
]
