import {
	closeOf,
	decoratorsBefore,
	importsOf,
	type Scanned,
	scan,
	splitTopLevel,
} from '@/checks/source.js'

/**
 * Who holds an instance of a service, and every call made on it.
 *
 * A gate that reads `this.search.query(` only when `search` is a field typed
 * `SearchService` misses every other way the same instance arrives: an
 * import alias (`SearchService as S`), an untyped `@Inject(SearchService) s`,
 * `inject(SearchService)`, a local copy (`const s = this.search`), a method
 * pulled off it (`const { query } = this.search`) or a bracket call
 * (`this.search['query'](…)`). These helpers read all of them from scanned
 * code, so a name in a comment or a string is never a receiver.
 */

const escapeName = (name: string) => name.replace(/\$/g, '\\$')

/** The local names a class goes by: its own name and any import alias of it. */
export function classAliases(
	source: string,
	scanned: Scanned,
	className: string,
	module?: RegExp,
): Set<string> {
	const names = new Set([
		className,
	])

	for (const binding of importsOf(source, scanned)) {
		const importsTheClass = binding.imported === className

		if (!importsTheClass) {
			continue
		}

		let fromTheModule = true

		if (module) {
			fromTheModule = module.test(binding.module)
		}

		if (fromTheModule) {
			names.add(binding.local)
		}
	}

	return names
}

const MODIFIER = '(?:(?:private|protected|public|readonly|override)\\s+)*'

/** Every name holding an instance of one of `classes`, in the scanned code. */
export function receiversOf(code: string, classes: Set<string>): Set<string> {
	const receivers = new Set<string>()

	for (const name of classes) {
		const type = escapeName(name)
		const patterns = [
			// `name: Type` — a typed parameter, field or variable.
			new RegExp(`([\\w$]+)\\s*\\??\\s*:\\s*${type}\\b(?!\\s*[<.])`, 'g'),
			// `@Inject(Type) [modifiers] name` — typed or not.
			new RegExp(
				`@Inject\\s*\\(\\s*${type}\\s*\\)\\s*${MODIFIER}([\\w$]+)`,
				'g',
			),
			// `name = inject(Type)` / `moduleRef.get(Type)` / `new Type(`.
			new RegExp(
				`([\\w$]+)\\s*(?::[^=;\\n]+)?=\\s*(?:await\\s+)?(?:(?:[\\w$]+\\s*\\.\\s*)*(?:inject|get|resolve)\\s*(?:<[^>]*>)?\\s*\\(\\s*${type}\\b|new\\s+${type}\\s*\\()`,
				'g',
			),
		]

		for (const pattern of patterns) {
			for (const match of code.matchAll(pattern)) {
				receivers.add(match[1])
			}
		}
	}

	// Local copies: `const s = this.search`, followed to a fixpoint.
	let grew = true

	while (grew) {
		grew = false

		for (const match of code.matchAll(
			/(?:const|let|var)\s+([\w$]+)\s*(?::[^=;\n]+)?=\s*(?:this\s*\.\s*)?([\w$]+)\s*(?=[;\n)]|$)/g,
		)) {
			const assignedFromReceiver = receivers.has(match[2])

			if (!assignedFromReceiver) {
				continue
			}

			const alreadyReceiver = receivers.has(match[1])

			if (!alreadyReceiver) {
				receivers.add(match[1])
				grew = true
			}
		}
	}

	return receivers
}

export type Call = {
	/** Offset of the method name (or of the local that stands for it). */
	index: number
	method: string
	/** Offset of the `(` opening the arguments, in scanned code. */
	open: number
	/** Offset of its `)`. */
	close: number
}

function callAt(
	code: string,
	index: number,
	method: string,
	open: number,
): Call {
	const close = closeOf(code, open)

	return {
		close: close === -1 ? code.length : close,
		index,
		method,
		open,
	}
}

/**
 * Every call of one of `methods` on one of `receivers`: `r.m(`, `r?.m(`,
 * `r['m'](`, a method destructured off it (`const { m } = r; m(`) and a
 * method copied off it (`const m = r.m.bind(r); m(`).
 */
export function callsOn(
	scanned: Scanned,
	receivers: Set<string>,
	methods: string[],
): Call[] {
	const { code, literals } = scanned
	const wanted = new Set(methods)
	const calls: Call[] = []
	const typeArgs = '(?:<[^>]*>)?'

	for (const receiver of receivers) {
		const name = escapeName(receiver)

		for (const match of code.matchAll(
			new RegExp(
				`(?<![\\w$])${name}\\s*\\??\\.\\s*(${methods.join('|')})\\s*${typeArgs}\\s*(?:\\?\\.\\s*)?\\(`,
				'g',
			),
		)) {
			calls.push(
				callAt(
					code,
					match.index + match[0].lastIndexOf(match[1]),
					match[1],
					match.index + match[0].length - 1,
				),
			)
		}

		// `r['m'](` — the method name is a literal, blanked in the code.
		for (const match of code.matchAll(
			new RegExp(`(?<![\\w$])${name}\\s*(?:\\?\\.)?\\s*\\[\\s*(?=['"\`])`, 'g'),
		)) {
			const quote = match.index + match[0].length
			const literal = literals.find((item) => item.start === quote)

			if (!literal || literal.interpolated) {
				continue
			}

			const method = literal.text.slice(1, -1)
			const after = /^\s*\]\s*(?:\?\.\s*)?\(/.exec(code.slice(literal.end))

			const isWantedMethod = wanted.has(method)

			if (!isWantedMethod || !after) {
				continue
			}

			calls.push(callAt(code, quote, method, literal.end + after[0].length - 1))
		}

		// Locals standing for a method: destructured, or copied (with `.bind`).
		const locals = new Map<string, string>()

		for (const match of code.matchAll(
			new RegExp(
				`(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*(?:this\\s*\\.\\s*)?${name}\\b(?!\\s*[.[(])`,
				'g',
			),
		)) {
			for (const entry of match[1].split(',')) {
				const parts = /^\s*([\w$]+)\s*(?::\s*([\w$]+))?\s*(?:=.*)?$/.exec(entry)

				if (!parts) {
					continue
				}

				const isWantedMethod = wanted.has(parts[1])

				if (isWantedMethod) {
					locals.set(parts[2] ?? parts[1], parts[1])
				}
			}
		}

		for (const match of code.matchAll(
			new RegExp(
				`(?:const|let|var)\\s+([\\w$]+)\\s*=\\s*(?:this\\s*\\.\\s*)?${name}\\s*\\??\\.\\s*(${methods.join('|')})\\b(?!\\s*\\()`,
				'g',
			),
		)) {
			locals.set(match[1], match[2])
		}

		for (const [local, method] of locals) {
			for (const match of code.matchAll(
				new RegExp(
					`(?<![\\w$.])${escapeName(local)}\\s*(?:\\?\\.\\s*)?\\(`,
					'g',
				),
			)) {
				calls.push(
					callAt(code, match.index, method, match.index + match[0].length - 1),
				)
			}
		}
	}

	const seen = new Set<number>()

	return calls
		.sort((left, right) => left.index - right.index)
		.filter((call) => {
			const alreadySeen = seen.has(call.open)

			if (alreadySeen) {
				return false
			}

			seen.add(call.open)
			return true
		})
}

export type HandlerClass = {
	name: string
	/**
	 * The source `@Handler` names, read from its first argument's literal and
	 * lowercased — `'dynamodb-stream'` whether the project writes it so or in
	 * the deprecated uppercase (`'DYNAMODB-STREAM'`).
	 */
	kind?: string
	/**
	 * The decorator's options object (its second argument, written inline)
	 * names `schema`, `event` or `events`: `@turystack/nestjs-events` parses
	 * every record by that schema before `execute` runs.
	 */
	validated: boolean
	/**
	 * The decorator's options object declares `allEvents: true`: the lib hands
	 * every event of the bus as delivered, its payload unparsed.
	 */
	allEvents: boolean
	/** Offset of the `class` keyword. */
	offset: number
	/** Offsets of the body's `{` and `}`. */
	open: number
	close: number
}

/**
 * Every class decorated with `@Handler(…)`, with the source its decorator
 * names — read per class from the decorator's own literal (single, double or
 * template quotes), never from a regex over the file, so a comment or a
 * second handler in the same file decides nothing for this one.
 */
export function handlerClasses(
	source: string,
	scanned: Scanned,
): HandlerClass[] {
	const { code } = scanned
	const classes: HandlerClass[] = []

	for (const match of code.matchAll(/\bclass\b(\s+[A-Za-z_$][\w$]*)?/g)) {
		const offset = match.index
		let open = offset + match[0].length

		while (open < code.length && code[open] !== '{') {
			open =
				code[open] === '<' ? Math.max(closeOf(code, open), open) + 1 : open + 1
		}

		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		const handler = decoratorsBefore(
			source,
			code,
			offset,
			/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?$/,
		).find((decorator) => /^@Handler\s*\(/.test(decorator))

		if (!handler) {
			continue
		}

		classes.push({
			allEvents: declaresAllEvents(handler),
			close,
			kind: /^@Handler\s*\(\s*(['"`])([^'"`$]*)\1/
				.exec(handler)?.[2]
				.toLowerCase(),
			name: match[1]?.trim() ?? '',
			offset,
			open,
			validated: declaresPayloadSchema(handler),
		})
	}

	return classes
}

/** The top-level keys of a `@Handler(…)` decorator's options literal, read from code. */
function optionEntries(decorator: string): string[] {
	const { code } = scan(decorator)
	const open = code.indexOf('(')
	const close = open === -1 ? -1 : closeOf(code, open)

	if (close === -1) {
		return []
	}

	const options = splitTopLevel(code, open + 1, close)[1]

	if (!options) {
		return []
	}

	const brace = code.indexOf('{', options[0])
	const isObjectLiteral =
		brace !== -1 &&
		brace < options[1] &&
		code.slice(options[0], brace).trim() === ''

	if (!isObjectLiteral) {
		return []
	}

	return splitTopLevel(code, brace + 1, closeOf(code, brace)).map(
		([from, to]) => code.slice(from, to),
	)
}

function declaresAllEvents(decorator: string): boolean {
	const audits = /^@Handler\s*\([^,]*,\s*AUDIT_TRAIL_HANDLER_OPTIONS\b/.test(
		decorator,
	)

	return (
		audits ||
		optionEntries(decorator).some((entry) =>
			/^\s*allEvents\s*:\s*true\s*$/.test(entry),
		)
	)
}

/**
 * Does a `@Handler(…)` decorator's second argument, an object literal, name
 * `schema`, `event` or `events` (written `key: value` or shorthand)? Read from
 * scanned code, so a key in a comment or a string counts for nothing, and only
 * top-level keys count — a `schedule` in the third argument is not one.
 */
function declaresPayloadSchema(decorator: string): boolean {
	return optionEntries(decorator).some((entry) =>
		/^\s*(?:schema|events?)\s*(?::|$)/.test(entry),
	)
}
