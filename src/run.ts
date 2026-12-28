import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

import type { Part } from '@/board-model.js'
import { LADDER } from '@/ladder.js'
import { PART_RULES } from '@/parts.js'
import type { CheckResult, Rung, RungResult } from '@/types.js'
import { isUnwalked, walk } from '@/walk.js'

const exec = promisify(execFile)

/**
 * Node kills a command whose output passes `maxBuffer` — 1 MB by default, less
 * than a monorepo's test run prints — and reports it as failed.
 */
const OUTPUT_LIMIT = 256 * 1024 * 1024

/**
 * Which package script each rung runs, in order of preference.
 *
 * The runner deliberately does not know project-specific commands — the
 * scaffold already writes these scripts, so the runner contributes the three
 * things a chain of `&&` cannot: order it can explain, a rung that is *absent*
 * rather than green, and the raw output captured into the report.
 */
export const RUNG_SCRIPTS: Record<string, string[]> = {
	coverage: [
		'test:coverage',
	],
	e2e: [
		'test:e2e',
	],
	format: [
		'format',
	],
	lint: [
		'check',
		'lint',
	],
	structure: [],
	test: [
		'test',
	],
	typecheck: [
		'typecheck',
	],
	visual: [
		'test:visual',
		'test:e2e:visual',
	],
}

export type RunOutcome = {
	raw: Record<string, string>
	results: RungResult[]
}

/** The side of the tree a part works on, as the project's scripts name it. */
const SIDE: Record<Part, string> = {
	backend: 'backend',
	contract: 'backend',
	e2e: 'e2e',
	frontend: 'frontend',
	'frontend-draft': 'frontend',
}

/**
 * The script of a rung. A part prefers the project's narrower one
 * (`test:backend`, `typecheck:frontend`, the API's own `api:e2e`), so the code
 * the other agent is still writing does not turn it red.
 */
export function resolveScript(
	rung: string,
	scripts: Record<string, string>,
	part?: Part,
): string | undefined {
	const whole = RUNG_SCRIPTS[rung] ?? []
	const narrow = part ? whole.map((name) => `${name}:${SIDE[part]}`) : []
	const api = part === 'backend' && rung === 'e2e' ? 'api:e2e' : undefined

	return [
		...(api
			? [
					api,
				]
			: []),
		...narrow,
		...whole,
	].find((name) => name in scripts)
}

export async function readScripts(
	workingDirectory: string,
): Promise<Record<string, string>> {
	try {
		const manifest = JSON.parse(
			await readFile(resolve(workingDirectory, 'package.json'), 'utf8'),
		) as {
			scripts?: Record<string, string>
		}

		return manifest.scripts ?? {}
	} catch {
		return {}
	}
}

/** Each file and the digest of what it holds: git's own list, or the disk's outside a repository. */
async function snapshot(
	workingDirectory: string,
): Promise<Map<string, string>> {
	const { stdout } = await exec(
		'git',
		[
			'ls-files',
			'--cached',
			'--others',
			'--exclude-standard',
		],
		{
			cwd: workingDirectory,
			maxBuffer: OUTPUT_LIMIT,
		},
	).catch(() => ({
		stdout: '',
	}))
	const listed = stdout
		.split('\n')
		.filter((file) => file !== '' && !isUnwalked(file))
	const files = listed.length > 0 ? listed : await walk(workingDirectory)
	const digests = new Map<string, string>()

	for (const file of files) {
		const contents = await readFile(resolve(workingDirectory, file)).catch(
			() => undefined,
		)

		if (contents) {
			digests.set(file, createHash('sha256').update(contents).digest('hex'))
		}
	}

	return digests
}

/**
 * `format` is the only rung that changes files, so passing it means two things:
 * the formatter ran, and it had nothing to do.
 *
 * The files are compared before and after rather than with
 * `git diff --exit-code`, because a developer's tree is legitimately dirty
 * while they work. What the rung is asking is not "is anything uncommitted" —
 * it is "did the formatter rewrite something". Contents, not `git status`: a
 * file already modified stays `M` when the formatter rewrites it. And a
 * formatter that did not run formatted nothing, which is not the same as
 * having nothing to do.
 */
async function format(
	workingDirectory: string,
	runner: string,
	script: string,
): Promise<{
	output: string
	rewritten: string[]
	ran: boolean
}> {
	const before = await snapshot(workingDirectory)

	try {
		await exec(
			runner,
			[
				'run',
				script,
			],
			{
				cwd: workingDirectory,
				maxBuffer: OUTPUT_LIMIT,
			},
		)
	} catch (error) {
		return {
			output: outputOf(error),
			ran: false,
			rewritten: [],
		}
	}

	const after = await snapshot(workingDirectory)
	const rewritten = [
		...after,
	]
		.filter(([file, digest]) => before.get(file) !== digest)
		.map(([file]) => file)

	return {
		output: rewritten.join('\n'),
		ran: true,
		rewritten,
	}
}

/** What a command that failed printed, or why it never started. */
function outputOf(error: unknown): string {
	const failure = error as Error & {
		stderr?: string
		stdout?: string
	}
	const printed = `${failure.stdout ?? ''}${failure.stderr ?? ''}`.trim()

	return printed === '' ? failure.message : printed
}

/** The rungs that prove a part, in the order of the ladder. */
export function rungsOf(part: Part): Rung[] {
	return LADDER.filter(({ id }) => PART_RULES[part].rungs.includes(id))
}

/** What the structural checks make of their rung, and what it prints. */
export function structureRung(
	rung: Rung,
	checks: CheckResult[],
): {
	raw: string
	result: RungResult
} {
	const failed = checks.filter((check) => check.state === 'fail')
	const pending = checks.filter((check) => check.state === 'pending')

	return {
		raw: checks
			.map(
				(check) =>
					`${check.state.padEnd(8)} gate:${check.id}  ${check.summary}`,
			)
			.join('\n'),
		result: {
			...rung,
			note:
				pending.length > 0
					? `${pending.length} declared check(s) not implemented by this runner — reported as pending, never as passing`
					: undefined,
			result: `${checks.length - failed.length}/${checks.length} checks`,
			state: failed.length > 0 ? 'fail' : 'pass',
		},
	}
}

/** A rung below a red one. */
export function stoppedRung({ command, id, name, proves }: Rung): RungResult {
	return {
		command,
		id,
		name,
		note: 'an earlier rung was red, so this one would report on code that was already rejected',
		proves,
		result: '—',
		state: 'skipped',
	}
}

export async function runLadder(options: {
	workingDirectory: string
	packageManager?: string
	/** Only the rungs that prove this part of a delivery. */
	part?: Part
	structure: () => Promise<CheckResult[]>
}): Promise<RunOutcome> {
	const runner = options.packageManager ?? 'pnpm'
	const scripts = await readScripts(options.workingDirectory)
	const results: RungResult[] = []
	const raw: Record<string, string> = {}
	const { part } = options
	const rungs = part ? rungsOf(part) : LADDER
	let stopped = false

	for (const rung of rungs) {
		if (stopped) {
			results.push(stoppedRung(rung))
			continue
		}

		if (rung.id === 'structure') {
			const structure = structureRung(rung, await options.structure())

			raw.structure = structure.raw
			results.push(structure.result)
			stopped = structure.result.state === 'fail'
			continue
		}

		const script = resolveScript(rung.id, scripts, part)

		// A rung with no script is not green. "This project has no e2e" is a fact
		// worth printing; pretending it passed is how a gate becomes decorative.
		if (!script) {
			results.push({
				...rung,
				note: `no ${RUNG_SCRIPTS[rung.id]?.join(' or ') ?? rung.id} script in package.json`,
				result: 'not configured',
				state: 'skipped',
			})
			continue
		}

		if (rung.id === 'format') {
			const outcome = await format(options.workingDirectory, runner, script)
			const isClean = outcome.ran && outcome.rewritten.length === 0
			raw.format = outcome.output

			results.push({
				...rung,
				command: `${runner} run ${script}, then compare the files`,
				note: outcome.ran
					? isClean
						? undefined
						: 'the formatter changed files, so every diff below it is noise'
					: 'the formatter exited with an error, so nothing says the code is formatted',
				result: outcome.ran
					? `${outcome.rewritten.length} files rewritten`
					: 'failed',
				state: isClean ? 'pass' : 'fail',
			})

			stopped = !isClean
			continue
		}

		try {
			const { stdout } = await exec(
				runner,
				[
					'run',
					script,
				],
				{
					cwd: options.workingDirectory,
					maxBuffer: OUTPUT_LIMIT,
				},
			)
			raw[rung.id] = stdout.trim()

			results.push({
				...rung,
				command: `${runner} run ${script}`,
				result: 'passed',
				state: 'pass',
			})
		} catch (error) {
			raw[rung.id] = outputOf(error)

			results.push({
				...rung,
				command: `${runner} run ${script}`,
				result: 'failed',
				state: 'fail',
			})

			stopped = true
		}
	}

	return {
		raw,
		results,
	}
}
