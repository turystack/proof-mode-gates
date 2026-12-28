import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { isIsoDate, type Part, type Subtask, type Task } from '@/board-model.js'
import { isPart, PART_RULES, partStartProblems, subtaskOf } from '@/parts.js'
import {
	type RunOutcome,
	readScripts,
	resolveScript,
	rungsOf,
	runLadder,
	stoppedRung,
	structureRung,
} from '@/run.js'
import { isContractPath } from '@/run-model.js'
import type { CheckContext, CheckResult, RungResult } from '@/types.js'

import { REPORTS_DIRECTORY } from '@/checks/project-root.js'
import { layerOf } from '@/checks/project-source.js'

/**
 * The gates of one part of a delivery: `turystack-proof run --task T-n --part p`.
 *
 * It is not a delivery's report: it claims no id and closes no task. It says the
 * part can be built on, which is all the next part needs. The whole ladder, on
 * the whole tree, runs once at the end. Several tasks (`--task T-2,T-3`) share
 * one run and get a report each.
 */

export const PART_REPORT_SCHEMA = 'turystack.part-report/1'

export type PartReport = {
	/** When the gates began: what they read is no newer than this. */
	at: string
	ladder: RungResult[]
	part: Part
	/** What a red rung printed. */
	raw: Record<string, string>
	schema: typeof PART_REPORT_SCHEMA
	/** The other tasks whose reports came from this same run. */
	sharedWith?: string[]
	structure: CheckResult[]
	task: string
}

export function partReportPath(task: string, part: Part): string {
	return `${REPORTS_DIRECTORY}/${task}/${part}.json`
}

const SERVER = /^(?:apps\/(?:api|workers)|domains)\//
const PRODUCT = /^(?:apps|packages)\//

/**
 * Whether a finding is this part's to fix. Two agents work at once, so a red of
 * the other's half-written code must not hold this one.
 */
export function ownsFile(
	context: CheckContext,
	part: Part,
	file: string,
): boolean {
	if (part === 'contract') {
		return isContractPath(file)
	}

	const server = SERVER.test(file)
	const product = PRODUCT.test(file)
	const frontend = !server && product && layerOf(context, file) === 'frontend'

	return part === 'backend' ? server || (product && !frontend) : frontend
}

function structureOf(
	context: CheckContext,
	part: Part,
	results: CheckResult[],
): CheckResult[] {
	return results.map((result) => {
		// A check that stopped on an error names no file, and it is nobody's pass.
		const stopped =
			result.violations.length === 0 ||
			result.violations.some(({ file }) => file === '.')

		if (result.state !== 'fail' || stopped) {
			return result
		}

		const violations = result.violations.filter(({ file }) =>
			ownsFile(context, part, file),
		)

		return violations.length > 0
			? {
					...result,
					violations,
				}
			: {
					...result,
					state: 'skipped' as const,
					summary: 'red outside this part — read again on the whole delivery',
					violations,
				}
	})
}

/** Why a part's report does not close it, or nothing when it does. */
export function partReportProblems(
	value: unknown,
	task: string,
	subtask: Subtask,
): string[] {
	const part = subtask.part as Part
	const report = (value ?? undefined) as Partial<PartReport> | undefined

	if (
		report?.schema !== PART_REPORT_SCHEMA ||
		report.task !== task ||
		report.part !== part
	) {
		return [
			`${partReportPath(task, part)} is no report of this part — \`turystack-proof run --task ${task} --part ${part}\` writes it`,
		]
	}

	const states = new Map(
		(report.ladder ?? []).map(({ id, state }) => [
			id,
			state,
		]),
	)
	const short = PART_RULES[part].rungs.filter(
		(rung) => states.get(rung) !== 'pass',
	)
	const dated = isIsoDate(report.at)
	const stale = !dated || (report.at ?? '') < (subtask.startedAt ?? '')

	return [
		...(short.length > 0
			? [
					`its gates are not green: ${short.map((rung) => `${rung} ${states.get(rung) ?? 'never ran'}`).join(', ')}`,
				]
			: []),
		...(stale
			? [
					'its report is older than the last time the part started — run the gates again',
				]
			: []),
	]
}

export async function readPartReport(
	workingDirectory: string,
	task: string,
	part: Part,
): Promise<unknown> {
	try {
		return JSON.parse(
			await readFile(
				resolve(workingDirectory, partReportPath(task, part)),
				'utf8',
			),
		)
	} catch {
		return undefined
	}
}

const MARK: Record<string, string> = {
	fail: '✖',
	pass: '✓',
}

/** How much of a red rung's output the terminal repeats; the report has it all. */
const PRINTED_LINES = 40

type Output = {
	errorOutput: (text: string) => void
	standardOutput: (text: string) => void
}

/** A task as the command names it, and what the board has under that id. */
export type AskedTask = {
	id: string
	task?: Task
}

type PartOptions = {
	/** The ids of the gates the structure rung runs, for a dry run to list. */
	checkIds: string[]
	checks: () => Promise<CheckResult[]>
	dryRun: boolean
	now?: Date
	packageManager: string
}

/** Why this part of this task cannot be run at all. */
function refusalOf({ id, task }: AskedTask, name: string): string | undefined {
	if (!task) {
		return `${id || '--task'} is not a task of the board`
	}

	const subtask = isPart(name) ? subtaskOf(task, name) : undefined

	if (!isPart(name) || !subtask) {
		return `${id} has no part ${name || '(none named)'} — its parts are ${task.subtasks?.map(({ part }) => part).join(', ') || 'none: it is a flat task'}`
	}

	const early = partStartProblems(task, name)

	return early.length > 0 ? `${id} · ${name}: ${early.join('; ')}` : undefined
}

/** The rungs and gates a part would run, and the reports it would write. */
async function describePart(
	context: CheckContext,
	ids: string[],
	part: Part,
	options: PartOptions,
	{ standardOutput }: Output,
): Promise<void> {
	const scripts = await readScripts(context.workingDirectory)

	for (const rung of rungsOf(part)) {
		const isStructure = rung.id === 'structure'
		const script = resolveScript(rung.id, scripts, part)
		const ran = script
			? `${options.packageManager} run ${script}`
			: 'not configured'

		standardOutput(
			`  · ${rung.name.padEnd(20)} ${isStructure ? rung.command : ran}\n`,
		)

		if (isStructure) {
			standardOutput(
				`${options.checkIds.map((id) => `      gate:${id}\n`).join('')}`,
			)
		}
	}

	standardOutput(
		`\n${ids.map((id) => `  would write ${resolve(context.workingDirectory, partReportPath(id, part))}\n`).join('')}nothing ran\n`,
	)
}

/** The findings of a shared run that answer to this task: not those of another. */
function structureFor(results: CheckResult[], others: string[]): CheckResult[] {
	return results.map((result) => {
		const violations = result.violations.filter(
			({ task }) => task === undefined || !others.includes(task),
		)

		if (violations.length === result.violations.length) {
			return result
		}

		return violations.length > 0
			? {
					...result,
					violations,
				}
			: {
					...result,
					state: 'skipped' as const,
					summary: 'red for another task of this run — it is in its report',
					violations,
				}
	})
}

/**
 * The one ladder that ran, as this task sees it: its own structure rung, and
 * nothing below it when that is red.
 */
function outcomeFor(
	{ raw, results }: RunOutcome,
	structure: CheckResult[],
): RunOutcome {
	const position = results.findIndex(({ id }) => id === 'structure')
	const shared = results[position]

	if (!shared || shared.state === 'skipped') {
		return {
			raw,
			results,
		}
	}

	const own = structureRung(shared, structure)
	const below = results.slice(position + 1)

	return {
		raw: {
			...raw,
			structure: own.raw,
		},
		results: [
			...results.slice(0, position),
			own.result,
			...(own.result.state === 'fail' ? below.map(stoppedRung) : below),
		],
	}
}

function printOutcome(
	{ raw, results }: RunOutcome,
	structure: CheckResult[],
	standardOutput: Output['standardOutput'],
): void {
	for (const { id, name: rung, note, result, state } of results) {
		standardOutput(
			`  ${MARK[state] ?? '·'} ${rung.padEnd(20)} ${result}${note ? `\n      ${note}` : ''}\n`,
		)

		if (state === 'fail' && id !== 'structure') {
			standardOutput(
				`${(raw[id] ?? '').split('\n').slice(-PRINTED_LINES).join('\n')}\n`,
			)
		}
	}

	for (const { id, state, violations } of structure) {
		if (state === 'fail') {
			for (const { file: where, line, message, rule } of violations) {
				standardOutput(
					`      gate:${id} ${rule}  ${where}${line ? `:${line}` : ''}\n        ${message}\n`,
				)
			}
		}
	}
}

/**
 * Runs the rungs of one part, once, and writes a report for each task asked.
 * The code is the same for all of them; what differs is the findings about a
 * task, which go to that task alone. A task that cannot run its part is refused
 * by name and does not hold the others. Returns the exit code: 1 when any is red.
 */
export async function runPart(
	context: CheckContext,
	asked: AskedTask[],
	name: string,
	options: PartOptions,
	output: Output,
): Promise<number> {
	const { errorOutput, standardOutput } = output
	const refusals = asked.map((entry) => refusalOf(entry, name))
	const ids = asked
		.filter((_entry, index) => refusals[index] === undefined)
		.map(({ id }) => id)
	const isRefused = ids.length < asked.length

	for (const refusal of refusals) {
		if (refusal) {
			errorOutput(`${refusal}\n`)
		}
	}

	if (!isPart(name) || ids.length === 0) {
		return 1
	}

	if (options.dryRun) {
		await describePart(context, ids, name, options, output)
		return isRefused ? 1 : 0
	}

	const at = (options.now ?? new Date()).toISOString()
	const structures = new Map<string, CheckResult[]>()
	const outcome = await runLadder({
		packageManager: options.packageManager,
		part: name,
		structure: async () => {
			const all = structureOf(context, name, await options.checks())

			for (const id of ids) {
				structures.set(
					id,
					structureFor(
						all,
						ids.filter((other) => other !== id),
					),
				)
			}

			// The rungs below run while one task is still green: a red of another
			// must not hide what they say about it.
			const each = [
				...structures.values(),
			]

			return (
				each.find((results) =>
					results.every(({ state }) => state !== 'fail'),
				) ?? all
			)
		},
		workingDirectory: context.workingDirectory,
	})
	let isRed = isRefused

	for (const id of ids) {
		const structure = structures.get(id) ?? []
		const own = outcomeFor(outcome, structure)
		const sharedWith = ids.filter((other) => other !== id)
		const report: PartReport = {
			at,
			ladder: own.results,
			part: name,
			raw: Object.fromEntries(
				own.results
					.filter(({ state }) => state === 'fail')
					.map(({ id: rung }) => [
						rung,
						own.raw[rung] ?? '',
					]),
			),
			schema: PART_REPORT_SCHEMA,
			...(sharedWith.length > 0
				? {
						sharedWith,
					}
				: {}),
			structure: structure.filter(({ state }) => state !== 'skipped'),
			task: id,
		}
		const file = resolve(context.workingDirectory, partReportPath(id, name))

		await mkdir(dirname(file), {
			recursive: true,
		})
		await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8')

		printOutcome(own, structure, standardOutput)

		const problems = partReportProblems(report, id, {
			part: name,
		})

		isRed ||= problems.length > 0
		standardOutput(
			`\n${problems.length === 0 ? '✓' : '✖'} ${id} · ${name}${problems.length > 0 ? ` — ${problems.join('; ')}` : ''}\n  ${file}\n`,
		)
	}

	return isRed ? 1 : 0
}
