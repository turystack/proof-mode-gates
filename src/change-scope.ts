import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { isBusinessFile, matchesGlob } from '@/business-scope.js'
import { defaultBranch } from '@/contract-freeze.js'
import { coverageScopeIn } from '@/coverage-scope.js'
import { endToEndLinks } from '@/e2e-links.js'
import { linksOf } from '@/module-links.js'
import { readsTests } from '@/run.js'
import { forkOf, mergeBase } from '@/run-commands.js'
import { readRun, runPath } from '@/run-model.js'
import { passedBy, type Selection, selectorOf } from '@/test-selection.js'
import type { CheckContext } from '@/types.js'
import {
	digestOf,
	digestsOf,
	keyFilesOf,
	keyOf,
	type PendingRecord,
	recall,
	unseenIn,
	writesOf,
} from '@/unit-memory.js'

import { isGenerated } from '@/checks/generated-untouched.js'
import { manifestOf, packageDirs } from '@/checks/project-root.js'
import { isTestFile } from '@/checks/project-source.js'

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

/** A package and the tests the unit rung runs in it. */
export type UnitFiles = PackageFiles & {
	/** The changed files that called for each test. */
	calledBy: Map<string, string[]>
	/** What it is remembered by, once green. */
	pending: PendingRecord
	/** The changed files left to `vitest related`: no name ties them to a test. */
	related: string[]
	/** What was green before, when only what differs from it is tested. */
	since?: {
		at: string
		/** How many of the changed files are the same as then. */
		same: number
	}
	tests: string[]
}

/** A package whose tests were green on what is on the disk now. */
export type ProvedPackage = {
	at: string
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
	/** The changed generated files no test was found for. */
	generated: string[]
	/** Changed code of no package and no `tsconfig.json` of its own: no rung but Biome reads it. */
	outside: string[]
	/** The packages whose unit tests were green already on this very content. */
	proved: ProvedPackage[]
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
	/** Per package, the tests of what changed since they were last green. */
	unit: UnitFiles[]
	/** What put the memory of a package aside: a changed file no selection reads. */
	unread: {
		files: string[]
		package: WorkspacePackage
	}[]
	/** The changed files no test was found for: modules, and what no selection reads. */
	untested: string[]
	/** The E2E of the touched screens that take captures. */
	visual: PackageFiles[]
	/** The modules with no test that too many tests stand behind: none of those was chosen for it. */
	wide: {
		module: string
		tests: number
	}[]
}

export type ScopeOptions = {
	/** Whether a file is this run's to answer for; every one when absent. */
	answers?: (file: string) => boolean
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
const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const COMPILED = /\.(?:[cm]?[jt]sx?|json)$/
const BIOME_CONFIG = /(?:^|\/)biome\.jsonc?$/
const ROOT_CONFIG =
	/^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|yarn\.lock|\.npmrc|tsconfig[^/]*\.json|vitest\.[^/]+)$/
const EVIDENCE_TAG = '@evidence'
/** What no unit test reads the content of: text, style, picture and font. */
const INERT =
	/\.(?:avif|css|gif|ico|jpe?g|less|mdx?|otf|png|sass|scss|svg|ttf|webp|woff2?)$/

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

	return compiled && inFolder && !isApart(inner)
}

/** The E2E of a package, and what is no source of it: `.github`, `.board`. */
const isApart = (inner: string) =>
	inner.startsWith('e2e/') || inner.startsWith('.')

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

/**
 * The unit tests of the change, package by package: chosen from what differs
 * from the last green of each, and from everything that changed when it has none.
 */
async function unitScope(
	context: CheckContext,
	{
		all,
		answers = () => true,
		base,
		changed,
		held,
		ownerOf,
		packages,
		upstreamOf,
	}: {
		all: WorkspacePackage[]
		answers?: (file: string) => boolean
		base: ChangeBase
		changed: string[]
		held: WorkspacePackage[]
		ownerOf: (file: string) => string | undefined
		packages: WorkspacePackage[]
		upstreamOf: (dir: string) => Set<string>
	},
): Promise<
	Pick<
		RunScope,
		'generated' | 'proved' | 'unit' | 'unread' | 'untested' | 'wide'
	>
> {
	const { workingDirectory } = context
	const innerOf = (file: string) => inside(ownerOf(file) ?? '', file)
	const isSource = (file: string) =>
		ownerOf(file) !== undefined && isImportable(innerOf(file))
	/** Whether a green can depend on what the file holds. */
	const counts = (file: string) => {
		const isOwned = ownerOf(file) !== undefined

		return isOwned && !isApart(innerOf(file)) && !INERT.test(file)
	}
	const selector = selectorOf(context, {
		innerOf,
		isSource,
		links: linksOf(context, all, ownerOf, isSource),
		ownerOf,
		sha: base.sha,
	})
	// Before any of them is read: a later edit is then seen as one.
	const writes = await writesOf(workingDirectory, changed.filter(counts))
	const digests = await digestsOf(workingDirectory, changed.filter(counts))
	const unit: UnitFiles[] = []
	const proved: ProvedPackage[] = []
	const unread: RunScope['unread'] = []
	const called = new Set<string>()
	const wide = new Map<string, number>()
	const note = ({ related, tests, wide: unfollowed }: Selection) => {
		for (const [module, count] of unfollowed) {
			wide.set(module, count)
		}

		for (const file of [
			...related,
			...[
				...tests.values(),
			].flat(),
		]) {
			called.add(file)
		}
	}

	for (const entry of packages) {
		const { dir } = entry
		const keyFiles = await keyFilesOf(context, entry)
		const key = await keyOf(workingDirectory, keyFiles)
		const last = await recall(workingDirectory, dir, base.sha, key)
		const read = {
			...digests,
		}
		const back: string[] = []

		// A file that went back to the base changed since that green all the same.
		for (const file of Object.keys(last?.files ?? {})) {
			const isListed = file in read

			if (!isListed && answers(file)) {
				Object.assign(
					writes,
					await writesOf(workingDirectory, [
						file,
					]),
				)
				read[file] = await digestOf(workingDirectory, file)

				if (read[file] !== last?.files[file]) {
					back.push(file)
				}
			}
		}

		const everything = [
			...changed,
			...back,
		]
		const different = everything.filter(
			(file) => counts(file) && read[file] !== last?.files[file],
		)
		const upstream = upstreamOf(dir)
		const opaque = last
			? different.filter((file) => {
					const owner = ownerOf(file) ?? ''
					const reaches = owner === dir || upstream.has(owner)

					return reaches && !COMPILED.test(file) && innerOf(file).includes('/')
				})
			: []
		const whole = await selector.select(entry, everything)
		const isPartial = last !== undefined && opaque.length === 0
		const selection = isPartial
			? await selector.select(
					entry,
					different,
					Object.fromEntries(
						Object.keys(last.files).map((file) => [
							file,
							last.passes[file] ?? [],
						]),
					),
				)
			: whole

		note(whole)
		note(selection)

		const tests = [
			...selection.tests.keys(),
		].sort()
		const files = [
			...tests,
			...selection.related,
		]

		if (opaque.length > 0) {
			unread.push({
				files: opaque,
				package: entry,
			})
		}

		const owed: string[] = []

		for (const file of readsTests(entry) ? [] : changed) {
			const isOwn = ownerOf(file) === dir && isSource(file)

			const isWritten = isOwn && !isGenerated(file)

			if (isWritten && (await selector.isTestable(file))) {
				owed.push(file)
			}
		}

		// With no script to run them, a changed module is not tested, and the rung says so.
		if (files.length === 0 && owed.length === 0) {
			if (isPartial && whole.tests.size + whole.related.length > 0) {
				proved.push({
					at: last.at,
					package: entry,
				})
			}

			continue
		}

		// Set aside, a green says nothing any more of the files of others either.
		const kept = isPartial ? last : undefined
		const passes: Record<string, string[]> = {
			...kept?.passes,
		}
		const beside = unique([
			...Object.keys(kept?.files ?? {}),
			...context.changed.filter(counts),
		]).filter((file) => !(file in read))

		for (const file of Object.keys(read)) {
			const isModule = CODE.test(file) && context.files.includes(file)

			delete passes[file]

			const passed = isModule ? passedBy(await context.read(file)) : []

			if (passed.length > 0) {
				passes[file] = passed
			}
		}

		unit.push({
			calledBy: selection.tests,
			files,
			package: entry,
			pending: {
				at: '',
				base: base.sha,
				dir,
				files: {
					...(await unseenIn(workingDirectory, beside, kept?.files ?? {})),
					...read,
				},
				key,
				keyFiles,
				passes,
				read,
				writes,
			},
			related: selection.related,
			...(isPartial
				? {
						since: {
							at: last.at,
							same: Object.keys(read).length - different.length,
						},
					}
				: {}),
			tests,
		})
	}

	const generated: string[] = []
	const untested: string[] = []

	for (const file of changed) {
		const isHeld = held.some(({ dir }) => dir === ownerOf(file))

		if (isHeld && !called.has(file)) {
			// A migration, a configuration: no name ties a test to one.
			const isOwed = isSource(file)
				? await selector.isTestable(file)
				: counts(file) && !TEST.test(file) && !ROOT_CONFIG.test(file)

			if (isOwed) {
				const list = isGenerated(file) ? generated : untested

				list.push(file)
			}
		}
	}

	return {
		generated,
		proved,
		unit,
		unread,
		untested,
		wide: [
			...wide,
		]
			.map(([module, tests]) => ({
				module,
				tests,
			}))
			.sort((left, right) => left.module.localeCompare(right.module)),
	}
}

export async function runScope(
	context: CheckContext,
	{
		answers,
		base,
		caseTests = [],
		changed = context.changed,
		holds,
	}: ScopeOptions,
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
	const units = await unitScope(context, {
		all,
		answers,
		base,
		changed,
		held,
		ownerOf,
		packages,
		upstreamOf: (dir) => reached(usedBy(dir), usedBy),
	})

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
		...units,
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
		generated: scope.generated,
		outside: scope.outside,
		proved: scope.proved.map(({ at, package: { name } }) => ({
			at,
			package: name,
		})),
		reach: scope.reach,
		rungs: {
			coverage: files(scope.coverage),
			e2e: files(scope.e2e),
			format: scope.biome,
			lint: scope.biome,
			structure: 'the repository',
			test: files(scope.unit),
			typecheck: [
				...names(scope.typecheck.packages),
				...scope.typecheck.projects,
			],
			visual: files(scope.visual),
		},
		unlinked: scope.unlinked,
		untested: scope.untested,
		wide: scope.wide,
	}
}

/** What the run did not read and says so, one line each. */
export function scopeNotes(scope: RunScope): string[] {
	return [
		...scope.unread.map(
			({ files, package: { name } }) =>
				`${name}: its last green was set aside, everything it changed is tested — ${files.join(', ')} changed, and no name ties it to a test`,
		),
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
