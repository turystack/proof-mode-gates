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
 * `CTL-17` — a route's next step and pending steps list only the variants it
 * can answer, each a named model of `@turystack/fields`:
 *
 * - `NextActionSchema([<variants>], { id })` — the old generic union
 *   (`NextActionSchema()`, `NextActionSchema({ origins, extra })`) no longer
 *   exists, so a call with no argument or an object first is a finding;
 * - a route lists only the steps it can answer: a `NextActionSchema([…])`
 *   listing `RedirectNextActionSchema(`, `ExternalLinkNextActionSchema(` and
 *   `ChallengeNextActionSchema(` together is the old union rebuilt by hand;
 * - every variant is registered: `NextActionVariantSchema(type, shape, { id })`,
 *   `RequiredActionSchema(kind, { id })` and `RequiredActionsSchema([…],
 *   { id })` without an `id` key in their options object;
 * - a variant written in place inside `NextActionSchema([…])` /
 *   `RequiredActionsSchema([…])` — a `z.object({ type: z.literal(…) })` or
 *   `{ kind: z.literal(…) }` — with no `.meta({ id })`.
 *
 * Read: the route contracts (`*.controller.contract.ts`), the domains'
 * schemas (`domains/<d>/src/**\/*.schema.ts`) and the packages' sources
 * (`packages/**`), tests, mocks, `e2e/`, `testing/`, `~sdk/` and build output
 * aside; comments and strings are not code.
 *
 * Not judged: an options argument that is a name rather than an object
 * literal (`RequiredActionSchema('x', options)`) or an object with a spread —
 * the `id` may be inside; an `id` written in a nested `shape` does not count.
 */

const CONTRACT_FILE = /(?:^|\/)[^/]+\.controller\.contract\.ts$/
const DOMAIN_SCHEMA_FILE = /^domains\/[^/]+\/src\/.+\.schema\.ts$/
const PACKAGE_FILE = /^packages\/.+\.tsx?$/
const NOT_SOURCE =
	/(?:\.test\.tsx?$|\.spec\.tsx?$|\.mock\.ts$|\.d\.ts$|(?:^|\/)(?:e2e|mocks|__mocks__|testing|test|tests|node_modules|dist|~sdk)\/)/

const NEXT_ACTION = /(?<![\w$.])NextActionSchema\s*\(/g
const BUILT_INS = [
	'RedirectNextActionSchema',
	'ExternalLinkNextActionSchema',
	'ChallengeNextActionSchema',
]

/** A factory and the position of its options argument. */
const REGISTERED: Array<
	[
		string,
		number,
	]
> = [
	[
		'NextActionVariantSchema',
		2,
	],
	[
		'RequiredActionSchema',
		1,
	],
	[
		'RequiredActionsSchema',
		1,
	],
]

const OBJECT_HEAD = /^z\s*\.\s*(?:object|strictObject|looseObject)\s*\(/
const DISCRIMINANT = /^z\s*\.\s*literal\s*\(/
const META_ID = /\.\s*meta\s*\(\s*\{/g

const OLD_UNION_MESSAGE =
	'calls `NextActionSchema()` in its old form, the generic union of every step — a route lists only the variants it can answer: `NextActionSchema([RedirectNextActionSchema(), …], { id })` of @turystack/fields (one variant answers itself; more, a named discriminated union)'
const ALL_BUILT_INS_MESSAGE =
	'lists `RedirectNextActionSchema`, `ExternalLinkNextActionSchema` and `ChallengeNextActionSchema` together — a route lists only the steps it can answer, so `NextActionSchema([…], { id })` names the ones this flow really returns'

function unregisteredMessage(factory: string): string {
	const shapes: Record<string, string> = {
		NextActionVariantSchema:
			"`NextActionVariantSchema(type, shape, { id: 'SeaSessionInspectionRequiredNextAction' })`",
		RequiredActionSchema:
			"`RequiredActionSchema(kind, { id: 'OrganizationSetupRequiredAction', shape? })`",
		RequiredActionsSchema:
			"`RequiredActionsSchema([variants], { id: 'OrganizationRequiredActions', itemId? })`",
	}

	return `calls \`${factory}(\` without an \`id\` — a variant without a registered id is an anonymous model the generated client cannot name: ${shapes[factory] ?? ''} of @turystack/fields`
}

const INLINE_VARIANT_MESSAGE =
	'writes a variant in place inside the list, with no `.meta({ id })` — a variant without a registered id is an anonymous model: declare it with `NextActionVariantSchema(type, shape, { id })` / `RequiredActionSchema(kind, { id })` of @turystack/fields and list it by name'

/** The `[start, end)` ranges of the call's top-level arguments. */
function argumentsOf(
	code: string,
	open: number,
): Array<
	[
		number,
		number,
	]
> {
	const close = closeOf(code, open)

	if (close < 0) {
		return []
	}

	return splitTopLevel(code, open + 1, close)
}

function hasMetaId(source: string, code: string, from: number, to: number) {
	for (const meta of code.slice(from, to).matchAll(META_ID)) {
		const brace = from + meta.index + meta[0].length - 1
		const keys = objectEntries(source, code, brace).map((entry) => entry.key)

		if (keys.includes('id')) {
			return true
		}
	}

	return false
}

/** The in-place variants without `.meta({ id })` inside the array at `bracket`. */
function inlineVariants(
	source: string,
	code: string,
	bracket: number,
): number[] {
	const close = closeOf(code, bracket)

	if (close < 0) {
		return []
	}

	const found: number[] = []

	for (const [start, end] of splitTopLevel(code, bracket + 1, close)) {
		const at = skipSpace(code, start)
		const object = OBJECT_HEAD.exec(code.slice(at, end))

		if (!object) {
			continue
		}

		const open = at + object[0].length - 1
		const brace = skipSpace(code, open + 1)
		const objectClose = closeOf(code, open)

		if (code[brace] !== '{' || objectClose < 0) {
			continue
		}

		const discriminated = objectEntries(source, code, brace).some(
			(entry) =>
				(entry.key === 'type' || entry.key === 'kind') &&
				DISCRIMINANT.test(code.slice(entry.value[0], entry.value[1]).trim()),
		)

		if (discriminated && !hasMetaId(source, code, objectClose, end)) {
			found.push(at)
		}
	}

	return found
}

function readFile(file: string): boolean {
	return (
		!NOT_SOURCE.test(file) &&
		(CONTRACT_FILE.test(file) ||
			DOMAIN_SCHEMA_FILE.test(file) ||
			PACKAGE_FILE.test(file))
	)
}

export function nextActionFindings(file: string, source: string): Violation[] {
	const { code } = scan(source)
	const found: Array<{
		index: number
		message: string
	}> = []

	for (const call of code.matchAll(NEXT_ACTION)) {
		const open = call.index + call[0].length - 1
		const first = skipSpace(code, open + 1)
		const opener = code[first]

		if (opener === ')' || opener === '{') {
			found.push({
				index: call.index,
				message: OLD_UNION_MESSAGE,
			})
			continue
		}

		if (opener !== '[') {
			continue
		}

		const close = closeOf(code, first)
		const list = code.slice(first, close < 0 ? undefined : close)
		const listsEveryBuiltIn = BUILT_INS.every((name) =>
			new RegExp(`(?<![\\w$.])${name}\\s*\\(`).test(list),
		)

		if (listsEveryBuiltIn) {
			found.push({
				index: call.index,
				message: ALL_BUILT_INS_MESSAGE,
			})
		}

		for (const index of inlineVariants(source, code, first)) {
			found.push({
				index,
				message: INLINE_VARIANT_MESSAGE,
			})
		}
	}

	for (const [factory, position] of REGISTERED) {
		const pattern = new RegExp(`(?<![\\w$.])${factory}\\s*\\(`, 'g')

		for (const call of code.matchAll(pattern)) {
			const open = call.index + call[0].length - 1
			const args = argumentsOf(code, open)
			const options = args[position]

			if (factory === 'RequiredActionsSchema' && args[0]) {
				const bracket = skipSpace(code, args[0][0])

				if (code[bracket] === '[') {
					for (const index of inlineVariants(source, code, bracket)) {
						found.push({
							index,
							message: INLINE_VARIANT_MESSAGE,
						})
					}
				}
			}

			if (!options) {
				found.push({
					index: call.index,
					message: unregisteredMessage(factory),
				})
				continue
			}

			const brace = skipSpace(code, options[0])

			// A name or a call as the options: the id may well be inside.
			if (code[brace] !== '{') {
				continue
			}

			const entries = objectEntries(source, code, brace)
			const isOpaque = entries.some((entry) => entry.spread !== undefined)
			const hasId = entries.some((entry) => entry.key === 'id')

			if (!hasId && !isOpaque) {
				found.push({
					index: call.index,
					message: unregisteredMessage(factory),
				})
			}
		}
	}

	return found
		.sort((left, right) => left.index - right.index)
		.map((finding) => ({
			file,
			line: lineOf(code, finding.index),
			message: finding.message,
			rule: 'CTL-17',
		}))
}

export const nextActionVariants: Check = {
	id: 'next-action-variants',
	rules: [
		'CTL-17',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter(readFile)

		for (const file of files) {
			violations.push(...nextActionFindings(file, await context.read(file)))
		}

		return conclude(
			'next-action-variants',
			violations,
			files.length,
			'contract, schema and package file(s)',
		)
	},
}
