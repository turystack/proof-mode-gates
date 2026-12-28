import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	closeOf,
	objectEntries,
	scan,
	skipSpace,
	splitTopLevel,
} from '@/checks/source.js'

/**
 * What a primitive owes the people who consume it.
 *
 * A primitive is used by screens its author will never see, so every law here
 * is about making the component's behaviour *legible from the outside*: the
 * props that pair, the defaults that exist, the accessible name, the motion the
 * user asked not to see.
 */

const isPrimitive = (file: string) => {
	const componentFile = /(?:^|\/)components\/[^/]+\/[^/]+\.tsx$/.test(file)

	if (!componentFile) {
		return false
	}

	const companionFile = /\.(?:test|stories|styles|context|types)\.tsx?$/.test(
		file,
	)

	return !companionFile
}

/**
 * `PROP-4` — a controlled prop comes with its change callback.
 *
 * A state prop without its handler is a component that looks controllable and
 * is read-only, and the consumer finds out by clicking it.
 *
 * `value` is deliberately absent from the list below.
 *
 * It is the most common controlled prop and also the most common *display*
 * prop: a progress bar declares `value` and nothing changes it, because nothing
 * is supposed to. Nothing in the file separates the two, so a check that
 * required a handler for every `value` would fire on every meter, gauge and
 * progress in the library — thirty-odd findings whose only lesson is that the
 * gate is wrong.
 *
 * So the check keeps what it can prove. `checked`, `open` and `selected` name
 * state a user changes; there is no read-only reading of them. `PROP-4`'s
 * `value` case stays with review, which is the honest place for a distinction a
 * machine cannot draw.
 */
export function controlledPairsMissing(source: string): string[] {
	const pairs: Array<
		[
			string,
			string[],
		]
	> = [
		[
			'checked',
			[
				'onCheckedChange',
				'onCheck',
			],
		],
		[
			'open',
			[
				'onOpenChange',
				'onToggle',
				'onClose',
				'onDismiss',
				'onOpen',
				'onCancel',
				'onStay',
			],
		],
		[
			'selected',
			[
				'onSelectedChange',
				'onSelectionChange',
				'onSelect',
				'onPick',
				'onDateChange',
			],
		],
	]

	return pairs
		.filter(([state, handlers]) => {
			// `(open: boolean) => void` names what a callback is told, not a prop.
			const declaresState = new RegExp(`(?<![(,][ \\t]*)\\b${state}\\??:`).test(
				source,
			)
			const setter = `set${state[0].toUpperCase()}${state.slice(1)}`
			let declaresHandler = handlers.some((handler) =>
				new RegExp(`\\b${handler}\\??:`).test(source),
			)

			if (!declaresHandler) {
				declaresHandler = new RegExp(`\\b${setter}\\??:`).test(source)
			}

			if (!declaresHandler) {
				declaresHandler = /\bonChange\??:/.test(source)
			}

			return declaresState && !declaresHandler
		})
		.map(([state]) => state)
}

export const controlledPair: Check = {
	id: 'controlled-pair',
	rules: [
		'PROP-6',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		// `.types.ts` only. Scanning the component file too meant reading its
		// internal context types as if they were the published contract — a
		// provider's `{ open, setOpen }` is not a prop anyone passes, and it read
		// as one.
		const files = context.files.filter((file) => /\.types\.ts$/.test(file))

		for (const file of files) {
			// A word of a comment is not a prop, and only props have a caller to tell.
			const { code } = scan(await context.read(file))
			const declaresProps = /\b[A-Z]\w*Props\b/.test(code)

			if (!declaresProps) {
				continue
			}

			for (const prop of controlledPairsMissing(code)) {
				violations.push({
					file,
					message: `\`${prop}\` is declared with no change callback — the component looks controllable and is read-only, and the consumer finds out by typing into it`,
					rule: 'PROP-6',
				})
			}
		}

		return conclude(
			'controlled-pair',
			violations,
			files.length,
			'primitive file(s)',
		)
	},
}

/**
 * `PROP-5` / `STY-4` — every variant prop has a declared default.
 *
 * Without one, the component renders differently depending on whether the
 * caller thought about it, which makes "the default look" something no one can
 * point at.
 */
export const defaultsDeclared: Check = {
	id: 'defaults-declared',
	rules: [
		'STY-4',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const styles = context.files.filter((file) => /\.styles\.ts$/.test(file))

		for (const file of styles) {
			const source = await context.read(file)

			const declaresVariants = /\bvariants\s*:/.test(source)

			if (!declaresVariants) {
				continue
			}

			const declaresDefaults = /\bdefaultVariants\s*:/.test(source)

			if (declaresDefaults) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, source.indexOf('variants')),
				message:
					'declares variants and no defaultVariants — the component then renders differently depending on whether the caller thought about it',
				rule: 'STY-4',
			})
		}

		return conclude(
			'defaults-declared',
			violations,
			styles.length,
			'style file(s)',
		)
	},
}

/**
 * `STY-1` — styles live in the primitive's own style module.
 *
 * Inline in the component, they cannot be imported by a consumer that needs to
 * compose them, and the consumer copies them instead.
 */
export const stylesExport: Check = {
	id: 'styles-export',
	rules: [
		'STY-L1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const primitives = context.files.filter(isPrimitive)

		for (const file of primitives) {
			const styles = file.replace(/\.tsx$/, '.styles.ts')
			const source = await context.read(file)

			const hasStylesFile = context.files.includes(styles)

			if (hasStylesFile) {
				continue
			}

			const composesClasses = /\b(?:cva|tv|cn)\s*\(/.test(source)

			if (!composesClasses) {
				continue
			}

			violations.push({
				file,
				message:
					'declares its variant system inline — a consumer that needs to compose the styles cannot import them, so it copies them',
				rule: 'STY-L1',
			})
		}

		return conclude(
			'styles-export',
			violations,
			primitives.length,
			'primitive(s)',
		)
	},
}

/**
 * `STY-3` — the exported union and the variant keys are the same set.
 *
 * When they drift, the type accepts a variant the styles do not implement, and
 * the component renders unstyled with nothing failing.
 *
 * The axes are read from the `variants: { … }` object of each `cva(…)` /
 * `tv(…)` call, and only its top-level keys. Reading the first `size:` in the
 * file took `defaultVariants: { size: 'md' }` for the axis whenever the
 * defaults came first, and a slot object (`{ root: '…' }`) under a key read as
 * more keys.
 */
export function variantKeys(source: string, group: string): string[] {
	const { code } = scan(source)
	const keys = new Set<string>()

	for (const call of code.matchAll(/\b(?:cva|tv)\s*\(/g)) {
		const paren = call.index + call[0].length - 1
		const close = closeOf(code, paren)
		// `cva(base, { variants })` and `tv({ variants })`: the config is
		// whichever argument is an object literal holding `variants`.
		const variants = (close === -1 ? [] : splitTopLevel(code, paren + 1, close))
			.map(([start]) => skipSpace(code, start))
			.filter((open) => code[open] === '{')
			.flatMap((open) => objectEntries(source, code, open))
			.find((entry) => entry.key === 'variants')
		const variantsOpen = variants ? skipSpace(code, variants.value[0]) : -1

		if (code[variantsOpen] !== '{') {
			continue
		}

		const axis = objectEntries(source, code, variantsOpen).find(
			(entry) => entry.key === group,
		)
		const axisOpen = axis ? skipSpace(code, axis.value[0]) : -1

		if (code[axisOpen] !== '{') {
			continue
		}

		for (const entry of objectEntries(source, code, axisOpen)) {
			if (entry.key) {
				keys.add(entry.key)
			}
		}
	}

	return [
		...keys,
	]
}

export const variantUnionParity: Check = {
	id: 'variant-union-parity',
	rules: [
		'STY-3',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const styles = context.files.filter((file) => /\.styles\.ts$/.test(file))

		for (const file of styles) {
			const source = await context.read(file)
			const types = file.replace(/\.styles\.ts$/, '.types.ts')

			const hasTypesFile = context.files.includes(types)

			if (!hasTypesFile) {
				continue
			}

			const declared = await context.read(types)

			for (const group of [
				'variant',
				'size',
				'tone',
			]) {
				const keys = variantKeys(source, group)
				const union = new RegExp(
					`type \\w*${group[0].toUpperCase()}${group.slice(1)}\\s*=([^\\n;]+)`,
					'i',
				).exec(declared)

				if (keys.length === 0 || !union) {
					continue
				}

				const members = [
					...union[1].matchAll(/'([^']+)'/g),
				].map((match) => match[1])
				const missing = keys.filter((key) => !members.includes(key))

				if (missing.length === 0) {
					continue
				}

				violations.push({
					file: types,
					message: `${group}: ${missing.join(', ')} exist in the styles and not in the union — the type then accepts a variant the styles do not implement, and it renders unstyled with nothing failing`,
					rule: 'STY-3',
				})
			}
		}

		return conclude(
			'variant-union-parity',
			violations,
			styles.length,
			'style file(s)',
		)
	},
}

/**
 * The attributes that give a control its accessible name: the DOM's
 * `aria-label` / `aria-labelledby` / `title`, and react-ui's `ariaLabel` —
 * react-ui components take the camelCase prop and render it as
 * `aria-label`, so a `<Button ariaLabel>` is as named as a `<button
 * aria-label>`.
 */
const NAME_CHANNEL =
	/(?:^|\s)(?:aria-label|aria-labelledby|ariaLabel|ariaLabelledBy|title)\s*=/

/**
 * The opening tag that starts at `at`: its attribute text, whether it closes
 * itself, and the offset just past it. Braces and strings are skipped, so an
 * `onClick={() => …}` or a `leftSection={<Icon />}` does not end the tag at
 * its `>`.
 */
function openingTag(
	source: string,
	at: number,
):
	| {
			attributes: string
			end: number
			selfClosing: boolean
	  }
	| undefined {
	let depth = 0
	let index = at + 1

	while (index < source.length) {
		const character = source[index]

		if (
			character === "'" ||
			character === '"' ||
			(depth > 0 && character === '`')
		) {
			const close = source.indexOf(character, index + 1)
			index = close === -1 ? source.length : close + 1
			continue
		}

		if (character === '{') {
			depth += 1
		} else if (character === '}') {
			depth -= 1
		} else if (depth === 0 && character === '>') {
			return {
				attributes: source.slice(at, index),
				end: index + 1,
				selfClosing: source[index - 1] === '/',
			}
		}

		index += 1
	}

	return undefined
}

/**
 * `AXS-1` — an interactive element has an accessible name.
 *
 * An icon-only button is a button whose label is a picture. Screen reader users
 * hear "button", and the action is a guess.
 *
 * Icon-only is read two ways: the only child is an icon (`<button><TrashIcon
 * /></button>`), or the control is sized for an icon (`size="icon-sm"`, react-
 * web's icon-only sizes, whose icon rides in `leftSection`). Either is named by
 * `aria-label`, `aria-labelledby`, `title`, or react-ui's `ariaLabel`.
 */
export const nameChannel: Check = {
	id: 'name-channel',
	rules: [
		'AXS-1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const isTsx = /\.tsx$/.test(file)

			if (!isTsx) {
				return false
			}

			const isTest = /\.test\./.test(file)

			return !isTest
		})
		let iconOnly = 0

		for (const file of files) {
			const source = await context.read(file)

			for (const match of source.matchAll(/<(?:button|Button|IconButton)\b/g)) {
				const at = match.index
				const tag = openingTag(source, at)

				if (!tag) {
					continue
				}

				const iconSized = /\bsize=(?:\{\s*)?['"]icon-/.test(tag.attributes)
				let iconChild = false

				if (!tag.selfClosing) {
					iconChild = /^\s*<(?:\w*Icon)\b[^<]*?\/>\s*<\//.test(
						source.slice(tag.end),
					)
				}

				if (!iconSized && !iconChild) {
					continue
				}

				iconOnly += 1

				const named = NAME_CHANNEL.test(tag.attributes)

				if (named) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, at),
					message:
						'an icon-only control with no accessible name — a screen reader announces "button", and the action is a guess',
					rule: 'AXS-1',
				})
			}
		}

		return conclude(
			'name-channel',
			violations,
			iconOnly,
			'icon-only control(s)',
		)
	},
}

/**
 * `AXS-6` — motion respects the user's stated preference.
 *
 * `prefers-reduced-motion` is not a nicety: for some users the animation is the
 * reason they cannot use the product.
 */
export const reducedMotion: Check = {
	id: 'reduced-motion',
	rules: [
		'AXS-6',
	],
	async run(context: CheckContext) {
		const files = context.files.filter((file) => /\.(?:tsx|css)$/.test(file))
		const animated: string[] = []
		let honoured = false

		for (const file of files) {
			const source = await context.read(file)

			// One `@media (prefers-reduced-motion: reduce)` covers the whole
			// product. Demanding the opt-in per component turned a single missing
			// rule into fifty findings — the same defect fifty times, which reads
			// as a broken check rather than as one thing to go and fix.
			const reducedMotionQuery = /prefers-reduced-motion/.test(source)

			if (reducedMotionQuery) {
				honoured = true
			}

			const animates =
				/\b(?:animate-|transition-|framer-motion)\b|@keyframes\b/.test(source)

			if (!animates) {
				continue
			}

			animated.push(file)

			const respectsReducedMotion =
				/motion-safe|motion-reduce|useReducedMotion/.test(source)

			if (respectsReducedMotion) {
				honoured = true
			}
		}

		const violations: Violation[] =
			animated.length > 0 && !honoured
				? [
						{
							file: animated[0],
							message: `${animated.length} file(s) animate and nothing anywhere honours prefers-reduced-motion — for some users the animation is the reason they cannot use the product`,
							rule: 'AXS-6',
						},
					]
				: []

		return conclude(
			'reduced-motion',
			violations,
			animated.length,
			'animated file(s)',
		)
	},
}

export const PRIMITIVE_CHECKS: Check[] = [
	controlledPair,
	defaultsDeclared,
	nameChannel,
	reducedMotion,
	stylesExport,
	variantUnionParity,
]
