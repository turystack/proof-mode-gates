/**
 * The id space of a project's docs, in one place.
 *
 * `<blueprint>/content` declares every decision a board can schedule: a rule is
 * the first cell of a table row (`| \`SALES-4\` | … |`), an acceptance
 * criterion is a bullet that opens with its id (`` - `SALES-AC-1` — … ``),
 * and both live on a domain's entity and flow pages. The prefix is declared
 * once, in `domains/<d>/index.mdx`, as `**Prefixo:** \`SALES\``.
 *
 * The gates, the selector and the digests ask questions of the same pages, so
 * the grammar lives here and nowhere else (DOC-6).
 */

/** What a domain's prefix may be: 2–12 characters, upper case, a letter first. */
export const PREFIX_SHAPE = /^[A-Z][A-Z0-9]{1,11}$/

/**
 * Where a domain declares its prefix: `**Prefixo:** \`SALES\`` in its
 * `index.mdx`. The captured value is checked against `PREFIX_SHAPE` by the
 * caller, so a malformed prefix is a finding rather than a silent miss.
 */
export const PREFIX_DECLARATION = /\*\*Prefixo:\*\*\s*`([^`\n]*)`/

/**
 * The shape of a declared id: `<P>-n` (a rule) or `<P>-AC-n` (a criterion).
 *
 * Shape alone is not enough to call something a domain id: the docs also cite
 * laws — `ARC-DAT-3`, `DOC-6` — and `DOC-6` has exactly this shape. An id is a
 * domain id only when `P` is a prefix some domain declares; the lookarounds
 * keep `DAT-3` from being read out of `ARC-DAT-3`.
 */
export const DECLARED_ID =
	/(?<![\w-])([A-Z][A-Z0-9]{1,11})-(?:(AC)-)?(\d+)(?![\w-])/g

/**
 * Everything a report may cite: what the docs declare, plus the test cases a
 * board carries (`TC-n`, which is the same shape).
 */
export const CITED_ID = /(?<![\w-])[A-Z][A-Z0-9]{1,11}-(?:AC-)?\d+(?![\w-])/g

/**
 * The grammar the docs no longer have: `<P>-R-n`, `<P>-EVN-n`, `<P>-JOB-n` and
 * the cross-domain `XD-R-n`. Events and schedules enter a task through the
 * rule or criterion that needs them; there is no id of their own.
 */
export const OLD_ID =
	/(?<![\w-])([A-Z][A-Z0-9]{1,11})-(R|EVN|JOB)-(\d+)(?![\w-])/g

export type IdKind = 'criterion' | 'rule'

export function parseId(id: string):
	| {
			kind: IdKind
			n: number
			prefix: string
	  }
	| undefined {
	const match = /^([A-Z][A-Z0-9]{1,11})-(?:(AC)-)?(\d+)$/.exec(id)

	return match
		? {
				kind: match[2] ? 'criterion' : 'rule',
				n: Number(match[3]),
				prefix: match[1],
			}
		: undefined
}

/** The cells of a markdown table row, or undefined for any other line. */
export function tableCells(line: string): string[] | undefined {
	const trimmed = line.trim()
	const isTableRow = trimmed.startsWith('|')

	if (!isTableRow) {
		return undefined
	}

	return trimmed
		.replace(/^\|/, '')
		.replace(/\|$/, '')
		.split(/(?<!\\)\|/)
		.map((cell) => cell.trim())
}

/** A `|---|:---:|` line — structure, not a row. */
export function isSeparatorRow(cells: string[]): boolean {
	return cells.every((cell) => /^:?-{1,}:?$/.test(cell))
}

/** Every token of a text with the shape of a declared id. */
function idsIn(text: string): string[] {
	return [
		...text.matchAll(DECLARED_ID),
	].map(([id]) => id)
}

/** A struck-through id with the word `retired` beside it (DOC-6). */
function isRetired(head: string, line: string): boolean {
	const isStruckThrough = head.includes('~~')

	if (!isStruckThrough) {
		return false
	}

	const saysRetired = /\bretired\b/i.test(line)

	return saysRetired
}

/**
 * A text that is one id and nothing else: in backticks or not, struck through
 * or not. What a declaring cell, or a declaring bullet's first token, holds.
 */
const ONLY_AN_ID =
	/^(?:~~)?`?(?:~~)?[A-Z][A-Z0-9]{1,11}-(?:AC-)?\d+(?:~~)?`?(?:~~)?[.:,;]?$/

export type Declared = {
	ids: string[]
	retired: boolean
}

/**
 * The ids a table row declares: those in its first cell.
 *
 * Declared means a first cell that is the id and nothing else. An id
 * mentioned anywhere else in a row — "uses SALES-4", or a Validações row
 * whose condition is "Falta um pré-requisito de `SALES-4`" — is a reference,
 * and reading it as a declaration would let a page that cites a rule pass for
 * the page that owns it. A row whose id is struck through with the word
 * `retired` beside it declares nothing — and `docs-ids` reports it: a retired
 * id leaves the page for `<blueprint>/ids-retired.json`.
 */
export function declaredInRow(line: string): Declared | undefined {
	const cells = tableCells(line)

	if (!cells || cells.length === 0) {
		return undefined
	}

	const separatorRow = isSeparatorRow(cells)

	if (separatorRow) {
		return undefined
	}

	const firstCellIsOnlyAnId = ONLY_AN_ID.test(cells[0])
	let ids: string[] = []

	if (firstCellIsOnlyAnId) {
		ids = idsIn(cells[0])
	}

	return ids.length === 0
		? undefined
		: {
				ids,
				retired: isRetired(cells[0], line),
			}
}

/** A bullet's first token. */
const BULLET_HEAD = /^\s*[-*+]\s+(\S+)/

/**
 * The id a bullet declares: the one it opens with.
 *
 * `` - `SALES-AC-1` — dado …, quando …, então … `` declares `SALES-AC-1`. A
 * bullet that mentions an id further in only cites it. A struck-through
 * bullet (`` - ~~`SALES-AC-2`~~ retired — … ``) declares nothing, and
 * `docs-ids` reports it: the retired id belongs in `ids-retired.json`.
 */
export function declaredInBullet(line: string): Declared | undefined {
	const head = BULLET_HEAD.exec(line)?.[1]

	if (!head) {
		return undefined
	}

	const headIsOnlyAnId = ONLY_AN_ID.test(head)

	if (!headIsOnlyAnId) {
		return undefined
	}

	return {
		ids: idsIn(head),
		retired: isRetired(head, line),
	}
}

/** The ids a line declares, as a table row or as a bullet. */
export function declaredIn(line: string): Declared | undefined {
	return declaredInRow(line) ?? declaredInBullet(line)
}
