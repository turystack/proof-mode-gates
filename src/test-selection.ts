import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import type { WorkspacePackage } from '@/change-scope.js'
import { type Links, readModule } from '@/module-links.js'
import type { CheckContext } from '@/types.js'

/**
 * The tests of a change: the changed ones, the one beside each changed module,
 * the one beside each module that uses a value of it, and the ones that import
 * that value themselves. What no name ties to a test is left to
 * `vitest related`, for that file alone.
 */

const exec = promisify(execFile)

const CODE = /\.[cm]?[jt]sx?$/
const DECLARATION = /\.d\.[cm]?ts$/
const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const TEST_ENDINGS = [
	'test',
	'spec',
].flatMap((kind) =>
	[
		'ts',
		'tsx',
		'mts',
		'js',
		'jsx',
		'mjs',
	].map((extension) => `.${kind}.${extension}`),
)
/** What tests stand on: it has no test of its own, and any of them may need it. */
const SUPPORT =
	/(?:^|\/)(?:__fixtures__|__mocks__|fixtures|test|testing|tests)\/|\.(?:fixture|fixtures|setup)\.[cm]?[jt]sx?$/

/**
 * Past this many tests, a module with none of its own is a list of everything,
 * as a table of tables or the index of the texts, and says nothing of one of them.
 */
const WIDE = 20

export type Selection = {
	/** The files `vitest related` is asked about. */
	related: string[]
	/** Each test, with the changed files that called for it. */
	tests: Map<string, string[]>
	/** The modules with no test that too many tests stand behind, and how many: not followed. */
	wide: Map<string, number>
}

export type Selector = {
	/** Changed code that holds a value, or runs, and may owe a test. */
	isTestable: (file: string) => Promise<boolean>
	select: (
		entry: WorkspacePackage,
		changed: string[],
		/** What each barrel passed on when these tests were last green. */
		before?: Record<string, string[] | undefined>,
	) => Promise<Selection>
}

/** What a file passes on, one line each: what a record keeps of a barrel. */
export const passedBy = (source: string): string[] =>
	readModule(source).passes.map(
		({ imported, module, name }) => `${name} ${imported} ${module}`,
	)

/** A file at the base: empty when it was not there, undefined when git cannot say. */
async function atBase(
	workingDirectory: string,
	sha: string,
	file: string,
): Promise<string | undefined> {
	const git = async (...args: string[]) =>
		(
			await exec('git', args, {
				cwd: workingDirectory,
				maxBuffer: 64 * 1024 * 1024,
			})
		).stdout

	try {
		const listed = await git('ls-tree', '--name-only', sha, '--', file)

		return listed.trim() === '' ? '' : await git('show', `${sha}:./${file}`)
	} catch {
		return undefined
	}
}

export function selectorOf(
	context: CheckContext,
	{
		innerOf,
		isSource,
		links,
		ownerOf,
		sha,
	}: {
		/** The path from the file's own package. */
		innerOf: (file: string) => string
		isSource: (file: string) => boolean
		links: Links
		ownerOf: (file: string) => string | undefined
		/** The base: what a barrel passed on before the change. */
		sha: string
	},
): Selector {
	const known = new Set(context.files)
	const bases = new Map<string, Promise<string[] | undefined>>()
	const beyond = new Map<string, Promise<string[]>>()

	const besides = (file: string) =>
		TEST_ENDINGS.map((ending) => `${file.replace(CODE, '')}${ending}`).filter(
			(test) => known.has(test),
		)

	const passedAtBase = (file: string) => {
		const passed =
			bases.get(file) ??
			atBase(context.workingDirectory, sha, file).then((source) =>
				source === undefined ? undefined : passedBy(source),
			)

		bases.set(file, passed)

		return passed
	}

	/**
	 * The names a changed file now takes from another place, which no changed
	 * module answers for. `undefined` when that cannot be told.
	 */
	async function movedNames(
		file: string,
		changed: Set<string>,
		before: string[] | undefined,
	): Promise<string[] | undefined> {
		const { passes } = await links.read(file)

		if (passes.length === 0) {
			return []
		}

		const old = before ?? (await passedAtBase(file))

		if (!old) {
			return undefined
		}

		const current = await Promise.all(
			passes.map(async ({ imported, module, name }) => ({
				line: `${name} ${imported} ${module}`,
				name,
				target: await links.resolve(file, module),
			})),
		)
		const lines = new Set(current.map(({ line }) => line))
		const isLess = old.some((line) => !lines.has(line))
		const moved = current.filter(
			({ line, target }) =>
				!old.includes(line) && !(target && changed.has(target)),
		)

		// A whole module in the place of something else: its names are not written here.
		return isLess && moved.some(({ name }) => name === '*')
			? undefined
			: moved.map(({ name }) => name).filter((name) => name !== '*')
	}

	/** Every name a file passes on, those of a whole module included. */
	async function allPassed(file: string): Promise<string[]> {
		const names: string[] = []

		for (const { module, name } of (await links.read(file)).passes) {
			const target = await links.resolve(file, module)
			const isWhole = name === '*' && target !== undefined

			names.push(
				...(isWhole
					? (await links.read(target)).values
					: [
							name,
						]),
			)
		}

		return names
	}

	/** The values of a file: those it declares, and those others take that no declaration was read for. */
	async function valuesOf(file: string): Promise<string[]> {
		const { passes, types, values } = await links.read(file)
		const isOpen = passes.some(({ name }) => name === '*')
		const named = [
			'*',
			...types,
			...passes.map(({ name }) => name),
		]
		const taken = isOpen
			? []
			: (await links.takenFrom(file)).filter((name) => !named.includes(name))

		return [
			...new Set([
				...values,
				...taken,
			]),
		]
	}

	const nearestOf = (user: string) =>
		TEST.test(user)
			? [
					user,
				]
			: besides(user)

	/**
	 * The tests nearest to a module that has none beside it: its users, then the
	 * users of those, to the first step that finds a test.
	 */
	async function testsBeyond(module: string): Promise<string[]> {
		const found = new Set<string>()
		const seen = new Set([
			module,
		])
		let step = [
			module,
		]

		while (step.length > 0 && found.size === 0) {
			const next: string[] = []

			for (const file of step) {
				const values = await valuesOf(file)
				// One with no value is run by who loads it whole.
				const names =
					values.length > 0
						? values
						: [
								'*',
							]

				for (const user of await links.usersOf(file, names)) {
					const near = nearestOf(user)

					for (const test of near) {
						found.add(test)
					}

					if (near.length === 0 && !seen.has(user)) {
						seen.add(user)
						next.push(user)
					}
				}
			}

			step = next
		}

		return [
			...found,
		]
	}

	/** The tests of who uses these names of a file, a user with none seen through. */
	async function testsAround(
		file: string,
		names: string[],
	): Promise<{
		found: Set<string>
		wide: Map<string, number>
	}> {
		const found = new Set<string>()
		const wide = new Map<string, number>()

		for (const user of names.length > 0
			? await links.usersOf(file, names)
			: []) {
			let near = nearestOf(user)

			if (near.length === 0) {
				const way = beyond.get(user) ?? testsBeyond(user)

				beyond.set(user, way)
				near = await way
			}

			const isWide = near.length > WIDE

			if (isWide) {
				wide.set(user, near.length)
				continue
			}

			for (const test of near) {
				found.add(test)
			}
		}

		return {
			found,
			wide,
		}
	}

	const isSupport = (file: string) => SUPPORT.test(innerOf(file))

	async function isTestable(file: string): Promise<boolean> {
		const isModule = CODE.test(file) && !DECLARATION.test(file)
		const isOther = TEST.test(file) || isSupport(file)

		if (!isModule || isOther || !known.has(file)) {
			return false
		}

		const { isBarrel, types, values } = await links.read(file)

		return values.length > 0 || (!isBarrel && types.length === 0)
	}

	async function select(
		{ dir }: WorkspacePackage,
		changed: string[],
		before: Record<string, string[] | undefined> = {},
	): Promise<Selection> {
		const tests = new Map<string, string[]>()
		const related: string[] = []
		const wide = new Map<string, number>()
		const all = new Set(changed)
		const call = (test: string, file: string) => {
			tests.set(test, [
				...new Set([
					...(tests.get(test) ?? []),
					file,
				]),
			])
		}

		for (const file of changed) {
			const isOwn = ownerOf(file) === dir
			const isHere = known.has(file) && isSource(file)
			const isTest = TEST.test(file)

			if (!isHere || DECLARATION.test(file) || (isTest && !isOwn)) {
				continue
			}

			if (isTest) {
				call(file, file)
				continue
			}

			if (isOwn && (!CODE.test(file) || isSupport(file))) {
				related.push(file)
				continue
			}

			const { isBarrel, types, values } = await links.read(file)
			const moved = await movedNames(file, all, before[file])
			const taken = (await links.takenFrom(file)).filter(
				(name) => !types.includes(name),
			)
			// A type runs nothing; a file that declares neither runs by itself.
			const runsUnnamed =
				values.length === 0 &&
				!isBarrel &&
				taken.some((name) => name !== '*' || types.length === 0)

			if (isOwn && (!moved || runsUnnamed)) {
				related.push(file)
				continue
			}

			for (const test of isOwn ? besides(file) : []) {
				call(test, file)
			}

			const names = [
				...(await valuesOf(file)),
				...(moved ?? (await allPassed(file))),
			]

			const around = await testsAround(file, names)

			for (const test of around.found) {
				if (ownerOf(test) === dir) {
					call(test, file)
				}
			}

			for (const [module, count] of around.wide) {
				wide.set(module, count)
			}
		}

		return {
			related,
			tests,
			wide,
		}
	}

	return {
		isTestable,
		select,
	}
}
