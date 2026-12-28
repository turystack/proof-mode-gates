/**
 * A small reader for TypeScript source, for the checks that need structure a
 * regular expression cannot see.
 *
 * Why not the TypeScript compiler: the runner ships with no runtime
 * dependency, and the `typescript` it builds with is 7.x — the native port,
 * whose JavaScript surface is an `unstable` IPC client to a Go binary, not an
 * in-process parser. Pulling that into every gate run to read a class body is
 * the wrong trade. What the checks actually need is narrow: code with the
 * comments and string contents blanked out (so a word in a comment or a copy
 * text is never read as code), the matching bracket of a bracket, the keys of
 * an object literal, the members of a class and the import table. That is
 * what this file does, and nothing more.
 *
 * Every function here keeps offsets: `scan(source).code` is the same length as
 * `source`, newlines included, so an index found in the code is an index into
 * the source and `lineOf` stays right.
 */

export type Literal = {
	/** Offset of the opening quote. */
	start: number
	/** Offset just past the closing quote. */
	end: number
	kind: 'regex' | 'string' | 'template'
	/** The literal as written, quotes included. */
	text: string
	/** A template literal with at least one `${…}`. */
	interpolated: boolean
}

export type Scanned = {
	/** The source with comments and literal contents replaced by spaces. */
	code: string
	literals: Literal[]
}

const REGEX_AFTER_WORD =
	/\b(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/

/**
 * Comments and literal contents blanked; code, quotes and `${…}` kept.
 *
 * A quoted string never spans a line here. In TypeScript it cannot, and in JSX
 * text an apostrophe ("Don't") is not a string at all — ending the "string" at
 * the newline keeps that misreading to the one line it happened on.
 */
export function scan(source: string): Scanned {
	const out = source.split('')
	const literals: Literal[] = []
	/** Brace depth at which each open `${` returns to its template. */
	const templates: number[] = []
	let depth = 0
	let index = 0
	let lastSignificant = ''
	let lastWordEnd = -1

	const blankRange = (from: number, to: number) => {
		for (let at = from; at < to; at += 1) {
			if (out[at] !== '\n') {
				out[at] = ' '
			}
		}
	}

	/** Reads template text from `index` (just past '`' or '}'); returns true on `${`. */
	const readTemplate = (start: number): boolean => {
		let at = index

		while (at < source.length) {
			const character = source[at]

			if (character === '\\') {
				at += 2
				continue
			}

			if (character === '`') {
				blankRange(index, at)
				index = at + 1
				const literal = literals.find((item) => item.start === start)

				if (literal) {
					literal.end = index
					literal.text = source.slice(start, index)
				}

				return false
			}

			if (character === '$' && source[at + 1] === '{') {
				blankRange(index, at)
				index = at + 2
				const literal = literals.find((item) => item.start === start)

				if (literal) {
					literal.interpolated = true
				}

				return true
			}

			at += 1
		}

		blankRange(index, source.length)
		index = source.length

		return false
	}

	const templateStarts: number[] = []

	while (index < source.length) {
		const character = source[index]
		const next = source[index + 1]

		if (character === '/' && next === '/') {
			const end = source.indexOf('\n', index)
			const stop = end === -1 ? source.length : end

			blankRange(index, stop)
			index = stop
			continue
		}

		if (character === '/' && next === '*') {
			const end = source.indexOf('*/', index + 2)
			const stop = end === -1 ? source.length : end + 2

			blankRange(index, stop)
			index = stop
			continue
		}

		if (character === "'" || character === '"') {
			let at = index + 1

			while (
				at < source.length &&
				source[at] !== character &&
				source[at] !== '\n'
			) {
				at += source[at] === '\\' ? 2 : 1
			}

			const end = source[at] === character ? at + 1 : at

			literals.push({
				end,
				interpolated: false,
				kind: 'string',
				start: index,
				text: source.slice(index, end),
			})
			blankRange(index + 1, source[at] === character ? at : end)
			index = end
			lastSignificant = character
			continue
		}

		if (character === '`') {
			const start = index

			literals.push({
				end: source.length,
				interpolated: false,
				kind: 'template',
				start,
				text: '',
			})
			index += 1
			const opensInterpolation = readTemplate(start)

			if (opensInterpolation) {
				templates.push(depth)
				templateStarts.push(start)
				depth += 1
			}

			// Inside `${` an expression starts, so a `/` there opens a regex
			// (`${/_[a-z]+/.exec(text)}`), never a division.
			lastSignificant = opensInterpolation ? '{' : '`'
			continue
		}

		if (character === '/') {
			const before = source.slice(Math.max(0, lastWordEnd - 12), lastWordEnd)
			const startsExpression = lastSignificant === ''
			let regex = startsExpression

			if (!regex) {
				regex = /[(,=:[!&|?{};+\-*%<>~^]/.test(lastSignificant)
			}

			const followsWord = lastSignificant === 'w'

			if (!regex && followsWord) {
				regex = REGEX_AFTER_WORD.test(before)
			}

			if (regex) {
				let at = index + 1
				let inClass = false

				while (at < source.length && source[at] !== '\n') {
					const current = source[at]

					if (current === '\\') {
						at += 2
						continue
					}

					if (current === '[') {
						inClass = true
					} else if (current === ']') {
						inClass = false
					} else if (current === '/' && !inClass) {
						break
					}

					at += 1
				}

				if (source[at] === '/') {
					let end = at + 1

					let isFlag = /[a-z]/i.test(source[end] ?? '')

					while (isFlag) {
						end += 1
						isFlag = /[a-z]/i.test(source[end] ?? '')
					}

					literals.push({
						end,
						interpolated: false,
						kind: 'regex',
						start: index,
						text: source.slice(index, end),
					})
					blankRange(index + 1, at)
					index = end
					lastSignificant = '/'
					continue
				}
			}
		}

		if (character === '{') {
			depth += 1
		} else if (character === '}') {
			depth -= 1

			if (templates.length > 0 && templates[templates.length - 1] === depth) {
				templates.pop()
				const start = templateStarts.pop() ?? index
				index += 1
				const opensInterpolation = readTemplate(start)

				if (opensInterpolation) {
					templates.push(depth)
					templateStarts.push(start)
					depth += 1
				}

				lastSignificant = opensInterpolation ? '{' : '`'
				continue
			}
		}

		const startsWord = /[\w$]/.test(character)

		if (startsWord) {
			let end = index

			while (end < source.length) {
				const continuesWord = /[\w$]/.test(source[end])

				if (!continuesWord) {
					break
				}

				end += 1
			}

			lastSignificant = 'w'
			lastWordEnd = end
			index = end
			continue
		}

		const isWhitespace = /\s/.test(character)

		if (!isWhitespace) {
			lastSignificant = character
		}

		index += 1
	}

	return {
		code: out.join(''),
		literals,
	}
}

/** Code only: comments and literal contents blanked. */
export function codeOf(source: string): string {
	return scan(source).code
}

const OPEN: Record<string, string> = {
	'(': ')',
	'[': ']',
	'{': '}',
	'<': '>',
}

/**
 * The offset of the bracket closing the one at `open`, in scanned code.
 * `<` is matched only against `<`/`>` and the other brackets inside it, which
 * is enough for a type argument list; it is never used on an expression.
 */
export function closeOf(code: string, open: number): number {
	const angle = code[open] === '<'

	if (!OPEN[code[open]]) {
		return -1
	}

	let depth = 0

	for (let at = open; at < code.length; at += 1) {
		const character = code[at]

		if (character === '=' && code[at + 1] === '>') {
			at += 1
			continue
		}

		const openingBracket = '([{'.includes(character)
		const openingAngle = angle && character === '<'
		const closingBracket = ')]}'.includes(character)
		const closingAngle = angle && character === '>'

		if (openingBracket || openingAngle) {
			depth += 1
		} else if (closingBracket || closingAngle) {
			depth -= 1

			if (depth === 0) {
				return at
			}
		}
	}

	return -1
}

export type TypeMember = {
	name: string
	/** Offset of the member's name in the source. */
	offset: number
	/** The member's type, as written (after the `:`), trimmed. */
	type: string
}

export type TypeDeclaration = {
	name: string
	offset: number
	/** Members written in the declaration's own `{ … }` literals — not inherited. */
	members: TypeMember[]
}

/** Where a `type X = …` statement ends, in scanned code. */
function typeStatementEnd(code: string, from: number): number {
	let depth = 0

	for (let at = from; at < code.length; at += 1) {
		const character = code[at]

		if (character === '=' && code[at + 1] === '>') {
			at += 1
			continue
		}

		const openingBracket = '([{<'.includes(character)

		if (openingBracket) {
			depth += 1
			continue
		}

		const closingBracket = ')]}>'.includes(character)

		if (closingBracket) {
			depth -= 1
			continue
		}

		if (depth !== 0) {
			continue
		}

		if (character === ';') {
			return at
		}

		if (character === '\n') {
			const before = code.slice(from, at).trimEnd()
			const after = code.slice(at).trimStart()

			if (before === '') {
				continue
			}

			const endsOnOperator = /[=&|,<]$/.test(before)

			if (endsOnOperator) {
				continue
			}

			const continuesWithOperator = /^[&|]/.test(after)

			if (!continuesWithOperator) {
				return at
			}
		}
	}

	return code.length
}

/** The members written directly in the `{ … }` literals of `[from, to)`. */
function membersIn(
	source: string,
	code: string,
	from: number,
	to: number,
): TypeMember[] {
	const members: TypeMember[] = []
	const stack: string[] = []
	let current:
		| {
				name: string
				offset: number
				typeStart: number
		  }
		| undefined

	const close = (at: number) => {
		if (current) {
			members.push({
				name: current.name,
				offset: current.offset,
				type: source.slice(current.typeStart, at).trim(),
			})
			current = undefined
		}
	}

	for (let at = from; at < to; at += 1) {
		const character = code[at]

		if (character === '=' && code[at + 1] === '>') {
			at += 1
			continue
		}

		// Members are read only one level inside a `{` literal of the statement.
		const inLiteral = () => stack.length === 1 && stack[0] === '{'

		const openingBracket = '([{'.includes(character)

		if (openingBracket) {
			stack.push(character)
		} else {
			const closingBracket = ')]}'.includes(character)

			if (closingBracket) {
				const closesMember = inLiteral()

				if (closesMember) {
					close(at)
				}

				stack.pop()
				continue
			}

			const atMemberLevel = inLiteral()

			if (!atMemberLevel) {
				continue
			}

			const separator = ';,\n'.includes(character)

			if (!separator) {
				continue
			}

			const next = code.slice(at + 1).trimStart()

			// A line continued by `|`/`&` belongs to the member above.
			if (character === '\n') {
				const continuedByOperator = /^[|&]/.test(next)

				if (continuedByOperator) {
					continue
				}
			}

			close(at)
		}

		const readsMembers = inLiteral()

		if (!readsMembers || current) {
			continue
		}

		const head =
			/^\s*(?:readonly\s+)?([A-Za-z_$][\w$]*|(['"])[^'"\n]*\2)\s*\??\s*([:(])/.exec(
				code.slice(at + 1, to),
			)

		if (!head) {
			continue
		}

		const offset = at + 1 + head[0].indexOf(head[1])
		const raw = source.slice(offset, offset + head[1].length)

		const typeStart =
			head[3] === ':' ? at + 1 + head[0].length : at + 1 + head[0].length - 1

		current = {
			name: raw.replace(/^['"]|['"]$/g, ''),
			offset,
			typeStart,
		}
		// Resume after the name, so the separator before it is not read again.
		at = typeStart - 1
	}

	return members
}

/** Every `type X …` / `interface X …` statement, with its range in the code. */
function declarationsIn(code: string): Array<{
	name: string
	offset: number
	from: number
	to: number
}> {
	const found: Array<{
		name: string
		offset: number
		from: number
		to: number
	}> = []

	for (const match of code.matchAll(
		/\b(type|interface)\s+([A-Za-z_$][\w$]*)\s*/g,
	)) {
		let start = (match.index ?? 0) + match[0].length

		// Type parameters may hold defaults and constraints (`K extends M = M`).
		if (code[start] === '<') {
			const close = closeOf(code, start)

			if (close === -1) {
				continue
			}

			start = skipSpace(code, close + 1)
		}

		let from: number
		let to: number

		if (match[1] === 'type') {
			if (code[start] !== '=') {
				continue
			}

			from = start + 1
			to = typeStatementEnd(code, from)
		} else {
			from = code.indexOf('{', start)

			if (from === -1) {
				continue
			}

			to = closeOf(code, from) + 1
		}

		found.push({
			from,
			name: match[2],
			offset: match.index ?? 0,
			to,
		})
	}

	return found
}

/**
 * The `type X = …` and `interface X …` declarations whose name matches
 * `pattern`, each with the members written in its own literals.
 */
export function typeDeclarations(
	source: string,
	pattern: RegExp = /Props$/,
	scanned = scan(source),
): TypeDeclaration[] {
	const { code } = scanned

	return declarationsIn(code)
		.filter((declaration) => pattern.test(declaration.name))
		.map((declaration) => ({
			members: membersIn(source, code, declaration.from, declaration.to),
			name: declaration.name,
			offset: declaration.offset,
		}))
}

/** `[from, to)` split on commas outside any bracket, `<>` included. */
function splitTypeArguments(
	code: string,
	from: number,
	to: number,
): Array<
	[
		number,
		number,
	]
> {
	const parts: Array<
		[
			number,
			number,
		]
	> = []
	let depth = 0
	let start = from

	for (let at = from; at < to; at += 1) {
		const character = code[at]

		if (character === '=' && code[at + 1] === '>') {
			at += 1
			continue
		}

		const openingBracket = '([{<'.includes(character)
		const closingBracket = ')]}>'.includes(character)

		if (openingBracket) {
			depth += 1
		} else if (closingBracket) {
			depth -= 1
		} else if (character === ',' && depth === 0) {
			parts.push([
				start,
				at,
			])
			start = at + 1
		}
	}

	parts.push([
		start,
		to,
	])

	return parts
}

/**
 * Every member a named type has, resolved within one file (a `.d.ts`): the
 * members of its own literals, plus those of every type it references on its
 * right-hand side — intersections, unions and conditional branches alike —
 * that the same file declares. `Omit<X, 'a'>` contributes X's members but `a`;
 * `Pick<X, 'a'>` only `a`. Generic arguments are not followed, and neither is
 * a member's own type. `undefined` when the file does not declare `name`.
 */
export function resolvedMembers(
	source: string,
	name: string,
	scanned = scan(source),
): Set<string> | undefined {
	const { code } = scanned
	const declarations = new Map(
		declarationsIn(code).map((declaration) => [
			declaration.name,
			declaration,
		]),
	)
	const resolving = new Set<string>()

	const resolve = (target: string): Set<string> | undefined => {
		const declaration = declarations.get(target)

		if (!declaration) {
			return undefined
		}

		const alreadyResolving = resolving.has(target)

		if (alreadyResolving) {
			return new Set()
		}

		resolving.add(target)

		const { from, to } = declaration
		const members = new Set(
			membersIn(source, code, from, to).map((member) => member.name),
		)
		// The statement with every literal blanked: what is left is references.
		const shape = code.slice(from, to).split('')
		const stack: number[] = []

		for (let at = 0; at < shape.length; at += 1) {
			if (shape[at] === '{') {
				stack.push(at)
			} else if (shape[at] === '}' && stack.length > 0) {
				const open = stack.pop() ?? at

				if (stack.length === 0) {
					for (let blank = open; blank <= at; blank += 1) {
						shape[blank] = ' '
					}
				}
			}
		}

		const rest = shape.join('')
		const handled: Array<
			[
				number,
				number,
			]
		> = []

		for (const match of rest.matchAll(/\b(Omit|Pick)\s*</g)) {
			const open = (match.index ?? 0) + match[0].length - 1
			const close = closeOf(rest, open)

			if (close === -1) {
				continue
			}

			handled.push([
				match.index ?? 0,
				close + 1,
			])

			const [base, keys] = splitTypeArguments(rest, open + 1, close)
			const baseName = /^\s*([A-Za-z_$][\w$]*)/.exec(
				rest.slice(base[0], base[1]),
			)?.[1]
			const named = keys
				? new Set(
						[
							...source
								.slice(from + keys[0], from + keys[1])
								.matchAll(/['"]([^'"]+)['"]/g),
						].map((key) => key[1]),
					)
				: new Set<string>()

			let baseMembers: Set<string> | undefined

			if (baseName) {
				baseMembers = resolve(baseName)
			}

			const omits = match[1] === 'Omit'

			for (const member of baseMembers ?? []) {
				const isNamed = named.has(member)

				if (omits !== isNamed) {
					members.add(member)
				}
			}
		}

		// Other references, at the top of the statement: generic arguments are
		// skipped by jumping over each `<…>`.
		for (let at = 0; at < rest.length; at += 1) {
			const insideHandled = handled.some(
				([start, end]) => at >= start && at < end,
			)

			if (insideHandled) {
				continue
			}

			if (rest[at] === '<') {
				const close = closeOf(rest, at)
				at = close === -1 ? at : close
				continue
			}

			const reference = /^[A-Za-z_$][\w$]*/.exec(rest.slice(at))

			if (!reference) {
				continue
			}

			const continuesPrevious = /[\w$.]/.test(rest[at - 1] ?? '')

			if (continuesPrevious) {
				continue
			}

			for (const member of resolve(reference[0]) ?? []) {
				members.add(member)
			}

			at += reference[0].length - 1
		}

		resolving.delete(target)

		return members
	}

	return resolve(name)
}

/** `[from, to)` split on top-level commas, as `[start, end)` ranges. */
export function splitTopLevel(
	code: string,
	from: number,
	to: number,
): Array<
	[
		number,
		number,
	]
> {
	const parts: Array<
		[
			number,
			number,
		]
	> = []
	let depth = 0
	let start = from

	for (let at = from; at < to; at += 1) {
		const character = code[at]

		if (character === '=' && code[at + 1] === '>') {
			at += 1
			continue
		}

		const openingBracket = '([{'.includes(character)
		const closingBracket = ')]}'.includes(character)

		if (openingBracket) {
			depth += 1
		} else if (closingBracket) {
			depth -= 1
		} else if (character === ',' && depth === 0) {
			parts.push([
				start,
				at,
			])
			start = at + 1
		}
	}

	const lastPart = code.slice(start, to).trim()

	if (lastPart !== '') {
		parts.push([
			start,
			to,
		])
	}

	return parts
}

export type ObjectEntry = {
	/** The key as written, unquoted; `undefined` for a spread or a computed key. */
	key?: string
	/** The spread expression, for `...rest`. */
	spread?: string
	/** Offset of the entry's first character. */
	offset: number
	/** `[start, end)` of the value expression in the code. */
	value: [
		number,
		number,
	]
}

/**
 * The entries of the object literal whose `{` is at `open`. Keys are read
 * from the source, so a quoted key (`'page': …`) keeps its name.
 */
export function objectEntries(
	source: string,
	code: string,
	open: number,
): ObjectEntry[] {
	const close = closeOf(code, open)

	if (close === -1) {
		return []
	}

	return splitTopLevel(code, open + 1, close).map(([start, end]) => {
		const text = code.slice(start, end)
		const lead = text.length - text.trimStart().length
		const offset = start + lead
		const rest = code.slice(offset, end)

		const isSpread = rest.startsWith('...')

		if (isSpread) {
			return {
				offset,
				spread: source.slice(offset + 3, end).trim(),
				value: [
					offset + 3,
					end,
				] as [
					number,
					number,
				],
			}
		}

		const quoted = /^(['"])/.exec(rest)
		const named = /^(?:async\s+|get\s+|set\s+|\*\s*)?([A-Za-z_$][\w$]*)/.exec(
			rest,
		)
		let key: string | undefined
		let keyEnd = offset

		if (quoted) {
			const closing = rest.indexOf(quoted[1], 1)

			key = source.slice(offset + 1, offset + closing)
			keyEnd = offset + closing + 1
		} else if (named) {
			key = named[1]
			keyEnd = offset + named[0].length
		}

		const colon = /^\s*:/.exec(code.slice(keyEnd, end))

		return {
			key,
			offset,
			value: colon
				? ([
						keyEnd + colon[0].length,
						end,
					] as [
						number,
						number,
					])
				: ([
						offset,
						end,
					] as [
						number,
						number,
					]),
		}
	})
}

export type ImportBinding = {
	/** The name the module exports (`default`, `*` or a name). */
	imported: string
	/** The name this file uses. */
	local: string
	module: string
	typeOnly: boolean
	/** Offset of the `import` keyword. */
	offset: number
}

/** The file's import table, read from code — an import in a comment is not one. */
export function importsOf(
	source: string,
	scanned = scan(source),
): ImportBinding[] {
	const { code, literals } = scanned
	const bindings: ImportBinding[] = []

	for (const match of code.matchAll(
		/(^|[;\n])\s*import\s+(type\s+)?([\s\S]*?)\bfrom\s*(['"])/g,
	)) {
		const offset = (match.index ?? 0) + match[0].indexOf('import')
		const quote = (match.index ?? 0) + match[0].length - 1
		const literal = literals.find((item) => item.start === quote)

		if (!literal) {
			continue
		}

		const module = literal.text.slice(1, -1)
		const typeOnly = Boolean(match[2])
		const clause = match[3].trim()
		const named = /\{([\s\S]*)\}/.exec(clause)
		const head = clause
			.replace(/\{[\s\S]*\}/, '')
			.replace(/,\s*$/, '')
			.trim()
		for (const part of head.split(',')) {
			const namespace = /^\s*\*\s*as\s+([\w$]+)\s*$/.exec(part)
			const fallback = /^\s*([\w$]+)\s*$/.exec(part)

			if (namespace || fallback) {
				bindings.push({
					imported: namespace ? '*' : 'default',
					local: (namespace ?? fallback)?.[1] ?? '',
					module,
					offset,
					typeOnly,
				})
			}
		}

		for (const part of named?.[1].split(',') ?? []) {
			const spec = /^\s*(type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(part)

			if (!spec) {
				continue
			}

			bindings.push({
				imported: spec[2],
				local: spec[3] ?? spec[2],
				module,
				offset,
				typeOnly: typeOnly || spec[1] !== undefined,
			})
		}
	}

	return bindings
}

export type ModuleReference = {
	/** The specifier as written, without its quotes. */
	module: string
	/** Offset of the keyword that names it (`from`, `import`, `require`). */
	offset: number
}

const MODULE_SPECIFIER =
	/(?:from\s+|import\s*\(\s*|import\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/g

/**
 * Every module a file reaches, however it reaches it: `import … from`, a bare
 * `import '…'`, `export … from`, a dynamic `import()` and `require()`.
 *
 * `importsOf` reads the bindings of a static import; a boundary check needs
 * every door instead, the ones that bind nothing included. Read from the
 * source, kept only where the keyword survives in `code`, so an import quoted
 * in a comment or held in a string is not one.
 */
export function moduleReferences(
	source: string,
	scanned = scan(source),
): ModuleReference[] {
	const { code } = scanned
	const references: ModuleReference[] = []

	for (const match of source.matchAll(MODULE_SPECIFIER)) {
		const offset = match.index ?? 0
		const blanked = code[offset] !== source[offset]

		if (blanked) {
			continue
		}

		references.push({
			module: match[1] ?? '',
			offset,
		})
	}

	return references
}

export type Member = {
	name: string
	kind: 'accessor' | 'constructor' | 'method' | 'property'
	visibility: 'private' | 'protected' | 'public'
	isStatic: boolean
	/** A property whose initializer is a function — callable from outside. */
	isFunction: boolean
	/** Offset of the member's first character (its first decorator, if any). */
	offset: number
	/** Offset of the member's name. */
	nameOffset: number
	/** Each decorator, as written: `@Inject(Token)`. */
	decorators: string[]
	/** The type annotation, as written, for a property. */
	type?: string
	/** `[start, end)` of the parameter list's inside, for a method or constructor. */
	parameters?: [
		number,
		number,
	]
}

export type ClassInfo = {
	name: string
	offset: number
	members: Member[]
}

const MODIFIERS = new Set([
	'abstract',
	'accessor',
	'async',
	'declare',
	'override',
	'private',
	'protected',
	'public',
	'readonly',
	'static',
])

export const skipSpace = (code: string, at: number) => {
	while (at < code.length) {
		const isWhitespace = /\s/.test(code[at])

		if (!isWhitespace) {
			break
		}

		at += 1
	}

	return at
}

/** Reads `@Name.chain(…)` decorators from `at`; returns them and the next offset. */
export function readDecorators(
	source: string,
	code: string,
	at: number,
): [
	string[],
	number,
] {
	const decorators: string[] = []

	at = skipSpace(code, at)

	while (code[at] === '@') {
		const name = /^@[\w$.]+/.exec(code.slice(at))

		if (!name) {
			break
		}

		let end = at + name[0].length
		const open = skipSpace(code, end)

		if (code[open] === '(') {
			end = closeOf(code, open) + 1
		}

		decorators.push(source.slice(at, end))
		at = skipSpace(code, end)
	}

	return [
		decorators,
		at,
	]
}

/**
 * Where a property's initializer or type ends: a `;`, or a line break that
 * neither ends in an operator nor is continued by one on the next line — the
 * repository's style has no semicolons, so the line break is the usual end.
 */
function memberEnd(code: string, at: number, bodyEnd: number): number {
	let depth = 0

	for (; at < bodyEnd; at += 1) {
		const character = code[at]

		if (character === '=' && code[at + 1] === '>') {
			at += 1
			continue
		}

		const openingBracket = '([{'.includes(character)

		if (openingBracket) {
			depth += 1
			continue
		}

		const closingBracket = ')]}'.includes(character)

		if (closingBracket) {
			depth -= 1
			continue
		}

		if (depth !== 0) {
			continue
		}

		if (character === ';') {
			return at + 1
		}

		if (character === '\n') {
			const before = code.slice(0, at).trimEnd()
			const after = code.slice(at).trimStart()
			const endsOnOperator = /[=,([{:?|&+\-*/.<>!]$/.test(before)

			if (endsOnOperator) {
				continue
			}

			const continuesWithOperator = /^(?:[.?:|&+\-*/=,)\]}]|=>)/.test(after)

			if (!continuesWithOperator) {
				return at
			}
		}
	}

	return bodyEnd
}

/**
 * The decorators written immediately before `end` — the whole run, however
 * many lines each spans, and nothing that belongs to an earlier member. `gap`
 * is what may sit between the last decorator and `end` (whitespace, or
 * `export`/`abstract` before a class).
 */
export function decoratorsBefore(
	source: string,
	code: string,
	end: number,
	gap = /^\s*$/,
): string[] {
	const head = code.slice(0, end)
	const starts = [
		...head.matchAll(/(^|\n)[ \t]*@/g),
	].map((match) => (match.index ?? 0) + match[0].length - 1)
	let found: string[] = []

	// Walk back from `end`: each earlier decorator line that still reads through
	// to `end` extends the run; the first one that does not ends it (so the
	// walk stops at the previous member). Read
	// against the code cut at `end`, so no run continues into what `end` points at.
	for (let index = starts.length - 1; index >= 0; index -= 1) {
		const [decorators, next] = readDecorators(source, head, starts[index])

		if (decorators.length === 0) {
			break
		}

		const readsThroughToEnd = gap.test(head.slice(next))

		if (!readsThroughToEnd) {
			break
		}

		found = decorators
	}

	return found
}

/** Does `[from, to)` hold a top-level `=>`? */
function hasArrow(code: string, from: number, to: number): boolean {
	let depth = 0

	for (let at = from; at < to; at += 1) {
		const character = code[at]

		if (character === '=' && code[at + 1] === '>') {
			if (depth === 0) {
				return true
			}

			at += 1
			continue
		}

		const openingBracket = '([{'.includes(character)
		const closingBracket = ')]}'.includes(character)

		if (openingBracket) {
			depth += 1
		} else if (closingBracket) {
			depth -= 1
		}
	}

	return false
}

function readMembers(
	source: string,
	code: string,
	bodyStart: number,
	bodyEnd: number,
): Member[] {
	const members: Member[] = []
	let at = bodyStart

	while (at < bodyEnd) {
		at = skipSpace(code, at)

		if (at >= bodyEnd) {
			break
		}

		if (code[at] === ';' || code[at] === ',') {
			at += 1
			continue
		}

		const offset = at
		const [decorators, afterDecorators] = readDecorators(source, code, at)

		at = afterDecorators

		const modifiers = new Set<string>()
		let accessor = false

		for (;;) {
			const word = /^[A-Za-z_$][\w$]*/.exec(code.slice(at))

			if (!word) {
				break
			}

			const following = skipSpace(code, at + word[0].length)
			const startsName = /[A-Za-z_$#[*'"]/.test(code[following] ?? '')

			const isModifier = MODIFIERS.has(word[0])

			if (isModifier && startsName) {
				modifiers.add(word[0])
				at = following
				continue
			}

			if ((word[0] === 'get' || word[0] === 'set') && startsName) {
				accessor = true
				at = following
				continue
			}

			break
		}

		if (code[at] === '*') {
			at = skipSpace(code, at + 1)
		}

		const nameOffset = at
		let name = ''

		if (code[at] === '[') {
			const close = closeOf(code, at)

			name = source.slice(at, close + 1)
			at = close + 1
		} else if (code[at] === "'" || code[at] === '"') {
			const close = code.indexOf(code[at], at + 1)

			name = source.slice(at + 1, close)
			at = close + 1
		} else {
			const word = /^#?[A-Za-z_$][\w$]*/.exec(code.slice(at))

			if (!word) {
				// Not a member this reader understands — a static block, a stray
				// token. Step past it rather than loop on it.
				at = code[at] === '{' ? closeOf(code, at) + 1 : at + 1
				continue
			}

			name = word[0]
			at += word[0].length
		}

		at = skipSpace(code, at)

		if (code[at] === '?' || code[at] === '!') {
			at = skipSpace(code, at + 1)
		}

		let visibility: Member['visibility'] = 'public'
		const markedPrivate = modifiers.has('private')

		if (markedPrivate) {
			visibility = 'private'
		} else {
			const privateName = name.startsWith('#')

			if (privateName) {
				visibility = 'private'
			} else {
				const markedProtected = modifiers.has('protected')

				if (markedProtected) {
					visibility = 'protected'
				}
			}
		}

		if (code[at] === '(' || code[at] === '<') {
			if (code[at] === '<') {
				at = skipSpace(code, closeOf(code, at) + 1)
			}

			const close = closeOf(code, at)
			const parameters: [
				number,
				number,
			] = [
				at + 1,
				close,
			]

			at = skipSpace(code, close + 1)

			if (code[at] === ':') {
				at = skipSpace(code, at + 1)

				if (code[at] === '{') {
					at = skipSpace(code, closeOf(code, at) + 1)
				}

				while (at < bodyEnd && code[at] !== '{' && code[at] !== ';') {
					if (code[at] === '\n') {
						const continuedByOperator = /^\s*[|&.<]/.test(code.slice(at))

						if (!continuedByOperator) {
							break
						}
					}

					const opensGroup = '(<['.includes(code[at])

					if (opensGroup) {
						at = closeOf(code, at) + 1
					} else {
						at += 1
					}
				}
			}

			if (code[at] === '{') {
				at = closeOf(code, at) + 1
			}

			members.push({
				decorators,
				isFunction: true,
				isStatic: modifiers.has('static'),
				kind:
					name === 'constructor'
						? 'constructor'
						: accessor
							? 'accessor'
							: 'method',
				name,
				nameOffset,
				offset,
				parameters,
				visibility,
			})
			continue
		}

		let type: string | undefined
		let isFunction = false

		if (code[at] === ':') {
			const end = memberEnd(code, at + 1, bodyEnd)
			const eq = code.slice(at + 1, end).search(/(?<![=!<>])=(?![=>])/)
			const typeEnd = eq === -1 ? end : at + 1 + eq

			type = source.slice(at + 1, typeEnd).trim()
			at = typeEnd
		}

		if (code[at] === '=') {
			const end = memberEnd(code, at + 1, bodyEnd)

			isFunction = hasArrow(code, at + 1, end)

			if (!isFunction) {
				isFunction = /^\s*(?:async\s+)?function\b/.test(code.slice(at + 1, end))
			}
			at = end
		} else if (type === undefined) {
			at = memberEnd(code, at, bodyEnd)
		}

		members.push({
			decorators,
			isFunction,
			isStatic: modifiers.has('static'),
			kind: 'property',
			name,
			nameOffset,
			offset,
			type,
			visibility,
		})
	}

	return members
}

/** Every class declared in the file, with its members. */
export function classesOf(source: string, scanned = scan(source)): ClassInfo[] {
	const { code } = scanned
	const classes: ClassInfo[] = []

	for (const match of code.matchAll(/\bclass\b(\s+[A-Za-z_$][\w$]*)?/g)) {
		const offset = match.index ?? 0
		let open = offset + match[0].length

		while (open < code.length && code[open] !== '{') {
			open = code[open] === '<' ? closeOf(code, open) + 1 : open + 1
		}

		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		classes.push({
			members: readMembers(source, code, open + 1, close),
			name: match[1]?.trim() ?? '',
			offset,
		})
	}

	return classes
}

export type Parameter = {
	offset: number
	decorators: string[]
	name: string
	/** The annotated type, as written. */
	type?: string
}

/** A parameter list's parameters, with their decorators and types. */
export function parametersOf(
	source: string,
	code: string,
	range: [
		number,
		number,
	],
): Parameter[] {
	return splitTopLevel(code, range[0], range[1]).map(([start, end]) => {
		const [decorators, at] = readDecorators(source, code, start)
		const rest = code.slice(at, end)
		const head =
			/^(?:(?:public|private|protected|readonly|override)\s+)*(?:\.\.\.)?([\w$]+)\??\s*/.exec(
				rest,
			)
		const afterName = at + (head?.[0].length ?? 0)
		let type: string | undefined

		if (code[afterName] === ':') {
			const eq = code.slice(afterName + 1, end).search(/(?<![=!<>])=(?![=>])/)

			type = source
				.slice(afterName + 1, eq === -1 ? end : afterName + 1 + eq)
				.trim()
		}

		return {
			decorators,
			name: head?.[1] ?? '',
			offset: skipSpace(code, start),
			type,
		}
	})
}

/** The leading identifier of a type or expression: `Repository<'t'>` → `Repository`. */
export function rootName(text: string | undefined): string | undefined {
	return /^\s*(?:typeof\s+)?([A-Za-z_$][\w$]*)/.exec(text ?? '')?.[1]
}
