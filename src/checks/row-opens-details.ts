import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	hasAttribute,
	type OpeningTag,
	openingTags,
	textAttribute,
} from '@/checks/jsx-tags.js'
import { closeOf, scan } from '@/checks/source.js'

/**
 * `TBL-11` — every list opens a record's details, and only its details, from
 * the row: the row menu starts with **View details** and the row click is
 * that same action, never the edit (owner, roadmap 33 item 41).
 *
 * Read in the frontend's features, where a list lives:
 * - a component that renders react-ui's `<Table` declares `onRowClick`, and
 *   the row menu's View details is that same action. Three writings prove it:
 *   the handler handed to the menu component (`onView={handleView}`), the menu
 *   written in the table itself, whose first action is `id: 'view'` and calls
 *   the handler, and a menu component handed the very callback the handler
 *   calls (`onOpen={onOpen}` beside `handleRowClick` → `onOpen(row.id)`);
 * - it renders the row menu column (`useRowActionsColumn`), so View details
 *   (and Edit, where the record is editable) is always offered;
 * - a row menu — a `*-actions.tsx` that renders `<ActionMenu` — opens with
 *   `id: 'view'`, normal actions before the destructive ones (`TBL-5`). The
 *   list of actions may go through a function that filters it
 *   (`actions={offered([…])}`).
 *
 * Whether a record is editable is the contract's to say, so the presence of
 * **Edit** stays a review item; the gate holds the part a reader can miss.
 *
 * `TBL-13` — the details act in one place, the panel's footer, with the main
 * actions only, two at most. In a `*-details.tsx` or `*-sheet.tsx` under a
 * feature, a `<Button` or an `<ActionMenu` outside the footer
 * (`<Sheet.Footer>…</Sheet.Footer>` or a `footer={…}` prop) is a finding, and
 * so are an `<ActionMenu` in it and a third button. Not actions: a button that
 * navigates (`href`, `variant="link"`) and the way out of an outcome
 * (`notFoundAction`, `errorSection`…). A footer that chooses between buttons
 * with a ternary is not counted: how many show at once is not in the text.
 */

const FEATURE_SOURCE = /(?:^|\/)src\/features\/.+\.tsx$/
const ROW_MENU = /(?:^|\/)src\/features\/.+-actions\.tsx$/
const TABLE = /<Table\b/
const ROW_CLICK = /\bonRowClick=\{\s*([\w.]+)\s*\}/
const ROW_ACTIONS_COLUMN = /\buseRowActionsColumn\b/
const ACTION_MENU = /<ActionMenu\b/
// The first one may be conditional: `...(onOpen ? [{ id: 'view' … }] : [])`.
const FIRST_ACTION =
	/\bactions=\{\s*(?:[\w$.]+\(\s*)?\[\s*(?:\.\.\.\([^[\]{}]*\?\s*\[\s*)?(?=\{)/g
const ACTION_ID = /^\{[^{}]*?\bid:\s*'([^']+)'/
const DETAILS = /(?:^|\/)src\/features\/.+-(?:details|sheet)\.tsx$/
const FOOTER = /<Sheet\.Footer\b/g
const FOOTER_END = '</Sheet.Footer>'
const FOOTER_PROP = /\bfooter=(?=\{)/g
const OUTCOME_PROP =
	/\b(?:notFoundAction|\w*(?:error|denied|empty|notFound)Section)=(?=\{)/gi
const ACTING = new Set([
	'ActionMenu',
	'Button',
])
const MOST_ACTIONS = 2

type Range = readonly [
	number,
	number,
]

/** Comments carry words, not code: `// <Table` is not a table. */
function code(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
		.replace(
			/(^|[^:])\/\/[^\n]*/g,
			(match, lead: string) => lead + ' '.repeat(match.length - lead.length),
		)
}

function escaped(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * The source with its strings blanked, offsets kept. The slash of a closing
 * tag goes first: on one line, `</Button><Button …></` reads as a regex.
 */
function structureOf(source: string): string {
	return scan(source.replaceAll('</', '< ').replaceAll('/>', ' >')).code
}

/** The first action of each menu written with its list in place, as text. */
function firstActions(source: string): string[] {
	const structure = structureOf(source)

	return [
		...source.matchAll(FIRST_ACTION),
	].flatMap((match) => {
		const open = match.index + match[0].length
		const close = closeOf(structure, open)

		return close === -1 ? [] : source.slice(open, close + 1)
	})
}

/** What a handler of this file calls: `handleRowClick` → `onOpen`. */
function calledBy(source: string, handler: string): Set<string> {
	const structure = structureOf(source)
	const declared = new RegExp(
		`\\bfunction\\s+${escaped(handler)}\\s*(?=\\()`,
	).exec(structure)

	if (!declared) {
		return new Set()
	}

	const parameters = closeOf(structure, declared.index + declared[0].length)
	const open = parameters === -1 ? -1 : structure.indexOf('{', parameters)
	const close = open === -1 ? -1 : closeOf(structure, open)

	return new Set(
		close === -1
			? []
			: [
					...structure
						.slice(open, close)
						.matchAll(/\b(on[A-Z]\w*)\s*\??\.?\(/g),
				].map((match) => match[1]),
	)
}

/** Whether the row click and the menu's View details are one action. */
function opensTheSame(source: string, handler: string): boolean {
	const called = calledBy(source, handler)
	const handed = [
		...source.matchAll(/\bon(?:View|Open)=\{\s*([\w.]+)\s*\}/g),
	].some(([, name = '']) => name === handler || called.has(name))
	const select = new RegExp(
		`\\bonSelect:\\s*(?:\\([^()]*\\)\\s*=>\\s*)?${escaped(handler)}\\b`,
	)

	return (
		handed ||
		firstActions(source).some(
			(action) => ACTION_ID.exec(action)?.[1] === 'view' && select.test(action),
		)
	)
}

function propRanges(structure: string, prop: RegExp): Range[] {
	return [
		...structure.matchAll(prop),
	].flatMap((match) => {
		const open = match.index + match[0].length
		const close = closeOf(structure, open)

		return close === -1
			? []
			: [
					[
						open,
						close,
					] as const,
				]
	})
}

function footers(source: string, structure: string): Range[] {
	const written = [
		...structure.matchAll(FOOTER),
	].flatMap((match) => {
		const open = match.index
		const close = source.indexOf(FOOTER_END, open)

		return close === -1
			? []
			: [
					[
						open,
						close,
					] as const,
				]
	})

	return [
		...written,
		...propRanges(structure, FOOTER_PROP),
	]
}

function within(tag: OpeningTag, ranges: Range[]): Range | undefined {
	return ranges.find(([from, to]) => tag.open > from && tag.open < to)
}

/** What acts in the details where it may not, each with the tag that shows it. */
function misplacedActions(source: string): {
	at: number
	message: string
}[] {
	const structure = structureOf(source)
	const bars = footers(source, structure)
	const outcomes = propRanges(structure, OUTCOME_PROP)
	const acting = openingTags(structure, ACTING).filter(
		(tag) =>
			within(tag, outcomes) === undefined &&
			!hasAttribute(tag, 'href') &&
			textAttribute(source, tag, 'variant') !== 'link',
	)
	const astray = acting.find((tag) => within(tag, bars) === undefined)
	const findings = astray
		? [
				{
					at: astray.open,
					message: `the details render <${astray.name} outside the footer — a details panel acts in its footer, with the main actions; the others live in the row menu or on the record's page`,
				},
			]
		: []

	for (const bar of bars) {
		const inBar = acting.filter((tag) => within(tag, bars) === bar)
		const menu = inBar.find(({ name }) => name === 'ActionMenu')
		const extra = inBar[MOST_ACTIONS]
		const chooses = /\?(?![.?])/.test(structure.slice(bar[0], bar[1]))

		if (menu) {
			findings.push({
				at: menu.open,
				message:
					'the footer of the details renders <ActionMenu — it holds the main actions alone; the others live in the row menu or on the record’s page',
			})
		} else if (extra && !chooses) {
			findings.push({
				at: extra.open,
				message: `the footer of the details holds ${inBar.length} actions — ${MOST_ACTIONS} at most; the others live in the row menu or on the record's page`,
			})
		}
	}

	return findings
}

export const rowOpensDetails: Check = {
	id: 'row-opens-details',
	rules: [
		'TBL-11',
		'TBL-13',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const sources = context.files.filter(
			(file) => FEATURE_SOURCE.test(file) && !/\.test\.tsx$/.test(file),
		)
		let inspected = 0

		for (const file of sources) {
			const source = code(await context.read(file))
			const table = TABLE.exec(source)

			if (table) {
				inspected += 1

				const line = lineOf(source, table.index)
				const click = ROW_CLICK.exec(source)

				if (!click) {
					violations.push({
						file,
						line,
						message:
							'renders a Table whose row opens nothing — onRowClick hands the row to its View details',
						rule: 'TBL-11',
					})
				} else {
					const same = opensTheSame(source, click[1])

					if (!same) {
						violations.push({
							file,
							line: lineOf(source, click.index),
							message: `onRowClick={${click[1]}} is not what the row menu's View details does (onView={${click[1]}}, or the menu's first action, id: 'view', calling it) — the row click opens the details, never another action`,
							rule: 'TBL-11',
						})
					}
				}

				if (!ROW_ACTIONS_COLUMN.test(source)) {
					violations.push({
						file,
						line,
						message:
							'renders a Table without the row menu column (useRowActionsColumn) — every list offers View details, and Edit where the record is editable',
						rule: 'TBL-11',
					})
				}
			}

			if (DETAILS.test(file)) {
				inspected += 1

				for (const { at, message } of misplacedActions(source)) {
					violations.push({
						file,
						line: lineOf(source, at),
						message,
						rule: 'TBL-13',
					})
				}
			}

			const menu = ACTION_MENU.exec(source)

			if (menu && ROW_MENU.test(file)) {
				inspected += 1

				const first = ACTION_ID.exec(firstActions(source)[0] ?? '')

				if (first?.[1] !== 'view') {
					violations.push({
						file,
						line: lineOf(source, menu.index),
						message: `the row menu opens with ${first ? `'${first[1]}'` : 'no action'} — it starts with View details (id: 'view')`,
						rule: 'TBL-11',
					})
				}
			}
		}

		return conclude(
			'row-opens-details',
			violations,
			inspected,
			'list, row menu or details file(s)',
		)
	},
}
