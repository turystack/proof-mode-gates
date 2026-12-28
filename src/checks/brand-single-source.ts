import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { blueprintOf } from '@/checks/project-root.js'

/**
 * `ARC-TOP-11` — who the product is lives in `packages/brand`, once.
 *
 * The name, the mark, the logos and the colours are read by every web app
 * (favicon, shell, sign-in), by the theme's build and by the e-mail layout of
 * the API and the workers. A second spelling of any of them is the rebrand
 * that lands everywhere but there: the e-mail keeps the old logo, one screen
 * the old name, the button the old colour, and nothing says so.
 *
 * The check reads the brand from `packages/brand/src/brand.json` and refuses,
 * outside `packages/brand/`:
 *
 * - the brand's name as a word in code (`.ts`, `.tsx`, `.js`, `.mjs`,
 *   `.html`, `.css`) — a screen reads `brand.name`, and a translated
 *   sentence says `{brand}`, filled from `brand.name` where it is shown
 *   (`t('title', { brand: brand.name })`, the e-mail layout's `brand`);
 * - one of the brand's colours, as hex, in that code (pure white and black
 *   aside) — the e-mail reads `brand.colors`, the web the theme's tokens;
 * - a file named as one of the brand's (`mark.svg`, `logo.svg`, `logo.png`,
 *   `favicon.*`) — every app serves the brand's `public/` as its own root.
 *
 * The blueprint is the repository's internal documentation site: it wears
 * the tool's own mark (its `logo.svg` and `favicon.svg` are Blueprint's, not
 * the product's) and its pages are prose about the product, which no rebrand
 * of the shipped apps rewrites. Generated output and dependencies are not the
 * project's source, and neither is the gates' own report, which quotes the
 * name in the findings of the run before.
 */

const BRAND_DATA = 'packages/brand/src/brand.json'
const BRAND_ROOT = 'packages/brand/'

const NEUTRAL = new Set([
	'#fff',
	'#ffffff',
	'#000',
	'#000000',
])

const CODE = /\.(?:[cm]?[jt]sx?|html|css)$/
const BRAND_FILE = /(?:^|\/)(?:mark\.svg|logo\.svg|logo\.png|favicon\.[a-z]+)$/
/** A locale file: its sentences take the name as an argument. */
const TRANSLATED = /(?:^|\/)src\/i18n\//
const OUTSIDE_SOURCE =
	/(?:^|\/)(?:node_modules|dist|build|coverage|\.next|\.turbo|~sdk)\//
/** The gates' own report, which quotes the last run's findings — the name among them. */
const GATE_REPORT = /(?:^|\/)gate-report\.(?:html|json)$/

/** Where the brand may legitimately be spelled or carried, besides its package. */
function isExempt(file: string, blueprint: string): boolean {
	if (file.startsWith(BRAND_ROOT)) {
		return true
	}

	if (file.startsWith(`${blueprint}/`)) {
		return true
	}

	return OUTSIDE_SOURCE.test(file) || GATE_REPORT.test(file)
}

function escaped(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

type BrandData = {
	colors?: Record<string, unknown>
	name?: unknown
}

export function readBrandData(source: string): BrandData | undefined {
	try {
		const parsed: unknown = JSON.parse(source)

		return typeof parsed === 'object' && parsed !== null
			? (parsed as BrandData)
			: undefined
	} catch {
		return undefined
	}
}

export const brandSingleSource: Check = {
	id: 'brand-single-source',
	rules: [
		'ARC-TOP-11',
	],
	async run(context: CheckContext) {
		const hasBrand = context.files.includes(BRAND_DATA)

		if (!hasBrand) {
			return conclude('brand-single-source', [], 0, 'brand package')
		}

		const violations: Violation[] = []
		const brand = readBrandData(await context.read(BRAND_DATA))
		const name = typeof brand?.name === 'string' ? brand.name.trim() : ''

		if (!brand || name === '') {
			violations.push({
				file: BRAND_DATA,
				message:
					'the brand data must be a JSON object with a non-blank `name` — every app, the theme and the e-mails read it',
				rule: 'ARC-TOP-11',
			})

			return conclude('brand-single-source', violations, 1, 'file(s)')
		}

		// Pure white and black say nothing about the brand: a page's
		// `theme-color`, a contrast default.
		const colours = Object.values(brand.colors ?? {})
			.filter((value): value is string => typeof value === 'string')
			.filter((value) => /^#[0-9a-f]{3,8}$/i.test(value))
			.filter((value) => !NEUTRAL.has(value.toLowerCase()))
		const namePattern = new RegExp(`(?<![\\w-])${escaped(name)}(?![\\w-])`)
		const colourPattern =
			colours.length > 0
				? new RegExp(`(?:${colours.map(escaped).join('|')})(?![0-9a-f])`, 'i')
				: undefined
		let inspected = 0

		for (const file of context.files) {
			if (isExempt(file, blueprintOf(context).root)) {
				continue
			}

			if (BRAND_FILE.test(file)) {
				inspected += 1
				violations.push({
					file,
					message: `a copy of the brand's files — the favicon, the marks and the logos live in ${BRAND_ROOT}public/, which every app serves as its root`,
					rule: 'ARC-TOP-11',
				})
				continue
			}

			if (!CODE.test(file)) {
				continue
			}

			inspected += 1

			const source = await context.read(file)
			const nameMatch = namePattern.exec(source)

			if (nameMatch) {
				violations.push({
					file,
					line: lineOf(source, nameMatch.index),
					message: TRANSLATED.test(file)
						? `a translated sentence spells the brand's name ('${name}') — say \`{brand}\` and fill it from \`brand.name\` where it is shown`
						: `spells the brand's name ('${name}') — read \`brand.name\` from the brand package`,
					rule: 'ARC-TOP-11',
				})
			}

			const colourMatch = colourPattern?.exec(source)

			if (colourMatch) {
				violations.push({
					file,
					line: lineOf(source, colourMatch.index),
					message: `spells a brand colour (${colourMatch[0]}) — read \`brand.colors\` from the brand package, or the theme's token on the web`,
					rule: 'ARC-TOP-11',
				})
			}
		}

		return conclude(
			'brand-single-source',
			violations,
			inspected,
			'file(s) outside the brand package',
		)
	},
}
