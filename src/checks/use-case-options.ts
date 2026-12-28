import type { Check, CheckContext, Violation } from '@/types.js'

import { operationKind } from '@/checks/backend-structure.js'
import { conclude, lineOf } from '@/checks/conclude.js'
import { isProjectSource, isTestFile } from '@/checks/project-source.js'
import {
	classesOf,
	closeOf,
	importsOf,
	objectEntries,
	resolvedMembers,
	scan,
	skipSpace,
} from '@/checks/source.js'

/**
 * `UC-14` — an operation is `execute(input, options?)`: the `input` is the
 * business data, and how the operation runs — the row lock (`lock: 'update'`)
 * and who it reads for (`reader`, the `Reader` of `@turystack/nestjs-context`)
 * — travels in `options`.
 *
 * Mixed into the input, `reader` and `lock` ride every port, every mapping and
 * every mock as if they were data, a caller spreads a body over them, and the
 * repository's `reader` option reads `input.reader` that the contract never
 * declared. So two places are read:
 *
 * - every operation (a use-case or an orchestrator, `operationKind`): the type
 *   of the first parameter of its `execute` — written in place
 *   (`execute(input: { reader: Reader })`) or named — must declare neither
 *   `lock` nor `reader`. A name is followed to the project file that declares
 *   it: the operation's file, its `<op>.types.ts`, and what they import
 *   through `./…` or `@/…` — barrels' `export … from` included — three imports
 *   deep; intersections, unions, `Pick` and `Omit` are resolved over that set
 *   (`Pick<GetProductInput, 'product_id' | 'reader'>` takes `reader`);
 * - every call `.execute({ … })` in the source of `apps/`, `domains/` and
 *   `packages/` whose first argument is an object literal naming `lock` or
 *   `reader` (`reader`, `reader: …`) — the options are the second argument.
 *
 * Not read: tests, `e2e/`, `testing/`, `support/test/` and mocks (they follow
 * the operation's type, so the typecheck carries them); a type reached through
 * a package (`@acme/iam`) or past the third import; a first argument that is
 * a variable (`execute(input)`) or a spread.
 */

const ID = 'use-case-options'
const RULE = 'UC-14'

const OPTION_KEYS = new Set([
	'lock',
	'reader',
])
const SOURCE_ROOT = /^(?:apps|domains|packages)\/[^/]+\/src\//
const NOT_READ =
	/(?:^|\/)(?:e2e|testing|mocks?)\/|(?:^|\/)support\/test\/|\.mocks?\.ts$/
const EXECUTE_CALL = /\.execute\s*\(\s*\{/g
const INPUT_ALIAS = '__ExecuteInput'

const EXAMPLE =
	"execute(input: GetInvoiceInput, options: { lock?: 'update'; reader: Reader }) — called as execute({ invoice_id }, { reader })"

/** A project file an import specifier lands on, or none. */
export function importedFile(
	from: string,
	specifier: string,
	files: ReadonlySet<string>,
): string | undefined {
	let base: string | undefined

	if (specifier.startsWith('./') || specifier.startsWith('../')) {
		const parts = from.split('/').slice(0, -1)

		for (const part of specifier.split('/')) {
			if (part === '..') {
				parts.pop()
			} else if (part !== '.') {
				parts.push(part)
			}
		}

		base = parts.join('/')
	} else if (specifier.startsWith('@/')) {
		const at = from.indexOf('/src/')

		if (at === -1) {
			return undefined
		}

		base = `${from.slice(0, at)}/src/${specifier.slice(2)}`
	}

	if (base === undefined) {
		return undefined
	}

	const stem = base.replace(/\.[cm]?[jt]sx?$/, '')

	return [
		`${stem}.ts`,
		`${stem}.tsx`,
		`${stem}/index.ts`,
	].find((candidate) => files.has(candidate))
}

const RE_EXPORT =
	/\bexport\s+(?:type\s+)?(\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g

/**
 * The project file that declares `name` (`type`/`interface`), starting at
 * `file` and following its re-exports (`export * from`, `export { name } from`)
 * a few barrels deep.
 */
async function declaringFile(
	context: CheckContext,
	file: string,
	name: string,
	files: ReadonlySet<string>,
	depth = 4,
): Promise<string | undefined> {
	const source = await context.read(file)
	const declares = new RegExp(`\\b(?:type|interface)\\s+${name}\\b`).test(
		scan(source).code,
	)

	if (declares) {
		return file
	}

	if (depth === 0) {
		return undefined
	}

	for (const match of source.matchAll(RE_EXPORT)) {
		const list = match[1]
		const names = list === '*' || new RegExp(`\\b${name}\\b`).test(list)
		const target = names ? importedFile(file, match[2], files) : undefined

		if (!target) {
			continue
		}

		const found = await declaringFile(context, target, name, files, depth - 1)

		if (found) {
			return found
		}
	}

	return undefined
}

/**
 * Every project source a type written in `file` reaches: the files that
 * declare the names it imports, and theirs in turn, a few imports deep.
 */
async function typeSources(
	context: CheckContext,
	file: string,
	type: string,
	files: ReadonlySet<string>,
): Promise<string[]> {
	const sources: string[] = []
	const visited = new Set<string>()
	const queue: {
		file: string
		depth: number
		/** The names worth following: those the type uses, or all for a declaring file. */
		used?: ReadonlySet<string>
	}[] = [
		{
			depth: 3,
			file,
			used: new Set(type.match(/[A-Za-z_$][\w$]*/g) ?? []),
		},
	]
	const sibling = file.replace(
		/(?:\.use-case|\.orchestrator|\.flow|\.step)?\.ts$/,
		'.types.ts',
	)

	if (sibling !== file && files.has(sibling)) {
		queue.push({
			depth: 3,
			file: sibling,
		})
	}

	while (queue.length > 0) {
		const next = queue.shift()

		if (!next || visited.has(next.file)) {
			continue
		}

		visited.add(next.file)

		const source = await context.read(next.file)
		const scanned = scan(source)

		sources.push(source)

		if (next.depth === 0) {
			continue
		}

		// What the file uses, its import statements left out.
		const body = scanned.code.replace(
			/\bimport\b[^;]*?\bfrom\s*['"][^'"]*['"]/g,
			'',
		)

		for (const binding of importsOf(source, scanned)) {
			const isUsed = next.used
				? next.used.has(binding.local)
				: new RegExp(`\\b${binding.local}\\b`).test(body)

			if (!isUsed) {
				continue
			}

			const target = importedFile(next.file, binding.module, files)
			const declaring = target
				? await declaringFile(context, target, binding.imported, files)
				: undefined

			if (declaring) {
				queue.push({
					depth: next.depth - 1,
					file: declaring,
				})
			}
		}
	}

	return sources
}

/** The option keys the `execute` input type of `file` declares. */
async function optionKeysOfInput(
	context: CheckContext,
	file: string,
	type: string,
	files: ReadonlySet<string>,
): Promise<string[]> {
	const sources = await typeSources(context, file, type, files)
	const joined = `${sources.join('\n;\n')}\n;\ntype ${INPUT_ALIAS} = ${type}\n`
	const members = resolvedMembers(joined, INPUT_ALIAS) ?? new Set<string>()

	return [
		...members,
	].filter((member) => OPTION_KEYS.has(member))
}

/** Where the first parameter of `[from, to)` ends: a top-level comma, `<…>` counted. */
function firstParameterEnd(code: string, from: number, to: number): number {
	let depth = 0

	for (let at = from; at < to; at += 1) {
		const character = code[at]

		if (character === '=' && code[at + 1] === '>') {
			at += 1
			continue
		}

		if ('([{<'.includes(character)) {
			depth += 1
		} else if (')]}>'.includes(character)) {
			depth -= 1
		} else if (character === ',' && depth === 0) {
			return at
		}
	}

	return to
}

/**
 * The first parameter's name and type — a destructured one
 * (`{ lock, reader, spot_id }: GetSpotInput`) and a generic type
 * (`Omit<GetRequestInput, 'lock'>`) included.
 */
function firstParameter(
	source: string,
	code: string,
	range: [
		number,
		number,
	],
):
	| {
			name: string
			offset: number
			type: string
	  }
	| undefined {
	const start = skipSpace(code, range[0])
	const end = firstParameterEnd(code, start, range[1])
	const isPattern = code[start] === '{' || code[start] === '['
	let nameEnd = start

	if (isPattern) {
		const close = closeOf(code, start)

		if (close === -1) {
			return undefined
		}

		nameEnd = close + 1
	} else {
		const head = /^(?:\.\.\.)?[\w$]+\??/.exec(code.slice(start, end))

		if (!head) {
			return undefined
		}

		nameEnd = start + head[0].length
	}

	const colon = /^\s*:/.exec(code.slice(nameEnd, end))

	if (!colon) {
		return undefined
	}

	const typeStart = nameEnd + colon[0].length
	const equals = code.slice(typeStart, end).search(/(?<![=!<>])=(?![=>])/)

	return {
		name: source.slice(start, nameEnd).replace(/\s+/g, ' '),
		offset: start,
		type: source
			.slice(typeStart, equals === -1 ? end : typeStart + equals)
			.trim(),
	}
}

const quoted = (keys: string[]) => keys.map((key) => `\`${key}\``).join(' and ')

export const useCaseOptions: Check = {
	id: 'use-case-options',
	rules: [
		RULE,
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = new Set(context.files)
		const sources = context.files.filter(
			(file) =>
				SOURCE_ROOT.test(file) &&
				isProjectSource(context, file) &&
				!isTestFile(file) &&
				!NOT_READ.test(file),
		)
		let inspected = 0

		for (const file of sources) {
			const source = await context.read(file)
			const scanned = scan(source)
			const isOperation = operationKind(file) !== undefined

			inspected += 1

			if (isOperation) {
				for (const info of classesOf(source, scanned)) {
					const execute = info.members.find(
						(member) =>
							member.name === 'execute' &&
							member.kind === 'method' &&
							member.parameters !== undefined,
					)

					if (!execute?.parameters) {
						continue
					}

					const input = firstParameter(source, scanned.code, execute.parameters)

					if (!input) {
						continue
					}

					const keys = await optionKeysOfInput(context, file, input.type, files)

					if (keys.length === 0) {
						continue
					}

					violations.push({
						file,
						line: lineOf(source, input.offset),
						message: `${info.name}.execute(${input.name}: ${input.type}) takes ${quoted(keys)} in its input — the input is the business data, and the lock and the reader are how the operation runs: they go in the second argument, ${EXAMPLE}`,
						rule: RULE,
					})
				}
			}

			for (const match of scanned.code.matchAll(EXECUTE_CALL)) {
				const open = match.index + match[0].length - 1
				const keys = objectEntries(source, scanned.code, open)
					.map((entry) => entry.key)
					.filter(
						(key): key is string => key !== undefined && OPTION_KEYS.has(key),
					)

				if (keys.length === 0) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, match.index),
					message: `.execute({ … ${keys.join(', ')} … }) passes ${quoted(keys)} inside the input — the options are the second argument: execute({ …the data… }, { ${keys.join(', ')} }); the operation's signature is ${EXAMPLE}`,
					rule: RULE,
				})
			}
		}

		return conclude(ID, violations, inspected, 'source file(s)')
	},
}
