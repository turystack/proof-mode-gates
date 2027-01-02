import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { promisify } from 'node:util'

import type { Part } from '@/board-model.js'
import type {
	PackageFiles,
	RunScope,
	UnitFiles,
	WorkspacePackage,
} from '@/change-scope.js'
import { LADDER } from '@/ladder.js'
import { PART_RULES } from '@/parts.js'
import type { CheckResult, Rung, RungResult } from '@/types.js'
import { remember } from '@/unit-memory.js'
import { readVitest } from '@/vitest-output.js'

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
	/** What the unit tests of each package did, when that rung ran. */
	tests?: TestOutcome[]
}

/** The unit tests of one package. */
export type TestOutcome = {
	/** The package's folder. */
	directory: string
	/** The test files that failed, from the repository's root, when the output says so for certain. */
	failed?: string[]
	isEmpty: boolean
	/** Green, with every chosen test seen to run: what the memory keeps. */
	isProof: boolean
	output: string
	passed: boolean
	/** Tests the code itself left out, as with no database to run on. */
	skipped: number
	/** Files chosen and not run: the package's own configuration leaves them out. */
	unrun: number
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
			/** What a dry run lists in the place of `items`. */
			reads?: string[]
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

/** What follows `vitest run` and is no option: the script's own filter, which would add to the files. */
const VITEST_FILTERED = /\bvitest run\b(?:[ \t]+(?![-#])[^\s&|;<>]+)*/

/** The package's own script, its options kept, on the files it is handed as arguments. */
const handed = (script: string, command: string, files: string[]) => [
	'exec',
	'sh',
	'-c',
	script.replace(VITEST_FILTERED, () => `${command} "$@"`),
	'sh',
	...files,
]

const scriptOf = (rung: string, { scripts }: WorkspacePackage) =>
	scripts[resolveScript(rung, scripts) ?? ''] ?? ''

/** Whether the package has unit tests to run. */
export const readsTests = (entry: WorkspacePackage) =>
	VITEST_RUN.test(scriptOf('test', entry))

const placeOf = ({ dir, name }: WorkspacePackage) => dir || name

/** What the unit rung says of itself, one sentence each. */
function unitNotes(scope: RunScope, left: UnitFiles[]): string[] {
	const related = scope.unit.flatMap((entry) => entry.related)

	return [
		...(left.length > 0
			? [
					`not read here, no vitest run in their test script: ${packagesOf(left)}`,
				]
			: []),
		...scope.proved.map(
			({ at, package: entry }) =>
				`${placeOf(entry)} not run: proved already, green on this same content at ${at}`,
		),
		...scope.unit.flatMap(({ package: entry, since }) =>
			since
				? [
						`${placeOf(entry)}: only what differs from its green of ${since.at}, ${since.same} changed file(s) the same as then`,
					]
				: [],
		),
		...(related.length > 0
			? [
					`left to vitest related, no name ties them to a test: ${related.join(', ')}`,
				]
			: []),
		...(scope.untested.length > 0
			? [
					`no test found for ${scope.untested.length} changed file(s): ${scope.untested.join(', ')}`,
				]
			: []),
		...(scope.generated.length > 0
			? [
					`no test found for ${scope.generated.length} generated file(s), in the report by name`,
				]
			: []),
		...(scope.wide.length > 0
			? [
					`left to the pipeline, too many tests behind a module with none of its own: ${scope.wide.map(({ module, tests }) => `${module} (${tests})`).join(', ')}`,
				]
			: []),
	]
}

/** The chosen tests of each package, run by its own test script. */
function unitPlan(scope: RunScope, workingDirectory: string): RungPlan {
	const ready = scope.unit.filter((entry) => readsTests(entry.package))
	const left = scope.unit.filter((entry) => !ready.includes(entry))
	const notes = unitNotes(scope, left)

	if (left.length > 0 && ready.length + scope.proved.length === 0) {
		return {
			note: [
				`no vitest run in the test script of ${packagesOf(left)}`,
				...notes.slice(1),
			].join(' — '),
			state: 'skipped',
		}
	}

	if (ready.length + scope.proved.length === 0) {
		return nothing(
			[
				'no unit test of the change',
				...notes,
			].join(' — '),
		)
	}

	return {
		items: ready.map((entry) => entry.package.name),
		note: notes.join(' — ') || undefined,
		reads: ready.flatMap(({ related, tests }) => [
			...tests,
			...related.map((file) => `${file} (vitest related)`),
		]),
		state: 'runs',
		steps: ready.map(({ files, package: entry, related, tests }) => ({
			args: handed(
				scriptOf('test', entry),
				related.length > 0 ? 'vitest related --run' : 'vitest run',
				files.map((file) => resolve(workingDirectory, file)),
			),
			directory: entry.dir,
			shown:
				related.length > 0
					? `${placeOf(entry)}: vitest related <${count(tests, 'test file(s)')}, ${count(related, 'changed file(s)')}>`
					: `${placeOf(entry)}: vitest run <${count(tests, 'test file(s)')}>`,
		})),
		unit: 'package(s)',
	}
}

/**
 * The floor of each changed business file, on every test that reaches it: a
 * narrower choice would measure less than the tests cover.
 */
function coveragePlan(scope: RunScope, workingDirectory: string): RungPlan {
	const entries = scope.coverage
	const ready = entries.filter((entry) =>
		VITEST_RUN.test(scriptOf('coverage', entry.package)),
	)
	const left = entries.filter((entry) => !ready.includes(entry))

	if (entries.length === 0) {
		return nothing('no changed business file: the floor is asked of no other')
	}

	if (ready.length === 0) {
		return {
			note: `no vitest run in the test:coverage script of ${packagesOf(left)}`,
			state: 'skipped',
		}
	}

	return {
		items: ready.flatMap(({ files }) => files),
		note:
			left.length > 0
				? `not read here, no vitest run in their test:coverage script: ${packagesOf(left)}`
				: undefined,
		state: 'runs',
		steps: ready.map(({ files, package: entry }) => ({
			args: [
				...handed(
					scriptOf('coverage', entry),
					'vitest related --run',
					files.map((file) => resolve(workingDirectory, file)),
				),
				...files.map(
					(file) =>
						`--coverage.include=${literalGlob(relative(entry.dir, file))}`,
				),
			],
			directory: entry.dir,
			measures: files,
			shown: `${placeOf(entry)}: vitest related --coverage <${count(files, 'file(s)')}>`,
		})),
		unit: 'business file(s)',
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
			return coveragePlan(scope, workingDirectory)
		case 'test':
			return unitPlan(scope, workingDirectory)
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
		...(plan.reads ?? plan.items).map((item) => `        ${item}`),
		...(plan.note
			? [
					`      ${plan.note}`,
				]
			: []),
		'',
	].join('\n')
}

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
			const { isEmpty } = readVitest(`${stdout}${stderr}`)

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

/** A test file as Vitest names it, from the repository's root. */
function testAt(
	{ package: { dir }, tests }: UnitFiles,
	named: string,
	workingDirectory: string,
): string | undefined {
	const beside = dir === '' ? named : `${dir}/${named}`
	const chosen = tests.filter(
		(test) => test === beside || test.endsWith(`/${named}`),
	)

	if (tests.includes(beside)) {
		return beside
	}

	return chosen.length === 1
		? chosen[0]
		: existsSync(resolve(workingDirectory, beside))
			? beside
			: undefined
}

/** Every package of the unit rung, whatever one of them says: a red of one is not of another. */
async function runTests(
	scope: RunScope,
	steps: Step[],
	runner: string,
	workingDirectory: string,
): Promise<TestOutcome[]> {
	const outcomes: TestOutcome[] = []

	for (const step of steps) {
		const directory = step.directory ?? ''
		const entry = scope.unit.find(({ package: { dir } }) => dir === directory)
		let output = ''
		let printed = ''
		let passed = true

		try {
			const { stderr, stdout } = await exec(runner, step.args, {
				cwd: resolve(workingDirectory, directory),
				maxBuffer: OUTPUT_LIMIT,
			})

			output = stdout.trim()
			printed = `${stdout}\n${stderr}`
		} catch (error) {
			output = outputOf(error)
			printed = output
			passed = false
		}

		const { failed, hasFailed, isEmpty, ran, skipped } = readVitest(printed)

		// `vitest run` exits with an error when it found no file, and that is no red test.
		passed ||= isEmpty
		// Behind a pipe or an `||`, the command says green of a red run.
		passed &&= !hasFailed

		const files = failed?.map(
			(file) => entry && testAt(entry, file, workingDirectory),
		)
		const isRead = files?.every((file) => file !== undefined) ?? false
		const unrun = isEmpty
			? 0
			: Math.max(0, (entry?.tests.length ?? 0) - (ran ?? Infinity))

		outcomes.push({
			directory,
			...(isRead && !passed
				? {
						failed: files as string[],
					}
				: {}),
			isEmpty,
			isProof: passed && Boolean(ran) && unrun === 0 && skipped === 0,
			output,
			passed,
			skipped,
			unrun,
		})
	}

	return outcomes
}

/** What the unit rung says of these packages: all of a run, or those of one part. */
export function unitRung(
	rung: Rung,
	scope: RunScope,
	outcomes: TestOutcome[],
	options: {
		runner: string
		workingDirectory: string
	},
): {
	raw: string
	result: RungResult
} {
	const plan = unitPlan(scope, options.workingDirectory)
	const raw = outcomes.map(({ output }) => output).join('\n')

	if (plan.state !== 'runs') {
		return {
			raw,
			result: unrunRung(rung, plan),
		}
	}

	const passed = outcomes.every((outcome) => outcome.passed)
	const empty = outcomes.filter(({ isEmpty }) => isEmpty)
	const isIdle =
		passed && scope.proved.length === 0 && empty.length === outcomes.length
	const notes = [
		...(plan.note
			? [
					plan.note,
				]
			: []),
		...(empty.length > 0
			? [
					`no test ran in ${empty.map(({ directory }) => directory || 'the root').join(', ')}`,
				]
			: []),
		...outcomes
			.filter(({ unrun }) => unrun > 0)
			.map(
				({ directory, unrun }) =>
					`${unrun} chosen test file(s) did not run in ${directory || 'the root'}: its Vitest configuration leaves them out`,
			),
		...outcomes
			.filter(({ skipped }) => skipped > 0)
			.map(
				({ directory, skipped }) =>
					`${skipped} test(s) skipped in ${directory || 'the root'}: what they cover is not proved, and this green is not kept`,
			),
	]
	const proved =
		scope.proved.length > 0 ? `, ${scope.proved.length} proved already` : ''

	return {
		raw,
		result: {
			...rung,
			command:
				plan.steps
					.map(({ shown }) => `${options.runner} · ${shown}`)
					.join('; ') || 'nothing to run again',
			note: notes.join(' — ') || undefined,
			result: isIdle
				? 'n/a'
				: `${passed ? 'passed' : 'failed'}, ${count(plan.items, plan.unit)}${proved}`,
			state: isIdle ? 'n/a' : passed ? 'pass' : 'fail',
		},
	}
}

/** A rung that did not run is not green: each reason goes under its own name. */
function unrunRung(
	rung: Rung,
	{
		note,
		state,
	}: {
		note: string
		state: 'n/a' | 'skipped'
	},
): RungResult {
	return {
		...rung,
		note,
		result: state === 'n/a' ? 'n/a' : 'not configured',
		state,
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

/** Remembers each package whose chosen tests all ran and passed, and no other. */
async function keepGreen(
	scope: RunScope,
	outcomes: TestOutcome[],
	now: Date,
	workingDirectory: string,
): Promise<void> {
	for (const { directory, isProof } of outcomes) {
		const entry = scope.unit.find(({ package: { dir } }) => dir === directory)

		if (entry && isProof) {
			await remember(workingDirectory, {
				...entry.pending,
				at: now.toISOString(),
			})
		}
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
	now?: Date
}): Promise<RunOutcome> {
	const runner = options.packageManager ?? 'pnpm'
	const { part, scope, workingDirectory } = options
	const scripts = await readScripts(workingDirectory)
	const results: RungResult[] = []
	const raw: Record<string, string> = {}
	const rungs = part ? rungsOf(part) : LADDER
	let tests: TestOutcome[] | undefined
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

		if (plan.state !== 'runs') {
			results.push(unrunRung(rung, plan))
			continue
		}

		if (rung.id === 'test') {
			tests = await runTests(scope, plan.steps, runner, workingDirectory)

			const unit = unitRung(rung, scope, tests, {
				runner,
				workingDirectory,
			})

			await keepGreen(scope, tests, options.now ?? new Date(), workingDirectory)
			raw.test = unit.raw
			results.push(unit.result)
			stopped = unit.result.state === 'fail'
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
		...(tests
			? {
					tests,
				}
			: {}),
	}
}
