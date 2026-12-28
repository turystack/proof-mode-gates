import type { Check, CheckContext, Violation } from '@/types.js'

import { lineOf } from '@/checks/conclude.js'
import {
	concludeInterface,
	interfaceSources,
} from '@/checks/interface-decisions.js'
import { componentFile, expressionEnd, openingTags } from '@/checks/jsx-tags.js'
import { closeOf, importsOf, scan } from '@/checks/source.js'

/** `STATUSES`, `Object.entries(LABELS)`: a set the code fixes, not rows the API answers. */
const FIXED_SET = /(?:^|[^\w$.])[A-Z][A-Z0-9_]*\)?\s*$/

const ITEM_RENDERER = /\b(?:renderItem|renderRow|selector)\s*(?:=\s*\{|:)\s*/g

const SDK_CLIENT = /~sdk(?:\/|$)/

type Range = readonly [
	number,
	number,
]

/** The argument of every `.map(` over rows — a constant's `.map` is left out. */
function mappedCallbacks(code: string): Range[] {
	const ranges: Range[] = []

	for (const match of code.matchAll(/\??\.(?:map|flatMap)\s*\(/g)) {
		const at = match.index ?? 0
		const open = at + match[0].length - 1
		const close = closeOf(code, open)
		const fixed = FIXED_SET.test(code.slice(0, at))

		if (close !== -1 && !fixed) {
			ranges.push([
				open + 1,
				close,
			])
		}
	}

	return ranges
}

/** What renders one item: a `.map` callback, a `renderItem`, a column's `selector` — a named function followed in the file. */
function itemRenderers(code: string): Range[] {
	const ranges = mappedCallbacks(code)

	for (const match of code.matchAll(ITEM_RENDERER)) {
		const start = (match.index ?? 0) + match[0].length
		const end = expressionEnd(code, start)
		const name = /^\s*([a-z][\w$]*)\s*$/.exec(code.slice(start, end))?.[1]
		const declared =
			name === undefined
				? undefined
				: new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(code)

		if (!declared) {
			ranges.push([
				start,
				end,
			])
			continue
		}

		const parameters = closeOf(code, declared.index + declared[0].length - 1)
		const body = parameters === -1 ? -1 : code.indexOf('{', parameters)

		if (body !== -1) {
			ranges.push([
				body,
				closeOf(code, body),
			])
		}
	}

	return ranges
}

/**
 * The first read of the component that asks by something it received: a
 * generated read hook, or `useQuery` over generated options, with an argument
 * that is not a constant. A read with no argument, or a constant one, is one
 * cached answer however many items ask; one with `enabled` waits for the
 * person to open it.
 */
function readPerInstance(source: string): string | undefined {
	const scanned = scan(source)
	const { code } = scanned
	const generated = new Set(
		importsOf(source, scanned)
			.filter(({ module }) => SDK_CLIENT.test(module))
			.map(({ local }) => local),
	)

	for (const match of code.matchAll(
		/\b(use(?:Get|List)[A-Z][\w$]*|(?:get|list)[A-Z][\w$]*QueryOptions)\s*\(/g,
	)) {
		const name = match[1]
		const open = (match.index ?? 0) + match[0].length - 1
		const close = closeOf(code, open)

		if (close === -1 || !generated.has(name)) {
			continue
		}

		const argument = source.slice(open + 1, close).trim()
		const constant =
			/^(?:|undefined|[A-Z][A-Z0-9_]*|(['"])[^'"]*\1)\s*,?$/.test(argument)
		const around = name.startsWith('use')
			? argument
			: source.slice(open, code.indexOf('})', close) + 1 || close)
		const waits = /\benabled\b/.test(around)

		if (!constant && !waits) {
			return name
		}
	}

	return undefined
}

/**
 * `API-12` — the number of reads of a screen never grows with its rows.
 *
 * Three shapes of the same defect: `useQueries` with one query per row, a
 * request of the generated client inside a `.map`, and a component rendered
 * once per item — in a `.map`, a `renderItem`, a column's `selector` — that
 * reads by what it received. The record the API answers is complete; a field
 * it lacks is asked of the contract, never of a second request per row.
 *
 * Followed one component deep, by name. Not read: a read with `enabled` (it
 * waits for the person to open something), a component two files answer to,
 * and a set the code fixes (`STATUSES.map`). What is a real exception — a
 * private file's signed address, asked when the photo is opened — is declared
 * in `turystack.interface.exceptions`.
 */
export const noReadPerItem: Check = {
	id: 'no-read-per-item',
	rules: [
		'API-12',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const read = new Map<string, string | undefined>()
		let inspected = 0

		async function readOf(file: string): Promise<string | undefined> {
			if (!read.has(file)) {
				read.set(file, readPerInstance(await context.read(file)))
			}

			return read.get(file)
		}

		for (const file of interfaceSources(context)) {
			const source = await context.read(file)
			const scanned = scan(source)
			const { code } = scanned
			const mapped = mappedCallbacks(code)
			const isWithin = (at: number, [start, end]: Range) =>
				at >= start && at < end

			for (const match of code.matchAll(/\buseQueries\s*\(/g)) {
				const at = match.index ?? 0
				const end = closeOf(code, at + match[0].length - 1)

				inspected += 1

				if (
					mapped.some(([start]) =>
						isWithin(start, [
							at,
							end,
						]),
					)
				) {
					violations.push({
						file,
						line: lineOf(source, at),
						message:
							'useQueries asks once per row — the API answers the record complete; a field it lacks goes into the contract',
						rule: 'API-12',
					})
				}
			}

			const clients = importsOf(source, scanned).filter(
				({ local, module, typeOnly }) =>
					!typeOnly &&
					SDK_CLIENT.test(module) &&
					/^(?:get|list)[A-Z]/.test(local) &&
					// Options and keys are no request: `useQueries` above judges the options.
					!/(?:QueryKey|QueryOptions)$/.test(local),
			)

			for (const { local } of clients) {
				for (const match of code.matchAll(
					new RegExp(`\\b${local}\\s*\\(`, 'g'),
				)) {
					const at = match.index ?? 0

					if (mapped.some((range) => isWithin(at, range))) {
						violations.push({
							file,
							line: lineOf(source, at),
							message: `${local}() runs once per row — one read answers the whole list; a list by ids is an operation of the contract`,
							rule: 'API-12',
						})
					}
				}
			}

			if (!file.endsWith('.tsx')) {
				continue
			}

			const reported = new Set<string>()

			for (const [start, end] of itemRenderers(code)) {
				inspected += 1

				for (const tag of openingTags(code, undefined, start, end)) {
					const target = componentFile(context, file, tag.name)
					const hook = target === undefined ? undefined : await readOf(target)

					if (hook === undefined || reported.has(tag.name)) {
						continue
					}

					reported.add(tag.name)
					violations.push({
						file,
						line: lineOf(source, tag.open),
						message: `<${tag.name}> is rendered once per item and reads by itself (${hook} in ${target}) — a request per row; the list's record carries what the item shows`,
						rule: 'API-12',
					})
				}
			}
		}

		return concludeInterface(
			context,
			{
				id: 'no-read-per-item',
				rule: 'API-12',
			},
			violations,
			inspected,
			'item renderer(s) and parallel read(s)',
		)
	},
}

/**
 * `PRF-5` — a screen does not read again by itself.
 *
 * What a read may cost is the cache's to decide, once, in the query client. A
 * timer with no end, a refetch on focus and a refetch when the network comes
 * back are each a screen deciding alone to keep asking: requests nobody opened,
 * and rows that move under the person's hand. A poll that **ends** passes — `refetchInterval` as
 * a function that answers `false` when the work is done (`UST-14`). A read
 * that must watch (an alert someone cannot miss) is declared in
 * `turystack.interface.exceptions`. What a live channel missed while it was
 * down is invalidated by the channel's owner (`API-8`), never by this option.
 */
export const noSelfRefetch: Check = {
	id: 'no-self-refetch',
	rules: [
		'PRF-5',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = interfaceSources(context)

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)

			for (const match of code.matchAll(
				/\b(refetchInterval|refetchOnReconnect|refetchOnWindowFocus)\s*:/g,
			)) {
				const at = match.index ?? 0
				const start = at + match[0].length
				const value = code.slice(start, expressionEnd(code, start))
				const ends = /\bfalse\b/.test(value)
				// A type names the option; it decides nothing.
				const declaration = /^\s*(?:boolean|number|string)\b/.test(value)

				if (ends || declaration) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, at),
					message:
						match[1] === 'refetchInterval'
							? 'refetchInterval with no end — a poll answers `false` when what it waits for ended; a read that must watch is declared in turystack.interface.exceptions'
							: `${match[1]} at a call site — how long a read is worth is the cache’s decision (staleTime), made once`,
					rule: 'PRF-5',
				})
			}
		}

		return concludeInterface(
			context,
			{
				id: 'no-self-refetch',
				rule: 'PRF-5',
			},
			violations,
			files.length,
			'frontend file(s)',
		)
	},
}

export const SCREEN_READ_CHECKS: Check[] = [
	noReadPerItem,
	noSelfRefetch,
]
