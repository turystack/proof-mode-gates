import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'
import { isReactUiProject, reactUiTypes } from '@/checks/project-root.js'
import { importsOf } from '@/checks/source.js'

// turystack-proof:pattern-data — the tags below are the names of required tests, not tests.

/**
 * The hole under the `test:` class.
 *
 * A law bound to `test:` is proved by a test in the project's own suite, and
 * the ladder's test rung runs that suite. But nothing anywhere checked that the
 * test *exists*. A project with no test for `denial-visible` runs a green suite
 * and reports the law as covered by the `test:` binding — which is the same
 * defect as `passWithNoTests`, one level up: a rung reporting on nothing.
 *
 * So a `test:` binding is satisfied here by a test that names it. The tag is
 * written into the test's title:
 *
 *     it('denies without leaking existence @denial-visible', () => { … })
 *
 * A tag rather than a filename because the test that proves a law is not always
 * where you would guess, and a convention about names is a convention people
 * break silently.
 *
 * Applicability is per project. Requiring `axe-clean` of a service with no
 * screens would produce a finding nobody can act on, and a gate that cries wolf
 * is a gate that gets bypassed — which `DLV-9` then has to catch. So each
 * binding declares when it applies, and reports `skipped` when it does not.
 */

type Binding = {
	applies(context: CheckContext): boolean | Promise<boolean>
	rules: string[]
	tag: string
	why: string
}

/**
 * The agent's installed skills are reading material, not the product: a skill
 * page named `16-file-uploads.md` says nothing about whether this project
 * uploads anything.
 */
const SKILL_FILE = /^\.(?:claude|codex)\/skills\//

/**
 * Prose is not the product either: a docs page such as
 * `<blueprint>/content/domains/storage/signed-upload.mdx` describes a feature
 * that may not exist in code yet.
 */
const PROSE_FILE = /\.mdx?$/

const has = (context: CheckContext, pattern: RegExp) =>
	context.files.some((file) => {
		const skillFile = SKILL_FILE.test(file)

		if (skillFile) {
			return false
		}

		const proseFile = PROSE_FILE.test(file)

		if (proseFile) {
			return false
		}

		return pattern.test(file)
	})

const frontend = (context: CheckContext) => has(context, /\.tsx$/)
const backend = (context: CheckContext) =>
	has(context, /\.(?:controller|use-case|handler)\.ts$/)
const frontendOrBackend = (context: CheckContext) => {
	const hasFrontend = frontend(context)

	if (hasFrontend) {
		return true
	}

	return backend(context)
}

/**
 * Where primitives live — the laws of `turystack-frontend-primitives-pattern`
 * apply there and nowhere else: a project primitive in an app's `src/ui/` or in
 * `packages/web-ui/src/ui/`, or the components of `@turystack/react-ui`
 * itself. A product's feature component is not a primitive, and owes these
 * tests nothing — and `packages/web-ui` is the apps' tree, so its
 * `features/…/components/` and `layouts/` are feature pieces, not primitives.
 */
const PROJECT_PRIMITIVE = /(?:^|\/)src\/ui\/[^/]+\/[^/]+\.tsx?$/
const LIBRARY_PRIMITIVE = /(?:^|\/)components\/[^/]+\/[^/]+\.tsx?$/

/**
 * `PROP-4` / `TST-2` / `AXS-2` are about a primitive's state booleans —
 * `loading`, `disabled`, `selected`, `expanded`, `invalid`, `block`, `open`,
 * `checked`. A
 * primitive that declares none (an empty state, a stat) has no compound effect
 * to test and no state to expose, so owing it those tests is a finding with no
 * law behind it.
 */
const STATE_BOOLEAN =
	/\b(?:loading|disabled|selected|expanded|invalid|block|open|checked)\??\s*:\s*boolean\b/

const STATE_NAMES = new Set([
	'block',
	'checked',
	'disabled',
	'expanded',
	'invalid',
	'loading',
	'open',
	'selected',
])

export type LibraryDerivation = {
	/** The react-ui `*Props` type, as imported (`EmptyStateProps`). */
	imported: string
	/** For `Pick<…>`, the keys kept; undefined for `Omit<…>` and `&`. */
	picked?: string[]
}

/**
 * The react-ui `*Props` types a primitive derives its props from —
 * `Omit<…>`, `Pick<…>` or `… & …`. Such a primitive inherits that type's
 * state booleans without spelling them.
 */
export function libraryDerivations(source: string): LibraryDerivation[] {
	const derivations: LibraryDerivation[] = []

	for (const binding of importsOf(source)) {
		if (binding.module !== '@turystack/react-ui') {
			continue
		}

		const isProps = /Props$/.test(binding.imported)

		if (!isProps) {
			continue
		}

		const name = binding.local.replace(/\$/g, '\\$')
		const pick = new RegExp(`\\bPick\\s*<\\s*${name}\\s*,([^>]*)>`).exec(source)

		if (pick) {
			derivations.push({
				imported: binding.imported,
				picked: [
					...pick[1].matchAll(/['"]([\w$]+)['"]/g),
				].map((match) => match[1]),
			})
			continue
		}

		const extendsProps = new RegExp(
			`\\bOmit\\s*<\\s*${name}\\b|\\b${name}\\s*&|&\\s*${name}\\b`,
		).test(source)

		if (extendsProps) {
			derivations.push({
				imported: binding.imported,
			})
		}
	}

	return derivations
}

/**
 * Does the derived-from react-ui type carry a state boolean? Read from the
 * installed library (the primitive's package first, then the root, then any
 * package of the workspace). When the type cannot be read, it counts as
 * stateful: not being able to look is no proof the tests are not owed.
 */
async function inheritsState(
	context: CheckContext,
	file: string,
	derivation: LibraryDerivation,
): Promise<boolean> {
	if (derivation.picked) {
		return derivation.picked.some((key) => STATE_NAMES.has(key))
	}

	const types = await reactUiTypes(context, file, derivation.imported)

	if (types !== '') {
		return STATE_BOOLEAN.test(types)
	}

	return true
}

const statefulPrimitives = async (context: CheckContext) => {
	const reactUiProject = await isReactUiProject(context)
	const pattern = reactUiProject ? LIBRARY_PRIMITIVE : PROJECT_PRIMITIVE
	const files = context.files.filter((file) => {
		const skillFile = SKILL_FILE.test(file)

		if (skillFile) {
			return false
		}

		const primitiveFile = pattern.test(file)

		if (!primitiveFile) {
			return false
		}

		const testOrStory = /\.(?:test|spec|stories)\.tsx?$/.test(file)

		return !testOrStory
	})

	for (const file of files) {
		const source = await context.read(file)
		const holdsState = STATE_BOOLEAN.test(source)

		if (holdsState) {
			return true
		}

		for (const derivation of libraryDerivations(source)) {
			const inherits = await inheritsState(context, file, derivation)

			if (inherits) {
				return true
			}
		}
	}

	return false
}

export const BINDINGS: Binding[] = [
	{
		applies: frontend,
		rules: [
			'TST-6',
			'ACC-7',
			'ACC-1',
		],
		tag: 'axe-clean',
		why: 'an accessibility regression is invisible to everyone who is not affected by it, which is most of the people reviewing',
	},
	{
		applies: statefulPrimitives,
		rules: [
			'PROP-4',
			'TST-2',
		],
		tag: 'compound-state',
		why: 'a compound component whose parts fall out of sync renders a state no story shows',
	},
	{
		applies: frontendOrBackend,
		rules: [
			'ARC-ERR-9',
			'ACC-8',
			'AXS-5',
			'PRM-2',
			'TST-4',
			'UST-8',
			'UST-9',
		],
		tag: 'denial-visible',
		why: 'a denial that renders as an empty screen is indistinguishable from an empty result, and the user retries forever',
	},
	{
		applies: (context) => has(context, /\.(?:handler|subscriber)\.ts$/),
		rules: [
			'ARC-IDM-1',
		],
		tag: 'duplicate-delivery',
		why: 'delivery is at-least-once, so the second delivery is not an edge case — it is Tuesday',
	},
	{
		applies: frontendOrBackend,
		rules: [
			'ARC-ERR-8',
			'COM-9',
			'TST-3',
		],
		tag: 'five-outcomes',
		why: 'loading, empty, error, denied and success are five states, and the one nobody tested is the one nobody built',
	},
	{
		applies: (context) => has(context, /\.(?:handler|subscriber)\.ts$/),
		rules: [
			'ARC-IDM-3',
			'ARC-TST-5',
		],
		tag: 'out-of-order',
		why: 'brokers reorder, so a handler that assumes sequence is a handler that corrupts state on a retry',
	},
	{
		applies: statefulPrimitives,
		rules: [
			'AXS-2',
		],
		tag: 'state-exposed',
		why: 'a control whose state is only visual is a control assistive technology cannot report',
	},
	{
		applies: (context) => has(context, /upload/i),
		rules: [
			'UPL-4',
		],
		tag: 'upload-states',
		why: 'an upload has more failure states than any other interaction on the page, and each one needs a decided screen',
	},
]

// `tag`, not `id`: the root validator greps this directory for `id: '…'` to
// count implemented gates, and these are `test:` bindings, not gates. Naming
// the field `id` inflated the coverage number by eight — which the registry's
// own discoverability test caught, and which is the exact direction of error
// this whole system is built to refuse.
const TAG = (tag: string) => new RegExp(`@${tag}\\b`)

export const testBindings: Check = {
	id: 'test-bindings',
	rules: BINDINGS.flatMap((binding) => binding.rules),
	async run(context: CheckContext) {
		const tests = context.files.filter((file) =>
			/\.(?:test|spec)\.tsx?$/.test(file),
		)
		const applicable: Binding[] = []

		for (const binding of BINDINGS) {
			const applies = await binding.applies(context)

			if (applies) {
				applicable.push(binding)
			}
		}

		if (applicable.length === 0) {
			return {
				id: 'test-bindings',
				state: 'skipped',
				summary: 'no surface here that a test: binding applies to',
				violations: [],
			}
		}

		const titles: string[] = []

		for (const file of tests) {
			titles.push(await context.read(file))
		}

		const suite = titles.join('\n')
		const violations: Violation[] = applicable
			.filter((binding) => !TAG(binding.tag).test(suite))
			.map((binding) => ({
				// The finding is about the suite, not about any one file in it.
				file: '.',
				message: `no test tagged @${binding.tag} — ${binding.why} (unproved: ${binding.rules.join(', ')})`,
				rule: binding.rules[0],
			}))

		return conclude(
			'test-bindings',
			violations,
			applicable.length,
			'applicable test: binding(s)',
		)
	},
}
