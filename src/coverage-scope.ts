/**
 * The coverage scope of one package as it sits on disk: the globs of
 * `coverageScopeOf` plus every file `gate:business-file-tested` exempts as
 * declaration-only (backend `TST-19`).
 *
 * The globs alone cannot say it. Whether a file is declaration-only is read
 * from its code (`isDeclarationOnly`), never from its name, so a glob such as
 * `*.contexts.ts` would exempt the same file with a helper function in it and
 * miss the next declaration file under another name. The floor then measured a
 * file the gate had just said owes no test — at 0%, since nothing imports it
 * from a unit case — and the two disagreed about the same file. This module
 * hands Vitest the files by path, decided by the very function the gate calls.
 *
 * ```js
 * import { coverageScopeIn } from '@turystack/proof-mode-gates/coverage-scope'
 *
 * // the package folder on disk, and its path from the workspace root
 * const scope = coverageScopeIn('/repo/apps/api', 'apps/api')
 * ```
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { coverageScopeOf, matchesGlob } from '@/business-scope.js'

import {
	isDeclarationOnly,
	isPrimitiveFile,
	ownTestsOf,
} from '@/checks/test-placement.js'

/** What is never source the package wrote. */
const OUTSIDE_THE_SOURCE = new Set([
	'node_modules',
	'dist',
	'dist-functions',
	'build',
	'coverage',
	'.turbo',
])

/** Every file under `root`, relative to it with `/`, outside build output. */
function filesUnder(root: string, prefix = ''): string[] {
	const files: string[] = []

	for (const entry of readdirSync(join(root, prefix), {
		withFileTypes: true,
	})) {
		const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`

		if (entry.isDirectory()) {
			const skipped = OUTSIDE_THE_SOURCE.has(entry.name)

			if (!skipped) {
				files.push(...filesUnder(root, path))
			}

			continue
		}

		files.push(path)
	}

	return files
}

/**
 * A frontend package, as `gate:business-file-tested` reads one: it holds a
 * `.tsx` file or a Vite/Next config. A domain is backend whatever it renders.
 */
function isFrontendPackage(packagePath: string, files: string[]): boolean {
	if (packagePath.startsWith('domains/')) {
		return false
	}

	return files.some(
		(file) =>
			file.endsWith('.tsx') ||
			/(?:^|\/)(?:vite|next)\.config\.[cm]?[jt]s$/.test(file),
	)
}

/**
 * `coverage.include` and `coverage.exclude` for the package at `packageRoot`
 * (its folder on disk), whose path from the workspace root is `packagePath`.
 *
 * `exclude` is `coverageScopeOf`'s plus each business file the gate exempts:
 * a backend `.ts` with no test of its own whose code is declaration-only. A
 * declaration-only file that does have its test stays measured, as the gate
 * asks nothing of it either way. A folder that does not exist yields the
 * globs unchanged.
 */
export function coverageScopeIn(
	packageRoot: string,
	packagePath: string,
): {
	exclude: string[]
	include: string[]
} {
	const scope = coverageScopeOf(packagePath)

	if (!existsSync(packageRoot)) {
		return scope
	}

	const files = filesUnder(packageRoot)

	if (isFrontendPackage(packagePath, files)) {
		return scope
	}

	const known = new Set(files)
	const declarationOnly = files.filter((file) => {
		const typescript = file.endsWith('.ts') && !file.endsWith('.d.ts')
		const inScope =
			scope.include.some((glob) => matchesGlob(file, glob)) &&
			!scope.exclude.some((glob) => matchesGlob(file, glob))
		const primitive = isPrimitiveFile(`${packagePath}/${file}`)

		if (!typescript || !inScope || primitive) {
			return false
		}

		const tested = ownTestsOf(file).some((test) => known.has(test))

		if (tested) {
			return false
		}

		return isDeclarationOnly(readFileSync(join(packageRoot, file), 'utf8'))
	})

	return {
		exclude: [
			...scope.exclude,
			...declarationOnly,
		],
		include: scope.include,
	}
}
