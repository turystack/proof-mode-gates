import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { docsDomains } from '@/checks/project-root.js'
import { isProjectSource } from '@/checks/project-source.js'
import { classesOf, type Member, scan } from '@/checks/source.js'
import { isPrimitiveFile, layerRule } from '@/checks/test-placement.js'

/**
 * How the project's code reads on the page (roadmap 31, items 5, 11 and 17):
 * where a constant is declared, what a comment may say, and the blank line
 * between sections.
 *
 * Read in the project's apps, domains and packages only — a library keeps its
 * own conventions, and this runner's own source cites laws by design.
 */

const PROJECT_TREE = /^(?:apps|domains|packages)\/[^/]+\//
const PROJECT_SOURCE_TREE = /^(?:apps|domains|packages)\/[^/]+\/src\//

const isTest = (file: string) => /\.(?:test|spec)\.tsx?$/.test(file)

export type Comment = {
	/** Offset of the `//` or `/*`. */
	start: number
	/** Offset just past the comment. */
	end: number
	text: string
	block: boolean
}

/** Every comment of a file, in order — never one inside a string, a template or a regex. */
export function commentsOf(source: string): Comment[] {
	const { code, literals } = scan(source)
	const comments: Comment[] = []
	let literal = 0
	let at = 0

	while (at < source.length - 1) {
		while (literal < literals.length && (literals[literal]?.end ?? 0) <= at) {
			literal += 1
		}

		const current = literals[literal]
		const insideLiteral =
			current !== undefined && current.start <= at && at < current.end

		if (insideLiteral) {
			at = current.end
			continue
		}

		const blanked = code[at] !== source[at]
		const opens =
			source[at] === '/' && (source[at + 1] === '/' || source[at + 1] === '*')

		if (!blanked || !opens) {
			at += 1
			continue
		}

		const block = source[at + 1] === '*'
		const close = block
			? source.indexOf('*/', at + 2)
			: source.indexOf('\n', at)
		const end = close === -1 ? source.length : block ? close + 2 : close

		comments.push({
			block,
			end,
			start: at,
			text: source.slice(at, end),
		})
		at = end
	}

	return comments
}

const UPPER_SNAKE_EXPORT =
	/(?:^|\n)[ \t]*export\s+const\s+([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)\s*[:=]/g

/** A domain's port, only where it belongs: `domains/<domain>/src/ports/<name>/<name>.port.ts`. */
const PORT_FILE = /^(?:.*\/)?domains\/[^/]+\/src\/ports\/([^/]+)\/\1\.port\.ts$/

/**
 * A domain's seed data: `domains/<domain>/src/support/<domain>.seed.data.ts`,
 * the rows its seed writes (backend `PRJ-18`).
 */
const SEED_DATA_FILE =
	/^(?:.*\/)?domains\/[^/]+\/src\/support\/[^/]+\.seed\.data\.ts$/

/** Test support: `src/support/test/`, read by tests alone. */
const TEST_SUPPORT = /(?:^|\/)src\/support\/test\//

/** What follows `export const NAME` when it is a port's token. */
const PORT_TOKEN = /^\s*(?:unique\s+symbol\s*=\s*)?Symbol\s*\(/

/**
 * Backend `PRJ-12` — a constant lives in a `*.constants.ts`.
 *
 * An `export const UPPER_SNAKE` beside the code that uses it is found by
 * searching; in the `<entity>.constants.ts` of its entity (`otp.constants.ts`:
 * `MAX_OTP_ATTEMPTS`, `OTP_CODE_LENGTH`…) or its feature, every limit of the
 * thing sits in one file. A value list a column is typed by stays in
 * `database.enums.ts` (`OTP_PURPOSES`), the one other file named for what it
 * holds (item 6). A route contract (`*.contract.ts`) is exempt: its named
 * mock rows (`SIGNED_IN`, `EXPIRED`) are contract data, not domain
 * constants. A port's token is exempt in its `ports/<name>/<name>.port.ts`: the
 * `Symbol` and the interface are one thing, declared together (`ADP-L1`),
 * and only a `Symbol(…)` is — any other constant there is still refused.
 * A domain's `support/<domain>.seed.data.ts` is exempt: the rows its seed
 * writes are bootstrap data, not constants of an entity (`PRJ-18`).
 * Read in every app, domain and package `src/` — the
 * frontend skill binds no law of its own to it yet, so every finding is filed
 * under `PRJ-12`. Tests, their support (`src/support/test/`) and generated
 * code are not read.
 */
export const constantsFile: Check = {
	id: 'constants-file',
	rules: [
		'PRJ-12',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const project = PROJECT_SOURCE_TREE.test(file)
			const source = isProjectSource(context, file)
			const test = isTest(file) || TEST_SUPPORT.test(file)

			return project && source && !test
		})

		for (const file of files) {
			const named = /\.(?:constants|enums)\.tsx?$/.test(file)
			const contract = /\.contract\.ts$/.test(file)
			const seedData = SEED_DATA_FILE.test(file)

			if (named || contract || seedData) {
				continue
			}

			const source = await context.read(file)
			const { code } = scan(source)
			const port = PORT_FILE.test(file)

			for (const match of code.matchAll(UPPER_SNAKE_EXPORT)) {
				const after = code.slice((match.index ?? 0) + match[0].length)
				const portToken = port && PORT_TOKEN.test(after)

				if (portToken) {
					continue
				}

				const at = (match.index ?? 0) + match[0].indexOf('export')

				violations.push({
					file,
					line: lineOf(source, at),
					message: `\`export const ${match[1]}\` outside a *.constants.ts — a constant lives in the constants file of its entity or feature (\`<entity>.constants.ts\`), where every limit of the thing is read together`,
					rule: 'PRJ-12',
				})
			}
		}

		return conclude(
			'constants-file',
			violations,
			files.length,
			'source file(s)',
		)
	},
}

/**
 * A skill's law id: `TST-9`, `FRM-4`, `IAM-15`, `TST-L1`, `ARC-LAY-9`. The
 * standards that look alike (`UTF-8`, `SHA-256`, `ISO-…`) are not laws, and
 * neither is a criterion of the product's docs (`<P>-AC-n`) or a rule of a
 * prefix a domain declares there (`SALES-4`).
 */
const LAW_ID = /(?<![\w-])([A-Z]{2,5})(?:-([A-Z]{2,5}))?-(L?\d{1,3})(?![\w-])/g

const NOT_LAW_PREFIXES = new Set([
	'AES',
	'CVE',
	'ECMA',
	'ES',
	'GMT',
	'HS',
	'HTTP',
	'IPV',
	'ISO',
	'MD',
	'PKCS',
	'PS',
	'RFC',
	'RS',
	'RSA',
	'SHA',
	'SSL',
	'TLS',
	'UTC',
	'UTF',
])

/** Where a comment may say only the one-line why: the operation, the page, the entity. */
const PLAIN_FILE =
	/^(?:apps\/[^/]+\/src\/(?:features|routes|controllers)\/|domains\/[^/]+\/src\/(?:use-cases|entities)\/)/

/** A line comment that is an instruction to a tool, not prose. */
const DIRECTIVE =
	/^\/\/\s*(?:biome-ignore|@ts-|eslint-|prettier-|istanbul |c8 |v8 |turystack-proof:)|^\/\/\/\s*</

/**
 * Backend `PRJ-13` / frontend `STR-12` / primitives `CMP-7` — a comment never
 * cites a law, and the product's own files carry no doc comment.
 *
 * A law id in the code is a pointer into a skill the reader does not have open
 * and that moves under it; the code says what it does. A feature, route,
 * controller, use-case or entity file carries at most a one-line `//` why when
 * it is not obvious: a doc comment (`/**`) or a comment of more than one line
 * there is a finding. A route contract (`*.controller.contract.ts`) is the
 * contract, not the controller: its doc comments describe the wire and stay
 * (a law id in them is still a finding). Doc comments stay where code is
 * reused — `packages/*`, `web-ui`, the domain's shared `support/` — giving
 * the context of use. Tool
 * directives (`biome-ignore`, `@ts-expect-error`) are not prose. Whether the
 * one line was needed at all stays review.
 */
export const noLawIdInCode: Check = {
	id: 'no-law-id-in-code',
	rules: [
		'PRJ-13',
		'STR-12',
		'CMP-7',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const project = PROJECT_TREE.test(file)
			const source = isProjectSource(context, file)

			return project && source
		})
		const declaredPrefixes = new Set(
			(await docsDomains(context))
				.map((domain) => domain.prefix)
				.filter((prefix): prefix is string => prefix !== undefined),
		)

		for (const file of files) {
			const source = await context.read(file)
			const comments = commentsOf(source)
			const rule = isPrimitiveFile(file)
				? 'CMP-7'
				: layerRule(context, file, {
						backend: 'PRJ-13',
						frontend: 'STR-12',
					})

			for (const comment of comments) {
				for (const match of comment.text.matchAll(LAW_ID)) {
					const prefix = match[1] ?? ''
					const middle = match[2]
					const criterion = middle === 'AC'
					const standard = NOT_LAW_PREFIXES.has(prefix)
					const productRule = declaredPrefixes.has(prefix)

					if (criterion || standard || productRule) {
						continue
					}

					violations.push({
						file,
						line: lineOf(source, comment.start + (match.index ?? 0)),
						message: `the law id ${match[0]} in a comment — the code says what it does; the law lives in its skill, which the reader does not have open and which moves under the code`,
						rule,
					})
				}
			}

			const contract = /\.contract\.ts$/.test(file)
			const plain = PLAIN_FILE.test(file) && !isTest(file) && !contract

			if (!plain) {
				continue
			}

			const prose = comments.filter((comment) => {
				const directive = !comment.block && DIRECTIVE.test(comment.text)

				return !directive
			})

			for (const [index, comment] of prose.entries()) {
				const doc = comment.block && comment.text.startsWith('/**')
				const multiline = comment.block && comment.text.includes('\n')
				const previous = prose[index - 1]
				const between = previous
					? source.slice(previous.end, comment.start)
					: ''
				const continuesLine =
					previous !== undefined &&
					!previous.block &&
					!comment.block &&
					/^[ \t]*\n[ \t]*$/.test(between)

				if (!doc && !multiline && !continuesLine) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, comment.start),
					message: doc
						? 'a doc comment in a feature, route, controller, use-case or entity file — the name and the code say what it does; at most a one-line // why, when it is not obvious'
						: 'a comment of more than one line here — at most a one-line // why, when it is not obvious',
					rule,
				})
			}
		}

		return conclude(
			'no-law-id-in-code',
			violations,
			files.length,
			'source file(s)',
		)
	},
}

const NODE_BUILTINS = new Set([
	'assert',
	'async_hooks',
	'buffer',
	'child_process',
	'cluster',
	'console',
	'constants',
	'crypto',
	'dgram',
	'diagnostics_channel',
	'dns',
	'events',
	'fs',
	'fs/promises',
	'http',
	'http2',
	'https',
	'inspector',
	'module',
	'net',
	'os',
	'path',
	'perf_hooks',
	'process',
	'querystring',
	'readline',
	'repl',
	'stream',
	'string_decoder',
	'timers',
	'tls',
	'tty',
	'url',
	'util',
	'v8',
	'vm',
	'worker_threads',
	'zlib',
])

/**
 * The coarse kind of an import, the boundary every Biome config of the
 * project draws with a `:BLANK_LINE:`: Node's own modules, the installed
 * packages, and the project's own paths (relative, `@/`, `#`, `~`). The finer
 * groups inside packages (`@turystack/**`, `@<scope>/**`) are Biome's to
 * order and separate — `organizeImports` writes those blank lines itself, and
 * this check never asks for one Biome would remove.
 */
export function importKindOf(module: string): 'local' | 'node' | 'package' {
	const node = module.startsWith('node:') || NODE_BUILTINS.has(module)

	if (node) {
		return 'node'
	}

	const local = /^(?:\.|@\/|#|~|\/)/.test(module)

	return local ? 'local' : 'package'
}

type ImportStatement = {
	start: number
	end: number
	module: string
}

/** The file's leading import statements, each with where it ends. */
function leadingImports(source: string): {
	imports: ImportStatement[]
	next: number | undefined
} {
	const { code, literals } = scan(source)
	const imports: ImportStatement[] = []
	let at = 0

	while (at < code.length) {
		const rest = code.slice(at)
		const space = /^\s*/.exec(rest)?.[0].length ?? 0
		const start = at + space

		if (start >= code.length) {
			return {
				imports,
				next: undefined,
			}
		}

		const isImport = /^import\b(?!\s*\()/.test(code.slice(start))

		if (!isImport) {
			return {
				imports,
				next: start,
			}
		}

		const literal = literals.find((item) => {
			if (item.start <= start || item.kind !== 'string') {
				return false
			}

			const before = code.slice(start, item.start)

			return /(?:\bfrom|^import)\s*$/.test(before)
		})

		if (!literal) {
			return {
				imports,
				next: start,
			}
		}

		// An import attribute clause (`with { type: 'json' }`) belongs to the
		// statement: the import ends after it.
		const attributes = /^[ \t]*with\s*\{[^}]*\}[ \t]*;?/.exec(
			code.slice(literal.end),
		)
		const end = literal.end + (attributes?.[0].length ?? 0)

		imports.push({
			end,
			module: literal.text.slice(1, -1),
			start,
		})
		at = end
	}

	return {
		imports,
		next: undefined,
	}
}

const hasBlankLine = (text: string) => /\n[ \t]*\n/.test(text)

/** The offset of the line a member's leading comments start on. */
function sectionStart(source: string, comments: Comment[], offset: number) {
	let start = offset

	for (let index = comments.length - 1; index >= 0; index -= 1) {
		const comment = comments[index]

		if (!comment || comment.end > start) {
			continue
		}

		const gap = source.slice(comment.end, start)

		if (!/^\s*$/.test(gap) || hasBlankLine(gap)) {
			break
		}

		start = comment.start
	}

	return start
}

function lineSpan(source: string, from: number, to: number): number {
	return source.slice(from, to).trimEnd().split('\n').length
}

/**
 * Backend `PRJ-14` / frontend `STR-13` — a blank line between sections.
 *
 * Between two members of a class — the constructor and the decorator of the
 * method after it is the case the owner found — and between import groups
 * (Node's modules, the packages, the project's own paths), and after the last
 * import. A member's leading comment belongs to it. Two single-line,
 * undecorated fields may sit together, and an overload signature sits on its
 * implementation. Generated code is not read.
 */
export const sectionSpacing: Check = {
	id: 'section-spacing',
	rules: [
		'PRJ-14',
		'STR-13',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const project = PROJECT_TREE.test(file)
			const source = isProjectSource(context, file)

			return project && source
		})

		for (const file of files) {
			const source = await context.read(file)
			const rule = layerRule(context, file, {
				backend: 'PRJ-14',
				frontend: 'STR-13',
			})
			const { imports, next } = leadingImports(source)

			for (const [index, current] of imports.entries()) {
				const previous = imports[index - 1]

				if (!previous) {
					continue
				}

				const changes =
					importKindOf(previous.module) !== importKindOf(current.module)
				const separated = hasBlankLine(
					source.slice(previous.end, current.start),
				)

				if (!changes || separated) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, current.start),
					message: `no blank line between import groups (${importKindOf(previous.module)} → ${importKindOf(current.module)}) — Node's modules, the packages and the project's own paths are each a section`,
					rule,
				})
			}

			const last = imports.at(-1)

			if (last && next !== undefined) {
				const separated = hasBlankLine(source.slice(last.end, next))

				if (!separated) {
					violations.push({
						file,
						line: lineOf(source, next),
						message:
							'no blank line after the imports — the imports are a section, and the code starts after a blank line',
						rule,
					})
				}
			}

			const comments = commentsOf(source)

			for (const declared of classesOf(source)) {
				for (const [index, member] of declared.members.entries()) {
					const previous: Member | undefined = declared.members[index - 1]

					if (!previous) {
						continue
					}

					const overload =
						previous.name === member.name && previous.kind === member.kind
					const start = sectionStart(source, comments, member.offset)
					const previousLines = lineSpan(source, previous.offset, start)
					const fields =
						previous.kind === 'property' &&
						member.kind === 'property' &&
						previous.decorators.length === 0 &&
						member.decorators.length === 0 &&
						previousLines === 1

					if (overload || fields) {
						continue
					}

					const lineStart = source.lastIndexOf('\n', start - 1)
					const before = source.slice(0, Math.max(lineStart, 0))
					const lineAbove = before.slice(before.lastIndexOf('\n') + 1)
					const separated = lineStart === -1 || /^[ \t]*$/.test(lineAbove)

					if (separated) {
						continue
					}

					violations.push({
						file,
						line: lineOf(source, start),
						message: `no blank line before \`${member.name}\` in ${declared.name || 'a class'} — each member of a class is a section of its own`,
						rule,
					})
				}
			}
		}

		return conclude(
			'section-spacing',
			violations,
			files.length,
			'source file(s)',
		)
	},
}

export const CODE_TEXT_CHECKS: Check[] = [
	constantsFile,
	noLawIdInCode,
	sectionSpacing,
]
