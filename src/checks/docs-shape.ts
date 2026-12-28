import {
	CITED_ID,
	declaredIn,
	OLD_ID,
	PREFIX_SHAPE,
	parseId,
} from '@/docs-ids.js'
import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'
import { docsGlossary } from '@/checks/docs-glossary.js'
import { blueprintOf, docsDomains, docsPages } from '@/checks/project-root.js'
import { readRetiredRegistry } from '@/checks/retired-registry.js'
import { stripFences } from '@/checks/unfilled.js'

/**
 * The docs' own shape: pages somebody actually wrote, and domains that own
 * their ids.
 *
 * The blueprint is the source of truth for what the product does, and a board
 * can only be audited against it while two things hold: every page is a
 * decision rather than a skeleton, and every id means one decision of one
 * domain, forever.
 */

/** An id struck through: `` ~~`SALES-2`~~ ``, the backticks inside or out. */
const STRUCK_ID =
	/~~\s*`?(?:~~)?\s*([A-Z][A-Z0-9]{1,11}-(?:AC-)?\d+)\s*(?:~~)?`?\s*~~/g

/** The history of a rule written on its page: "substituída por `SALES-7`". */
const REPLACED_BY =
	/\b[Ss]ubstitu[íi]d[ao]s?\s+(?:por|pela|pelo)\s+`?[A-Z][A-Z0-9]{1,11}-(?:AC-)?\d+/

/** A domain folder's name: it is a URL path segment and a task's `domain`. */
const DOMAIN_FOLDER = /^[a-z][a-z0-9-]*$/

/** The page the gate reads besides the content tree, as the script does. */
const PROJECT_FILE = 'src/lib/project.ts'

/** The marker, in any spelling — the script reads the bare word. */
const MARKER = 'turystack:unfilled'

/** What the skeleton `docs:new-*` writes, before anybody decided anything. */
const PLACEHOLDER =
	/preencher|__(?:DOMAIN|DOMAIN_TITLE|PREFIX|ENTITY|ENTITY_TITLE|FLOW)__/

/**
 * What `pnpm docs:check-unfilled` finds on one file, each with the law it
 * breaks and the line it starts on.
 *
 * The same reading as the docs' own script (`scripts/check-unfilled.ts`), so
 * the gate and the command a person runs never disagree: the marker, a
 * skeleton placeholder and an empty body are a decision nobody made (DOC-8);
 * a missing `title`/`description`, a backtick or an unquoted `: ` in the
 * frontmatter, and an H1 in the body are a page the site renders wrong
 * (DOC-3).
 */
export function docsPageProblems(
	file: string,
	raw: string,
): {
	line: number
	message: string
	rule: 'DOC-3' | 'DOC-8'
}[] {
	const source = raw.replaceAll('\r\n', '\n')
	const lineAt = (index: number) => source.slice(0, index).split('\n').length
	const found: {
		line: number
		message: string
		rule: 'DOC-3' | 'DOC-8'
	}[] = []
	const marker = source.indexOf(MARKER)

	if (marker !== -1) {
		found.push({
			line: lineAt(marker),
			message:
				'still carries the unfilled marker — a decision nobody made; the task that depends on it stops and asks, it does not guess',
			rule: 'DOC-8',
		})
	}

	const placeholder = PLACEHOLDER.exec(source)

	if (placeholder) {
		found.push({
			line: lineAt(placeholder.index),
			message: `still carries the skeleton's placeholder ${JSON.stringify(placeholder[0])} — the page was generated and never written`,
			rule: 'DOC-8',
		})
	}

	const isMdx = file.endsWith('.mdx')

	if (!isMdx) {
		return found
	}

	const frontmatter = /^---\n([\s\S]*?)\n---\n?/.exec(source)
	const head = frontmatter?.[1] ?? ''

	for (const field of [
		'title',
		'description',
	]) {
		const value = new RegExp(`^${field}:(.*)$`, 'm')
			.exec(head)?.[1]
			.trim()
			.replace(/^(["'])(.*)\1$/, '$2')
			.trim()

		if (!value) {
			found.push({
				line: 1,
				message: `has no ${field} in its frontmatter — the sidebar and the search show nothing for it`,
				rule: 'DOC-3',
			})
		}
	}

	for (const [index, line] of head.split('\n').entries()) {
		const titleCarriesBacktick = /^(?:title|description):.*`/.test(line)

		if (titleCarriesBacktick) {
			found.push({
				line: index + 2,
				message: `frontmatter ${JSON.stringify(line)} carries a backtick — frontmatter is plain text, and the backtick shows up literally`,
				rule: 'DOC-3',
			})
		}

		const unquotedValueHasColon = /^\w+: [^"'].*: /.test(line)

		if (unquotedValueHasColon) {
			found.push({
				line: index + 2,
				message: `frontmatter ${JSON.stringify(line)} has \`: \` in an unquoted value — YAML reads a nested map and the build fails; quote it`,
				rule: 'DOC-3',
			})
		}
	}

	const offset = frontmatter?.[0].length ?? 0
	const body = source.slice(offset)
	// A `#` line inside a code block (a shell comment) is not an H1; blanking
	// the block keeps the line numbers true.
	const prose = body.replace(/^```[\s\S]*?^```/gm, (block) =>
		'\n'.repeat(block.split('\n').length - 1),
	)
	const h1 = /^#\s/m.exec(prose)

	if (h1) {
		found.push({
			line: lineAt(offset + h1.index),
			message:
				'has an H1 in the body — the title comes from the frontmatter, and a second one is a page with two titles',
			rule: 'DOC-3',
		})
	}

	const content = body
		.replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
		.replace(/^import .*$/gm, '')
		.replace(/^#{1,6}\s.*$/gm, '')
		.trim()

	if (content.length === 0) {
		found.push({
			line: 1,
			message:
				'has an empty body — only frontmatter, comments and headings; a page with nothing in it is a decision nobody made',
			rule: 'DOC-8',
		})
	}

	return found.sort((left, right) => left.line - right.line)
}

/**
 * `DOC-8`, `DOC-3` — every page of the docs is written.
 *
 * The gate form of `pnpm docs:check-unfilled`: a page that still carries the
 * marker, a skeleton placeholder or nothing at all is a question nobody
 * answered, and a task built on it builds on a guess. Skipped when the
 * project has no `<blueprint>/content` — `context-resolved` and
 * `bootstrap-complete` say what that means.
 */
export const docsUnfilled: Check = {
	id: 'docs-unfilled',
	rules: [
		'DOC-8',
		'DOC-3',
	],
	async run(context: CheckContext) {
		const pages = docsPages(context)
		const blueprint = blueprintOf(context)

		if (pages.length === 0) {
			return conclude(
				'docs-unfilled',
				[],
				0,
				`page(s) under ${blueprint.content}`,
			)
		}

		const projectFile = `${blueprint.root}/${PROJECT_FILE}`
		const hasProjectFile = context.files.includes(projectFile)
		const files = [
			...pages,
			...(hasProjectFile
				? [
						projectFile,
					]
				: []),
		]
		const violations: Violation[] = []

		for (const file of files) {
			for (const problem of docsPageProblems(file, await context.read(file))) {
				violations.push({
					file,
					line: problem.line,
					message: problem.message,
					rule: problem.rule,
				})
			}
		}

		return conclude('docs-unfilled', violations, files.length, 'docs file(s)')
	},
}

/**
 * `DOC-6` — every id carries the prefix of the domain that owns it, once and
 * forever.
 *
 * Ids are per domain so two domains grow without renumbering each other, and
 * that holds only while every prefix is declared, well formed and unique, and
 * every id is declared once, by its own domain, on an entity or flow page. A
 * `SALES-4` declared in the payments domain is a rule both domains think the
 * other owns.
 *
 * The docs show only what holds today. A retired id leaves its page and goes
 * to `<blueprint>/ids-retired.json` — the id, what replaced it and why —,
 * which only this gate reads. From there it stays out of circulation:
 * declaring it again gives one number two decisions, and every report that
 * proved the old one reads as proving the new; citing it sends a reader to a
 * decision that no longer exists. A retired id that appears on no page is the
 * expected state. A retirement still written on a page — the id struck
 * through with `retired` beside it — is a finding: it belongs in the
 * registry. Each entry carries a declared prefix, a reason, and replacements
 * that are ids the project knows, live or retired.
 *
 * The old grammar (`<P>-R-n`, `<P>-EVN-n`, `<P>-JOB-n`, `XD-R-n`) is a finding
 * anywhere in the docs: events and schedules enter through the rule or
 * criterion that needs them.
 */
export const docsIds: Check = {
	id: 'docs-ids',
	rules: [
		'DOC-6',
	],
	async run(context: CheckContext) {
		const domains = await docsDomains(context)
		const { domains: domainsDir, retired: retiredFile } = blueprintOf(context)

		if (domains.length === 0) {
			return conclude('docs-ids', [], 0, `domain(s) under ${domainsDir}`)
		}

		const violations: Violation[] = []
		const flag = (file: string, message: string, line?: number) =>
			violations.push({
				file,
				...(line
					? {
							line,
						}
					: {}),
				message,
				rule: 'DOC-6',
			})
		const owners = new Map<string, string>()
		const prefixOf = new Map<string, string>()

		for (const domain of domains) {
			const where = domain.index ?? `${domainsDir}/${domain.folder}/index.mdx`

			const isKebabFolder = DOMAIN_FOLDER.test(domain.folder)

			if (!isKebabFolder) {
				flag(
					`${domainsDir}/${domain.folder}/`,
					`domain folder ${JSON.stringify(domain.folder)} is not kebab-case — a folder is a URL of the docs and the \`domain\` of every task; lower case, digits and hyphens`,
				)
			}

			if (!domain.index) {
				flag(
					where,
					`${domain.folder} has no index.mdx — the domain's page is where its prefix is declared, and without it no id of the domain can be read`,
				)
				continue
			}

			if (domain.prefix === undefined) {
				flag(
					where,
					`${domain.folder} declares no prefix — its index.mdx says \`**Prefixo:** \\\`<P>\\\`\`, and every id of the domain starts with it`,
				)
				continue
			}

			const hasPrefixShape = PREFIX_SHAPE.test(domain.prefix)

			if (!hasPrefixShape) {
				flag(
					where,
					`prefix ${JSON.stringify(domain.prefix)} — a prefix is 2–12 upper-case letters or digits, starting with a letter`,
				)
				continue
			}

			const taken = owners.get(domain.prefix)

			// A collision is reported once, and the domain's ids are still read
			// against the prefix it claims — one finding must not hide another.
			if (taken) {
				flag(
					where,
					`prefix ${domain.prefix} is already ${taken}'s — two domains with one prefix share one id space, and their ids collide`,
				)
			} else {
				owners.set(domain.prefix, domain.folder)
			}

			prefixOf.set(domain.folder, domain.prefix)
		}

		const declaredAt = new Map<string, string>()
		const retiredAt = new Map<string, string>()
		const struckAt = new Set<string>()
		const declaringLines = new Set<string>()
		const liveAt = new Map<
			string,
			{
				file: string
				line: number
			}
		>()
		const pageOwner = new Map(
			domains.flatMap((domain) =>
				domain.pages.map((page) => [
					page,
					domain.folder,
				]),
			),
		)

		for (const file of docsPages(context)) {
			const lines = stripFences(await context.read(file)).split('\n')
			const owner = pageOwner.get(file)
			const expected = owner ? prefixOf.get(owner) : undefined

			for (const [index, line] of lines.entries()) {
				for (const match of line.matchAll(OLD_ID)) {
					const isLegacyPrefix = match[1] === 'XD'
					let inOldGrammar = isLegacyPrefix

					if (!inOldGrammar) {
						inOldGrammar = owners.has(match[1])
					}

					if (inOldGrammar) {
						flag(
							file,
							`${match[0]} is in the old id grammar — a rule is \`${match[1] === 'XD' ? '<P>' : match[1]}-n\` and a criterion \`<P>-AC-n\`; events and schedules enter through the rule or criterion that needs them`,
							index + 1,
						)
					}
				}

				const declared = declaredIn(line)

				if (!declared) {
					continue
				}

				// A law cited in a table — `ARC-DAT-3`, `DOC-6` — is not a
				// domain id: on a page outside a domain, only a declared
				// prefix makes a first cell a declaration.
				const ids = owner
					? declared.ids
					: declared.ids.filter((id) => {
							const parsed = parseId(id)

							if (parsed === undefined) {
								return false
							}

							const prefixIsDeclared = owners.has(parsed.prefix)

							return prefixIsDeclared
						})

				for (const id of ids) {
					if (declared.retired) {
						retiredAt.set(id, retiredAt.get(id) ?? `${file}:${index + 1}`)
						struckAt.add(`${file}:${index + 1}:${id}`)
						flag(
							file,
							`${id} is retired on the page — a page shows only what holds today; the retired id leaves the page and goes to ${retiredFile}, with what replaced it and why`,
							index + 1,
						)
						continue
					}

					if (!owner) {
						flag(
							file,
							`${id} is declared on a page that owns no id — a rule or criterion is declared on an entity or flow page of its domain, where coverage and the board look for it`,
							index + 1,
						)
						continue
					}

					declaringLines.add(`${file}:${index + 1}:${id}`)
					liveAt.set(
						id,
						liveAt.get(id) ?? {
							file,
							line: index + 1,
						},
					)

					const parsed = parseId(id)

					if (expected && parsed?.prefix !== expected) {
						flag(
							file,
							`${id} is declared in ${owner}, whose prefix is ${expected} — an id carries the prefix of the domain that owns it`,
							index + 1,
						)
					}

					const first = declaredAt.get(id)

					if (first) {
						flag(
							file,
							`${id} is declared again (first at ${first}) — one id, one decision`,
							index + 1,
						)
					} else {
						declaredAt.set(id, `${file}:${index + 1}`)
					}
				}
			}
		}

		const registry = await readRetiredRegistry(context)
		// An entry the registry cannot fully read still retires its id: a
		// missing reason must not put the number back in circulation.
		const registered = new Set<string>(registry.invalidIds)
		const unique: typeof registry.entries = []

		for (const problem of registry.problems) {
			flag(registry.file ?? retiredFile, problem)
		}

		for (const entry of registry.entries) {
			const isDuplicate = registered.has(entry.id)

			if (isDuplicate) {
				flag(
					retiredFile,
					`${entry.id} is registered twice — one retired id, one entry`,
				)
				continue
			}

			registered.add(entry.id)
			unique.push(entry)

			const prefix = parseId(entry.id)?.prefix as string
			const prefixIsDeclared = owners.has(prefix)

			if (!prefixIsDeclared) {
				flag(
					retiredFile,
					`${entry.id} carries prefix ${prefix}, which no domain declares — a retired id belongs to a domain of the docs`,
				)
			}

			retiredAt.set(entry.id, retiredFile)
		}

		for (const id of registry.invalidIds) {
			retiredAt.set(id, retiredAt.get(id) ?? retiredFile)
		}

		const replacementsOf = new Map(
			unique.map((entry) => [
				entry.id,
				entry.replacedBy,
			]),
		)

		for (const entry of unique) {
			for (const replacement of entry.replacedBy) {
				if (replacement === entry.id) {
					flag(
						retiredFile,
						`${entry.id} is replaced by itself — a replacement is another id`,
					)
					continue
				}

				const isKnown = liveAt.has(replacement) || registered.has(replacement)

				if (!isKnown) {
					flag(
						retiredFile,
						`${entry.id} is replaced by ${replacement}, which no page declares and the registry does not hold — a replacement is an id the docs knows`,
					)
				}
			}
		}
		for (const file of docsPages(context)) {
			const lines = (await context.read(file)).split('\n')

			for (const [index, line] of lines.entries()) {
				for (const match of line.matchAll(STRUCK_ID)) {
					const id = match[1]
					const prefix = parseId(id)?.prefix as string
					const isDomainId = owners.has(prefix)
					const where = `${file}:${index + 1}:${id}`

					if (!isDomainId || struckAt.has(where)) {
						continue
					}

					struckAt.add(where)
					flag(
						file,
						`${id} is struck through on the page — a page shows only what holds today; a retired id leaves the page and goes to ${retiredFile}, with what replaced it and why`,
						index + 1,
					)
				}

				const history = REPLACED_BY.exec(line)

				if (history) {
					flag(
						file,
						`"${history[0]}" is history on the page — a page states the rule that holds today; what replaced what is in ${retiredFile}`,
						index + 1,
					)
				}

				const cited = new Set(line.match(CITED_ID) ?? [])

				for (const id of cited) {
					const isRetired = registered.has(id)

					if (!isRetired) {
						continue
					}

					const alreadyFlagged = struckAt.has(`${file}:${index + 1}:${id}`)

					if (alreadyFlagged) {
						continue
					}

					const declaresItHere = declaringLines.has(
						`${file}:${index + 1}:${id}`,
					)

					if (declaresItHere) {
						continue
					}

					const replacedBy = replacementsOf.get(id) ?? []
					const instead =
						replacedBy.length > 0
							? `cite what replaced it (${replacedBy.join(', ')})`
							: 'say it without the id'

					flag(
						file,
						`${id} is retired (${retiredFile}) and still cited — a page cites only ids that hold today; ${instead}`,
						index + 1,
					)
				}
			}
		}

		for (const [id, where] of [
			...liveAt,
		].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
			const retired = retiredAt.get(id)

			if (retired) {
				flag(
					where.file,
					`${id} is retired (${retired}) and declared again as a live id — a retired id is never reused; the new decision takes the next number`,
					where.line,
				)
			}
		}

		return conclude('docs-ids', violations, domains.length, 'domain(s)')
	},
}

export const DOCS_SHAPE_CHECKS: Check[] = [
	docsGlossary,
	docsIds,
	docsUnfilled,
]
