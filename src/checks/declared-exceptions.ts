import type { CheckContext, CheckResult } from '@/types.js'

/**
 * The exceptions a project declares, in the root `package.json`:
 *
 * `turystack.exceptions: [{ "gates": ["…"], "path": "…", "reason": "…" }]`
 *
 * A law has cases it did not foresee, and until now each was either code bent
 * to please a gate or a red everyone learned to ignore. An exception is one
 * file or folder, for the gates it names, with the reason somebody gave. It
 * never hides: the gate's summary counts what it kept, and the entry becomes a
 * finding the day it keeps nothing, cannot be read, or names a gate that
 * accepts none.
 */

const DECISIONS_FILE = 'package.json'

/** What nobody may set aside: a leaked secret and an unauthenticated write have no good reason. */
const NEVER_EXCEPTED = new Set([
	'no-storage-credential',
	'secret-scan',
	'webhook-signature',
])

type DeclaredException = {
	gates: string[]
	path: string
}

export type DeclaredExceptions = {
	entries: DeclaredException[]
	/** Every file of the project, to tell what a check left unread. */
	files: readonly string[]
	problems: string[]
}

function recordOf(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object'
		? (value as Record<string, unknown>)
		: {}
}

function textOf(value: unknown): string {
	return typeof value === 'string' ? value.trim() : ''
}

function isUnder(file: string, path: string): boolean {
	return file === path || file.startsWith(`${path}/`)
}

/** What the root manifest declares; nothing without a manifest. */
export async function declaredExceptions(
	context: CheckContext,
): Promise<DeclaredExceptions> {
	const declared: DeclaredExceptions = {
		entries: [],
		files: context.files,
		problems: [],
	}

	if (!context.files.includes(DECISIONS_FILE)) {
		return declared
	}

	let manifest: Record<string, unknown>

	try {
		manifest = recordOf(JSON.parse(await context.read(DECISIONS_FILE)))
	} catch {
		return declared
	}

	const list = recordOf(manifest.turystack).exceptions

	if (list === undefined) {
		return declared
	}

	if (!Array.isArray(list)) {
		declared.problems.push(
			'turystack.exceptions is not a list of { gates, path, reason }',
		)

		return declared
	}

	for (const entry of list) {
		const record = recordOf(entry)
		const gates = Array.isArray(record.gates)
			? record.gates.map(textOf).filter((gate) => gate !== '')
			: []
		const path = textOf(record.path).replace(/^\.?\/+|\/+$/g, '')
		const complete =
			gates.length > 0 && path !== '' && textOf(record.reason) !== ''

		if (!complete) {
			declared.problems.push(
				`turystack.exceptions: ${JSON.stringify(entry)} is not honoured — an exception names its gates, the path and the reason`,
			)
			continue
		}

		const refused = gates.filter((gate) => NEVER_EXCEPTED.has(gate))

		if (refused.length > 0) {
			declared.problems.push(
				`turystack.exceptions: gate:${refused.join(', gate:')} accepts no exception ("${path}")`,
			)
			continue
		}

		declared.entries.push({
			gates,
			path,
		})
	}

	return declared
}

/**
 * One gate's result with its declared exceptions set aside, counted and kept
 * honest. An entry outlived what it kept only when this run read everything
 * under its path: a check that reads what changed says nothing of the rest.
 */
export function applyExceptions(
	{ onlyRead, ...result }: CheckResult,
	declared: DeclaredExceptions,
	rule: string,
): CheckResult {
	const entries = declared.entries.filter((entry) =>
		entry.gates.includes(result.id),
	)
	const concerned = entries.length > 0 && result.state !== 'skipped'

	if (!concerned) {
		return result
	}

	const found = result.violations.filter(
		({ file }) => !entries.some((entry) => isUnder(file, entry.path)),
	)
	const wasRead = (entry: DeclaredException) =>
		onlyRead === undefined ||
		declared.files.every(
			(file) => !isUnder(file, entry.path) || onlyRead.includes(file),
		)
	const outlived = entries.filter(
		(entry) =>
			!result.violations.some(({ file }) => isUnder(file, entry.path)) &&
			wasRead(entry),
	)
	const kept = result.violations.length - found.length

	if (kept === 0 && outlived.length === 0) {
		return result
	}

	const violations = [
		...found,
		...outlived.map((entry) => ({
			file: DECISIONS_FILE,
			message: `turystack.exceptions: "${entry.path}" has nothing left for gate:${result.id} to keep — the exception outlived what it kept; remove it`,
			rule,
		})),
	]
	const aside = kept > 0 ? ` · ${kept} kept by turystack.exceptions` : ''

	return {
		...result,
		state: violations.length === 0 ? 'pass' : 'fail',
		summary:
			violations.length === 0
				? `nothing left to report${aside}`
				: `${violations.length} finding(s)${aside}`,
		violations,
	}
}
