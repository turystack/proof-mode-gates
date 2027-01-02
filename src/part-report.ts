import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { isIsoDate, type Part, type Task } from '@/board-model.js'
import type { ChangeBase, RunScope } from '@/change-scope.js'
import { runScope, scopeNotes, scopeRecord } from '@/change-scope.js'
import { type Item, isOnly, itemName, itemNamed, unknownItem } from '@/items.js'
import { itemStartProblems, PART_RULES } from '@/parts.js'
import { isInside } from '@/places.js'
import {
	describeRung,
	type RunOutcome,
	rungsOf,
	runLadder,
	stoppedRung,
	structureRung,
	type TestOutcome,
	unitRung,
} from '@/run.js'
import { isContractPath } from '@/run-model.js'
import type { CheckContext, CheckResult, RungResult } from '@/types.js'

import { REPORTS_DIRECTORY } from '@/checks/project-root.js'
import { layerOf } from '@/checks/project-source.js'

/**
 * The gates of one item of a delivery: `turystack-proof run --task T-n --part p`,
 * the part's name, or the item's id when the part has several.
 *
 * It is not a delivery's report: it claims no id and closes no task. It says the
 * part can be built on, which is all the next part needs. Several tasks (`--task T-2,T-3`), or
 * several items of one (`--part T-2.3,T-2.4`), share one run and get a report each.
 */

export const PART_REPORT_SCHEMA = 'turystack.part-report/1'

export type PartReport = {
	/** When the gates began: what they read is no newer than this. */
	at: string
	/** Which item of the part, when it has several. */
	item?: string
	ladder: RungResult[]
	part: Part
	/** The folders it read, when the item says which are its own. */
	places?: string[]
	/** What a red rung printed. */
	raw: Record<string, string>
	schema: typeof PART_REPORT_SCHEMA
	/** The base, what changed since it, and what each rung read. */
	scope: Record<string, unknown>
	/** The other tasks, or the other items of this one, whose reports came from this same run. */
	sharedWith?: string[]
	structure: CheckResult[]
	task: string
}

/** `reports/T-48/backend.json`, or `reports/T-48/2.json` for one item of several. */
export function partReportPath(task: Task, item: Item): string {
	const file = isOnly(task, item) ? item.part : item.id?.split('.').at(-1)

	return `${REPORTS_DIRECTORY}/${task.id}/${file}.json`
}

const SERVER = /^(?:apps\/(?:api|workers)|domains)\//
const PRODUCT = /^(?:apps|packages)\//

/** What says which files an item answers for. */
export type Slice = Pick<Item, 'part' | 'places'>

/**
 * Whether a file is this item's to answer for: in its places, or on its side of
 * the tree when it names none. Several agents work at once, so a red of
 * another's half-written code must not hold this one. The proof reads it all.
 */
export function ownsFile(
	context: CheckContext,
	{ part, places }: Slice,
	file: string,
): boolean {
	if (part === 'e2e') {
		return true
	}

	if (part === 'contract') {
		return isContractPath(file)
	}

	if (places) {
		return places.some((place) => isInside(file, place))
	}

	const server = SERVER.test(file)
	const product = PRODUCT.test(file)
	const frontend = !server && product && layerOf(context, file) === 'frontend'

	return part === 'backend' ? server || (product && !frontend) : frontend
}

/** Whether a rung of this item runs in that package: one that holds its files. */
function holdsPackage(
	context: CheckContext,
	{ part, places }: Slice,
	directory: string,
): boolean {
	if (places) {
		return places.some(
			(place) =>
				directory === '' ||
				isInside(directory, place) ||
				isInside(place, directory),
		)
	}

	return ownsFile(
		context,
		{
			part: part === 'contract' ? 'backend' : part,
		},
		`${directory}/package.json`,
	)
}

function structureOf(
	context: CheckContext,
	item: Item,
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
			ownsFile(context, item, file),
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
	task: Task,
	item: Item,
): string[] {
	const { part, places, startedAt } = item
	const name = itemName(task, item)
	const report = (value ?? undefined) as Partial<PartReport> | undefined

	if (
		report?.schema !== PART_REPORT_SCHEMA ||
		report.task !== task.id ||
		report.part !== part ||
		(report.item ?? part) !== name ||
		String(report.places) !== String(places)
	) {
		return [
			`${partReportPath(task, item)} is no report of this part — \`turystack-proof run --task ${task.id} --part ${name}\` writes it`,
		]
	}

	const states = new Map(
		(report.ladder ?? []).map(({ id, state }) => [
			id,
			state,
		]),
	)
	const short = PART_RULES[part].rungs.filter((rung) => {
		const state = states.get(rung)

		return state !== 'pass' && state !== 'n/a'
	})
	const dated = isIsoDate(report.at)
	const stale = !dated || (report.at ?? '') < (startedAt ?? '')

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
	task: Task,
	item: Item,
): Promise<unknown> {
	try {
		return JSON.parse(
			await readFile(
				resolve(workingDirectory, partReportPath(task, item)),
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
	/** Where the work left its base: what changed is measured from it. */
	base: ChangeBase
	/** The ids of the gates the structure rung runs, for a dry run to list. */
	checkIds: string[]
	checks: () => Promise<CheckResult[]>
	dryRun: boolean
	now?: Date
	packageManager: string
}

/** An item to prove, with its task and the name it goes by. */
type Chosen = {
	id: string
	item: Item
	name: string
	task: Task
}

/** The item asked for, or why it cannot be run at all. */
function chosenOf({ id, task }: AskedTask, name: string): Chosen | string {
	if (!task) {
		return `${id || '--task'} is not a task of the board`
	}

	const item = itemNamed(task, name)

	if (!item) {
		return unknownItem(task, name)
	}

	const early = itemStartProblems(task, item)

	return early.length > 0
		? `${id} · ${name}: ${early.join('; ')}`
		: {
				id,
				item,
				name: itemName(task, item),
				task,
			}
}

/**
 * Each item asked for: one part of several tasks, or several items of one task.
 * Or why the two lists say nothing together.
 */
function askedItems(
	asked: AskedTask[],
	names: string[],
): (Chosen | string)[] | string {
	if (asked.length > 1 && names.length > 1) {
		return '--part takes several items of one task — name one task, or one part'
	}

	return asked.flatMap((entry) => names.map((name) => chosenOf(entry, name)))
}

/** The items whose rungs are not the ones of the first: one ladder cannot prove both. */
function strangersOf([first, ...others]: Chosen[]): Chosen[] {
	const rungs = (chosen: Chosen | undefined) =>
		chosen ? PART_RULES[chosen.item.part].rungs.join() : ''

	return others.filter((other) => rungs(other) !== rungs(first))
}

/** What changed in the items' files; for the proof, everything that did. */
function partScope(
	context: CheckContext,
	chosen: Chosen[],
	base: ChangeBase,
): Promise<RunScope> {
	const owns = (file: string) =>
		chosen.some(({ item }) => ownsFile(context, item, file))

	return runScope(context, {
		answers: owns,
		base,
		caseTests: chosen.flatMap(({ task }) =>
			(task.cases ?? []).flatMap(({ test }) => test ?? []),
		),
		changed: context.changed.filter(owns),
		holds: (directory) =>
			chosen.some(({ item }) => holdsPackage(context, item, directory)),
	})
}

/** The rungs and gates a part would run, and the reports it would write. */
async function describePart(
	context: CheckContext,
	chosen: Chosen[],
	part: Part,
	scope: RunScope,
	options: PartOptions,
	{ standardOutput }: Output,
): Promise<void> {
	for (const rung of rungsOf(part)) {
		standardOutput(await describeRung(rung, scope, context.workingDirectory))

		if (rung.id === 'structure') {
			standardOutput(
				`${options.checkIds.map((id) => `      gate:${id}\n`).join('')}`,
			)
		}
	}

	for (const note of scopeNotes(scope)) {
		standardOutput(`  ! ${note}\n`)
	}

	standardOutput(
		`\n${chosen.map(({ item, task }) => `  would write ${resolve(context.workingDirectory, partReportPath(task, item))}\n`).join('')}nothing ran\n`,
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

/** The scope of the unit rung, cut to the packages that hold this item's files. */
function unitScopeFor(
	context: CheckContext,
	{ item }: Chosen,
	scope: RunScope,
): RunScope {
	const holds = (entry: {
		package: {
			dir: string
		}
	}) => holdsPackage(context, item, entry.package.dir)

	return {
		...scope,
		generated: scope.generated.filter((file) => ownsFile(context, item, file)),
		proved: scope.proved.filter(holds),
		unit: scope.unit.filter(holds),
		untested: scope.untested.filter((file) => ownsFile(context, item, file)),
	}
}

/**
 * Whether a red package is this item's: it has the test that failed, or the
 * change that called for it. When the output does not say which test it was, or
 * none of the items answers for one of them, it is of every item in the package.
 */
function isBlamed(
	context: CheckContext,
	choice: Chosen,
	chosen: Chosen[],
	{ directory, failed }: TestOutcome,
	scope: RunScope,
): boolean {
	const entry = scope.unit.find(({ package: { dir } }) => dir === directory)
	const holders = chosen.filter(({ item }) =>
		holdsPackage(context, item, directory),
	)
	const answers = ({ item }: Chosen, test: string) =>
		[
			test,
			...(entry?.calledBy.get(test) ?? []),
			// Any of them may be behind it: the graph chose, and says not for which.
			...(entry?.related ?? []),
		].some((file) => ownsFile(context, item, file))

	return (
		failed === undefined ||
		failed.some(
			(test) =>
				answers(choice, test) ||
				!holders.some((holder) => answers(holder, test)),
		)
	)
}

/** The unit rung as this item sees it: its packages alone. */
function unitFor(
	context: CheckContext,
	choice: Chosen,
	chosen: Chosen[],
	outcomes: TestOutcome[],
	shared: RungResult,
	scope: RunScope,
	runner: string,
) {
	const own = unitScopeFor(context, choice, scope)
	const held = outcomes.filter(({ directory }) =>
		own.unit.some(({ package: { dir } }) => dir === directory),
	)
	const spared = held.filter(
		(outcome) =>
			!outcome.passed && !isBlamed(context, choice, chosen, outcome, scope),
	)
	const { raw, result } = unitRung(
		shared,
		own,
		held.map((outcome) => ({
			...outcome,
			passed: outcome.passed || spared.includes(outcome),
		})),
		{
			runner,
			workingDirectory: context.workingDirectory,
		},
	)

	return {
		raw,
		result: {
			...result,
			note:
				[
					...(result.note
						? [
								result.note,
							]
						: []),
					...spared.map(
						({ directory, failed = [] }) =>
							`${directory || 'the root'} is red on tests of another item of this run, in its report: ${failed.join(', ')}`,
					),
				].join(' — ') || undefined,
		},
	}
}

/**
 * The one ladder that ran, as this task sees it: its own structure rung, and
 * nothing below it when that is red; and of the unit tests, its own packages.
 */
function outcomeFor(
	{ raw, results }: RunOutcome,
	structure: CheckResult[],
	unitOf: (shared: RungResult) => {
		raw: string
		result: RungResult
	},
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
	const texts: Record<string, string> = {
		...raw,
		structure: own.raw,
	}
	const below = results.slice(position + 1).map((result) => {
		if (result.id !== 'test' || result.state === 'skipped') {
			return result
		}

		const unit = unitOf(result)

		texts.test = unit.raw

		return unit.result
	})

	return {
		raw: texts,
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

/** The report of one item, from the ladder that ran for all of them. */
function reportOf(
	{ id, item, task }: Chosen,
	at: string,
	outcome: RunOutcome,
	structure: CheckResult[],
	scope: RunScope,
	sharedWith: string[],
): PartReport {
	const isAlone = isOnly(task, item)
	const red = outcome.results.filter(({ state }) => state === 'fail')

	return {
		at,
		...(isAlone
			? {}
			: {
					item: item.id,
				}),
		ladder: outcome.results,
		part: item.part,
		...(item.places
			? {
					places: item.places,
				}
			: {}),
		raw: Object.fromEntries(
			red.map(({ id: rung }) => [
				rung,
				outcome.raw[rung] ?? '',
			]),
		),
		schema: PART_REPORT_SCHEMA,
		scope: scopeRecord(scope),
		...(sharedWith.length > 0
			? {
					sharedWith,
				}
			: {}),
		structure: structure.filter(({ state }) => state !== 'skipped'),
		task: id,
	}
}

/**
 * Runs the rungs of one part, once, and writes a report for each task asked, or
 * for each item of one task: `names` has them apart by commas. What differs
 * between them is the structure findings and the unit tests: each item answers
 * for its own files, and each task for what is about it. An item that cannot run
 * is refused by name and does not hold the others. Returns the exit code: 1 when any is red.
 */
export async function runPart(
	context: CheckContext,
	asked: AskedTask[],
	names: string,
	options: PartOptions,
	output: Output,
): Promise<number> {
	const { errorOutput, standardOutput } = output
	const listed = [
		...new Set(names.split(',').map((name) => name.trim())),
	]
	const choices = askedItems(asked, listed)

	if (typeof choices === 'string') {
		errorOutput(`${choices}\n`)
		return 1
	}

	const chosen: Chosen[] = []

	for (const choice of choices) {
		if (typeof choice === 'string') {
			errorOutput(`${choice}\n`)
		} else {
			chosen.push(choice)
		}
	}

	const isRefused = chosen.length < choices.length
	const part = chosen[0]?.item.part

	if (!part) {
		return 1
	}

	const strangers = strangersOf(chosen)

	if (strangers.length > 0) {
		errorOutput(
			`${strangers.map(({ name }) => name).join(', ')}: not the gates of ${chosen[0]?.name} — run them apart\n`,
		)
		return 1
	}

	const scope = await partScope(context, chosen, options.base)
	const ids = chosen.map(({ id }) => id)
	const others = (choice: Chosen) => chosen.filter((other) => other !== choice)

	standardOutput(
		`  since ${options.base.from}: ${scope.changed.length} changed file(s) of this part\n`,
	)

	if (options.dryRun) {
		await describePart(context, chosen, part, scope, options, output)
		return isRefused ? 1 : 0
	}

	const at = (options.now ?? new Date()).toISOString()
	const structures = new Map<Chosen, CheckResult[]>()
	const outcome = await runLadder({
		now: options.now,
		packageManager: options.packageManager,
		part,
		scope,
		structure: async () => {
			const all = await options.checks()

			for (const choice of chosen) {
				const { id, item } = choice

				structures.set(
					choice,
					structureFor(
						structureOf(context, item, all),
						ids.filter((other) => other !== id),
					),
				)
			}

			// The rungs below run while one of them is still green: a red of another
			// must not hide what they say about it.
			const each = [
				...structures.values(),
			]

			return (
				each.find((results) =>
					results.every(({ state }) => state !== 'fail'),
				) ??
				each[0] ??
				[]
			)
		},
		workingDirectory: context.workingDirectory,
	})
	let isRed = isRefused

	for (const note of scopeNotes(scope)) {
		standardOutput(`  ! ${note}\n`)
	}

	for (const choice of chosen) {
		const { id, item, name, task } = choice
		const structure = structures.get(choice) ?? []
		const own = outcomeFor(outcome, structure, (shared) =>
			unitFor(
				context,
				choice,
				chosen,
				outcome.tests ?? [],
				shared,
				scope,
				options.packageManager,
			),
		)
		const report = reportOf(
			choice,
			at,
			own,
			structure,
			scope,
			others(choice).map((other) => (other.id === id ? other.name : other.id)),
		)
		const file = resolve(context.workingDirectory, partReportPath(task, item))

		await mkdir(dirname(file), {
			recursive: true,
		})
		await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8')

		printOutcome(own, structure, standardOutput)

		// Green or red is of this run alone: when the item started is `finish`'s.
		const problems = partReportProblems(report, task, {
			...item,
			startedAt: undefined,
		})

		isRed ||= problems.length > 0
		standardOutput(
			`\n${problems.length === 0 ? '✓' : '✖'} ${id} · ${name}${problems.length > 0 ? ` — ${problems.join('; ')}` : ''}\n  ${file}\n`,
		)
	}

	return isRed ? 1 : 0
}
