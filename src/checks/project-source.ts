import type { CheckContext } from '@/types.js'

import { isGenerated } from '@/checks/generated-untouched.js'
import { isBlueprintApp, packageOf } from '@/checks/project-root.js'

/**
 * Which files the code-shape laws of 2026-11-08 read, and which skill a
 * finding is filed under.
 *
 * The laws that came out of the acme review — no call inside a condition,
 * names never abbreviated, configuration at the package root — are written
 * twice, once in the backend skill and once in the frontend one, because each
 * skill owns its own ids. The check is one; the id it files a finding under is
 * the one of the skill that governs the file's package.
 */

const TYPESCRIPT = /\.(?:[cm]?ts|tsx)$/
const OUTSIDE_THE_SOURCE = /(?:^|\/)(?:node_modules|dist|build|coverage)\//

/** TypeScript the project wrote: not generated, not a declaration, not the blueprint app. */
export function isProjectSource(context: CheckContext, file: string): boolean {
	const typescript = TYPESCRIPT.test(file)
	const declaration = file.endsWith('.d.ts')
	const outside = OUTSIDE_THE_SOURCE.test(file)
	const generated = isGenerated(file)
	const blueprint = isBlueprintApp(context, file)

	return typescript && !declaration && !outside && !generated && !blueprint
}

/** A test file of any tier. */
export function isTestFile(file: string): boolean {
	return /\.(?:test|spec)\.[cm]?tsx?$/.test(file)
}

/** The harness of the tests: `src/support/test/`, and an app's `e2e/support/`. */
export function isTestSupport(file: string): boolean {
	return /(?:^|\/)(?:support\/test|e2e\/support)\//.test(file)
}

const FRONTEND_PACKAGES = new WeakMap<CheckContext, Set<string>>()

/**
 * The packages that hold a `.tsx` file or a Vite/Next config: the frontend's.
 * Computed once per context, because every finding of four checks asks it.
 */
function frontendPackages(context: CheckContext): Set<string> {
	const cached = FRONTEND_PACKAGES.get(context)

	if (cached) {
		return cached
	}

	const found = new Set<string>()

	for (const file of context.files) {
		const component = file.endsWith('.tsx')
		const bundlerConfig = /(?:^|\/)(?:vite|next)\.config\.[cm]?[jt]s$/.test(
			file,
		)
		const frontendFile = component || bundlerConfig

		if (!frontendFile) {
			continue
		}

		found.add(packageOf(context, file) ?? '')
	}

	FRONTEND_PACKAGES.set(context, found)

	return found
}

/** `frontend` when the file's package is a frontend one, `backend` otherwise. */
export function layerOf(
	context: CheckContext,
	file: string,
): 'backend' | 'frontend' {
	const owner = packageOf(context, file) ?? ''
	const component = file.endsWith('.tsx')
	const frontendPackage = frontendPackages(context).has(owner)
	const frontend = component || frontendPackage

	return frontend ? 'frontend' : 'backend'
}

/** The id a finding is filed under: the backend skill's or the frontend skill's. */
export function ruleFor(
	context: CheckContext,
	file: string,
	rules: {
		backend: string
		frontend: string
	},
): string {
	return rules[layerOf(context, file)]
}

/** `user_session` → `userSession`. */
export function camelFromSnake(name: string): string {
	return name.replace(/_([a-z0-9])/g, (_, letter: string) =>
		letter.toUpperCase(),
	)
}

/** `userSession` → `UserSession`. */
export function upperFirst(name: string): string {
	return name.charAt(0).toUpperCase() + name.slice(1)
}

/** `user-session-list` → `UserSessionList`. */
export function pascalFromKebab(name: string): string {
	return name
		.split('-')
		.filter((word) => word !== '')
		.map(upperFirst)
		.join('')
}

/** `UserSessionList` → `['User', 'Session', 'List']`; an acronym stays one word. */
export function wordsOf(pascal: string): string[] {
	return pascal.match(/[A-Z]+(?![a-z])|[A-Z][a-z0-9]*|[a-z0-9]+/g) ?? []
}
