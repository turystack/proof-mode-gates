/** The text of the panel: how wide it reads, how it is cut, painted and folded. */

export type Paint = (text: string, code: number) => string

export const plain: Paint = (text) => text
export const coloured: Paint = (text, code) => `\u001B[${code}m${text}\u001B[0m`

export const BOLD = 1
export const DIM = 2
export const GREEN = 32

const PAINTED = /\p{Cc}\[\d+m/gu
const SEGMENTER = new Intl.Segmenter()
const MARKS_ONLY = /^[\p{M}\p{Cf}]+$/u
const EMOJI = /\p{Emoji_Presentation}|\uFE0F/u
const PICTOGRAPH = /\p{Extended_Pictographic}/u
const WIDE_SCRIPT =
	/^[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}]/u

function graphemes(text: string): string[] {
	return [
		...SEGMENTER.segment(text),
	].map(({ segment }) => segment)
}

function graphemeWidth(grapheme: string): number {
	if (MARKS_ONLY.test(grapheme)) {
		return 0
	}

	const pictograph =
		PICTOGRAPH.test(grapheme) && (grapheme.codePointAt(0) ?? 0) > 0xffff

	return pictograph || EMOJI.test(grapheme) || WIDE_SCRIPT.test(grapheme)
		? 2
		: 1
}

/** The columns a text takes in a terminal: an emoji is two, a colour is none. */
export function visibleWidth(text: string): number {
	return graphemes(text.replaceAll(PAINTED, '')).reduce(
		(width, grapheme) => width + graphemeWidth(grapheme),
		0,
	)
}

export function padVisible(text: string, width: number): string {
	return text + ' '.repeat(Math.max(0, width - visibleWidth(text)))
}

/** The widest of the texts, in columns. */
export function widest(texts: string[]): number {
	return Math.max(0, ...texts.map(visibleWidth))
}

/** One line: a file's text may hold a control character, and one moves the cursor. */
export function oneLine(text: string): string {
	return text.replaceAll(/[\p{Cc}\s]+/gu, ' ').trim()
}

/** Cuts a text to a width, between whole characters. */
export function shorten(text: string, width: number): string {
	if (visibleWidth(text) <= width) {
		return text
	}

	let short = ''
	let used = 0

	for (const grapheme of graphemes(text)) {
		used += graphemeWidth(grapheme)

		if (used > width - 1) {
			break
		}

		short += grapheme
	}

	return `${short.trimEnd()}…`
}

/** As wide as a line of a delivery gets, so a chat or a narrow window keeps it whole. */
export const LINE_WIDTH = 100

/** Cuts a text to what its line still has, and keeps what comes after it whole. */
export function fitted(text: string, tail: string, width: number): string {
	const kept = shorten(text, Math.max(1, width - visibleWidth(tail)))

	return shorten(`${kept}${tail}`, width)
}

/** `██████░░░░`: something done shows, and only everything done is full. */
export function progressBar(
	done: number,
	total: number,
	width: number,
	paint: Paint,
): string {
	const share = total > 0 ? Math.ceil((done * width) / total) : 0
	const filled = done < total ? Math.min(share, width - 1) : share
	const full = '█'.repeat(filled)
	const empty = '░'.repeat(width - filled)

	return `${full && paint(full, GREEN)}${empty && paint(empty, DIM)}`
}

const RULE_WIDTH = 67

/** `━━━ 🏗  acme ━━━━━`, as wide as the terminal lets it be. */
export function ruledTitle(
	title: string,
	columns: number | undefined,
	paint: Paint,
): string {
	const width = Math.min(RULE_WIDTH, columns ?? RULE_WIDTH)
	const rest = Math.max(3, width - visibleWidth(title) - 5)

	return `${paint('━━━', DIM)} ${paint(title, BOLD)} ${paint('━'.repeat(rest), DIM)}`
}

/** Where a folded line goes on: under the text, clear of the marks. */
const FOLD = ' '.repeat(6)
const NARROWEST = 40

const COLOURED = /^\p{Cc}\[\d+m$/u
const PIECES = /(\p{Cc}\[\d+m|\s+)/u

/** Breaks a line at a word, so a narrow terminal does not cut one in half. */
function fold(line: string, columns: number): string {
	let width = 0
	let folded = ''

	for (const piece of line.split(PIECES)) {
		const colour = COLOURED.test(piece)
		const space = piece.trim() === ''
		const pieceWidth = visibleWidth(piece)

		if (!colour && !space && width + pieceWidth > columns && width > 0) {
			folded = `${folded.trimEnd()}\n${FOLD}`
			width = FOLD.length
		}

		folded += piece
		width += pieceWidth
	}

	return folded
}

/** The panel's text, folded when the terminal says how wide it is. */
export function printed(lines: string[], columns: number | undefined): string {
	const text = `${lines.join('\n')}\n`

	return columns
		? text
				.split('\n')
				.map((line) => fold(line, Math.max(NARROWEST, columns)))
				.join('\n')
		: text
}

/** `42m`, `1h12m`, `<1m` — a span a person reads at a glance. */
export function formatDuration(milliseconds: number): string {
	const finite = Number.isFinite(milliseconds)

	if (!finite || milliseconds < 60_000) {
		return '<1m'
	}

	const minutes = Math.floor(milliseconds / 60_000)
	const hours = Math.floor(minutes / 60)

	return hours > 0
		? `${hours}h${String(minutes % 60).padStart(2, '0')}m`
		: `${minutes}m`
}

export function span(
	from: string | undefined,
	to: string | undefined,
	now: Date,
): string {
	if (!from) {
		return ''
	}

	return formatDuration(
		(to ? Date.parse(to) : now.getTime()) - Date.parse(from),
	)
}

/** `2026-10-30 14:02` — UTC, so the same run reads the same on every machine. */
export function clock(at: string | undefined): string {
	return at ? at.slice(0, 16).replace('T', ' ') : ''
}
