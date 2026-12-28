import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'

/**
 * `STY-11` — a theme's behaviour is a component default, never CSS.
 *
 * A theme is look (its `theme.css`) plus, optionally, behaviour (its
 * `defaults.json`, handed to `TuryProvider` as `defaults`). The failure this
 * guards against is behaviour faked in the stylesheet: a floating label built
 * from `.form-field:has(> .label-root + .input-root …)` covers the controls
 * its selector lists and silently misses every other one — a phone field, a
 * picker, a field whose label is not the direct previous sibling.
 *
 * Two findings:
 * - in `themes/<name>/theme.css`, a `:has()` whose argument holds a sibling
 *   combinator or another component's `-root`, or a sibling combinator between
 *   two classes. A component reading its own content (`.button:has(> svg)`) or
 *   a state (`.form-floating-label[data-resting]`) is look, and passes;
 * - an app's `TuryProvider` mounted without `defaults`, which would drop the
 *   behaviour the theme declares.
 *
 * The generated theme build refuses the same selectors before it writes
 * anything; this is the runner's binding, so the report shows the law held.
 */

const THEME_STYLESHEET = /(?:^|\/)themes\/[a-z][a-z0-9-]*\/theme\.css$/
const APP_SOURCE = /(?:^|\/)apps\/[^/]+\/src\/.+\.tsx$/
const PROVIDER = /<TuryProvider\b/g
const SIBLING = /[+~](?!=)/
const COMPONENT_ROOT = /\.[a-z][a-z0-9-]*-root(?![a-z0-9-])/

/** Rule preludes (nested ones included), comments and strings skipped. */
function rulePreludes(css: string): {
	atRule: boolean
	selector: string
}[] {
	const preludes: {
		atRule: boolean
		selector: string
	}[] = []
	let start = 0
	let parentheses = 0

	for (let index = 0; index < css.length; index++) {
		const character = css[index]

		if (character === '/' && css[index + 1] === '*') {
			const end = css.indexOf('*/', index + 2)
			index = end < 0 ? css.length : end + 1
		} else if (character === '"' || character === "'") {
			const end = css.indexOf(character, index + 1)
			index = end < 0 ? css.length : end
		} else if (character === '(') {
			parentheses++
		} else if (character === ')') {
			parentheses--
		} else if (parentheses > 0) {
			// inside url(…), :has(…), calc(…): nothing ends here
		} else if (character === '{') {
			const selector = css
				.slice(start, index)
				.replace(/\/\*[\s\S]*?\*\//g, '')
				.trim()
			preludes.push({
				atRule: selector.startsWith('@'),
				selector,
			})
			start = index + 1
		} else if (character === '}' || character === ';') {
			start = index + 1
		}
	}

	return preludes
}

/** `a, b:is(c, d)` → ['a', 'b:is(c, d)']: commas outside parentheses only. */
function complexSelectors(selector: string): string[] {
	const parts: string[] = []
	let depth = 0
	let start = 0

	for (let index = 0; index < selector.length; index++) {
		const character = selector[index]

		if (character === '(' || character === '[') {
			depth++
		} else if (character === ')' || character === ']') {
			depth--
		} else if (character === ',' && depth === 0) {
			parts.push(selector.slice(start, index).trim())
			start = index + 1
		}
	}
	parts.push(selector.slice(start).trim())

	return parts.filter(Boolean)
}

/** The selector with every parenthesised and bracketed part blanked. */
function topLevel(selector: string): string {
	let depth = 0
	let flattened = ''

	for (const character of selector) {
		if (character === '(' || character === '[') {
			depth++
			flattened += depth === 1 ? character : ' '
		} else if (character === ')' || character === ']') {
			depth--
			flattened += depth === 0 ? character : ' '
		} else {
			flattened += depth > 0 ? ' ' : character
		}
	}

	return flattened
}

/** The argument of every `:has(…)` in a selector, nested ones included. */
function hasArguments(selector: string): string[] {
	const found: string[] = []
	let at = selector.indexOf(':has(')

	while (at >= 0) {
		let depth = 0
		const open = at + ':has'.length

		for (let index = open; index < selector.length; index++) {
			if (selector[index] === '(') {
				depth++
			} else if (selector[index] === ')') {
				depth--
				if (depth === 0) {
					found.push(selector.slice(open + 1, index))
					break
				}
			}
		}
		at = selector.indexOf(':has(', at + 1)
	}

	return found
}

/** A sibling combinator whose two sides each name a class. */
function joinsClassesAsSiblings(selector: string): boolean {
	const flattened = topLevel(selector)

	for (let index = 0; index < flattened.length; index++) {
		const isSibling =
			SIBLING.test(flattened[index] ?? '') && flattened[index + 1] !== '='

		if (!isSibling) {
			continue
		}

		const before = flattened.slice(0, index).trim().split(/\s|>/).pop() ?? ''
		const after =
			flattened
				.slice(index + 1)
				.trim()
				.split(/\s|>|\+|~/)[0] ?? ''
		const bothClasses = before.includes('.') && after.includes('.')

		if (bothClasses) {
			return true
		}
	}

	return false
}

/** The complex selectors of a stylesheet that encode behaviour as structure. */
export function structuralSelectors(css: string): string[] {
	const offending: string[] = []

	for (const { atRule, selector } of rulePreludes(css)) {
		if (atRule) {
			continue
		}

		for (const complex of complexSelectors(selector)) {
			const reachesAcross = hasArguments(complex).some((argument) => {
				const sibling = SIBLING.test(
					topLevel(argument).replace(/[~|^$*]=/g, ''),
				)

				return sibling || COMPONENT_ROOT.test(argument)
			})
			const offends = reachesAcross || joinsClassesAsSiblings(complex)

			if (offends) {
				offending.push(complex)
			}
		}
	}

	return offending
}

/** The `<TuryProvider …>` opening tags of a source that carry no `defaults`. */
function providersWithoutDefaults(source: string): number[] {
	const lines: number[] = []

	for (const match of source.matchAll(PROVIDER)) {
		const start = (match.index ?? 0) + match[0].length
		let depth = 0
		let end = start

		for (; end < source.length; end++) {
			const character = source[end]

			if (character === '{') {
				depth++
			} else if (character === '}') {
				depth--
			} else if (character === '>' && depth === 0) {
				break
			}
		}

		const attributes = source.slice(start, end)
		const passesDefaults = /(^|\s)defaults=/.test(attributes)

		if (!passesDefaults) {
			lines.push(source.slice(0, match.index).split('\n').length)
		}
	}

	return lines
}

export const themeBehaviour: Check = {
	id: 'theme-behaviour',
	rules: [
		'STY-11',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const stylesheets = context.files.filter((file) =>
			THEME_STYLESHEET.test(file),
		)
		const appSources = context.files.filter((file) => {
			const isAppSource = APP_SOURCE.test(file)
			const isTest = file.includes('.test.')

			return isAppSource && !isTest
		})

		for (const file of stylesheets) {
			const theme = file.split('/').at(-2) ?? '<name>'

			for (const selector of structuralSelectors(await context.read(file))) {
				violations.push({
					file,
					message: `\`${selector}\` fakes behaviour from how components sit — behaviour is a component default: declare it in themes/${theme}/defaults.json (e.g. { "FormField": { "labelFloating": true } }), never in CSS`,
					rule: 'STY-11',
				})
			}
		}

		let providers = 0

		for (const file of appSources) {
			const source = await context.read(file)
			const mounts = source.match(PROVIDER)?.length ?? 0
			providers += mounts

			for (const line of providersWithoutDefaults(source)) {
				violations.push({
					file,
					line,
					message:
						"TuryProvider without `defaults` — the theme's behaviour (its <theme>/defaults) never reaches the components; pass `defaults={themeDefaults}`",
					rule: 'STY-11',
				})
			}
		}

		return conclude(
			'theme-behaviour',
			violations,
			stylesheets.length + providers,
			'theme stylesheet(s) and TuryProvider mount(s)',
		)
	},
}
