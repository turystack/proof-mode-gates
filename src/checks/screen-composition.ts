import type { Check, CheckContext, Violation } from '@/types.js'

import { lineOf } from '@/checks/conclude.js'
import {
	catalogueSources,
	concludeInterface,
	interfaceDecisions,
	interfaceSources,
} from '@/checks/interface-decisions.js'
import {
	componentFile,
	expressionEnd,
	hasAttribute,
	type OpeningTag,
	openingTags,
	textAttribute,
} from '@/checks/jsx-tags.js'
import { isReactUiProject } from '@/checks/project-root.js'
import { closeOf, importsOf, scan } from '@/checks/source.js'

const REACT_UI = '@turystack/react-ui'

const ACTING = new Set([
	'Button',
	'Switch',
	'Toggle',
])

const SURFACE = /<(?:Modal|Popover|Sheet)\b/

/** The first control of `[from, to)` that acts: a button that only navigates is not one. */
function actingControl(
	source: string,
	code: string,
	from = 0,
	to = code.length,
): OpeningTag | undefined {
	return openingTags(code, ACTING, from, to).find((tag) => {
		const navigates =
			hasAttribute(tag, 'href') ||
			textAttribute(source, tag, 'variant') === 'link'

		return !navigates
	})
}

/**
 * `TBL-5` — a row acts through its one menu.
 *
 * A button, a switch or a toggle in a column of data is a second place to act
 * on the row: each list grows its own, the column eats the width of a datum
 * and the menu stops being where the person looks. Read in every column
 * `selector` of a file with a `Table` or a `TableColumns`: the control written
 * there, or in the component rendered there (one level, by name). Not read: a
 * control that only navigates (`href`, `variant="link"`), a component that
 * holds a surface of its own (`Modal`, `Sheet`, `Popover`), whose buttons are
 * the surface's, and the menu column (`useRowActionsColumn`).
 */
export const rowActionInMenu: Check = {
	id: 'row-action-in-menu',
	rules: [
		'TBL-5',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let inspected = 0

		for (const file of interfaceSources(context)) {
			const source = await context.read(file)
			const { code } = scan(source)
			const lists = /<Table\b|\bTableColumns\b/.test(code)

			if (!lists) {
				continue
			}

			for (const match of code.matchAll(/\bselector\s*:/g)) {
				const start = (match.index ?? 0) + match[0].length
				const end = expressionEnd(code, start)
				const own = actingControl(source, code, start, end)

				inspected += 1

				if (own) {
					violations.push({
						file,
						line: lineOf(source, own.open),
						message: `<${own.name}> in a data column — the row acts through its "…" menu (useRowActionsColumn), the one place every list has`,
						rule: 'TBL-5',
					})
					continue
				}

				for (const tag of openingTags(code, undefined, start, end)) {
					const target = componentFile(context, file, tag.name)

					if (target === undefined) {
						continue
					}

					const written = await context.read(target)
					const inner = scan(written).code
					const control = SURFACE.test(inner)
						? undefined
						: actingControl(written, inner)

					if (control) {
						violations.push({
							file,
							line: lineOf(source, tag.open),
							message: `<${tag.name}> draws a <${control.name}> in a data column (${target}:${lineOf(written, control.open)}) — the row acts through its "…" menu (useRowActionsColumn)`,
							rule: 'TBL-5',
						})
					}
				}
			}
		}

		return concludeInterface(
			context,
			{
				id: 'row-action-in-menu',
				rule: 'TBL-5',
			},
			violations,
			inspected,
			'table column(s)',
		)
	},
}

/**
 * `TXT-9` — a kind of record is said in words, never by its key.
 *
 * `ActionImpact` counts what an action reaches by `kind`, and with no words
 * for a kind it writes the kind itself: `3 team_membership` in front of the
 * person deciding. So `kindLabel` is always handed, and — when it is a
 * function of the same file — its last answer is a general word, never
 * `undefined` nor the kind.
 */
export const impactKindNamed: Check = {
	id: 'impact-kind-named',
	rules: [
		'TXT-9',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const library = await isReactUiProject(context)
		let inspected = 0

		for (const file of library ? [] : interfaceSources(context)) {
			const source = await context.read(file)
			const { code } = scan(source)

			for (const tag of openingTags(
				code,
				new Set([
					'ActionImpact',
				]),
			)) {
				inspected += 1

				if (tag.spread) {
					continue
				}

				if (!hasAttribute(tag, 'kindLabel')) {
					violations.push({
						file,
						line: lineOf(source, tag.open),
						message:
							'<ActionImpact> with no kindLabel writes the API’s key (`team_membership`) on screen — hand it the words of each kind and a general one for the rest',
						rule: 'TXT-9',
					})
					continue
				}

				const name = /\bkindLabel\s*=\s*\{\s*([\w$]+)\s*\}/.exec(
					tag.attributes,
				)?.[1]
				const declared =
					name === undefined
						? undefined
						: new RegExp(`\\bfunction\\s+${name}\\s*\\(\\s*([\\w$]+)`).exec(
								code,
							)

				if (!declared) {
					continue
				}

				const parameters = closeOf(code, code.indexOf('(', declared.index))
				const open = code.indexOf('{', parameters)
				const body = code.slice(open, closeOf(code, open))
				const raw = new RegExp(
					`\\breturn\\s+(?:undefined|${declared[1]})\\s*(?:[;}\\n]|$)`,
				).exec(body)

				if (raw) {
					violations.push({
						file,
						line: lineOf(source, open + raw.index),
						message: `${name} answers no words for a kind it does not know, and the key reaches the screen — answer a general word (“records”)`,
						rule: 'TXT-9',
					})
				}
			}
		}

		return concludeInterface(
			context,
			{
				id: 'impact-kind-named',
				rule: 'TXT-9',
			},
			violations,
			inspected,
			'impact confirmation(s)',
		)
	},
}

/** The texts of a catalogue: its string values, never a quoted key nor an import. */
function textsOf(source: string): {
	at: number
	text: string
}[] {
	const { code, literals } = scan(source)

	return literals
		.filter(({ start, text }) => {
			const after = code.slice(start + text.length)
			const before = code.slice(0, start)
			const isKey = /^\s*:/.test(after)
			const isModule = /\b(?:from|import)\s*\(?\s*$/.test(before)

			return !isKey && !isModule
		})
		.map(({ start, text }) => ({
			at: start,
			text,
		}))
}

/**
 * "Leave it empty for none", in the languages a catalogue is written in. A
 * sentence that forbids the blank ("não deixe o nome em branco"), or offers it as
 * the other way to answer a refusal ("preencha os dois, ou deixe os dois
 * vazios"), is an error's and is not one.
 */
const EMPTY_MEANS_NONE = [
	/(?<!\b(?:n[ãa]o|ou) )\bdeix(?:e|ar|ando)\b[^.;]{0,30}\b(?:vazi[oa]s?|em branco)(?![\p{L}])/iu,
	/(?<!\b(?:not|don.t|never|or) )\bleav(?:e|ing)\b[^.;]{0,30}\b(?:blank|empty)\b/iu,
	/(?<!\b(?:no|o) )\bd[eé]j(?:a|e|ar|es|elo|ela|alo|ala)\b[^.;]{0,30}(?<![\p{L}])(?:vac[ií][oa]s?|en blanco)(?![\p{L}])/iu,
	/(?<!\b(?:ne|ou) )\blaiss(?:e|er|ez)\b[^.;]{0,30}\bvides?\b/iu,
	/(?<!\bnicht )\b(?:leer|frei) ?(?:zu)?lassen\b|(?<!\boder )\blassen sie\b(?![^.;]{0,30}\bnicht\b)[^.;]{0,30}\b(?:leer|frei)\b/iu,
]

/**
 * `FRM-15` — "none" is a choice the person sees, not an empty field.
 *
 * Read in the catalogues: a text that explains what the blank means ("deixe
 * em branco para não ter limite") is the instruction a switch replaces.
 */
export const noneIsASwitch: Check = {
	id: 'none-is-a-switch',
	rules: [
		'FRM-15',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = catalogueSources(context)

		for (const file of files) {
			const source = await context.read(file)

			for (const { at, text } of textsOf(source)) {
				if (EMPTY_MEANS_NONE.some((pattern) => pattern.test(text))) {
					violations.push({
						file,
						line: lineOf(source, at),
						message: `${text.length > 80 ? `${text.slice(0, 77)}…` : text} — a field that may hold nothing is a switch with a name (“No limit”), and on it the field leaves the screen`,
						rule: 'FRM-15',
					})
				}
			}
		}

		return concludeInterface(
			context,
			{
				id: 'none-is-a-switch',
				rule: 'FRM-15',
			},
			violations,
			files.length,
			'catalogue file(s)',
		)
	},
}

/**
 * `COM-13` — a word the product decided never to show
 * (`turystack.interface.forbiddenCopy`): whole and in any case, in the
 * catalogues' texts. A key of the catalogue and an id are code, not text.
 */
export const forbiddenCopy: Check = {
	id: 'forbidden-copy',
	rules: [
		'COM-13',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const { forbiddenCopy: words } = await interfaceDecisions(context)
		const files = words.length === 0 ? [] : catalogueSources(context)

		for (const file of files) {
			const source = await context.read(file)

			for (const { at, text } of textsOf(source)) {
				const found = words.find((word) =>
					new RegExp(
						`(?<![\\p{L}\\p{N}_])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`,
						'iu',
					).test(text),
				)

				if (found !== undefined) {
					violations.push({
						file,
						line: lineOf(source, at),
						message: `the text says "${found}", which this product decided never to show (turystack.interface.forbiddenCopy)`,
						rule: 'COM-13',
					})
				}
			}
		}

		return concludeInterface(
			context,
			{
				id: 'forbidden-copy',
				rule: 'COM-13',
			},
			violations,
			files.length,
			'catalogue file(s) under a declared list',
		)
	},
}

/**
 * `COM-13` — a react-ui component the product only reaches through its own
 * piece (`turystack.interface.wrappedPrimitives`): imported anywhere outside
 * that piece's folder, the screen gets the version without what the product
 * decided. A type import is not a use.
 */
export const wrappedPrimitive: Check = {
	id: 'wrapped-primitive',
	rules: [
		'COM-13',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const { wrappedPrimitives } = await interfaceDecisions(context)
		const files =
			wrappedPrimitives.length === 0 ? [] : interfaceSources(context)

		for (const file of files) {
			const source = await context.read(file)

			for (const imported of importsOf(source)) {
				const named = wrappedPrimitives.filter(
					({ name }) => imported.imported === name,
				)
				const [wrapped] = named
				// Two apps may each own their piece: one entry per app, one name.
				const owned = named.some(({ owner }) => file.startsWith(`${owner}/`))

				if (
					!wrapped ||
					owned ||
					imported.typeOnly ||
					imported.module !== REACT_UI
				) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, imported.offset),
					message: `takes ${wrapped.name} from react-ui — this product renders ${wrapped.use} (${wrapped.owner})`,
					rule: 'COM-13',
				})
			}
		}

		return concludeInterface(
			context,
			{
				id: 'wrapped-primitive',
				rule: 'COM-13',
			},
			violations,
			files.length,
			'frontend file(s) under a declared list',
		)
	},
}

/**
 * `COM-13` — every button carries an icon before its text, in a product that
 * decided so (`turystack.interface.buttonIcon`). Read on react-ui's `Button`:
 * an icon-only size is the icon itself, and a button whose props come through
 * a spread is not judged.
 */
export const buttonIcon: Check = {
	id: 'button-icon',
	rules: [
		'COM-13',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const { buttonIcon: declared } = await interfaceDecisions(context)
		let inspected = 0

		for (const file of declared ? interfaceSources(context) : []) {
			const source = await context.read(file)
			const scanned = scan(source)
			const button = importsOf(source, scanned).find(
				({ imported, module }) => imported === 'Button' && module === REACT_UI,
			)

			if (!button) {
				continue
			}

			for (const tag of openingTags(
				scanned.code,
				new Set([
					button.local,
				]),
			)) {
				inspected += 1

				const iconOnly = /\bsize\s*=\s*\{?\s*["']icon/.test(
					source.slice(tag.open, tag.end),
				)

				if (tag.spread || iconOnly || hasAttribute(tag, 'leftSection')) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, tag.open),
					message:
						'<Button> with no leftSection — in this product every button opens with its icon (turystack.interface.buttonIcon)',
					rule: 'COM-13',
				})
			}
		}

		return concludeInterface(
			context,
			{
				id: 'button-icon',
				rule: 'COM-13',
			},
			violations,
			inspected,
			'button(s) under a declared decision',
		)
	},
}

export const SCREEN_COMPOSITION_CHECKS: Check[] = [
	buttonIcon,
	forbiddenCopy,
	impactKindNamed,
	noneIsASwitch,
	rowActionInMenu,
	wrappedPrimitive,
]
