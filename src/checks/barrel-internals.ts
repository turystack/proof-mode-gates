import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { inWebApp, webApps } from '@/checks/direct-imports.js'

/**
 * `CMP-6` — a barrel never re-exports a component's internal modules.
 *
 * A component library composes its own primitives through two files the
 * package keeps to itself: `<name>.shared.ts` holds what siblings share (the
 * style, and the non-exported composition types — a slot class, a native
 * `type`), and `<name>.composed.ts` is the same component typed to accept
 * them. The public contract stays semantic only because neither file is
 * reachable: one `export * from './input/input.composed'` in a barrel hands
 * every consumer back the `className`-shaped escape hatch the contract took
 * away, and nothing else in the build would notice.
 *
 * `gate:barrel-shape` cannot see this — the offending line is a perfectly
 * shaped re-export. What is wrong is where it points.
 */

/** Every module specifier a barrel names: `from '…'`, single- or multi-line. */
const SPECIFIER = /\bfrom\s*['"]([^'"]+)['"]/g

/** A specifier naming an internal module, with or without an extension. */
const INTERNAL = /\.(composed|shared)(?:\.[cm]?[jt]sx?)?$/

export function internalModule(specifier: string): string | undefined {
	return INTERNAL.exec(specifier)?.[1]
}

export const barrelInternals: Check = {
	id: 'barrel-internals',
	rules: [
		'CMP-6',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		// The same barrels `gate:barrel-shape` reads, for the same reasons: a
		// file-based router's `routes/index.tsx` is a screen, not a barrel, and a
		// web app has no barrel (`gate:direct-imports`).
		const apps = webApps(context)
		const candidates = context.files.filter((file) => {
			const inApp = inWebApp(apps, file)

			if (inApp) {
				return false
			}

			let isIndex = file.endsWith('/index.ts')

			if (!isIndex) {
				isIndex = file.endsWith('/index.tsx')
			}

			if (!isIndex) {
				return false
			}

			const isRoute = file.includes('/routes/')

			return !isRoute
		})
		let barrels = 0

		for (const file of candidates) {
			const source = await context.read(file)

			// A CLI entry point named `index.ts` is not a barrel; the shebang says so.
			const hasShebang = source.startsWith('#!')

			if (hasShebang) {
				continue
			}

			barrels += 1

			for (const match of source.matchAll(SPECIFIER)) {
				const kind = internalModule(match[1])

				if (!kind) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, match.index),
					message: `a barrel never publishes a '.${kind}' module — '${match[1]}' is internal composition; export the component and its public types only`,
					rule: 'CMP-6',
				})
			}
		}

		return conclude('barrel-internals', violations, barrels, 'barrel(s)')
	},
}
