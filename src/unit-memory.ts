import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

import type { WorkspacePackage } from '@/change-scope.js'
import { writeWhole } from '@/run-model.js'
import type { CheckContext } from '@/types.js'

import { resolveImport } from '@/checks/contracts.js'
import { scan } from '@/checks/source.js'

/**
 * What the unit tests of each package were last green on: the content of every
 * changed file of that run. The next run tests only what differs from it.
 *
 * It lives in `node_modules/.cache`, never in the repository: it speaks of one
 * disk, and an install from nothing takes it away. Losing it costs a longer
 * run, and never a wrong green.
 */

/** Bump it when a record, or how a test is chosen, means something else. */
export const UNIT_MEMORY_SCHEMA = 'turystack.unit-memory/1'

/** The digest of a file whose content then is not known: it equals none. */
export const UNSEEN = ''

const DIRECTORY = 'node_modules/.cache/turystack-proof'
/** Works with other bases kept beside this one. */
const KEPT = 8

/** The digest of each file; `null` for one that is not there, `UNSEEN` for one nobody answered for. */
export type Digests = Record<string, string | null>

export type UnitRecord = {
	/** When those tests were green. */
	at: string
	/** The commit the changes were measured from. */
	base: string
	files: Digests
	/** What changes the meaning of a green: dependencies, configuration, Node. */
	key: string
	/** What each barrel among the files passed on. */
	passes: Record<string, string[]>
}

/** A record to be, taken before the tests run. */
export type PendingRecord = UnitRecord & {
	dir: string
	/** The files behind `key`. */
	keyFiles: string[]
	/** The digests this run read, and is good for only while they hold. */
	read: Digests
	/** When each of them was last written: an edit undone leaves the digest as it was. */
	writes: Writes
}

/** When each file was last written. */
export type Writes = Record<string, number | undefined>

const fileOf = (workingDirectory: string, dir: string) =>
	join(
		workingDirectory,
		DIRECTORY,
		`unit-${dir === '' ? 'root' : encodeURIComponent(dir)}.json`,
	)

export async function digestOf(
	workingDirectory: string,
	file: string,
): Promise<string | null> {
	try {
		return createHash('sha256')
			.update(await readFile(resolve(workingDirectory, file)))
			.digest('hex')
	} catch {
		return null
	}
}

export async function digestsOf(
	workingDirectory: string,
	files: string[],
): Promise<Digests> {
	const digests: Digests = {}

	for (const file of files) {
		digests[file] = await digestOf(workingDirectory, file)
	}

	return digests
}

export async function writesOf(
	workingDirectory: string,
	files: string[],
): Promise<Writes> {
	const writes: Writes = {}

	for (const file of files) {
		writes[file] = await stat(resolve(workingDirectory, file)).then(
			({ mtimeMs }) => mtimeMs,
			() => undefined,
		)
	}

	return writes
}

const ROOT_FILES =
	/^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|tsconfig[^/]*\.json|vitest\.[^/]+)$/
const CONFIGURATION = /^(?:vitest\..+|vite\.config\..+)$/
const READ_AT_TOP = /\.(?:[cm]?[jt]sx?|json)$/

/** What is installed, which the lockfile of the repository may be ahead of. */
const INSTALLED = [
	'node_modules/.package-lock.json',
	'node_modules/.pnpm/lock.yaml',
]

/**
 * The files a green depends on without being tested: the lockfile, what is
 * installed and the root's configuration, what sits at the top of the package, and what its
 * Vitest configuration names (a setup, a shared configuration).
 */
export async function keyFilesOf(
	context: CheckContext,
	{ dir }: WorkspacePackage,
): Promise<string[]> {
	const known = new Set(context.files)
	const prefix = dir === '' ? '' : `${dir}/`
	const top = context.files.filter((file) => {
		const inner = file.slice(prefix.length)
		const isHere = file.startsWith(prefix) && !inner.includes('/')

		return isHere && READ_AT_TOP.test(inner)
	})
	const named = new Set(
		top.filter((file) => CONFIGURATION.test(file.slice(prefix.length))),
	)

	for (const file of named) {
		// What a setup of the source imports is source, tested as such.
		const isSource = file.startsWith(`${prefix}src/`)
		const source = isSource ? '' : await context.read(file)

		for (const { text } of scan(source).literals) {
			const written = text.slice(1, -1)
			const path = resolveImport(
				file,
				written.startsWith('.') ? written : `./${written}`,
			)
			const found = [
				path,
				`${path}.ts`,
				path.replace(/\.js$/, '.ts'),
			].find((candidate) => known.has(candidate))

			if (found) {
				named.add(found)
			}
		}
	}

	return [
		...new Set([
			...context.files.filter((file) => ROOT_FILES.test(file)),
			...INSTALLED,
			...top,
			...named,
		]),
	].sort()
}

export async function keyOf(
	workingDirectory: string,
	files: string[],
): Promise<string> {
	return createHash('sha256')
		.update(
			JSON.stringify([
				UNIT_MEMORY_SCHEMA,
				process.versions.node.split('.')[0],
				await digestsOf(workingDirectory, files),
			]),
		)
		.digest('hex')
}

function isRecord(value: unknown): value is UnitRecord {
	const record = (value ?? {}) as Partial<UnitRecord>

	return (
		typeof record.at === 'string' &&
		typeof record.base === 'string' &&
		typeof record.key === 'string' &&
		typeof record.files === 'object' &&
		record.files !== null &&
		typeof record.passes === 'object' &&
		record.passes !== null
	)
}

/** An unreadable memory is an empty one: everything that changed runs. */
async function recordsOf(file: string): Promise<UnitRecord[]> {
	try {
		const { records, schema } = JSON.parse(await readFile(file, 'utf8')) as {
			records?: unknown
			schema?: unknown
		}

		return schema === UNIT_MEMORY_SCHEMA && Array.isArray(records)
			? records.filter(isRecord)
			: []
	} catch {
		return []
	}
}

/** What this package was last green on, from this base and with this key. */
export async function recall(
	workingDirectory: string,
	dir: string,
	base: string,
	key: string,
): Promise<UnitRecord | undefined> {
	const records = await recordsOf(fileOf(workingDirectory, dir))

	return records.find((record) => record.base === base && record.key === key)
}

/**
 * The digests of the files this run does not answer for: one that is not what it
 * was green on is unseen from then on, for these tests ran beside another content.
 */
export async function unseenIn(
	workingDirectory: string,
	files: string[],
	known: Digests,
): Promise<Digests> {
	const now = await digestsOf(workingDirectory, files)

	return Object.fromEntries(
		files.map((file) => [
			file,
			now[file] === known[file] ? now[file] : UNSEEN,
		]),
	)
}

/**
 * Keeps a green, unless what it read changed while the tests ran: nobody knows
 * then which content they saw. Returns whether it was kept.
 */
export async function remember(
	workingDirectory: string,
	{ dir, keyFiles, read, writes, ...record }: PendingRecord,
): Promise<boolean> {
	const files = Object.keys(read)
	const now = await digestsOf(workingDirectory, files)
	const written = await writesOf(workingDirectory, files)
	const moved = files.some(
		(file) => now[file] !== read[file] || written[file] !== writes[file],
	)

	if (moved || (await keyOf(workingDirectory, keyFiles)) !== record.key) {
		return false
	}

	const file = fileOf(workingDirectory, dir)
	const beside = Object.keys(record.files).filter((other) => !(other in read))
	const kept: UnitRecord = {
		...record,
		files: {
			...record.files,
			...(await unseenIn(workingDirectory, beside, record.files)),
		},
	}
	const others = (await recordsOf(file)).filter(
		({ base }) => base !== record.base,
	)

	try {
		await writeWhole(file, {
			records: [
				kept,
				...others,
			].slice(0, KEPT),
			schema: UNIT_MEMORY_SCHEMA,
		})
	} catch {
		// A memory that cannot be written is one the next run does without.
		return false
	}

	return true
}

/** The folder of the memory, for who has to throw it away. */
export const unitMemoryFolder = (workingDirectory: string) =>
	dirname(fileOf(workingDirectory, ''))
