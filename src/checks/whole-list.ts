import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { interfaceSources } from '@/checks/interface-decisions.js'
import {
	declarationOf,
	enclosingOpen,
	loopsOf,
	type Range,
	statementEnd,
} from '@/checks/loops.js'
import { codeOf } from '@/checks/mobile.js'
import { layerOf } from '@/checks/project-source.js'
import { closeOf, scan, skipSpace } from '@/checks/source.js'

const RULE = 'API-13'

/** The request of the next page, whatever the hook or the request calls it. */
const NEXT_PAGE_CALL =
	/\b(?:on|fetch|load|read)(?:Load|Fetch)?(?:Next(?:Page)?|More)\s*(?:\?\.\s*)?\(/

/** What only a list with more pages has: the next cursor, whether there is more, how many pages. */
const MORE_PAGES =
	/\b(?:next_?[cC]ursor|(?:has|is)_?(?:Next\w*|More|more)|total_?[pP]ages|page_?[cC]ount|last_?[pP]age)\b/

/** The person reached the end: the list's sentinel, the scroll, the last row of a virtual list. */
const REACHED_BY_GESTURE =
	/IntersectionObserver|isIntersecting|\b(?:in|is|at|near|reached)_?(?:View|Visible|End|Bottom)\w*|\bvisible\w*|sentinel|scroll|virtual|lastItem/i

type Finding = {
	at: number
	message: string
}

const INSTEAD =
	'the screen shows a page and asks for the next when the person reaches the end; what needs the whole — a total, a filter, a map, a week — is an answer of the API'

const loopMessage = (kind: string) =>
	`a \`${kind}\` asks for page after page until the list ends — ${INSTEAD}`

/** `for (let page = 1; …; page += 1)`: the pages counted by hand. */
const COUNTED_PAGES =
	/\b(\w*[pP]age|\w*[cC]ursor)\s*(?:\+\+|\+=|=(?!=)[^;,)\n]*)/

/** A function that calls itself with what came after the page it just read. */
function recursions(
	code: string,
	functions: {
		body: Range
		name: string
	}[],
): Finding[] {
	return functions.flatMap(({ body, name }) => {
		const text = code.slice(...body)
		const again = new RegExp(
			`(?<![\\w$.])(?:(?:self|this)\\s*\\.\\s*)?${name.replace(/\$/g, '\\$')}\\s*\\(\\s*(?!\\s*\\))`,
		).exec(text)

		return again && MORE_PAGES.test(text)
			? [
					{
						at: body[0] + again.index,
						message: `\`${name}\` calls itself for the page after the one it read, until the list ends — ${INSTEAD}`,
					},
				]
			: []
	})
}

function webFindings(source: string): Finding[] {
	const { code } = scan(source)
	const findings: Finding[] = []

	for (const match of code.matchAll(
		/\buse(?:Layout|Insertion)?Effect\s*(?=\()/g,
	)) {
		const at = match.index
		const open = at + match[0].length
		const text = code.slice(open, closeOf(code, open))
		const call = NEXT_PAGE_CALL.exec(text)

		if (call && !REACHED_BY_GESTURE.test(text)) {
			findings.push({
				at: open + call.index,
				message: `an effect asks for the next page as soon as the last one arrives — ${INSTEAD}`,
			})
		}
	}

	for (const { at, kind, turns } of loopsOf(code)) {
		if (!/^(?:do|for|while)$/.test(kind)) {
			continue
		}

		const text = turns.map((turn) => code.slice(...turn)).join('\n')
		const waits = /\bawait\b|\.\s*then\s*\(/.test(text)
		const counted = COUNTED_PAGES.exec(
			kind === 'for' ? code.slice(...(turns[1] ?? turns[0])) : text,
		)?.[1]
		const asksByPage =
			counted !== undefined &&
			new RegExp(`\\b${counted}\\b`).test(code.slice(...turns[0]))

		if (
			NEXT_PAGE_CALL.test(text) ||
			(waits && (MORE_PAGES.test(text) || asksByPage))
		) {
			findings.push({
				at,
				message: loopMessage(kind),
			})
		}
	}

	for (const match of code.matchAll(
		/\bPromise\s*\.\s*(?:all|allSettled)\s*(?=\()|\buseQueries\s*(?=\()/g,
	)) {
		const at = match.index
		const open = at + match[0].length
		const text = code.slice(open, closeOf(code, open))
		const perPage = /\bArray\s*\.\s*from\s*\(|\.\s*map\s*\(/.exec(text)

		if (!perPage) {
			continue
		}

		// Where the number of pages came from: the text, and the variables it names.
		const behind = [
			...text.matchAll(/(?<![\w$.])([a-z][\w$]*)/g),
		].map(([, name]) => {
			const declared = declarationOf(code, name, at)

			return declared ? code.slice(...declared.value) : ''
		})
		const pages = [
			text,
			...behind,
		].some(
			(part) =>
				/\btotal_?[pP]ages\b|\bpage_?[cC]ount\b|\blast_?[pP]age\b/.test(part) ||
				/\bMath\s*\.\s*ceil\s*\([^;]*\blimit\b/i.test(part),
		)

		// `pages.map((page) => list({ page }))`: the pages by their number, wherever the numbers came from.
		const byNumber =
			/\(\s*page\w*\s*[,)][^{}]*=>[^;]*?\{[^{}]*\bpage\b\s*[,}:]/.test(text)

		if (pages || byNumber) {
			findings.push({
				at,
				message: `every page of the list is asked at once — ${INSTEAD}`,
			})
		}
	}

	const functions = [
		...code.matchAll(/\bfunction\s+([\w$]+)\s*(?=[<(])/g),
	].map((match) => {
		const parameters = code.indexOf('(', match.index)
		const open = code.indexOf('{', closeOf(code, parameters))

		return {
			body: [
				open,
				closeOf(code, open),
			] as Range,
			name: match[1],
		}
	})
	const arrows = [
		...code.matchAll(
			/\bconst\s+([\w$]+)\s*(?::[^=;]+)?=\s*(?=(?:useCallback\s*\(\s*)?async\b)/g,
		),
	].map((match) => {
		const start = match.index + match[0].length

		return {
			body: [
				start,
				statementEnd(code, start),
			] as Range,
			name: match[1],
		}
	})

	return [
		...findings,
		...recursions(code, [
			...functions,
			...arrows,
		]),
	]
}

/** Offset of the `{` a native statement opens after `from`, its conditions skipped. */
function nativeBody(code: string, from: number): number {
	let index = from

	while (index < code.length && code[index] !== '{') {
		if (/[)\]};]/.test(code[index])) {
			return -1
		}

		index =
			code[index] === '(' || code[index] === '['
				? closeOf(code, index) + 1 || code.length
				: index + 1
	}

	return index < code.length ? index : -1
}

/** A request, in a language that marks it (`await`) and one that does not. */
const NATIVE_REQUEST =
	/\bawait\b|\b(?:fetch|list|load|read|request|next|search)\w*\s*\(/

/**
 * The pieces of a project's own that hide the walk in two places: the function
 * that asks for the next page while there is one (`readOn()`), and the value
 * that changes with each page (`step`, made of `pages.count`).
 */
type NativeHelpers = {
	arrivals: Set<string>
	asks: Set<string>
}

/** Whether it hangs from what is drawn only while there is more — the last row of a lazy list, read as it comes into sight. */
function isShownForMore(code: string, at: number): boolean {
	let open = enclosingOpen(code, at)

	while (open !== -1) {
		const condition = /\bif\b[^{}\n]*$/.exec(code.slice(0, open))?.[0]

		if (condition !== undefined && MORE_PAGES.test(condition)) {
			return true
		}

		open = enclosingOpen(code, open)
	}

	return false
}

const uses = (names: Set<string>, text: string, after: string) =>
	names.size > 0 &&
	new RegExp(
		`\\b(?:${[
			...names,
		].join('|')})\\b${after}`,
	).test(text)

function nativeFunctionsOf(code: string): {
	body: Range
	name: string
}[] {
	return [
		...code.matchAll(/\bfun(?:c)?\s+(?:<[^>]*>\s*)?(?:[\w<>, *]+\.)?(\w+)/g),
	].flatMap((match) => {
		const parameters = code.indexOf('(', match.index + match[0].length)
		const close = parameters === -1 ? -1 : closeOf(code, parameters)
		const header = /^[^{}\n]*(?=\{)/.exec(code.slice(close + 1))
		const open = header ? close + 1 + header[0].length : -1

		return open === -1 || close === -1
			? []
			: [
					{
						body: [
							open,
							closeOf(code, open),
						],
						name: match[1],
					},
				]
	})
}

function nativeHelpersOf(codes: string[]): NativeHelpers {
	const helpers: NativeHelpers = {
		arrivals: new Set(),
		asks: new Set(),
	}

	for (const code of codes) {
		for (const { body, name } of nativeFunctionsOf(code)) {
			const text = code.slice(...body)

			if (MORE_PAGES.test(text) && NEXT_PAGE_CALL.test(text)) {
				helpers.asks.add(name)
			}
		}

		for (const match of code.matchAll(
			/\b(?:var|val)\s+(?:[\w<>, *]+\.)?(\w+)\s*:[^={\n]*(?:\{|get\(\)\s*=)[^\n]*\b(?:items|pages)\s*\.\s*(?:count|size)\b/g,
		)) {
			helpers.arrivals.add(match[1])
		}
	}

	return helpers
}

function nativeFindings(
	code: string,
	file: string,
	helpers: NativeHelpers,
): Finding[] {
	const swift = file.endsWith('.swift')
	const findings: Finding[] = []

	for (const match of code.matchAll(/(?<![\w.])(while|repeat|for|do)\b/g)) {
		const at = match.index
		const open = nativeBody(code, at + match[0].length)
		const close = open === -1 ? -1 : closeOf(code, open)

		if (close === -1) {
			continue
		}

		// Swift's `do { … } catch` runs once; Kotlin's `do` and Swift's `repeat` end in a `while`.
		const condition = skipSpace(code, close + 1)
		const endsInWhile = code.startsWith('while', condition)
		const once = match[1] === 'do' && !endsInWhile
		// `for await event in stream`: each turn waits for something that happened.
		const stream = /^for\s+(?:try\s+)?await\b/.test(code.slice(at, open))
		const tail = endsInWhile
			? code.slice(condition, code.indexOf('\n', condition) + 1 || undefined)
			: ''
		const text = `${code.slice(at, close)}${tail}`

		if (once || stream) {
			continue
		}

		if (
			NEXT_PAGE_CALL.test(text) ||
			(NATIVE_REQUEST.test(text) && MORE_PAGES.test(text))
		) {
			findings.push({
				at,
				message: loopMessage(match[1]),
			})
		}
	}

	// `.task(id: items.count) { fetchNextPage() }`, `LaunchedEffect(items.size) { loadMore() }`: the page that arrives asks for the next.
	for (const match of code.matchAll(
		swift
			? /\.\s*(?:task|onChange)\s*(?=\()/g
			: /(?<![\w.])LaunchedEffect\s*(?=\()/g,
	)) {
		const at = match.index
		const parameters = at + match[0].length
		const key = code.slice(parameters, closeOf(code, parameters))
		const open = skipSpace(code, closeOf(code, parameters) + 1)
		const body = code[open] === '{' ? code.slice(open, closeOf(code, open)) : ''
		const byArrival =
			/\b(?:count|size)\b/.test(key) || uses(helpers.arrivals, key, '')
		const asks =
			NEXT_PAGE_CALL.test(body) || uses(helpers.asks, body, '\\s*\\(')

		const byGesture =
			REACHED_BY_GESTURE.test(key + body) || isShownForMore(code, at)

		if (byArrival && asks && !byGesture) {
			findings.push({
				at,
				message: `the page that arrives asks for the next one — ${INSTEAD}`,
			})
		}
	}

	// Kotlin's `state.collect { if (it.hasNextPage) fetchNextPage() }`: the same, watching the list itself.
	for (const match of code.matchAll(
		/(?<![\w])(\w*[sS]tate)\s*\.\s*collect(?:Latest)?\s*(?=\{)/g,
	)) {
		const open = match.index + match[0].length
		const body = code.slice(open, closeOf(code, open))

		if (
			!/list|scroll|grid|pager/i.test(match[1]) &&
			NEXT_PAGE_CALL.test(body) &&
			!REACHED_BY_GESTURE.test(body)
		) {
			findings.push({
				at: match.index,
				message: `the page that arrives asks for the next one — ${INSTEAD}`,
			})
		}
	}

	return [
		...findings,
		...recursions(code, nativeFunctionsOf(code)),
	]
}

const NATIVE_SOURCE =
	/^(?:apps|packages)\/[^/]+\/(?:[^/]+\/)*(?:android|ios)\/.+\.(?:kt|swift)$/
const NATIVE_ASIDE =
	/(?:^|\/)(?:~sdk|\.build|build|\.gradle|DerivedData|(?:android|unit)?[tT]ests?|\w+(?:UI)?Tests)\/|Tests?\.(?:kt|swift)$/

/**
 * `API-13` — a screen never asks for every page of a list.
 *
 * Web, in the frontend sources of `apps/*` and `packages/*` (tests and
 * generated code aside): an effect that asks for the next page with no sign of
 * the person reaching the end; a `for`, `while` or `do` that asks for page
 * after page; `Promise.all` — or `useQueries` — over the pages; a function
 * that calls itself for the page after. Swift and Kotlin: the same loops
 * (`while`, `repeat`, `for`, `do … while`), the same recursion, and the effect
 * keyed on how many items arrived (`.task(id: items.count)`,
 * `LaunchedEffect(items.size)`) or watching the list's own state
 * (`state.collect { … fetchNextPage() }`), the project's helpers followed.
 *
 * Passes: the next page asked by a gesture — `onEndReached`, `onClick`, an
 * `IntersectionObserver`, the last row's `onAppear`, an effect of what is drawn
 * only while there is more, a `LazyColumn` watched by its scroll — and `useInfiniteQuery` itself.
 */
export const noWholeList: Check = {
	id: 'no-whole-list',
	rules: [
		RULE,
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const web = interfaceSources(context).filter(
			(file) => layerOf(context, file) === 'frontend',
		)
		const native = context.files.filter(
			(file) => NATIVE_SOURCE.test(file) && !NATIVE_ASIDE.test(file),
		)

		const report = (file: string, source: string, findings: Finding[]) => {
			for (const { at, message } of findings) {
				violations.push({
					file,
					line: lineOf(source, at),
					message,
					rule: RULE,
				})
			}
		}

		for (const file of web) {
			const source = await context.read(file)

			report(file, source, webFindings(source))
		}

		const codes = new Map<string, string>()

		for (const file of native) {
			codes.set(file, codeOf(await context.read(file)))
		}

		const helpers = nativeHelpersOf([
			...codes.values(),
		])

		for (const [file, code] of codes) {
			report(file, code, nativeFindings(code, file, helpers))
		}

		return conclude(
			'no-whole-list',
			violations,
			web.length + native.length,
			'frontend source(s)',
		)
	},
}
