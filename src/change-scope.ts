import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { isBusinessFile, matchesGlob } from '@/business-scope.js'
import { defaultBranch } from '@/contract-freeze.js'
import { coverageScopeIn } from '@/coverage-scope.js'
import { endToEndLinks } from '@/e2e-links.js'
import { forkOf, mergeBase } from '@/run-commands.js'
import { readRun, runPath } from '@/run-model.js'
import type { CheckContext } from '@/types.js'

import { manifestOf, packageDirs } from '@/checks/project-root.js'
import { isTestFile } from '@/checks/project-source.js'
import { codeOf, importsOf } from '@/checks/source.js'

/**
 * What a run reads: what the work changed since its base, and what depends on
 * it (`DLV-6`). An agent never proves the whole project; the pipeline
 * does. What a rung could not reach is named here, never left out in silence.
 */

export type ChangeBase = {
	/** What it was measured from, for the person reading. */
	from: string
	sha: string
}

export type WorkspacePackage = {
	/** From the repository's root; `''` when the root is the only package. */
	dir: string
	name: string
	scripts: Record<string, string>
	/** The folders of the workspace packages it depends on. */
	uses: string[]
}

/** A package and the files a rung hands it, from the repository's root. */
export type PackageFiles = {
	files: string[]
	package: WorkspacePackage
}

export type RunScope = {
	base: ChangeBase
	/** The changed files Biome reads: the format and the lint rungs. */
	biome: string[]
	/** Every changed file, a deleted one included. */
	changed: string[]
	/** The changed business files, by package: what the coverage floor is asked of. */
	coverage: PackageFiles[]
	e2e: PackageFiles[]
	/** Changed code of no package and no `tsconfig.json` of its own: no rung but Biome reads it. */
	outside: string[]
	/** Changed configuration whose reach is the whole project: the pipeline's. */
	reach: string[]
	/** The changed code no E2E could be tied to. */
	unlinked: string[]
	typecheck: {
		/** Built first: another package reads their declarations. */
		build: WorkspacePackage[]
		packages: WorkspacePackage[]
		/** The folders outside the packages with a `tsconfig.json` of their own. */
		projects: string[]
	}
	/** Per package, its changed modules and those that use what another one changed. */
	unit: PackageFiles[]
	/** The E2E of the touched screens that take captures. */
	visual: PackageFiles[]
}

export type ScopeOptions = {
	base: ChangeBase
	/** The test files the cases of the task name. */
	caseTests?: string[]
	/** The changed files this run answers for; the context's own when absent. */
	changed?: string[]
	/** Whether a package is on the side of the tree this run answers for. */
	holds?: (dir: string) => boolean
}

const BIOME_READS = /\.(?:[cm]?[jt]sx?|jsonc?|css|graphql|gql)$/
const CODE = /\.[cm]?[jt]sx?$/
const COMPILED = /\.(?:[cm]?[jt]sx?|json)$/
const BIOME_CONFIG = /(?:^|\/)biome\.jsonc?$/
const ROOT_CONFIG =
	/^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|yarn\.lock|\.npmrc|tsconfig[^/]*\.json|vitest\.[^/]+)$/
const EVIDENCE_TAG = '@evidence'

const unique = <T>(values: T[]): T[] => [
	...new Set(values),
]

/**
 * What the run is measured from: the ref the person gave, else where each
 * task's run left its base (the oldest, when they differ), else where the
 * branch left the main one. `undefined` when git cannot say.
 */
export async function changeBase(
	workingDirectory: string,
	{
		given,
		tasks = [],
	}: {
		given?: string
		tasks?: string[]
	},
): Promise<ChangeBase | undefined> {
	if (given) {
		const sha = await mergeBase(workingDirectory, given)

		return sha
			? {
					from: `${given} (${sha.slice(0, 7)})`,
					sha,
				}
			: undefined
	}

	let oldest: ChangeBase | undefined

	for (const task of tasks) {
		const read = await readRun(join(workingDirectory, runPath(task)))
		const fork =
			'run' in read ? await forkOf(workingDirectory, read.run) : undefined
		const shared =
			fork && oldest
				? await mergeBase(workingDirectory, fork.sha, oldest.sha)
				: fork?.sha

		if (fork && shared && shared !== oldest?.sha) {
			oldest = {
				from: `the run of ${task}, from ${fork.from}`,
				sha: shared,
			}
		}
	}

	if (oldest) {
		return oldest
	}

	for (const branch of [
		'origin/main',
		await defaultBranch(workingDirectory),
	]) {
		const sha = branch ? await mergeBase(workingDirectory, branch) : undefined

		if (sha) {
			return {
				from: `${branch} (${sha.slice(0, 7)})`,
				sha,
			}
		}
	}

	return undefined
}

/** The globs of the workspace: `pnpm-workspace.yaml`, else the root manifest's `workspaces`. */
async function workspaceGlobs(context: CheckContext): Promise<string[]> {
	const lines = (await context.read('pnpm-workspace.yaml')).split('\n')
	const start = lines.findIndex((line) => /^packages:\s*$/.test(line))
	const globs: string[] = []

	for (const line of start === -1 ? [] : lines.slice(start + 1)) {
		const glob = /^\s*-\s*['"]?([^'"#]+?)['"]?\s*(?:#.*)?$/.exec(line)?.[1]

		if (glob) {
			globs.push(glob)
		} else if (/^\S/.test(line)) {
			break
		}
	}

	if (globs.length > 0) {
		return globs
	}

	const workspaces = (await manifestOf(context, ''))?.workspaces

	return Array.isArray(workspaces) ? workspaces.map(String) : []
}

/** The packages of the workspace; the root alone when there is no workspace. */
export async function workspacePackages(
	context: CheckContext,
): Promise<WorkspacePackage[]> {
	const globs = await workspaceGlobs(context)
	const dirs = packageDirs(context).filter((dir) => {
		const taken = globs.some((glob) => matchesGlob(dir, glob))
		const refused = globs.some(
			(glob) => glob.startsWith('!') && matchesGlob(dir, glob.slice(1)),
		)

		return globs.length === 0 ? dir === '' : dir !== '' && taken && !refused
	})
	const read = await Promise.all(
		dirs.map(async (dir) => {
			const manifest = (await manifestOf(context, dir)) ?? {}

			return {
				dependencies: [
					'dependencies',
					'devDependencies',
					'optionalDependencies',
					'peerDependencies',
				].flatMap((field) => Object.keys(manifest[field] ?? {})),
				dir,
				name: typeof manifest.name === 'string' ? manifest.name : dir,
				scripts: (manifest.scripts ?? {}) as Record<string, string>,
			}
		}),
	)
	const dirOf = new Map(
		read.map(({ dir, name }) => [
			name,
			dir,
		]),
	)

	return read.map(({ dependencies, dir, name, scripts }) => ({
		dir,
		name,
		scripts,
		uses: unique(
			dependencies.flatMap((dependency) => dirOf.get(dependency) ?? []),
		).filter((used) => used !== dir),
	}))
}

/** Every folder reached from these through `next`, themselves included. */
function reached(from: string[], next: (dir: string) => string[]): Set<string> {
	const seen = new Set(from)

	for (const dir of seen) {
		for (const other of next(dir)) {
			seen.add(other)
		}
	}

	return seen
}

const inside = (dir: string, file: string) =>
	dir === '' ? file : file.slice(dir.length + 1)

/**
 * Whether a change of this file can reach another package: its source can; its
 * tests, its E2E, its manifest and its tool configuration cannot.
 */
function spreads(inner: string): boolean {
	return isImportable(inner) && !isTestFile(inner)
}

/** A file a unit test may import. A manifest or a config would make Vitest run every test. */
function isImportable(inner: string): boolean {
	const compiled = COMPILED.test(inner)
	const inFolder = inner.includes('/')
	const isSuite = inner.startsWith('e2e/')

	return compiled && inFolder && !isSuite
}

const DECLARED_VALUE =
	/\bexport\s+(?:default\s+)?(?:abstract\s+|async\s+)?(?:class|const|enum|function\s*\*?|let|var)\s+([\w$]+)/g
const LISTED_VALUES = /\bexport\s*\{([^}]*)\}(?!\s*from\b)/g

/** The values a file declares and exports: a type changes no test, and a re-export is of the file it names. */
export function exportedValues(source: string): string[] {
	const code = codeOf(source)

	return [
		...[
			...code.matchAll(DECLARED_VALUE),
		].map(([, name]) => name),
		...[
			...code.matchAll(LISTED_VALUES),
		].flatMap(([, list]) =>
			list
				.split(',')
				.map((entry) => entry.trim())
				.filter((entry) => entry !== '' && !entry.startsWith('type '))
				.map((entry) => entry.split(/\s+as\s+/).at(-1) ?? ''),
		),
	]
}

/**
 * The files of a package that import, by name, a value a changed file of
 * another one declares. By name because every package is imported whole, through
 * its index: by module, any change would run every test of whoever uses it.
 */
async function usersIn(
	context: CheckContext,
	files: string[],
	exported: Map<string, Set<string>>,
): Promise<string[]> {
	const users: string[] = []

	for (const file of files) {
		const source = await context.read(file)
		const mentions = [
			...exported.keys(),
		].some((name) => source.includes(name))
		const uses =
			mentions &&
			importsOf(source).some(({ imported, module, typeOnly }) => {
				const from = [
					...exported,
				].find(([name]) => module === name || module.startsWith(`${name}/`))

				return !typeOnly && (imported === '*' || from?.[1].has(imported))
					? from !== undefined
					: false
			})

		if (uses) {
			users.push(file)
		}
	}

	return users
}

/** Whether the build this package publishes is missing from the disk. */
async function isUnbuilt(
	context: CheckContext,
	{ dir }: WorkspacePackage,
): Promise<boolean> {
	const manifest = (await manifestOf(context, dir)) ?? {}
	const entry = /dist\/[^"]+\.js/.exec(
		JSON.stringify([
			manifest.main,
			manifest.exports,
		]),
	)?.[0]

	return (
		entry !== undefined &&
		!existsSync(join(context.workingDirectory, dir, entry))
	)
}

/** The folder of the nearest `tsconfig.json` above a file, the root's aside. */
function projectOf(known: Set<string>, file: string): string | undefined {
	const parts = file.split('/').slice(0, -1)

	while (parts.length > 0) {
		const dir = parts.join('/')
		const hasConfig = known.has(`${dir}/tsconfig.json`)

		if (hasConfig) {
			return dir
		}

		parts.pop()
	}

	return undefined
}

function byPackage(
	packages: WorkspacePackage[],
	files: string[],
	ownerOf: (file: string) => string | undefined,
): PackageFiles[] {
	return packages
		.map((entry) => ({
			files: files.filter((file) => ownerOf(file) === entry.dir),
			package: entry,
		}))
		.filter((entry) => entry.files.length > 0)
}

export async function runScope(
	context: CheckContext,
	{ base, caseTests = [], changed = context.changed, holds }: ScopeOptions,
): Promise<RunScope> {
	const known = new Set(context.files)
	const present = changed.filter((file) => known.has(file))
	const all = await workspacePackages(context)
	const packageAt = new Map(
		all.map((entry) => [
			entry.dir,
			entry,
		]),
	)
	const nearestFirst = [
		...all,
	].sort((left, right) => right.dir.length - left.dir.length)
	const ownerOf = (file: string) =>
		nearestFirst.find(({ dir }) => dir === '' || file.startsWith(`${dir}/`))
			?.dir
	const held = all.filter(({ dir }) => holds?.(dir) ?? true)
	const usersOf = (dir: string) =>
		all.filter(({ uses }) => uses.includes(dir)).map((entry) => entry.dir)
	const usedBy = (dir: string) => packageAt.get(dir)?.uses ?? []
	const compiled = changed.filter(
		(file) => COMPILED.test(file) && !BIOME_CONFIG.test(file),
	)
	const spreading = compiled.filter((file) => {
		const owner = ownerOf(file)

		return owner !== undefined && spreads(inside(owner, file))
	})
	const affected = new Set([
		...compiled.flatMap((file) => ownerOf(file) ?? []),
		...reached(
			spreading.flatMap((file) => ownerOf(file) ?? []),
			usersOf,
		),
	])
	const packages = held.filter(({ dir }) => affected.has(dir))
	const read = packages.map(({ dir }) => dir)
	const needed = reached(read, usedBy)
	const build: WorkspacePackage[] = []

	for (const entry of all) {
		const isUsed = packages.some(({ dir, uses }) => {
			const throughOthers = reached(uses, usedBy)

			return dir !== entry.dir && throughOthers.has(entry.dir)
		})
		const canBuild = 'build' in entry.scripts
		const stale =
			affected.has(entry.dir) ||
			(needed.has(entry.dir) && (await isUnbuilt(context, entry)))

		if (canBuild && isUsed && stale) {
			build.push(entry)
		}
	}

	const loose = present.filter(
		(file) => CODE.test(file) && ownerOf(file) === undefined,
	)
	const exported = new Map<string, Set<string>>()

	for (const file of spreading) {
		const owner = packageAt.get(ownerOf(file) ?? '')
		const values = CODE.test(file)
			? exportedValues(await context.read(file))
			: []

		if (owner && values.length > 0) {
			exported.set(
				owner.name,
				new Set([
					...(exported.get(owner.name) ?? []),
					...values,
				]),
			)
		}
	}

	const unit: PackageFiles[] = []

	for (const entry of packages) {
		const upstream = new Map(
			[
				...exported,
			].filter(([name]) =>
				entry.uses.some((dir) => packageAt.get(dir)?.name === name),
			),
		)
		const own = context.files.filter((file) => ownerOf(file) === entry.dir)
		const users =
			upstream.size > 0
				? await usersIn(
						context,
						own.filter(
							(file) =>
								CODE.test(file) && isImportable(inside(entry.dir, file)),
						),
						upstream,
					)
				: []
		const files = unique([
			...present.filter((file) => {
				const isOwn = ownerOf(file) === entry.dir

				return isOwn && isImportable(inside(entry.dir, file))
			}),
			...users,
		])

		if (files.length > 0) {
			unit.push({
				files,
				package: entry,
			})
		}
	}

	const exempt = new Map<string, string[]>()
	const business = present.filter((file) => {
		const owner = ownerOf(file)
		const counts = isBusinessFile(file)

		if (!counts || owner === undefined) {
			return false
		}

		const excluded =
			exempt.get(owner) ??
			coverageScopeIn(join(context.workingDirectory, owner), owner).exclude

		exempt.set(owner, excluded)

		return !excluded.includes(inside(owner, file))
	})
	const { files: endToEnd, unlinked } = await endToEndLinks(
		context,
		changed.filter((file) => ownerOf(file) !== undefined),
		caseTests,
	)
	const suites = byPackage(held, endToEnd, ownerOf)
	const visual: PackageFiles[] = []

	for (const { files, package: entry } of suites) {
		const captured: string[] = []

		for (const file of files) {
			const source = await context.read(file)
			const takesCaptures = source.includes(EVIDENCE_TAG)

			if (takesCaptures) {
				captured.push(file)
			}
		}

		if (captured.length > 0) {
			visual.push({
				files: captured,
				package: entry,
			})
		}
	}

	return {
		base,
		biome: present.filter((file) => BIOME_READS.test(file)),
		changed,
		coverage: byPackage(packages, business, ownerOf),
		e2e: suites,
		outside: loose.filter((file) => projectOf(known, file) === undefined),
		reach: changed.filter((file) => {
			const isRootConfig = ROOT_CONFIG.test(file)
			const isBiomeConfig = BIOME_CONFIG.test(file)

			return isRootConfig || isBiomeConfig
		}),
		typecheck: {
			build,
			packages,
			projects: unique(loose.flatMap((file) => projectOf(known, file) ?? [])),
		},
		unit,
		unlinked,
		visual,
	}
}

/** What the report keeps: the base, what changed, and what each rung read. */
export function scopeRecord(scope: RunScope): Record<string, unknown> {
	const files = (entries: PackageFiles[]) =>
		entries.flatMap((entry) => entry.files)
	const names = (entries: WorkspacePackage[]) => entries.map(({ name }) => name)

	return {
		base: scope.base,
		changed: scope.changed,
		outside: scope.outside,
		reach: scope.reach,
		rungs: {
			coverage: files(scope.coverage),
			e2e: files(scope.e2e),
			format: scope.biome,
			lint: scope.biome,
			structure: 'the repository',
			test: names(scope.unit.map((entry) => entry.package)),
			typecheck: [
				...names(scope.typecheck.packages),
				...scope.typecheck.projects,
			],
			visual: files(scope.visual),
		},
		unlinked: scope.unlinked,
	}
}

/** What the run did not read and says so, one line each. */
export function scopeNotes(scope: RunScope): string[] {
	return [
		...scope.reach.map(
			(file) =>
				`${file} reaches the whole project — the pipeline reads that far, not this run`,
		),
		...scope.outside.map(
			(file) =>
				`${file} belongs to no package and has no tsconfig.json of its own — only format and lint read it here`,
		),
	]
}
