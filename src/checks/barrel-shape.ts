import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'
import { inWebApp, webApps } from '@/checks/direct-imports.js'

/**
 * `ARC-LAY-5` / `CMP-2` / `STR-3` — a barrel publishes a surface; it does not
 * implement one.
 *
 * The finding names the law of the layer the barrel sits in: a primitive's
 * barrel (`packages/web-ui`'s `src/ui`, or a library's `components/`) answers to the primitives skill's `CMP-2`, a feature's barrel
 * (anything under `features/`, its component folders included) to the frontend
 * skill's `STR-3`, and every other barrel — a backend domain's included — to
 * the constitution's `ARC-LAY-5`. `packages/web-ui/src` is read like an app's
 * `src`: its tree is the apps' tree, so its `layouts/`, `support/` and root
 * barrel are no primitives.
 *
 * Only a package has a barrel. A web app keeps none, so its files are not read
 * here: an index in one is `gate:direct-imports`'s finding, whatever it holds.
 *
 * A barrel that declares anything is a file consumers import for one symbol and
 * receive a module's worth of evaluation from. Worse, it becomes a place to put
 * "just this one helper", and the boundary stops meaning anything.
 */

/**
 * `export type * from` is a re-export and was missing here, so the one form
 * that publishes types without publishing values read as a declaration. A bare
 * `import './index.css'` is allowed for the same reason: a component library's
 * root barrel is where its stylesheet enters, which is publishing a surface
 * rather than implementing one.
 */
const ALLOWED =
	/^\s*(?:\/\/|\/\*|\*|$|export\s+(?:type\s*\*|\*|type\s*\{|\{)|\}\s*from|import\s+['"][^'"]+\.(?:css|scss)['"]|['"`])/

export function offendingLine(line: string): boolean {
	const isAllowed = ALLOWED.test(line)

	if (isAllowed) {
		return false
	}

	// A multi-line `export { … } from '…'` has bare member lines between braces.
	return !/^\s*[\w$]+\s*,?\s*$/.test(line)
}

/**
 * `TXT-1` (frontend-pattern 09) prescribes `src/i18n/<locale>/<domain>/index.ts`
 * as `export default {…} as const` and `src/i18n/index.ts` as the loader that
 * declares the locales — dictionary modules named `index.ts` by the law, not
 * barrels. Only files under a `src/i18n/` folder are spared; a barrel anywhere
 * else is still read line by line.
 */
export function isDictionaryModule(file: string): boolean {
	const atRootI18n = file.startsWith('src/i18n/')

	if (atRootI18n) {
		return true
	}

	const underNestedI18n = file.includes('/src/i18n/')

	return underNestedI18n
}

const GENERATED_SDK = /(?:^|\/)~sdk\//
const PRIMITIVE_BARREL = /(?:^|\/)(?:src\/ui|components)\//
const FEATURE_BARREL = /(?:^|\/)features\//

/** The law a barrel at `file` answers to. */
export function barrelLaw(file: string): 'ARC-LAY-5' | 'CMP-2' | 'STR-3' {
	// A feature's own component folder is a feature barrel, not a primitive's.
	const isFeatureBarrel = FEATURE_BARREL.test(file)

	if (isFeatureBarrel) {
		return 'STR-3'
	}

	const isPrimitiveBarrel = PRIMITIVE_BARREL.test(file)

	return isPrimitiveBarrel ? 'CMP-2' : 'ARC-LAY-5'
}

export const barrelShape: Check = {
	id: 'barrel-shape',
	rules: [
		'ARC-LAY-5',
		'CMP-2',
		'STR-3',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const apps = webApps(context)
		const candidates = context.files.filter((file) => {
			const inApp = inWebApp(apps, file)

			if (inApp) {
				return false
			}

			const isIndexModule = file.endsWith('/index.ts')
			let isIndex = isIndexModule

			if (!isIndex) {
				isIndex = file.endsWith('/index.tsx')
			}

			if (!isIndex) {
				return false
			}

			// Under a file-based router, `routes/index.tsx` is the `/` route:
			// the name is the URL, not a claim about the file's shape. Read as
			// a barrel it produced 182 findings on a freshly generated project,
			// every one of them a line of an ordinary screen.
			const isRoute = file.includes('/routes/')

			if (isRoute) {
				return false
			}

			// The generated SDK answers to its generator: its `index.ts` declares
			// the factory, and a hand edit is lost on the next run.
			const isGeneratedSdk = GENERATED_SDK.test(file)

			if (isGeneratedSdk) {
				return false
			}

			const isDictionary = isDictionaryModule(file)

			return !isDictionary
		})
		const barrels: string[] = []

		for (const file of candidates) {
			const source = await context.read(file)

			// A CLI entry point is also called `index.ts`, and it is not a barrel:
			// it imports, branches and runs, so every line of it reads as a
			// violation. `cli/src/index.ts` alone produced 87 findings, which is
			// the shape of a check nobody will read twice. The shebang is the
			// file saying what it is.
			const hasShebang = source.startsWith('#!')

			if (hasShebang) {
				continue
			}

			barrels.push(file)

			source.split('\n').forEach((line, index) => {
				const offends = offendingLine(line)

				if (!offends) {
					return
				}

				violations.push({
					file,
					line: index + 1,
					message: `a barrel only re-exports — '${line.trim().slice(0, 60)}' declares something`,
					rule: barrelLaw(file),
				})
			})
		}

		return conclude('barrel-shape', violations, barrels.length, 'barrel(s)')
	},
}
