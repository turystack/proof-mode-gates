import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	declarationOf,
	enclosingEnd,
	enclosingOpen,
	type Range,
	statementEnd,
} from '@/checks/loops.js'
import {
	isProjectSource,
	isTestFile,
	layerOf,
} from '@/checks/project-source.js'
import {
	closeOf,
	objectEntries,
	scan,
	skipSpace,
	splitTopLevel,
} from '@/checks/source.js'

const RULE = 'REP-L1'

const BACKEND_SOURCE = /^(?:apps|domains|packages)\/[^/]+\/src\/.+\.ts$/
/** Route contracts hold mocks — pages made by hand on purpose —, and so do the test helpers. */
const ASIDE =
	/\.(?:contract|fixtures?|mocks?)\.ts$|\/(?:e2e|fixtures|mocks?|tests?|testing)\//

function backendSources(context: CheckContext): string[] {
	return context.files.filter(
		(file) =>
			BACKEND_SOURCE.test(file) &&
			!ASIDE.test(file) &&
			!isTestFile(file) &&
			isProjectSource(context, file) &&
			// A domain is the backend's, though its e-mails are written in JSX.
			(file.startsWith('domains/') || layerOf(context, file) === 'backend'),
	)
}

/** What a chain ends in, arguments left out: `rows.filter(…).length` → `rows.filter().length`. */
function withoutArguments(code: string, [start, end]: Range): string {
	let text = ''
	let index = start

	while (index < end) {
		const close = /[([{]/.test(code[index]) ? closeOf(code, index) : -1
		const kept =
			close !== -1 &&
			code[index] === '(' &&
			(/\bMath\s*\.\s*\w+\s*$/.test(text) || !/[\w$>]\s*$/.test(text))

		if (close === -1) {
			text += code[index]
			index += 1
		} else {
			text += kept
				? `(${withoutArguments(code, [
						index + 1,
						close,
					])})`
				: `${code[index]}${code[close]}`
			index = close + 1
		}
	}

	return text
}

/** `PLANS.length`: a set the code fixes, not rows the database answers. */
const isConstant = (name: string) => /^[A-Z][A-Z0-9_]*$/.test(name)

function isFixedSet(code: string, name: string, at: number): boolean {
	const declared = isConstant(name) ? undefined : declarationOf(code, name, at)
	const root = declared
		? /^\s*([\w$]+)/.exec(code.slice(...declared.value))?.[1]
		: name

	return root !== undefined && isConstant(root)
}

/** The list whose `.length` the expression is made of, its variables followed. */
function lengthBehind(
	code: string,
	range: Range,
	depth = 0,
): string | undefined {
	const text = withoutArguments(code, range).replace(
		// `rows.length === 0 ? 0 : total` asks whether there is any, and counts nothing.
		/\.\s*length\s*(?:[=!]==?|[<>]=?)\s*[\w$.]+/g,
		'',
	)
	const measured =
		/(?<![\w$.])([\w$]+)(?:\s*\??\.\s*\w+\s*(?:\(\))?)*?\s*\??\.\s*length\b/.exec(
			text,
		)?.[1]

	if (measured !== undefined) {
		return isFixedSet(code, measured, range[0]) ? undefined : measured
	}

	if (depth === 3) {
		return undefined
	}

	for (const [, name] of text.matchAll(
		/(?<![\w$.])([a-z_$][\w$]*)(?!\s*[\w$(:])/g,
	)) {
		const declared = declarationOf(code, name, range[0])
		const behind = declared && lengthBehind(code, declared.value, depth + 1)

		if (behind !== undefined) {
			return behind
		}
	}

	return undefined
}

/** The `x.slice(<a start that moves>, …)` a value is, itself or through its variable. */
function slicedPage(code: string, [start, end]: Range): string | undefined {
	const text = code.slice(start, end)
	const name = /^\s*([\w$]+)\s*$/.exec(text)?.[1]
	const declared = name ? declarationOf(code, name, start) : undefined
	const from = declared ? declared.value[0] : start
	const until = declared ? declared.value[1] : end

	for (const match of code
		.slice(from, until)
		.matchAll(/([\w$]+)[\s)\]]*\??\.\s*slice\s*\(/g)) {
		const open = from + match.index + match[0].length - 1
		const [first] = splitTopLevel(code, open + 1, closeOf(code, open))
		const fixed =
			first === undefined ||
			/^\s*-?[\d_]+\s*$/.test(code.slice(...first)) ||
			isFixedSet(code, match[1], from)

		if (!fixed) {
			return match[1]
		}
	}

	return undefined
}

/**
 * `REP-L1` — a page is cut by the database, never by the code.
 *
 * In every backend source, entities and `support/` included: an answer whose
 * `total_items` or `total_pages` is the `.length` of an array — written there
 * or behind its variables —, and an answer with a `meta` whose `data` is
 * `x.slice(<a start that moves>, …)`. Either says the whole list was read to
 * show a part of it.
 *
 * Passes: a total that came from `count` or `findPage`, the `slice(0, limit)`
 * of a read of `limit + 1` rows, a set the code fixes (`PLANS.length`), and a
 * total that arrives as a parameter — who counted it is not in the file.
 */
export const noMemoryPage: Check = {
	id: 'no-memory-page',
	rules: [
		RULE,
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = backendSources(context)

		for (const file of files) {
			const source = await context.read(file)

			if (!/\b(?:total_items|total_pages|slice)\b/.test(source)) {
				continue
			}

			const { code } = scan(source)
			/** One finding per answer, by the `{` of the object that holds `data` and `meta`. */
			const answers = new Set<number>()

			for (const match of code.matchAll(
				/(?<![\w$.])(data|total_items|total_pages)\s*(?=[:,}\n])/g,
			)) {
				const at = match.index
				const holder = enclosingOpen(code, at)

				if (holder === -1 || code[holder] !== '{') {
					continue
				}

				const entries = objectEntries(source, code, holder)
				const entry = entries.find(({ offset }) => offset === at)
				const isMeta = /\bmeta\s*:\s*$/.test(code.slice(0, holder))
				const answer = isMeta ? enclosingOpen(code, holder) : holder

				if (!entry || answers.has(answer)) {
					continue
				}

				const isData = match[1] === 'data'
				const hasMeta = entries.some(({ key }) => key === 'meta')

				if (isData && !hasMeta) {
					continue
				}

				const list = isData
					? slicedPage(code, entry.value)
					: lengthBehind(code, entry.value)

				if (list === undefined) {
					continue
				}

				answers.add(answer)
				violations.push({
					file,
					line: lineOf(source, at),
					message: isData
						? `\`data\` is a slice of \`${list}\` — a page cut in memory reads the whole list to show a part of it; the database cuts it (\`findPage\`, or \`limit\` and \`offset\` in \`query()\`)`
						: `\`${match[1]}\` is the length of \`${list}\` — a page counted in memory reads the whole list to show a part of it; the database counts it (\`findPage\`, or \`count\`)`,
					rule: RULE,
				})
			}
		}

		return conclude(
			'no-memory-page',
			violations,
			files.length,
			'backend source(s)',
		)
	},
}

const FIND_MANY = /(?<![\w$])[\w$]*[rR]epository\s*\??\.\s*findMany\s*(?=[<(])/g

/** Whether the read asks for every row that matches: no `limit`, no lock, nothing the file does not show. */
function readsEveryRow(source: string, code: string, open: number): boolean {
	const brace = skipSpace(code, open + 1)

	if (code[brace] === ')') {
		return true
	}

	return (
		code[brace] === '{' &&
		objectEntries(source, code, brace).every(
			({ key, spread }) =>
				spread === undefined && key !== 'limit' && key !== 'lock',
		)
	)
}

/** The variable a read is kept in: `const rows = await …`, or its place in a `Promise.all`. */
function variableOf(
	code: string,
	at: number,
):
	| {
			at: number
			name: string
	  }
	| undefined {
	const before = code.slice(0, at)
	const own =
		/\bconst\s+([\w$]+)\s*(?::[^=;]+)?=\s*await\s+(?:this\s*\.\s*)?$/.exec(
			before,
		)

	if (own) {
		return {
			at: own.index,
			name: own[1],
		}
	}

	const list = enclosingOpen(code, at)
	const together =
		code[list] === '['
			? /\bconst\s*\[([^\]=]*)\]\s*=\s*await\s+Promise\s*\.\s*all\s*\(\s*$/.exec(
					code.slice(0, list),
				)
			: undefined

	if (!together) {
		return undefined
	}

	const position = splitTopLevel(code, list + 1, closeOf(code, list)).findIndex(
		([start, end]) => at >= start && at < end,
	)
	// A read inside a `.then(…)` or a condition is not the item of the list.
	const [start] = splitTopLevel(code, list + 1, closeOf(code, list))[position]
	const isItem = /^\s*(?:this\s*\.\s*)?$/.test(code.slice(start, at))
	const name = together[1].split(',')[position]?.trim()

	return isItem && name && /^[\w$]+$/.test(name)
		? {
				at: together.index,
				name,
			}
		: undefined
}

/** A row's own method decides: a rule of the entity, which a `where` would write a second time. */
const ROW_RULE =
	/\.\s*(?!(?:endsWith|getTime|has|includes|startsWith)\b)[\w$]+\s*\(/

/** Whether a use of the variable only counts it, adds it up or takes its largest. */
function onlyMeasures(code: string, at: number, name: string): boolean {
	const before = code.slice(0, at)
	let index = at + name.length

	for (;;) {
		const step = /^\s*\??\.\s*(filter|flatMap|length|map|reduce)\b\s*/.exec(
			code.slice(index),
		)

		if (!step) {
			break
		}

		index += step[0].length

		if (step[1] === 'length') {
			return true
		}

		const close = code[index] === '(' ? closeOf(code, index) : -1

		if (close === -1 || ROW_RULE.test(code.slice(index + 1, close))) {
			return false
		}

		if (step[1] === 'reduce') {
			const [, initial] = splitTopLevel(code, index + 1, close)

			// A sum starts from a number; one that starts from `{}` or a `Map` groups the rows.
			return (
				initial !== undefined &&
				/^\s*-?[\d_.]+\s*$/.test(code.slice(...initial))
			)
		}

		index = close + 1
	}

	const isExtreme = /\bMath\s*\.\s*(?:max|min)\s*\([^()]*\.\.\.\s*$/.test(
		before,
	)
	const isSum = /(?<![\w$.])sumBy\s*\(\s*$/.test(before)
	const isDistinct =
		/\bnew\s+Set\s*(?:<[^>()]*>\s*)?\(\s*$/.test(before) &&
		/^\s*,?\s*\)\s*\.\s*size\b/.test(code.slice(index))
	const isWhole = index === at + name.length

	return (isExtreme && !isWhole) || (isSum && isWhole) || isDistinct
}

/**
 * `REP-L1` — a number is asked of the database, never made out of its rows.
 *
 * In every backend source: `const rows = await xRepository.findMany({ … })`
 * with no `limit` — or its place in a `const [a, rows] = await Promise.all` —
 * where **every** use of `rows` only measures it: `rows.length`,
 * `rows.filter(…).length`, a `reduce` that starts from a number, `sumBy(rows,
 * …)`, `Math.max(...rows.map(…))`, `new Set(rows.map(…)).size`.
 *
 * One other use — returned, passed on, walked, read by position — and it is
 * not a finding, nor is a read with `lock` (a limit held by locked rows cannot
 * be a `count`), with a spread (a `limit` may be in it), one an operation made,
 * or one whose rows are chosen by a method of the entity
 * (`rows.filter((row) => row.isLastOwner())`). A wrong finding costs more here than a missed one.
 */
export const noRowsToCount: Check = {
	id: 'no-rows-to-count',
	rules: [
		RULE,
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = backendSources(context)
		let reads = 0

		for (const file of files) {
			const source = await context.read(file)

			if (!source.includes('findMany')) {
				continue
			}

			const { code } = scan(source)

			for (const match of code.matchAll(FIND_MANY)) {
				const at = match.index
				const end = at + match[0].length
				const open =
					code[end] === '<' ? skipSpace(code, closeOf(code, end) + 1) : end

				reads += 1

				const kept = readsEveryRow(source, code, open)
					? variableOf(code, at)
					: undefined

				if (!kept) {
					continue
				}

				const from = statementEnd(code, code.indexOf('=', kept.at) + 1)
				const uses = [
					...code
						.slice(from, enclosingEnd(code, from))
						.matchAll(
							new RegExp(
								`(?<![\\w$]|(?<!\\.\\.)\\.)${kept.name.replace(/\$/g, '\\$')}(?![\\w$])`,
								'g',
							),
						),
				].map(({ index }) => from + index)
				const measured =
					uses.length > 0 &&
					uses.every((use) => onlyMeasures(code, use, kept.name))

				if (!measured) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, at),
					message: `every row is read into \`${kept.name}\` and only measured — the database answers the number: \`count\`, \`exists\`, \`countBy\`, or \`aggregate\` for a sum, a maximum or a group`,
					rule: RULE,
				})
			}
		}

		return conclude('no-rows-to-count', violations, reads, 'findMany read(s)')
	},
}

export const MEMORY_LIST_CHECKS: Check[] = [
	noMemoryPage,
	noRowsToCount,
]
