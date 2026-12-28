import { readdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

/**
 * The directories no gate has an opinion about.
 *
 * `.git` and `node_modules` for the obvious reason; the rest because they are
 * outputs — `dist` and `coverage` from the packages, `dist-functions` from
 * the API as Lambdas, `.next` and the search
 * index `public/_pagefind` from the blueprint app, `.turbo` from the task cache,
 * `.pnpm-store` the package manager's own copy of every dependency — and
 * a gate that reads them reports on code nobody wrote. Only names that cannot
 * be a source folder belong here: `out` and `site` are outputs somewhere and an
 * app or a folder elsewhere, and inside a repository `.gitignore` drops them.
 * A build of the blueprint app copies every page into `.next`, so a finding about
 * one page came back eleven times, once per artefact.
 */
export const UNWALKED = new Set([
	'.git',
	'.next',
	'.pnpm-store',
	'.turbo',
	'_pagefind',
	'coverage',
	'dist',
	'dist-functions',
	'node_modules',
])

/**
 * Whether a repository-relative path sits inside an output directory.
 *
 * `git ls-files --others --exclude-standard` already drops what `.gitignore`
 * names, but a project whose ignore file misses `.next` would hand the gates a
 * build. The same set applies to both lists, so the files a gate reads do not
 * depend on whether the project is a repository yet.
 */
export function isUnwalked(file: string): boolean {
	return file.split('/').some((segment) => UNWALKED.has(segment))
}

/** `.env`, `.env.local`, `.env.dev`: the name of a file of variables. */
const ENVIRONMENT_FILE = /^\.env(?:\..+)?$/

type IgnoreLine = {
	isKept: boolean
	matches: RegExp
}

/** The lines of a folder's `.gitignore` that name a file, `*` read as git does. */
async function ignoreLinesOf(directory: string): Promise<IgnoreLine[]> {
	const source = await readFile(resolve(directory, '.gitignore'), 'utf8').catch(
		() => '',
	)

	return source
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '' && !line.startsWith('#'))
		.map((line) => {
			const isKept = line.startsWith('!')
			const name = line.slice(isKept ? 1 : 0).replace(/^(?:\*\*)?\//, '')

			return {
				isKept,
				matches: new RegExp(
					`^${name
						.replace(/[.+^${}()|[\]\\?]/g, '\\$&')
						.replaceAll('*', '[^/]*')}$`,
				),
			}
		})
}

/**
 * Whether an environment file is one the project ignores — what git itself
 * would answer, once the folder is a repository. Read only for these: a
 * machine's own `.env` is where its secrets belong, and one nobody ignores is
 * still handed to the gates. The last line that names it decides, as in git.
 */
function isIgnoredEnvironmentFile(
	name: string,
	lines: readonly IgnoreLine[],
): boolean {
	if (!ENVIRONMENT_FILE.test(name)) {
		return false
	}

	const deciding = lines.filter(({ matches }) => matches.test(name)).at(-1)

	return deciding?.isKept === false
}

/**
 * The files, when there is no git repository to ask.
 *
 * `git ls-files` returns nothing outside a repository, and the failure is
 * silent: every path-based gate then reports `skipped — no files to inspect`,
 * which reads exactly like a healthy run. A freshly generated project is
 * precisely that case, and it is the moment the structural gates matter most.
 */
export async function walk(
	workingDirectory: string,
	prefix = '',
	inherited: readonly IgnoreLine[] = [],
): Promise<string[]> {
	const lines = [
		...inherited,
		...(await ignoreLinesOf(resolve(workingDirectory, prefix))),
	]
	const entries = await readdir(resolve(workingDirectory, prefix), {
		withFileTypes: true,
	}).catch(() => [])
	const files: string[] = []

	for (const entry of entries) {
		const unwalked = UNWALKED.has(entry.name)

		if (unwalked) {
			continue
		}

		const path = prefix ? `${prefix}/${entry.name}` : entry.name

		const isDirectory = entry.isDirectory()

		if (isDirectory) {
			// One by one: spread into `push`, a build folder of 100k files overflows the stack.
			for (const file of await walk(workingDirectory, path, lines)) {
				files.push(file)
			}

			continue
		}

		if (!isIgnoredEnvironmentFile(entry.name, lines)) {
			files.push(path)
		}
	}

	return files
}
