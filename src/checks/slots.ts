import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'

/**
 * `STY-L4` — every element a primitive paints wears a name a theme can reach.
 *
 * The theming surface is class selectors: `.card-root`, `.select-trigger`,
 * `.input-field`. Where the class is missing the element is unreachable — it
 * renders, it looks right, and no theme can touch it. Nothing fails, which is
 * why it drifts: an audit of `@turystack/react-ui` found 257 such elements,
 * including a `Table` whose ten slots carried no name at all.
 *
 * The name is derived, never invented: a `tv()` slot keyed `cellContent` on
 * `table` must carry `table-cell-content`, and a `base` must carry some
 * `table-…`. Deriving it means the check can say what is missing rather than
 * only that something is, and two people naming the same slot land on the same
 * class.
 */

const COMPONENT = /^src\/(?:components|ui)\/([^/]+)\//

/** `cellContent` → `cell-content`. */
function kebab(key: string): string {
	return key.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
}

/** The body of the object literal whose `{` is at `open`. */
function block(source: string, open: number): string {
	let depth = 0

	for (let index = open; index < source.length; index++) {
		if (source[index] === '{') {
			depth++
		} else if (source[index] === '}') {
			depth--

			if (depth === 0) {
				return source.slice(open + 1, index)
			}
		}
	}

	return ''
}

function skipString(body: string, index: number): number {
	const quote = body[index]
	let cursor = index + 1

	while (cursor < body.length && body[cursor] !== quote) {
		if (body[cursor] === '\\') {
			cursor++
		}
		cursor++
	}

	return cursor + 1
}

function skipComment(body: string, index: number): number {
	if (body[index + 1] === '/') {
		const end = body.indexOf('\n', index)
		return end === -1 ? body.length : end + 1
	}

	const end = body.indexOf('*/', index + 2)
	return end === -1 ? body.length : end + 2
}

/**
 * The top-level entries of an object literal body.
 *
 * Scoping matters more than it looks. `base` is a `tv()` root, but it is also
 * an ordinary variant name — `size: { base: 'text-base' }` is a size called
 * "base" — and a file-wide regex cannot tell the two apart.
 */
export function entries(body: string): {
	key: string
	value: string
}[] {
	const out: {
		key: string
		value: string
	}[] = []
	let index = 0
	let depth = 0

	while (index < body.length) {
		const character = body[index]

		if (character === '{' || character === '[' || character === '(') {
			depth++
			index++
			continue
		}

		if (character === '}' || character === ']' || character === ')') {
			depth--
			index++
			continue
		}

		if (character === "'" || character === '"' || character === '`') {
			index = skipString(body, index)
			continue
		}

		if (
			character === '/' &&
			(body[index + 1] === '/' || body[index + 1] === '*')
		) {
			index = skipComment(body, index)
			continue
		}

		if (depth !== 0) {
			index++
			continue
		}

		const key = /^(['"`]?)(\w+)\1\s*:/.exec(body.slice(index))

		if (!key) {
			index++
			continue
		}

		let cursor = index + key[0].length

		while (cursor < body.length) {
			const isWhitespace = /\s/.test(body[cursor])

			if (!isWhitespace) {
				break
			}

			cursor++
		}

		const from = cursor
		let inner = 0

		while (cursor < body.length) {
			const current = body[cursor]

			if (current === '{' || current === '[' || current === '(') {
				inner++
			} else if (current === '}' || current === ']' || current === ')') {
				if (inner === 0) {
					break
				}
				inner--
			} else if (current === ',' && inner === 0) {
				break
			} else if (current === "'" || current === '"' || current === '`') {
				cursor = skipString(body, cursor) - 1
			} else if (
				current === '/' &&
				(body[cursor + 1] === '/' || body[cursor + 1] === '*')
			) {
				cursor = skipComment(body, cursor) - 1
			}

			cursor++
		}

		out.push({
			key: key[2],
			value: body.slice(from, cursor),
		})
		index = cursor
	}

	return out
}

/** Every class token a slot value contributes, string or array of strings. */
function classTokens(value: string): string[] {
	return [
		...value.matchAll(/'([^']*)'|"([^"]*)"/g),
	]
		.map((match) => match[1] ?? match[2])
		.join(' ')
		.split(/\s+/)
		.filter(Boolean)
}

export const slotsNamed: Check = {
	id: 'slots-named',
	rules: [
		'STY-L4',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const isScript = /\.tsx?$/.test(file)

			if (!isScript) {
				return false
			}

			const isTest = /\.test\./.test(file)

			return !isTest
		})

		let checked = 0

		for (const file of files) {
			const owner = COMPONENT.exec(file)?.[1]
			const source = await context.read(file).catch(() => '')

			if (!owner) {
				// An element painted from outside a component folder has no directory
				// to name it. `FilePicker` lived in `src/internal` for exactly as long
				// as nobody looked, publishing a class named after another component.
				const isComponentFile = /\.tsx$/.test(file)
				let paintsUnowned = false

				if (isComponentFile) {
					const isShadcn = file.startsWith('src/shadcn/')

					if (!isShadcn) {
						paintsUnowned = /className=/.test(source)
					}
				}

				if (paintsUnowned) {
					violations.push({
						file,
						message:
							'paints from outside a component folder — no directory owns it, so no slot can be named for it',
						rule: 'STY-L4',
					})
				}

				continue
			}

			const semantic = new RegExp(`^${owner}(-[a-z0-9-]+)?$`)
			const expected = (key: string) =>
				key === 'base' || key === 'root'
					? [
							owner,
							`${owner}-root`,
						]
					: [
							`${owner}-${kebab(key)}`,
						]

			for (const call of source.matchAll(/\btv\(\s*\{/g)) {
				const config = block(source, call.index + call[0].length - 1)

				for (const entry of entries(config)) {
					if (entry.key === 'base') {
						checked++

						const carriesSemanticClass = classTokens(entry.value).some(
							(token) => semantic.test(token),
						)

						if (!carriesSemanticClass) {
							violations.push({
								file,
								message: `a tv() base carries no \`${owner}-…\` class — the element renders and no theme can reach it`,
								rule: 'STY-L4',
							})
						}
					}

					if (entry.key === 'slots') {
						for (const slot of entries(entry.value.replace(/^\{|\}$/g, ''))) {
							checked++
							const want = expected(slot.key)
							const tokens = classTokens(slot.value)

							const carriesExpected = want.some((token) =>
								tokens.includes(token),
							)

							if (!carriesExpected) {
								violations.push({
									file,
									message: `slot \`${slot.key}\` does not carry \`${want[0]}\``,
									rule: 'STY-L4',
								})
							}
						}
					}
				}
			}

			const isComponentFile = file.endsWith('.tsx')

			if (isComponentFile) {
				for (const match of source.matchAll(/className="([^"]+)"/g)) {
					checked++
					const tokens = match[1].split(/\s+/)
					const carriesSlot = tokens.some((token) => {
						if (token === owner) {
							return true
						}

						return token.startsWith(`${owner}-`)
					})

					if (!carriesSlot) {
						violations.push({
							file,
							message: `className="${match[1]}" carries no \`${owner}-…\` slot`,
							rule: 'STY-L4',
						})
					}
				}
			}
		}

		// With no element in a component folder, the project has no slots to name.
		return conclude(
			'slots-named',
			checked === 0 ? [] : violations,
			checked,
			'painted element(s)',
		)
	},
}

/** The axes a design treats differently, and so a theme has to tell apart. */
const AXES = [
	'variant',
	'size',
	'tone',
	'density',
] as const

/** A source file of a component folder, as opposed to its tests and stories. */
const COMPONENT_SOURCE = /^(src\/(?:components|ui)\/.+)\/[^/]+\.tsx?$/

/**
 * Whether a prop's type is a named choice — a union of literals, or an alias
 * of one — rather than a measurement. `size?: number` is how big a QR code is,
 * not which of three sizes it is, and no theme selects on it.
 */
function isChoice(type: string, sources: string[]): boolean {
	const isMeasurement = /^(?:number|string|boolean)\b/.test(type)

	if (isMeasurement) {
		return false
	}

	const hasLiteral = type.includes("'")

	if (hasLiteral) {
		return true
	}

	const alias = /^([A-Z]\w*)/.exec(type)?.[1]

	if (!alias) {
		return false
	}

	for (const source of sources) {
		const declared = new RegExp(
			`type ${alias}\\s*=([^;]+?)(?:\\n\\n|;|$)`,
		).exec(source)

		if (declared) {
			return declared[1].includes("'")
		}
	}

	// Declared elsewhere — another component's union, shared on purpose.
	return true
}

/** Source text with its comments blanked, strings kept: `// data-size=` is not a publication. */
export function withoutComments(source: string): string {
	let out = ''
	let index = 0

	while (index < source.length) {
		const character = source[index]
		const next = source[index + 1]

		if (character === "'" || character === '"' || character === '`') {
			const end = skipString(source, index)
			out += source.slice(index, end)
			index = end
		} else if (character === '/' && next === '/') {
			while (index < source.length && source[index] !== '\n') {
				index++
			}
		} else if (character === '/' && next === '*') {
			const end = source.indexOf('*/', index + 2)
			const stop = end === -1 ? source.length : end + 2
			out += source.slice(index, stop).replace(/[^\n]/g, ' ')
			index = stop
		} else {
			out += character
			index++
		}
	}

	return out
}

/** A `…Props` contract: the members it declares itself, and what it inherits. */
type Contract = {
	own: string
	parents: {
		name: string
		omit?: string[]
		pick?: string[]
	}[]
}

/** The literal keys of a `'a' | 'b'` union. */
function keysOf(union: string): string[] {
	return [
		...union.matchAll(/'([^']+)'/g),
	].map((match) => match[1])
}

/**
 * Every `…Props` type and interface of a source, with its heritage.
 *
 * `TagsInputProps = Omit<InputProps, 'value'> & { … }` declares no `size` of
 * its own and offers one all the same: a contract is its body plus every parent
 * it does not omit. Reading only the braces would miss exactly the components
 * built by extending another.
 */
export function contractsOf(source: string): Map<string, Contract> {
	const found = new Map<string, Contract>()
	const opening =
		/(?:^|\n)(?:export\s+)?(?:type\s+(\w*Props)\b(?:<[^=]*?>)?\s*=|interface\s+(\w*Props)\b(?:<[^{]*?>)?\s*(?:extends\s+([^{]+))?\{)/g

	for (const match of source.matchAll(opening)) {
		const name = match[1] ?? match[2]
		const start = match.index + match[0].length
		let heritage = ''
		let own = ''

		if (match[2]) {
			heritage = match[3] ?? ''
			own = block(source, start - 1)
		} else {
			// A type alias runs to the end of its statement: a blank line, or the
			// next declaration at the start of a line.
			const rest = source.slice(start)
			const stop = rest.search(
				/\n\s*\n|\n(?=export\s|type\s|interface\s|function\s|const\s)/,
			)
			const statement = stop === -1 ? rest : rest.slice(0, stop)
			let depth = 0

			for (let index = 0; index < statement.length; index++) {
				const character = statement[index]

				if (character === '{') {
					if (depth === 0) {
						own += `${block(statement, index)}\n`
					}
					depth++
				} else if (character === '}') {
					depth--
				} else if (depth === 0) {
					heritage += character
				}
			}
		}

		const parents: Contract['parents'] = []
		let remaining = heritage

		for (const wrapped of heritage.matchAll(
			/\b(Omit|Pick)<\s*(\w+Props)\b(?:<[^>]*>)?\s*,\s*([^>]+)>/g,
		)) {
			parents.push(
				wrapped[1] === 'Omit'
					? {
							name: wrapped[2],
							omit: keysOf(wrapped[3]),
						}
					: {
							name: wrapped[2],
							pick: keysOf(wrapped[3]),
						},
			)
			remaining = remaining.replace(wrapped[0], ' ')
		}

		for (const bare of remaining.matchAll(/\b(\w+Props)\b/g)) {
			parents.push({
				name: bare[1],
			})
		}

		found.set(name, {
			own,
			parents,
		})
	}

	return found
}

/** The type a contract gives an axis, following its parents; undefined when it offers none. */
function axisType(
	name: string,
	axis: string,
	contracts: Map<string, Contract>,
	depth = 0,
): string | undefined {
	const contract = contracts.get(name)

	if (!contract || depth > 4) {
		return undefined
	}

	const own = new RegExp(`^\\s+${axis}\\??:\\s*([^\\n]+)$`, 'm').exec(
		contract.own,
	)

	if (own) {
		return own[1].trim()
	}

	for (const parent of contract.parents) {
		const omitted = parent.omit?.includes(axis)

		if (omitted) {
			continue
		}

		if (parent.pick) {
			const picked = parent.pick.includes(axis)

			if (!picked) {
				continue
			}
		}

		const inherited = axisType(parent.name, axis, contracts, depth + 1)

		if (inherited) {
			return inherited
		}
	}

	return undefined
}

/** Whether a folder's render publishes the axis as an attribute. */
function publishes(sources: string[], axis: string): boolean {
	const attribute = `data-${kebab(axis)}`

	return sources.some((source) => {
		const writesAttribute = new RegExp(`\\s${attribute}=`).test(source)

		if (writesAttribute) {
			return true
		}

		const quotesAttribute = source.includes(`'${attribute}'`)

		if (quotesAttribute) {
			return true
		}

		const passesToAxes = [
			...source.matchAll(/\baxes\(\s*\w+\s*,\s*\{([^}]*)\}/g),
		].some((call) => new RegExp(`\\b${axis}\\b`).test(call[1]))

		if (passesToAxes) {
			return true
		}

		return delegates(source, axis)
	})
}

/** A component element's opening, generic arguments included: `<Table<Row> `. */
const ELEMENT = '<[A-Z][\\w.]*(?:<[^>]*>)?\\s'

/**
 * Whether the axis is handed to another component, which publishes it there.
 *
 * A component that wraps `Table` paints no root of its own: its root is
 * `Table`'s, and its `density` reaches `Table`'s `data-density` through a
 * prop. `Table` is held to this same law in its own folder, so the hand-off
 * is the publication.
 * Three shapes count, each carrying the axis's own value rather than any value
 * under the same name — `size={12}` on an icon hands nothing on:
 *
 * - the prop on the element: `<Table density={density}>`;
 * - a property of an object the element spreads: `const shared = { density }`;
 * - the whole props spread onto a component, when the source never takes the
 *   axis out by name: `<Input {...props} />`.
 */
function delegates(source: string, axis: string): boolean {
	// Attribute-level, not element-bound: a component's props run across nested
	// JSX, and the value naming the axis is what tells a hand-off from a number.
	const rendersComponent = new RegExp(ELEMENT).test(source)

	if (rendersComponent) {
		const passesAxisProp = new RegExp(`\\s${axis}=\\{[^}]*\\b${axis}\\b`).test(
			source,
		)

		if (passesAxisProp) {
			return true
		}
	}

	for (const object of source.matchAll(/const (\w+) = \{/g)) {
		const body = block(source, object.index + object[0].length - 1)

		const holdsAxis = new RegExp(
			`^\\s*${axis}(?:,|:\\s*[^\\n]*\\b${axis}\\b)`,
			'm',
		).test(body)

		if (!holdsAxis) {
			continue
		}

		const spreadOnComponent = new RegExp(
			`${ELEMENT}(?:[^>]|=>)*?\\{\\.\\.\\.${object[1]}\\}`,
		).test(source)

		if (spreadOnComponent) {
			return true
		}
	}

	// The axis as an identifier — not in `file-size-text`, not an attribute.
	const takesAxisOut = new RegExp(`(?<![\\w$.\\-/])${axis}(?![\\w$\\-=])`).test(
		source,
	)

	if (takesAxisOut) {
		return false
	}

	return new RegExp(`${ELEMENT}(?:[^>]|=>)*?\\{\\.\\.\\.\\w+\\}`).test(source)
}

/**
 * `STY-L5` — a named axis is published on the root as `data-<axis>`.
 *
 * `STY-L4` gives a theme the element; this gives it the variant. A variant lives
 * in utilities, and utilities are not a surface a theme can name: `.button`
 * reaches every button and nothing reaches only the destructive one. Without
 * the attribute a design that treats one variant differently has two exits —
 * a structural selector or a re-implemented component, and both bind the
 * product to markup the library may change.
 */
export const axesPublished: Check = {
	id: 'axes-published',
	rules: [
		'STY-L5',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const folders = new Map<string, string[]>()

		for (const file of context.files) {
			const folder = COMPONENT_SOURCE.exec(file)?.[1]

			if (!folder) {
				continue
			}

			const isAuxiliary = /\.(?:test|stories|spec)\.tsx?$/.test(file)

			if (!isAuxiliary) {
				folders.set(folder, [
					...(folders.get(folder) ?? []),
					file,
				])
			}
		}

		const contracts = new Map<string, Contract>()
		const declaredIn = new Map<string, string[]>()
		const sourcesOf = new Map<string, string>()

		for (const files of folders.values()) {
			for (const file of files) {
				const source = withoutComments(await context.read(file))
				sourcesOf.set(file, source)

				for (const [name, contract] of contractsOf(source)) {
					contracts.set(name, contract)
					declaredIn.set(file, [
						...(declaredIn.get(file) ?? []),
						name,
					])
				}
			}
		}

		const everySource = [
			...sourcesOf.values(),
		]
		let inspected = 0

		for (const files of folders.values()) {
			const sources = files.map((file) => sourcesOf.get(file) ?? '')

			for (const axis of AXES) {
				let declaring: string | undefined

				for (const file of files) {
					for (const name of declaredIn.get(file) ?? []) {
						const type = axisType(name, axis, contracts)

						if (!type) {
							continue
						}

						const choice = isChoice(type, everySource)

						if (choice) {
							declaring ??= file
						}
					}
				}

				if (!declaring) {
					continue
				}

				inspected++

				const published = publishes(sources, axis)

				if (!published) {
					const source = sourcesOf.get(declaring) ?? ''
					const match = new RegExp(`^\\s+${axis}\\??:|\\w+Props\\b`, 'm').exec(
						source,
					)

					violations.push({
						file: declaring,
						line: lineOf(source, match?.index ?? 0),
						message: `\`${axis}\` is a choice the contract offers and the root never publishes as \`data-${kebab(axis)}\` — a theme can restyle every one of them and none of them apart`,
						rule: 'STY-L5',
					})
				}
			}
		}

		return conclude(
			'axes-published',
			violations,
			inspected,
			'published axis(es)',
		)
	},
}
