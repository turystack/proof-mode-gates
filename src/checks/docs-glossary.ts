import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { blueprintOf, docsPages } from '@/checks/project-root.js'

/**
 * The glossary that watches the docs (DOC-13).
 *
 * `overview/index.mdx` › `## Glossário` defines each product word once and
 * lists, on its own `Evitar:` line, the synonyms it replaces. A synonym that
 * still appears in the docs is two names for one thing — the drift the
 * glossary exists to stop — so the gate reads every page for them.
 */

/** Where the glossary lives: `<blueprint>/content/overview/index.mdx`. */
export function glossaryPage(context: CheckContext): string {
	return `${blueprintOf(context).content}/overview/index.mdx`
}

/** The line that lists the words to avoid, as the skill spells it. */
const AVOID_LINE = /^Evitar:(?:\s+(.*))?$/

/**
 * A line that tries to be an `Evitar:` line and is not — `_Evitar_:`,
 * `**Evitar:**`, `- Evitar:`, `> Evitar:`, an indented one, `Evitar -`. Read as prose it would switch the check off
 * without anyone noticing, so it is a finding of its own.
 */
const AVOID_LINE_MISSPELLED = /^[\s>*+_-]*evitar[*_\s]*[:\-—–]/iu

/**
 * A list on an `Evitar:` line that is not commas alone — `empresa; tenant`,
 * `empresa ou tenant`, `empresa e tenant`, `empresa. Ver também: membro`.
 * Split on commas it would watch one phrase nobody writes, so it is a
 * finding of its own.
 */
const AVOID_LIST_MALFORMED = /;|\s(?:ou|e)\s|\.\s/iu

/** The glossary's heading, exactly as the skill spells it. */
const GLOSSARY_HEADING = /^##\s+Glossário\s*$/u

/**
 * A heading that looks like the glossary's and is not it — `### Glossário`,
 * `## Glossario`, `## Glossário {#glossario}`. Read as another section, it
 * would switch the check off.
 */
const GLOSSARY_HEADING_LOOKALIKE = /^\s*#{1,6}\s*.*gloss[aá]rio/iu

/** A term opening its paragraph: `**Organização** — …`. */
const TERM_OPENING = /^\*\*([^*]+)\*\*/

/** What `Evitar: —` says: nothing to avoid. */
const NOTHING = /^[—–-]$/

export type AvoidedWord = {
	/** The glossary line that lists it, 1-indexed. */
	line: number
	/** The term it gives way to, when an entry opened before the line. */
	term?: string
	word: string
}

export type GlossaryReading = {
	avoided: AvoidedWord[]
	/** Lines of the glossary page that list words: blanked before scanning. */
	avoidLines: Set<number>
	/** `Evitar:` lines whose list is not commas alone. */
	malformedLists: number[]
	/** Headings that look like the glossary's and are not `## Glossário`. */
	misnamedHeadings: number[]
	misspelled: number[]
}

/** Blanks a matched block but keeps its line breaks, so lines stay true. */
function blankKeepingLines(block: string): string {
	return block.replace(/[^\n]/g, ' ')
}

/**
 * The glossary of a page: every `Evitar:` line under `## Glossário`, up to
 * the next `##` heading, outside code blocks.
 */
export function readGlossary(source: string): GlossaryReading {
	const lines = source.replaceAll('\r\n', '\n').split('\n')
	const avoided: AvoidedWord[] = []
	const avoidLines = new Set<number>()
	const misspelled: number[] = []
	const malformedLists: number[] = []
	const misnamedHeadings: number[] = []
	let insideGlossary = false
	let insideFence = false
	let term: string | undefined

	for (const [index, line] of lines.entries()) {
		const isFence = line.trimStart().startsWith('```')

		if (isFence) {
			insideFence = !insideFence
			continue
		}

		if (insideFence) {
			continue
		}

		const heading = line.normalize('NFC')
		const isGlossaryHeading = GLOSSARY_HEADING.test(heading)
		const looksLikeGlossaryHeading = GLOSSARY_HEADING_LOOKALIKE.test(heading)

		if (looksLikeGlossaryHeading && !isGlossaryHeading) {
			misnamedHeadings.push(index + 1)
		}

		const isSectionHeading = /^##\s/.test(line)

		if (isSectionHeading) {
			insideGlossary = isGlossaryHeading
			term = undefined
			continue
		}

		if (!insideGlossary) {
			continue
		}

		const opening = TERM_OPENING.exec(line)

		if (opening) {
			term = opening[1].trim()
		}

		const avoidLine = AVOID_LINE.exec(line)

		if (avoidLine) {
			avoidLines.add(index + 1)

			const list = (avoidLine[1] ?? '').trim().replace(/\.$/, '')

			if (AVOID_LIST_MALFORMED.test(list)) {
				malformedLists.push(index + 1)
			}

			const words = list
				.split(',')
				.map((word) =>
					word.replace(/^[\s*_`]+|[\s*_`]+$/g, '').normalize('NFC'),
				)
				.filter((word) => word.length > 0 && !NOTHING.test(word))

			for (const word of words) {
				avoided.push({
					line: index + 1,
					...(term
						? {
								term,
							}
						: {}),
					word,
				})
			}

			continue
		}

		const looksLikeAvoidLine = AVOID_LINE_MISSPELLED.test(line)

		if (looksLikeAvoidLine) {
			misspelled.push(index + 1)
		}
	}

	return {
		avoided,
		avoidLines,
		malformedLists,
		misnamedHeadings,
		misspelled,
	}
}

/**
 * The prose of a page, as the gate reads it: code blocks, inline code, MDX
 * comments, `import`/`export` lines and link targets blanked — technical names
 * live in code and are not product words (DOC-1) — and the given lines blanked
 * too. Every line keeps its number.
 */
export function proseOf(
	source: string,
	blankLines = new Set<number>(),
): string {
	const blanked = source
		.replaceAll('\r\n', '\n')
		.replace(/^[ \t]*```[\s\S]*?^[ \t]*```/gm, blankKeepingLines)
		.replace(/\{\/\*[\s\S]*?\*\/\}/g, blankKeepingLines)
		.replace(/`[^`\n]*`/g, blankKeepingLines)
		.replace(/\]\([^)\n]*\)/g, (link) => `]${blankKeepingLines(link.slice(1))}`)
		.replace(/^(?:import|export)\s.*$/gm, blankKeepingLines)

	return blanked
		.split('\n')
		.map((line, index) => (blankLines.has(index + 1) ? '' : line))
		.join('\n')
		.normalize('NFC')
}

function escapeForPattern(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * One avoided word as a pattern: whole word — no letter, digit or underscore
 * on either side — case-insensitive, accents as written, any run of spaces
 * between the words of a phrase.
 */
export function avoidedWordPattern(word: string): RegExp {
	const phrase = word.split(/\s+/).map(escapeForPattern).join('\\s+')

	return new RegExp(`(?<![\\p{L}\\p{N}_])${phrase}(?![\\p{L}\\p{N}_])`, 'giu')
}

/**
 * `DOC-13` — a word the glossary avoids appears nowhere in the docs.
 *
 * Skipped when the project has no docs, or when its glossary avoids no word:
 * a glossary with nothing under `Evitar:` has nothing to watch, and calling
 * that a pass would claim a check that never ran. A slip of format that would
 * switch the watch off without a word is a finding instead: a heading that
 * looks like the glossary's and is not exactly `## Glossário`, a line that
 * looks like `Evitar:` and is not, and an `Evitar:` list joined by anything
 * but commas.
 */
export const docsGlossary: Check = {
	id: 'docs-glossary',
	rules: [
		'DOC-13',
	],
	async run(context: CheckContext) {
		const pages = docsPages(context)
		const glossaryFile = glossaryPage(context)
		const hasGlossaryPage = pages.includes(glossaryFile)

		if (!hasGlossaryPage) {
			return conclude('docs-glossary', [], 0, `glossary at ${glossaryFile}`)
		}

		const glossary = readGlossary(await context.read(glossaryFile))
		const violations: Violation[] = [
			...glossary.misnamedHeadings.map((line) => ({
				file: glossaryFile,
				line,
				message:
					'reads like the glossary heading and is not `## Glossário` — the gate reads only that heading, so the words under this one are watched by nobody',
				rule: 'DOC-13',
			})),
			...glossary.misspelled.map((line) => ({
				file: glossaryFile,
				line,
				message:
					'reads like an `Evitar:` line and is not one — the gate reads only a line that starts with `Evitar:`, so the words on this one are watched by nobody',
				rule: 'DOC-13',
			})),
			...glossary.malformedLists.map((line) => ({
				file: glossaryFile,
				line,
				message:
					'lists its words with something other than commas (`;`, ` ou `, ` e `, a sentence after a period) — the gate splits on commas, so it watches a phrase nobody writes; one word or phrase per comma, nothing after the list',
				rule: 'DOC-13',
			})),
		]
		const nothingToWatch =
			glossary.avoided.length === 0 && violations.length === 0

		if (nothingToWatch) {
			return conclude(
				'docs-glossary',
				[],
				0,
				'word under `Evitar:` in the glossary',
			)
		}

		for (const page of pages) {
			const isGlossaryPage = page === glossaryFile
			const prose = proseOf(
				await context.read(page),
				isGlossaryPage ? glossary.avoidLines : new Set(),
			)

			for (const avoided of glossary.avoided) {
				const instead = avoided.term
					? ` — the glossary says "${avoided.term}"`
					: ''

				for (const match of prose.matchAll(avoidedWordPattern(avoided.word))) {
					violations.push({
						file: page,
						line: lineOf(prose, match.index),
						message: `"${match[0].replace(/\s+/g, ' ')}" is under \`Evitar:\` (${glossaryFile}:${avoided.line})${instead}; one thing, one name`,
						rule: 'DOC-13',
					})
				}
			}
		}

		return conclude(
			'docs-glossary',
			violations,
			pages.length,
			'docs page(s)',
			` against ${glossary.avoided.length} avoided word(s)`,
		)
	},
}
