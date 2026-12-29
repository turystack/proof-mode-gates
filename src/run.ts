import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { promisify } from 'node:util'

import type { Part } from '@/board-model.js'
import type {
	PackageFiles,
	RunScope,
	WorkspacePackage,
} from '@/change-scope.js'
import { LADDER } from '@/ladder.js'
import { PART_RULES } from '@/parts.js'
import type { CheckResult, Rung, RungResult } from '@/types.js'

const exec = promisify(execFile)

/**
 * Node kills a command whose output passes `maxBuffer` — 1 MB by default, less
 * than a monorepo's test run prints — and reports it as failed.
 */
const OUTPUT_LIMIT = 256 * 1024 * 1024

/**
 * The script that says a rung is configured, in order of preference: Biome's at
 * the root, the others in each package. What runs is that rung on the change
 * alone (`DLV-6`), so a script is read for its options and never run over
 * everything it covers.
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

export function resolveScript(
	rung: string,
	scripts: Record<string, string>,
): string | undefined {
	return (RUNG_SCRIPTS[rung] ?? []).find((name) => name in scripts)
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

/** Each file and the digest of what it holds. */
async function snapshot(
	workingDirectory: string,
	files: string[],
): Promise<Map<string, string>> {
	const digests = new Map<string, string>()

	for (const file of files) {
		const contents = await readFile(resolve(workingDirectory, file))

		digests.set(file, createHash('sha256').update(contents).digest('hex'))
	}

	return digests
}

/** One command of a rung. */
type Step = {
	args: string[]
	/** The package it runs in; the root when absent. */
	directory?: string
	/** The command as the report writes it, its files counted. */
	shown: string
	/** Business files it measures: with no test run, the floor is not met. */
	measures?: string[]
}

/** What a rung does about this change, decided before anything runs. */
export type RungPlan =
	| {
			/** Nothing for it to prove (`n/a`), or something and no script (`skipped`). */
			note: string
			state: 'n/a' | 'skipped'
	  }
	| {
			/** What it reads: files, or packages. */
			items: string[]
			note?: string
			state: 'runs'
			steps: Step[]
			unit: string
	  }

const count = (items: unknown[], unit: string) => `${items.length} ${unit}`

const nothing = (note: string): RungPlan => ({
	note,
	state: 'n/a',
})

const notConfigured = (rung: string, where: string): RungPlan => ({
	note: `no ${RUNG_SCRIPTS[rung]?.join(' or ') ?? rung} script in ${where}`,
	state: 'skipped',
})

/** An option's glob that names one file: the wildcards of its name are letters of it. */
const literalGlob = (file: string) => file.replace(/[\\*?[\]{}()!+@|]/g, '\\$&')

/** `packages/x, packages/y`, for a note. */
const packagesOf = (entries: PackageFiles[]) =>
	entries.map(({ package: { dir, name } }) => dir || name).join(', ')

function biomePlan(
	rung: 'format' | 'lint',
	scope: RunScope,
	scripts: Record<string, string>,
): RungPlan {
	const files = scope.biome
	const command =
		rung === 'format'
			? [
					'biome',
					'format',
					'--write',
				]
			: [
					'biome',
					'check',
				]

	if (files.length === 0) {
		return nothing('no changed file Biome reads')
	}

	if (!resolveScript(rung, scripts)) {
		return notConfigured(rung, 'package.json')
	}

	return {
		items: files,
		state: 'runs',
		steps: [
			{
				args: [
					'exec',
					...command,
					// A file the project's own configuration leaves out is not an error.
					'--no-errors-on-unmatched',
					...files,
				],
				shown: `${command.join(' ')} <${count(files, 'file(s)')}>`,
			},
		],
		unit: 'file(s)',
	}
}

function typecheckPlan(scope: RunScope): RungPlan {
	const { build, packages, projects } = scope.typecheck
	const ready = packages.filter(({ scripts }) => 'typecheck' in scripts)
	const across = (selected: WorkspacePackage[], script: string): Step => {
		const isRoot = selected.every(({ dir }) => dir === '')

		return {
			args: [
				...(isRoot
					? []
					: [
							'--recursive',
							...selected.flatMap(({ name }) => [
								'--filter',
								name,
							]),
						]),
				'run',
				script,
			],
			shown: `run ${script} <${count(selected, 'package(s)')}>`,
		}
	}

	if (packages.length + projects.length === 0) {
		return nothing('no changed file a package compiles')
	}

	if (ready.length + projects.length === 0) {
		return notConfigured('typecheck', 'the packages the change reaches')
	}

	return {
		items: [
			...ready.map(({ name }) => name),
			...projects,
		],
		note:
			build.length > 0
				? `built first, for the packages that read them: ${build.map(({ name }) => name).join(', ')}`
				: undefined,
		state: 'runs',
		steps: [
			...(build.length > 0
				? [
						across(build, 'build'),
					]
				: []),
			...(ready.length > 0
				? [
						across(ready, 'typecheck'),
					]
				: []),
			...projects.map((project) => ({
				args: [
					'exec',
					'tsc',
					'--noEmit',
					'-p',
					project,
				],
				shown: `tsc --noEmit -p ${project}`,
			})),
		],
		unit: 'package(s)',
	}
}

const VITEST_RUN = /\bvitest run\b/

/**
 * The package's own test script, its options kept, on the tests that import
 * what changed. The files reach the shell as arguments, never as text.
 */
function vitestPlan(
	rung: 'coverage' | 'test',
	scope: RunScope,
	workingDirectory: string,
): RungPlan {
	const isCoverage = rung === 'coverage'
	const entries = isCoverage ? scope.coverage : scope.unit
	const scriptOf = ({ scripts }: WorkspacePackage) =>
		scripts[resolveScript(rung, scripts) ?? ''] ?? ''
	const ready = entries.filter((entry) =>
		VITEST_RUN.test(scriptOf(entry.package)),
	)
	const left = entries.filter((entry) => !ready.includes(entry))

	if (entries.length === 0) {
		return nothing(
			isCoverage
				? 'no changed business file: the floor is asked of no other'
				: 'no changed module a unit test could import',
		)
	}

	if (ready.length === 0) {
		return {
			note: `no vitest run in the ${RUNG_SCRIPTS[rung]?.[0]} script of ${packagesOf(left)}`,
			state: 'skipped',
		}
	}

	return {
		items: isCoverage
			? ready.flatMap(({ files }) => files)
			: ready.map((entry) => entry.package.name),
		note:
			left.length > 0
				? `not read here, no vitest run in their ${RUNG_SCRIPTS[rung]?.[0]} script: ${packagesOf(left)}`
				: undefined,
		state: 'runs',
		steps: ready.map(({ files, package: entry }) => ({
			args: [
				'exec',
				'sh',
				'-c',
				scriptOf(entry).replace(VITEST_RUN, 'vitest related --run "$@"'),
				'sh',
				...files.map((file) => resolve(workingDirectory, file)),
				...(isCoverage
					? files.map(
							(file) =>
								`--coverage.include=${literalGlob(relative(entry.dir, file))}`,
						)
					: []),
			],
			directory: entry.dir,
			...(isCoverage
				? {
						measures: files,
					}
				: {}),
			shown: `${entry.dir || entry.name}: vitest related${isCoverage ? ' --coverage' : ''} <${count(files, 'file(s)')}>`,
		})),
		unit: isCoverage ? 'business file(s)' : 'package(s)',
	}
}

/** Playwright reads each argument as a pattern; Vitest reads it as text. */
function suiteArgument(script: string, file: string): string {
	const isPlaywright = script.includes('playwright')

	return isPlaywright ? file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : file
}

function suitePlan(rung: 'e2e' | 'visual', scope: RunScope): RungPlan {
	const isVisual = rung === 'visual'
	const entries = isVisual ? scope.visual : scope.e2e
	const ready = entries.filter((entry) =>
		resolveScript(rung, entry.package.scripts),
	)
	const left = entries.filter((entry) => !ready.includes(entry))
	const missing = scope.unlinked.length
	const unlinked =
		missing > 0 && !isVisual
			? [
					`${missing} changed file(s) no E2E could be tied to, left to the pipeline: ${scope.unlinked.join(', ')}`,
				]
			: []

	if (entries.length === 0) {
		return nothing(
			isVisual
				? 'no E2E of a touched screen takes a capture (@evidence)'
				: [
						'no E2E is tied to the change',
						...unlinked,
					].join(' — '),
		)
	}

	if (ready.length === 0) {
		return notConfigured(rung, packagesOf(left))
	}

	return {
		items: ready.flatMap(({ files }) => files),
		note:
			[
				...(left.length > 0
					? [
							`no script for ${packagesOf(left)}`,
						]
					: []),
				...unlinked,
			].join(' — ') || undefined,
		state: 'runs',
		steps: ready.map(({ files, package: entry }) => {
			const script = resolveScript(rung, entry.scripts) ?? ''

			return {
				args: [
					'run',
					script,
					...files.map((file) =>
						suiteArgument(entry.scripts[script], relative(entry.dir, file)),
					),
				],
				directory: entry.dir,
				shown: `${entry.dir || entry.name}: run ${script} <${count(files, 'file(s)')}>`,
			}
		}),
		unit: 'E2E file(s)',
	}
}

/** What a rung would do about this change; `structure` is the runner's own and has none. */
export function planOf(
	rung: string,
	scope: RunScope,
	scripts: Record<string, string>,
	workingDirectory: string,
): RungPlan {
	switch (rung) {
		case 'format':
		case 'lint':
			return biomePlan(rung, scope, scripts)
		case 'typecheck':
			return typecheckPlan(scope)
		case 'coverage':
		case 'test':
			return vitestPlan(rung, scope, workingDirectory)
		case 'e2e':
		case 'visual':
			return suitePlan(rung, scope)
		default:
			return nothing('this runner does not know the rung')
	}
}

/** A rung of a dry run: its command, what it would read, and why when it is nothing. */
export async function describeRung(
	rung: Rung,
	scope: RunScope,
	workingDirectory: string,
): Promise<string> {
	const scripts = await readScripts(workingDirectory)
	const label = `  · ${rung.name.padEnd(20)}`

	if (rung.id === 'structure') {
		return `${label} ${rung.command} — the repository, in one process: a cross rule needs both sides\n`
	}

	const plan = planOf(rung.id, scope, scripts, workingDirectory)

	if (plan.state !== 'runs') {
		return `${label} ${plan.state} — ${plan.note}\n`
	}

	return [
		`${label} ${count(plan.items, plan.unit)}`,
		...plan.steps.map(({ shown }) => `      $ ${shown}`),
		...plan.items.map((item) => `        ${item}`),
		...(plan.note
			? [
					`      ${plan.note}`,
				]
			: []),
		'',
	].join('\n')
}

const NO_TESTS = /No test files found/

/**
 * Runs the steps in order, to the first red. A test run that found no test
 * passes in Vitest's eyes and proved nothing in ours.
 */
async function runSteps(
	steps: Step[],
	runner: string,
	workingDirectory: string,
): Promise<{
	empty: Step[]
	output: string
	passed: boolean
}> {
	const printed: string[] = []
	const empty: Step[] = []

	for (const step of steps) {
		try {
			const { stderr, stdout } = await exec(runner, step.args, {
				cwd: resolve(workingDirectory, step.directory ?? ''),
				maxBuffer: OUTPUT_LIMIT,
			})
			const isEmpty = NO_TESTS.test(`${stdout}${stderr}`)

			printed.push(stdout.trim())

			if (isEmpty) {
				empty.push(step)
			}
		} catch (error) {
			printed.push(outputOf(error))

			return {
				empty,
				output: printed.join('\n'),
				passed: false,
			}
		}
	}

	return {
		empty,
		output: printed.join('\n'),
		passed: true,
	}
}

/**
 * `format` is the only rung that changes files, so passing it means two things:
 * the formatter ran, and it had nothing to do.
 *
 * The files are compared before and after rather than with
 * `git diff --exit-code`, because a developer's tree is legitimately dirty
 * while they work: the question is whether the formatter rewrote something. A
 * formatter that did not run formatted nothing, which is not the same as
 * having nothing to do.
 */
async function format(
	workingDirectory: string,
	runner: string,
	steps: Step[],
	files: string[],
): Promise<{
	output: string
	ran: boolean
	rewritten: string[]
}> {
	const before = await snapshot(workingDirectory, files)
	const { output, passed } = await runSteps(steps, runner, workingDirectory)

	if (!passed) {
		return {
			output,
			ran: false,
			rewritten: [],
		}
	}

	const after = await snapshot(workingDirectory, files)
	const rewritten = files.filter((file) => before.get(file) !== after.get(file))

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
	/** What changed, and what depends on it: all a rung reads. */
	scope: RunScope
	structure: () => Promise<CheckResult[]>
}): Promise<RunOutcome> {
	const runner = options.packageManager ?? 'pnpm'
	const { part, scope, workingDirectory } = options
	const scripts = await readScripts(workingDirectory)
	const results: RungResult[] = []
	const raw: Record<string, string> = {}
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

		const plan = planOf(rung.id, scope, scripts, workingDirectory)

		// A rung that did not run is not green: "nothing here to prove" and "this
		// project has no e2e" are facts worth printing, each under its own name.
		if (plan.state !== 'runs') {
			results.push({
				...rung,
				note: plan.note,
				result: plan.state === 'n/a' ? 'n/a' : 'not configured',
				state: plan.state,
			})
			continue
		}

		const command = plan.steps
			.map(({ shown }) => `${runner} · ${shown}`)
			.join('; ')
		const read = count(plan.items, plan.unit)

		if (rung.id === 'format') {
			const outcome = await format(
				workingDirectory,
				runner,
				plan.steps,
				plan.items,
			)
			const isClean = outcome.ran && outcome.rewritten.length === 0
			raw.format = outcome.output

			results.push({
				...rung,
				command: `${command}, then compare the files`,
				note: outcome.ran
					? isClean
						? undefined
						: 'the formatter changed files, so every diff below it is noise'
					: 'the formatter exited with an error, so nothing says the code is formatted',
				result: outcome.ran
					? `${outcome.rewritten.length} of ${read} rewritten`
					: 'failed',
				state: isClean ? 'pass' : 'fail',
			})

			stopped = !isClean
			continue
		}

		const outcome = await runSteps(plan.steps, runner, workingDirectory)
		const unproved = outcome.empty.flatMap(({ measures }) => measures ?? [])
		const ranNothing = outcome.empty.length === plan.steps.length
		const passed = outcome.passed && unproved.length === 0
		const notes = [
			...(plan.note
				? [
						plan.note,
					]
				: []),
			...(unproved.length > 0
				? [
						`no test imports ${unproved.join(', ')}`,
					]
				: []),
			...(outcome.empty.length > 0 && unproved.length === 0
				? [
						`no test imports the change in ${outcome.empty.map(({ directory }) => directory || 'the root').join(', ')}`,
					]
				: []),
		]
		const isIdle = passed && ranNothing

		raw[rung.id] = outcome.output
		results.push({
			...rung,
			command,
			note: notes.join(' — ') || undefined,
			result: isIdle ? 'n/a' : `${passed ? 'passed' : 'failed'}, ${read}`,
			state: isIdle ? 'n/a' : passed ? 'pass' : 'fail',
		})
		stopped = !passed
	}

	return {
		raw,
		results,
	}
}
