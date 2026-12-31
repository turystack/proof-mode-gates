import { closeOf, skipSpace, splitTopLevel } from '@/checks/source.js'

/**
 * What runs once per turn of a loop, and what a name in a file stands for —
 * for the gates that ask whether something is done once or once per item.
 */

export type Range = readonly [
	number,
	number,
]

export type Loop = {
	/** Offset of the word that opens it: `for`, `while`, `map`. */
	at: number
	/** The keyword or method, for the message. */
	kind: string
	/**
	 * It walks no list by itself: a `while`, a `do`, a `for` with a condition.
	 * It may walk pages, or only try the same thing again.
	 */
	isCounted?: boolean
	/** What runs on every turn: the body, a `while` condition, a callback. */
	turns: Range[]
	/** A callback given by its name: `rows.map(this.viewOf)`. */
	callback?: string
}

export const isWithin = (at: number, [start, end]: Range) =>
	at >= start && at < end

/** Offset of the bracket closing the block `at` sits in, or the end of the code. */
export function enclosingEnd(code: string, at: number): number {
	let index = at

	while (index < code.length) {
		if (/[([{]/.test(code[index])) {
			const close = closeOf(code, index)

			if (close === -1) {
				return code.length
			}

			index = close
		} else if (/[)\]}]/.test(code[index])) {
			return index
		}

		index += 1
	}

	return code.length
}

/** Offset of the `{` of the block or object literal `at` sits in. */
export function enclosingOpen(code: string, at: number): number {
	let depth = 0

	for (let index = at - 1; index >= 0; index -= 1) {
		if (/[)\]}]/.test(code[index])) {
			depth += 1
		} else if (/[([{]/.test(code[index])) {
			if (depth === 0) {
				return index
			}

			depth -= 1
		}
	}

	return -1
}

/** Where the expression or bare statement at `from` ends: a `;`, a `,`, a closing bracket, or a line it does not carry over. */
export function statementEnd(code: string, from: number): number {
	let index = from

	while (index < code.length) {
		const character = code[index]

		if (/[([{]/.test(character)) {
			const close = closeOf(code, index)

			if (close === -1) {
				return code.length
			}

			index = close + 1
			continue
		}

		if (/[)\]};,]/.test(character)) {
			return index
		}

		if (character === '\n') {
			const before = code.slice(from, index).trimEnd()
			const after = code.slice(skipSpace(code, index))
			const carries =
				before === '' ||
				/(?:[=+\-*/%&|?:<.]|=>|\b(?:await|return|new|typeof))$/.test(before) ||
				/^(?:[.?:&|+*/%=]|-(?!-)|as\b|satisfies\b)/.test(after)

			if (!carries) {
				return index
			}
		}

		index += 1
	}

	return index
}

const bodyOf = (code: string, from: number): Range => {
	const start = skipSpace(code, from)

	return code[start] === '{'
		? [
				start,
				closeOf(code, start),
			]
		: [
				start,
				statementEnd(code, start),
			]
}

/** The `(` of a call whose name ends at `from`, past its type arguments. */
function callOpen(code: string, from: number): number {
	let index = skipSpace(code, from)

	if (code[index] === '<') {
		index = skipSpace(code, closeOf(code, index) + 1)
	}

	return code[index] === '(' ? index : -1
}

/** Which argument of the call is run once per item. */
const PER_ITEM: Readonly<Record<string, number>> = {
	flatMap: 0,
	forEach: 0,
	from: 1,
	map: 0,
	reduce: 0,
}

/** A helper that runs a callback over a list: `mapWithConcurrency`, `inBatchesOf`, `forEachRow`. */
const LIST_HELPER =
	/(?<![\w$.])(\w*(?:mapWith|mapLimit|mapAsync|Each|[bB]atch|[cC]oncurren|[pP]arallel)\w*)\s*(?=[<(])/g

/** Every loop of the code: `for`, `while`, `do`, and the callbacks run once per item. */
export function loopsOf(code: string): Loop[] {
	const loops: Loop[] = []
	const afterDo = new Set<number>()

	for (const match of code.matchAll(/(?<![\w$.])do\s*(?=\{)/g)) {
		const at = match.index
		const body = bodyOf(code, at + match[0].length)
		const condition = skipSpace(code, body[1] + 1)

		if (body[1] !== -1 && code.startsWith('while', condition)) {
			afterDo.add(condition)
			loops.push({
				at,
				isCounted: true,
				kind: 'do',
				turns: [
					body,
					[
						condition,
						closeOf(code, code.indexOf('(', condition)),
					],
				],
			})
		}
	}

	for (const match of code.matchAll(
		/(?<![\w$.])(for|while)\s*(?:await\s*)?(?=\()/g,
	)) {
		const at = match.index
		const open = at + match[0].length
		const close = closeOf(code, open)

		if (close === -1 || afterDo.has(at)) {
			continue
		}

		const turns: Range[] = [
			bodyOf(code, close + 1),
		]
		// What a `for…of` walks is read once; a condition is read on every turn.
		const firstSemicolon = code.slice(open, close).indexOf(';')

		if (match[1] === 'while') {
			turns.push([
				open,
				close,
			])
		} else if (firstSemicolon !== -1) {
			turns.push([
				open + firstSemicolon,
				close,
			])
		}

		loops.push({
			at,
			isCounted: turns.length > 1,
			kind: match[1],
			turns,
		})
	}

	for (const match of [
		...code.matchAll(
			/(?:\.\s*(map|forEach|flatMap|reduce)|\bArray\s*\.\s*(from))\s*(?=[<(])/g,
		),
		...code.matchAll(LIST_HELPER),
	]) {
		const kind = match[1] ?? match[2] ?? ''
		const open = callOpen(code, match.index + match[0].length)
		const close = open === -1 ? -1 : closeOf(code, open)
		const given = close === -1 ? [] : splitTopLevel(code, open + 1, close)
		const place = PER_ITEM[kind]
		// A helper's callback is the function given that takes the item.
		const callback =
			place === undefined
				? given.find((argument) =>
						/^\s*(?:async\s*)?(?:\(\s*[^\s)][^=]*\)|[\w$]+)\s*(?::[^=]*)?=>/.test(
							code.slice(...argument),
						),
					)
				: given[place]

		if (!callback) {
			continue
		}

		const named =
			/^\s*((?:this\s*\.\s*)?[\w$]+)(?:\s*\.\s*bind\s*\(\s*this\s*\))?\s*$/.exec(
				code.slice(...callback),
			)?.[1]

		loops.push({
			at: match.index + match[0].indexOf(kind),
			callback: named?.replace(/\s/g, ''),
			kind,
			turns: [
				callback,
			],
		})
	}

	return loops.sort((left, right) => left.at - right.at)
}

/** The names a counted loop gives a new value to on each turn: `page` in `page += 1`, `id` in `const id = ids[index]`, `cursor` in `[cursor] = …`. */
export function changedIn(code: string, { turns }: Loop): Set<string> {
	const text = turns.map((turn) => code.slice(...turn)).join('\n')

	return new Set([
		...[
			...text.matchAll(
				/(?<![\w$.])([\w$]+)\s*(?::[^=;\n]+)?(?:=(?![=>])|\+\+|--|[+\-*/]=)/g,
			),
		].map(([, name]) => name),
		...[
			...text.matchAll(/(?<![\w$\])]\s*)[[{]([^=;[{]*)[\]}]\s*=(?![=>])/g),
		].flatMap(([, names]) => names.match(/[\w$]+/g) ?? []),
	])
}

export type Declared = {
	/** Offset of the declaration's name. */
	at: number
	/** `[start, end)` of the initializer. */
	value: Range
}

/** The `const <name> = …` in reach of `at`: the nearest one above it, in a block that holds it. */
export function declarationOf(
	code: string,
	name: string,
	at: number,
): Declared | undefined {
	const found = [
		...code
			.slice(0, at)
			.matchAll(
				new RegExp(
					`\\b(?:const|let|var)\\s+(${name.replace(/\$/g, '\\$')})(?![\\w$])`,
					'g',
				),
			),
	]

	for (const match of found.reverse()) {
		const nameAt = match.index + match[0].length - name.length
		const afterName = nameAt + name.length
		const equals =
			/^\s*(?::(?:(?!\b(?:const|let|var|return)\b)(?:[^=;]|=>))+?)?=(?![=>])/.exec(
				code.slice(afterName, at),
			)

		if (equals && enclosingEnd(code, afterName) >= at) {
			const start = afterName + equals[0].length

			return {
				at: nameAt,
				value: [
					start,
					statementEnd(code, start),
				],
			}
		}
	}

	return undefined
}
