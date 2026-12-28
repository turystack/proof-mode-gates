import { parseId } from '@/docs-ids.js'
import type { CheckContext } from '@/types.js'

import { blueprintOf } from '@/checks/project-root.js'

/**
 * Where a project records the ids it retired: `<blueprint>/ids-retired.json`,
 * beside `content/` and outside it, so it never becomes a page (DOC-6).
 *
 * The docs show only the decisions that hold today. A rule or criterion that
 * stops holding leaves its page; its number goes here, so the gate can keep it
 * out of circulation — never declared again, never cited — and a delivered
 * task that proved it can still name it.
 *
 * ```json
 * {
 *   "ids": [
 *     { "id": "SALES-2", "replacedBy": ["SALES-7"], "reason": "O cancelamento passou a valer por item." }
 *   ]
 * }
 * ```
 */
export function retiredIdsFile(context: CheckContext): string {
	return blueprintOf(context).retired
}

/** One retired id: the number, what took its place (if anything) and why. */
export type RetiredEntry = {
	id: string
	reason: string
	replacedBy: string[]
}

export type RetiredRegistry = {
	/** The file, when the project has one. */
	file?: string
	entries: RetiredEntry[]
	/**
	 * Ids of entries that are not otherwise valid (no reason, a malformed
	 * `replacedBy`): still retired, so a broken entry never frees its number.
	 */
	invalidIds: string[]
	/** What makes an entry, or the file, unreadable as a registry. */
	problems: string[]
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** One entry as written, or the reason it is not one. */
function entryOf(raw: unknown, index: number): RetiredEntry | string {
	const where = `entry ${index + 1}`

	if (!isObject(raw)) {
		return `${where} is not an object — each retired id is { id, replacedBy?, reason }`
	}

	const { id, reason, replacedBy } = raw

	if (typeof id !== 'string' || parseId(id) === undefined) {
		return `${where} has id ${JSON.stringify(id ?? null)} — a retired id is \`<P>-n\` or \`<P>-AC-n\``
	}

	if (typeof reason !== 'string' || reason.trim() === '') {
		return `${id} has no reason — the registry says, in one sentence, why the decision stopped holding`
	}

	const replacements = replacedBy ?? []
	const replacementsAreIds =
		Array.isArray(replacements) &&
		replacements.every(
			(candidate) =>
				typeof candidate === 'string' && parseId(candidate) !== undefined,
		)

	if (!replacementsAreIds) {
		return `${id} has replacedBy ${JSON.stringify(replacedBy)} — a list of the ids that took its place, or nothing`
	}

	return {
		id,
		reason,
		replacedBy: replacements as string[],
	}
}

/**
 * The project's retired ids, read from `ids-retired.json`.
 *
 * No file is no retired id — a project that never retired anything has
 * nothing to record. A file that is not JSON, or not `{ "ids": [...] }`, is a
 * problem `docs-ids` reports, and reads as no entry: a registry the gate
 * cannot read keeps nothing out of circulation, so it must not pass quietly.
 */
export async function readRetiredRegistry(
	context: CheckContext,
): Promise<RetiredRegistry> {
	const retiredFile = retiredIdsFile(context)
	const hasRegistry = context.files.includes(retiredFile)

	if (!hasRegistry) {
		return {
			entries: [],
			invalidIds: [],
			problems: [],
		}
	}

	let parsed: unknown

	try {
		parsed = JSON.parse(await context.read(retiredFile))
	} catch (error) {
		return {
			entries: [],
			file: retiredFile,
			invalidIds: [],
			problems: [
				`is not JSON (${(error as Error).message}) — no retired id can be read from it`,
			],
		}
	}

	const ids = isObject(parsed) ? parsed.ids : undefined

	if (!Array.isArray(ids)) {
		return {
			entries: [],
			file: retiredFile,
			invalidIds: [],
			problems: [
				'has no `ids` list — the registry is { "ids": [{ id, replacedBy?, reason }] }',
			],
		}
	}

	const entries: RetiredEntry[] = []
	const invalidIds: string[] = []
	const problems: string[] = []

	for (const [index, raw] of ids.entries()) {
		const entry = entryOf(raw, index)

		if (typeof entry !== 'string') {
			entries.push(entry)
			continue
		}

		problems.push(entry)

		const id = isObject(raw) ? raw.id : undefined
		const idIsReadable = typeof id === 'string' && parseId(id) !== undefined

		if (idIsReadable) {
			invalidIds.push(id)
		}
	}

	return {
		entries,
		file: retiredFile,
		invalidIds,
		problems,
	}
}
