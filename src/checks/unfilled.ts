import type { Check, CheckContext, Violation } from '@/types.js'

import { blueprintOf, isDocsPage } from '@/checks/project-root.js'

/**
 * `DLV-1` — a page of the project's docs that still carries its
 * marker is a decision nobody made. (`DOC-8`, the docs' own law, is
 * `gate:docs-unfilled`'s.)
 *
 * This is the check that turns "the spec is silent" from something discovered
 * mid-implementation into a gate result. It reports every unfilled section it
 * finds; whether a given one blocks *this* task is the harness's judgment, so
 * the state is `warn` rather than `fail` when the task did not touch it.
 */

/**
 * The unfilled marker, in either of its two spellings.
 *
 * `<!-- turystack:unfilled -->` in the law skills, which are plain markdown.
 * `{/* turystack:unfilled *\/}` in the docs, whose pages are MDX — where an
 * HTML comment does not parse at all and breaks the site build. Both mean the
 * same thing, so every reader accepts both.
 */
export const UNFILLED_MARKER =
	/<!--\s*turystack:unfilled\s*-->|\{\/\*\s*turystack:unfilled\s*\*\/\}/

/** The HTML spelling alone — the one a docs page cannot carry. */
const HTML_MARKER = /<!--\s*turystack:unfilled\s*-->/

/** Where the first unfilled marker starts, or -1. */
export function unfilledAt(source: string): number {
	return UNFILLED_MARKER.exec(source)?.index ?? -1
}

/** Whether a source still carries an unfilled marker. */
export function isUnfilled(source: string): boolean {
	return unfilledAt(source) !== -1
}
const FENCE = /```[\s\S]*?```/g
const UNDER_HARNESS = /^\.(?:claude|codex)\/skills\//

/**
 * A skill explains its own marker inside a fenced block, so the fences are
 * blanked before searching — otherwise the documentation of the mechanism
 * reads as a use of it. Blanking rather than deleting keeps line numbers true.
 */
export function stripFences(source: string): string {
	return source.replace(FENCE, (block) =>
		'\n'.repeat(block.split('\n').length - 1),
	)
}

export const unfilled: Check = {
	id: 'context-resolved',
	rules: [
		'DLV-1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const pages = context.files
			.filter((file) => isDocsPage(context, file))
			.sort()

		if (pages.length === 0) {
			// A repository with no `.claude/skills/` at all is a library, a
			// config package or a tool: there is no input to resolve, and
			// failing for one answers a question nobody asked. A harness
			// project with no docs has no inputs at all.
			const harnessProject = context.files.some((file) =>
				UNDER_HARNESS.test(file),
			)

			return harnessProject
				? {
						id: unfilled.id,
						state: 'fail',
						summary: `no ${blueprintOf(context).content} — what the product does is not written anywhere, so no task has an input to resolve`,
						violations: [],
					}
				: {
						id: unfilled.id,
						state: 'skipped',
						summary:
							'not a harness project — no .claude/ to resolve inputs from',
						violations: [],
					}
		}

		let unfilledPages = 0

		for (const file of pages) {
			const source = stripFences(await context.read(file))
			const html = HTML_MARKER.exec(source)

			// The docs is an MDX site, and MDX does not parse an HTML comment:
			// that spelling of the marker breaks the build of every page, not
			// just this one. It is the MDX comment there, always.
			if (html) {
				violations.push({
					file,
					line: source.slice(0, html.index).split('\n').length,
					message:
						'the unfilled marker is spelled as an HTML comment — MDX rejects `<!-- -->` and the site does not build; write `{/* turystack:unfilled */}`',
					rule: 'DLV-1',
				})
			}

			const index = unfilledAt(source)

			if (index === -1) {
				continue
			}

			unfilledPages += 1
			violations.push({
				file,
				line: source.slice(0, index).split('\n').length,
				message:
					'this docs page has an unfilled section — a task that depends on it stops and asks, it does not guess',
				rule: 'DLV-1',
			})
		}

		return {
			id: unfilled.id,
			state: violations.length > 0 ? 'warn' : 'pass',
			summary:
				violations.length > 0
					? `${unfilledPages} of ${pages.length} docs page(s) still unfilled`
					: `${pages.length} docs page(s), all filled`,
			violations,
		}
	},
}
