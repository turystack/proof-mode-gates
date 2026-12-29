import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'

/** Where the pictures of a proof live, on the machine that took them. */
const CAPTURE_FOLDER = /^(?:\.board\/)?evidence\//
const WORKING_LIST = /(?:^|\/)(?:COBERTURA|COVERAGE|FORA)\.md$/

/** Whether one line of a `.gitignore` covers a file: a name at any depth, a path from the root. */
function covers(pattern: string, file: string): boolean {
	const anywhere = pattern.replace(/^\*\*\//, '')
	const path = anywhere.replace(/^\//, '').replace(/\/$/, '')
	const isAnchored =
		anywhere === pattern && (pattern.startsWith('/') || path.includes('/'))
	const expression = path
		.replace(/[.+^${}()|[\]\\?]/g, '\\$&')
		.replace(/\*+/g, (stars) => (stars === '*' ? '[^/]*' : '.*'))

	return new RegExp(`${isAnchored ? '^' : '(?:^|/)'}${expression}(?:/|$)`).test(
		file,
	)
}

/**
 * Whether git would leave a file out.
 *
 * In a repository the runner's list already answers: a file on it is versioned,
 * or is about to be. Outside one the list is the whole disk, so the root
 * `.gitignore` is asked instead, its last word deciding as in git.
 */
async function ignoredOnDisk(
	context: CheckContext,
): Promise<(file: string) => boolean> {
	if (context.atHead) {
		return () => false
	}

	const lines = (await context.read('.gitignore'))
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '' && !line.startsWith('#'))

	return (file) => {
		const deciding = lines
			.filter((line) => covers(line.replace(/^!/, ''), file))
			.at(-1)

		return deciding !== undefined && !deciding.startsWith('!')
	}
}

/**
 * `HRN-60` — the pictures of a proof and a working list stay out of the
 * repository.
 *
 * A capture proves a screen to the person looking at it today; in git it is
 * weight every clone carries for good. A list of what is left to cover is true
 * for a week. Both stay on the disk of who works, and the record names the
 * file. One finding per capture folder, one per list.
 */
export const proofNotVersioned: Check = {
	id: 'proof-not-versioned',
	rules: [
		'HRN-60',
	],
	async run(context: CheckContext) {
		const isIgnored = await ignoredOnDisk(context)
		const captures = new Map<string, number>()
		const violations: Violation[] = []

		for (const file of context.files) {
			const folder = CAPTURE_FOLDER.exec(file)?.[0]
			const isList = WORKING_LIST.test(file)

			if ((folder === undefined && !isList) || isIgnored(file)) {
				continue
			}

			if (folder !== undefined) {
				captures.set(folder, (captures.get(folder) ?? 0) + 1)
				continue
			}

			violations.push({
				file,
				message:
					'a working list in the repository — it is true for a week: keep it out of git, and what has to last goes to the docs or the board',
				rule: 'HRN-60',
			})
		}

		for (const [folder, count] of captures) {
			violations.push({
				file: folder.slice(0, -1),
				message: `${count} proof file(s) versioned or about to be — they stay on the disk and the record names them: add \`/${folder}\` to .gitignore, and \`git rm -r --cached ${folder.slice(0, -1)}\` what is already in`,
				rule: 'HRN-60',
			})
		}

		return conclude(
			'proof-not-versioned',
			violations,
			context.files.length,
			'file(s)',
		)
	},
}

const CONFIG_SCHEMA = /^(apps\/[^/]+)\/(?:.+\/)?config\.schema\.ts$/
const EXAMPLE = '.env.example'

/**
 * `PRJ-24` — an application that reads its configuration from the environment
 * ships a `.env.example`.
 *
 * `.env.*` in a `.gitignore` takes the example with the secrets, and nobody
 * notices: it is on the disk of who wrote it. The next person clones a project
 * that does not say what it needs. The example is the application's own or the
 * root's; only its presence is read, never what an environment file holds.
 */
export const environmentExampleVersioned: Check = {
	id: 'env-example-versioned',
	rules: [
		'PRJ-24',
	],
	run(context: CheckContext) {
		const apps = [
			...new Set(
				context.files.flatMap((file) => CONFIG_SCHEMA.exec(file)?.[1] ?? []),
			),
		]
		const hasRootExample = context.files.includes(EXAMPLE)
		const violations: Violation[] = apps
			.filter(
				(app) =>
					!hasRootExample && !context.files.includes(`${app}/${EXAMPLE}`),
			)
			.map((app) => {
				const left = [
					EXAMPLE,
					`${app}/${EXAMPLE}`,
				].find((file) => existsSync(join(context.workingDirectory, file)))

				return {
					file: left ?? `${app}/${EXAMPLE}`,
					message: left
						? `${app} declares a config schema and ${left} is on the disk but not in the repository — .gitignore leaves it out with the secrets: add \`!${EXAMPLE}\` after \`.env.*\``
						: `${app} declares a config schema and no ${EXAMPLE} says what to fill in — write one, the names with no secret, at the root or in the app`,
					rule: 'PRJ-24',
				}
			})

		return conclude(
			'env-example-versioned',
			violations,
			apps.length,
			'app(s) with a config schema',
		)
	},
}
