import type { CheckContext } from '@/types.js'

import { closeOf } from '@/checks/source.js'

/**
 * What a check reads of JSX, in code already scanned (comments and literal
 * contents blanked, offsets kept): the opening tags of a component, the
 * attributes each one writes, and the file a component's name leads to.
 */

export type OpeningTag = {
	/** The tag from `<` to before its `>`, in scanned code, without its type arguments. */
	attributes: string
	/** Offset of the `>` that ends the opening tag. */
	end: number
	name: string
	/** Offset of the `<`. */
	open: number
	/** Whether props arrive through a spread, so an absent attribute proves nothing. */
	spread: boolean
}

/** Past the type arguments that start at `at` (`<Select<Order, string>`), or `at` where there are none. */
function pastTypeArguments(code: string, at: number): number {
	if (code[at] !== '<') {
		return at
	}

	let depth = 0

	for (let next = at; next < code.length; next += 1) {
		if (code[next] === '<') {
			depth += 1
		} else if (code[next] === '>' && code[next - 1] !== '=') {
			depth -= 1

			if (depth === 0) {
				return next + 1
			}
		}
	}

	return -1
}

/** Where the opening tag whose attributes start at `open` ends, or -1. */
function tagEnd(code: string, open: number): number {
	let depth = 0

	for (let at = open; at < code.length; at += 1) {
		const character = code[at]

		if (character === '{') {
			depth += 1
		} else if (character === '}') {
			depth -= 1
		} else if (character === '>' && depth === 0) {
			return at
		}
	}

	return -1
}

/** The attributes of the tag, without what its `{…}` hold. */
function withoutValues(attributes: string): string {
	let depth = 0
	let out = ''

	for (const character of attributes) {
		if (character === '{') {
			depth += 1
		} else if (character === '}') {
			depth -= 1
		} else if (depth === 0) {
			out += character
		}
	}

	return out
}

/**
 * The opening tags of a component (or of any, without `names`) in
 * `[from, to)`. A `<` glued to a word is a type argument (`useState<Order>`),
 * never a tag.
 */
export function openingTags(
	code: string,
	names?: ReadonlySet<string>,
	from = 0,
	to = code.length,
): OpeningTag[] {
	const tags: OpeningTag[] = []

	for (const match of code.matchAll(
		/(?<![\w$)])<([A-Z][\w$]*(?:\.[A-Z][\w$]*)*)(?=[\s/><])/g,
	)) {
		const open = match.index
		const name = match[1]

		if (open < from || open >= to || (names && !names.has(name))) {
			continue
		}

		const start = pastTypeArguments(code, open + match[0].length)
		const end = start === -1 ? -1 : tagEnd(code, start)

		if (end === -1) {
			continue
		}

		const attributes = `<${name}${code.slice(start, end)}`

		tags.push({
			attributes,
			end,
			name,
			open,
			spread: /\{\s*\.\.\./.test(attributes),
		})
	}

	return tags
}

/** Whether the tag itself writes the attribute — not an element inside one of its props. */
export function hasAttribute(tag: OpeningTag, name: string): boolean {
	return new RegExp(`\\s${name}(?=[\\s=/]|$)`).test(
		withoutValues(tag.attributes),
	)
}

/** An attribute written as a plain string (`variant="link"`), read from the source. */
export function textAttribute(
	source: string,
	tag: OpeningTag,
	name: string,
): string | undefined {
	return new RegExp(`\\s${name}\\s*=\\s*\\{?\\s*["']([^"']*)["']`).exec(
		source.slice(tag.open, tag.end),
	)?.[1]
}

/** Where the expression that starts at `start` ends: a top-level `,`, `;` or the bracket around it. */
export function expressionEnd(code: string, start: number): number {
	for (let at = start; at < code.length; at += 1) {
		const character = code[at]

		if ('([{'.includes(character)) {
			const close = closeOf(code, at)

			if (close === -1) {
				return code.length
			}

			at = close
		} else if (',;)]}'.includes(character)) {
			return at
		}
	}

	return code.length
}

/** `OrderCard` → `order-card`. */
function kebabOf(name: string): string {
	return name
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
		.toLowerCase()
}

/**
 * The file a component of this app is written in, by its name (`order-card.tsx`
 * for `OrderCard`): in the same app or package, else in `packages/`. Undefined
 * for a library's component and for a name two files answer to.
 */
export function componentFile(
	context: CheckContext,
	file: string,
	name: string,
): string | undefined {
	const suffix = `/${kebabOf(name)}.tsx`
	const root = /^(?:.*\/)?(?:apps|packages)\/[^/]+\//.exec(file)?.[0] ?? ''
	const named = context.files.filter((candidate) => candidate.endsWith(suffix))
	const own = named.filter((candidate) => candidate.startsWith(root))
	const found =
		own.length > 0
			? own
			: named.filter((candidate) => /(?:^|\/)packages\//.test(candidate))

	return found.length === 1 ? found[0] : undefined
}
