import {
	type Board,
	type Case,
	isIsoDate,
	lastDelivery,
	startOf,
	TASK_FILE,
	type Task,
	taskNumber,
} from '@/board-model.js'
import { expandCovers } from '@/covers.js'
import { CITED_ID, declaredIn, parseId } from '@/docs-ids.js'
import { buildStarted, isDelivery } from '@/parts.js'
import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'
import {
	BOARD_FILE,
	blueprintOf,
	docsDomains,
	docsPages,
	REPORTS_DIRECTORY,
	resolveBoard,
	TASKS_DIRECTORY,
} from '@/checks/project-root.js'
import { readRetiredRegistry } from '@/checks/retired-registry.js'
import { answeredCases, openOnTheSameScreens } from '@/checks/review-cases.js'
import { isUnfilled, stripFences } from '@/checks/unfilled.js'

export type { Board, Task } from '@/board-model.js'

/**
 * The checks that belong to the step before a task exists.
 *
 * `turystack-harness` decides whether a project can be coded in at all: its
 * docs written and a board every task is taken from. Each of those is a
 * claim about files, which is exactly the kind of claim that rots quietly — a
 * board nobody derived looks like work that was done.
 */

const UNDER_HARNESS = /^\.(?:claude|codex)\/skills\//

/**
 * The project's id space lives in `@/docs-ids.js`.
 *
 * Two sets, not two catalogues. What the docs *declares* — `<P>-n` and
 * `<P>-AC-n` — is what a board has to schedule and an audit has to find. A test
 * case id is cited by a report and declared by nobody, so it is in `CITED_ID`
 * and not in what a board must cover: demanding a task for every `TC-` would
 * turn the coverage finding into noise.
 */

/** A line that names any decision — what ends the previous one's text. */
const NAMES_DECISION = /(?<![\w-])[A-Z][A-Z0-9]{1,11}-(?:AC-)?\d+(?![\w-])/
/** A markdown heading — the other thing that ends a decision's text. */
const HEADING_LINE = /^\s{0,3}#{1,6}\s/

async function readJson<T>(
	context: CheckContext,
	file: string,
): Promise<T | undefined> {
	try {
		return JSON.parse(await context.read(file)) as T
	} catch {
		return undefined
	}
}

export function labelOf(task: Task, index: number): string {
	return task.id ?? task.title ?? `task ${index + 1}`
}

/** Whether this project is one `turystack-harness` governs at all. */
export function isHarnessProject(context: CheckContext): boolean {
	return context.files.some((file) => UNDER_HARNESS.test(file))
}

function notHarness(id: string, context: CheckContext) {
	const harnessProject = isHarnessProject(context)

	return harnessProject
		? undefined
		: {
				id,
				state: 'skipped' as const,
				summary: 'not a harness project — nothing here to bootstrap',
				violations: [],
			}
}

/**
 * `HRN-1` — a project's docs is written and its board exists before any task
 * is implemented.
 *
 * Read from the disk on purpose. "The docs is done" is the belief that starts
 * most of the work that has to be redone, and it is held sincerely by whoever
 * says it. Filled means no page still carries the unfilled marker — the rest
 * of what an unwritten page looks like is `docs-unfilled`'s; the board is
 * `.board/board.json`, which `turystack create` writes empty
 * and `turystack-harness` › `04-board.md` derives.
 */
export const bootstrapComplete: Check = {
	id: 'bootstrap-complete',
	rules: [
		'HRN-1',
	],
	async run(context: CheckContext) {
		const skipped = notHarness('bootstrap-complete', context)

		if (skipped) {
			return skipped
		}

		const violations: Violation[] = []
		const pages = docsPages(context)
		const blueprint = blueprintOf(context)

		if (pages.length === 0) {
			violations.push({
				file: `${blueprint.content}/`,
				message: `the project has no docs — what the product does is written nowhere, so implementation runs on inputs that do not exist yet. \`turystack create\` generates the blueprint (${blueprint.root}); \`turystack-harness\` › \`02-docs.md\` fills it`,
				rule: 'HRN-1',
			})
		} else {
			const unfilledPages: string[] = []

			for (const page of pages) {
				const pageSource = await context.read(page)
				const unfilled = isUnfilled(stripFences(pageSource))

				if (unfilled) {
					unfilledPages.push(page)
				}
			}

			if (unfilledPages.length > 0) {
				violations.push({
					file: `${blueprint.content}/`,
					message: `${unfilledPages.length} of ${pages.length} docs page(s) still unfilled (${unfilledPages.slice(0, 5).join(', ')}${unfilledPages.length > 5 ? ', …' : ''}) — what the product does is still being written; \`turystack-harness\` › \`02-docs.md\``,
					rule: 'HRN-1',
				})
			}
		}

		const board = resolveBoard(context)

		if (!board) {
			violations.push({
				file: BOARD_FILE,
				message: `the project has no board — every task is taken from ${BOARD_FILE}; derive it from the docs (\`turystack-harness\` › \`04-board.md\`)`,
				rule: 'HRN-1',
			})
		}

		return conclude('bootstrap-complete', violations, 2, 'bootstrap input(s)')
	},
}

/** A board put together from the text of its task files. */
export function assembleBoard(
	board: Omit<Board, 'tasks'>,
	sources: {
		file: string
		text: string
	}[],
): {
	board: Board
	/** The task files nobody can read a task from, and why. */
	problems: {
		file: string
		message: string
	}[]
} {
	const problems: {
		file: string
		message: string
	}[] = []
	const tasks: Task[] = []
	const ordered = sources
		.map(({ file, text }) => ({
			file,
			id: TASK_FILE.exec(file.slice(file.lastIndexOf('/') + 1))?.[1],
			text,
		}))
		.sort((left, right) => taskNumber(left.id) - taskNumber(right.id))

	for (const { file, id, text } of ordered) {
		if (!id) {
			problems.push({
				file,
				message: 'is not named T-<n>.json — a task is found by its file',
			})
			continue
		}

		let parsed: unknown

		try {
			parsed = JSON.parse(text)
		} catch {
			problems.push({
				file,
				message:
					'is not valid JSON — a merge conflict left open hides the task from every reader',
			})
			continue
		}

		const isObject = parsed !== null && typeof parsed === 'object'

		if (!isObject) {
			problems.push({
				file,
				message: 'is not a task object',
			})
			continue
		}

		const task = parsed as Task

		if (task.id !== id) {
			problems.push({
				file,
				message: `holds ${JSON.stringify(task.id ?? null)} — a file and its task carry the same id, or two people can give one id to two tasks and git sees no conflict`,
			})
		}

		const { covers } = task

		// Every reader sees the ids one by one, however they were written.
		tasks.push(
			Array.isArray(covers)
				? {
						...task,
						covers: expandCovers(covers) as string[],
					}
				: task,
		)
	}

	return {
		board: {
			...board,
			tasks,
		},
		problems,
	}
}

export async function readBoard(context: CheckContext): Promise<
	| {
			board: Board
			file: string
			problems: {
				file: string
				message: string
			}[]
	  }
	| undefined
> {
	const file = resolveBoard(context)

	if (!file) {
		return undefined
	}

	const board = await readJson<Board>(context, file)

	if (!board || typeof board !== 'object') {
		return undefined
	}

	const taskFiles = context.files.filter((candidate) => {
		const inFolder = candidate.startsWith(`${TASKS_DIRECTORY}/`)

		return inFolder && candidate.endsWith('.json')
	})
	const sources = await Promise.all(
		taskFiles.map(async (candidate) => ({
			file: candidate,
			text: await context.read(candidate),
		})),
	)

	return {
		...assembleBoard(board, sources),
		file,
	}
}

/** A board's tasks; a file that holds none is `task-shape`'s finding. */
export function tasksOf(board: Board): Task[] {
	return board.tasks ?? []
}

/** Where a board's relative paths — reports, mostly — are resolved from. */
export function boardDirectory(file: string): string {
	return file.slice(0, file.lastIndexOf('/'))
}

/** A report path as the board writes it, found in the repository. */
export function findBoardFile(
	context: CheckContext,
	boardFile: string,
	path: string,
): string | undefined {
	const directory = boardDirectory(boardFile)
	const clean = path.replace(/^\.\//, '')

	return context.files.find(
		(file) => file === `${directory}/${clean}` || file === clean,
	)
}

const EMBEDDED_PAYLOAD =
	/<script type="application\/json" id="gate-report">([\s\S]*?)<\/script>/

/** What the runner writes into every report it emits. */
export const GATE_REPORT_SCHEMA = 'turystack.gate-report/1'

/** A delivery's payload, as far as the board gates read it. */
export type DeliveryPayload = {
	backend?: {
		specs?: unknown
	}
	frontend?: {
		specs?: unknown
	}
	ladder?: unknown
	phases?: unknown
	schema?: unknown
	structure?: unknown
	task?: {
		covers?: unknown
		id?: unknown
	}
}

/**
 * The payload a delivery's report carries, and the file it was read from.
 *
 * In order: `gate-report.json` beside the report (`reports/T-n/gate-report.json`
 * for `reports/T-n/gate-report.html`), the report itself when it is the JSON, and
 * the `#gate-report` payload the HTML report carries. The HTML is the same
 * payload, embedded so the page opens with no server — reading it means a
 * delivery that kept only the page still shows what it proved.
 *
 * Any JSON object comes back; whether it is a gate report at all is the
 * caller's question (`isGateReport`).
 */
export async function deliveryPayload(
	context: CheckContext,
	report: string,
): Promise<
	| {
			file: string
			payload: DeliveryPayload
	  }
	| undefined
> {
	const directory = report.slice(0, report.lastIndexOf('/') + 1)
	const sibling = `${directory}gate-report.json`
	const parse = (text: string) => {
		try {
			const parsed: unknown = JSON.parse(text)
			const isObject = parsed !== null && typeof parsed === 'object'

			if (!isObject) {
				return undefined
			}

			const isList = Array.isArray(parsed)

			return isList ? undefined : (parsed as DeliveryPayload)
		} catch {
			return undefined
		}
	}

	const hasSibling = context.files.includes(sibling)

	if (hasSibling) {
		const payload = parse(await context.read(sibling))

		return payload
			? {
					file: sibling,
					payload,
				}
			: undefined
	}

	const source = await context.read(report)
	const isJson = report.endsWith('.json')
	const payload = isJson
		? parse(source)
		: parse(EMBEDDED_PAYLOAD.exec(source)?.[1] ?? '')

	return payload
		? {
				file: report,
				payload,
			}
		: undefined
}

/** Whether a payload is one the runner wrote: `turystack.gate-report/1`. */
export function isGateReport(payload: DeliveryPayload | undefined): boolean {
	return payload?.schema === GATE_REPORT_SCHEMA
}

/** The specs a payload lists, backend and frontend, as records. */
export function specsOf(payload: DeliveryPayload | Report): Spec[] {
	const read = (value: unknown) => {
		const isList = Array.isArray(value)

		return isList
			? value.filter(
					(spec): spec is Spec => spec !== null && typeof spec === 'object',
				)
			: []
	}

	return [
		...read(payload.backend?.specs),
		...read(payload.frontend?.specs),
	]
}

/**
 * Every report a gate about deliveries has to read, each with the task it
 * answers to.
 *
 * Every `done` task's last delivery, judged against that task — a board keeps
 * all of them, and a check reading only the newest would let every earlier
 * delivery rot unread. Then the report being produced now, when it sits
 * outside the board's archive: its task is the one its payload names.
 */
export async function deliveredReports(context: CheckContext): Promise<
	{
		file: string
		payload: DeliveryPayload
		/** Undefined when the board has no task the payload names. */
		task: Task | undefined
	}[]
> {
	const found = await readBoard(context)
	const tasks = found ? tasksOf(found.board) : []
	const reports: {
		file: string
		payload: DeliveryPayload
		task: Task | undefined
	}[] = []
	const seen = new Set<string>()

	if (found) {
		for (const task of tasks) {
			if (task.status !== 'done') {
				continue
			}

			const delivery = lastDelivery(task)
			const report =
				typeof delivery?.report === 'string'
					? findBoardFile(context, found.file, delivery.report)
					: undefined
			const read = report ? await deliveryPayload(context, report) : undefined

			if (!read) {
				continue
			}

			const gateReport = isGateReport(read.payload)

			if (!gateReport) {
				continue
			}

			seen.add(read.file)
			reports.push({
				...read,
				task,
			})
		}
	}

	const current = currentReport(context.files)

	let currentUnseen = false

	if (current) {
		currentUnseen = !seen.has(current)
	}

	if (current && currentUnseen) {
		const payload = await readJson<DeliveryPayload>(context, current)

		if (payload) {
			reports.push({
				file: current,
				payload,
				task: tasks.find(
					(candidate) =>
						candidate?.id !== undefined && candidate.id === payload.task?.id,
				),
			})
		}
	}

	return reports
}

/** An id the project declared, and the text it was declared in. */
export type Declaration = {
	/** Where it was declared, for a violation that has to point somewhere. */
	file: string
	/** Every line, in file order, that states it — the decision's text. */
	lines: string[]
}

/**
 * Every page that declares ids, with the prefix its ids carry.
 *
 * A domain's entity and flow pages — every `.mdx` in
 * `<blueprint>/content/domains/<d>/` but its `index.mdx` — under the prefix the
 * index declares. A domain with no prefix, or a malformed one, declares
 * nothing here; `docs-ids` is where that is a finding.
 */
async function declaringPages(context: CheckContext): Promise<
	{
		file: string
		prefix: string
	}[]
> {
	return (await docsDomains(context)).flatMap((domain) =>
		domain.prefix
			? domain.pages.map((file) => ({
					file,
					prefix: domain.prefix as string,
				}))
			: [],
	)
}

/** Whether an id is one its page owns: it carries the page's domain prefix. */
function ownedBy(prefix: string): (id: string) => boolean {
	return (id) => parseId(id)?.prefix === prefix
}

/**
 * The text of one decision: the line that names it, and what follows until a
 * heading or a line naming another decision.
 *
 * The unit is the **block**, not the line. A table row ends at the next row,
 * because the next row names another id; a row followed by a paragraph
 * explaining it carries the paragraph. Hashing only the line would let that
 * paragraph be rewritten with no digest moving, which is the one direction of
 * error this must not have.
 */
function blockFrom(lines: string[], index: number): string[] {
	const block: string[] = []

	for (let cursor = index; cursor < lines.length; cursor += 1) {
		const text = lines[cursor]

		if (cursor > index) {
			const heading = HEADING_LINE.test(text)

			if (heading) {
				break
			}

			const namesDecision = NAMES_DECISION.test(text)

			if (namesDecision) {
				break
			}
		}

		const trimmed = text.trim()

		if (trimmed !== '') {
			block.push(text.trim())
		}
	}

	return block
}

function addDeclaration(
	declared: Map<string, Declaration>,
	id: string,
	file: string,
	block: string[],
): void {
	const found = declared.get(id)

	if (found) {
		found.lines.push(...block)
	} else {
		declared.set(id, {
			file,
			lines: [
				...block,
			],
		})
	}
}

/**
 * Every id the project declares, with the text that carries it.
 *
 * One scan, one catalogue. Two callers ask different questions of it — "is this
 * scheduled?" and "has it moved since it was proved?" — and a second scan
 * written for the second question would drift from the first the moment either
 * regex is touched.
 *
 * Declared means the first cell of a table row (`| \`SALES-4\` | … |`) or the
 * id a bullet opens with (`` - `SALES-AC-1` — … ``), on an entity or flow page
 * of the domain whose prefix it carries. A retired id is in
 * `<blueprint>/ids-retired.json`, not on a page, so it stops needing a task
 * without its number ever being reused; a line still struck through with
 * `retired` declares nothing either (`docs-ids` reports it).
 */
export async function declaredIds(
	context: CheckContext,
): Promise<Map<string, Declaration>> {
	const declared = new Map<string, Declaration>()

	for (const { file, prefix } of await declaringPages(context)) {
		const owns = ownedBy(prefix)
		const lines = stripFences(await context.read(file)).split('\n')

		for (const [index, line] of lines.entries()) {
			const found = declaredIn(line)

			if (!found || found.retired) {
				continue
			}

			const ids = found.ids.filter(owns)

			if (ids.length === 0) {
				continue
			}

			const block = blockFrom(lines, index)

			for (const id of ids) {
				addDeclaration(declared, id, file, block)
			}
		}
	}

	return declared
}

/**
 * The ids the docs retired: every entry of `<blueprint>/ids-retired.json`,
 * where a retired id goes when it leaves its page. A page that still strikes
 * an id through with `retired` beside it counts too — `docs-ids` reports the
 * line, and until it moves the id is still out of circulation. A retired id
 * declares nothing new, and a task delivered or superseded before it was
 * retired may still name it.
 */
export async function retiredIds(context: CheckContext): Promise<Set<string>> {
	const retired = new Set(
		(await readRetiredRegistry(context)).entries.map((entry) => entry.id),
	)

	for (const { file, prefix } of await declaringPages(context)) {
		const owns = ownedBy(prefix)
		const source = stripFences(await context.read(file))

		for (const line of source.split('\n')) {
			const found = declaredIn(line)

			if (found?.retired) {
				for (const id of found.ids.filter(owns)) {
					retired.add(id)
				}
			}
		}
	}

	return retired
}

/**
 * A task that still counts.
 *
 * A superseded task is history: it stays on the board (`BRD-9`) and it no
 * longer schedules anything, so what it covers has to be covered again by its
 * successor.
 */
function live(task: Task): boolean {
	return task.status !== 'superseded'
}

/**
 * `BRD-2` — the board and the docs cover each other.
 *
 * Both directions matter and they catch different things. An id no task names
 * is a decision nobody scheduled, and it is almost always an unhappy path — the
 * criteria for "not allowed" and "already done" get written and then never
 * appear on a board. A task naming no id is work nobody asked for.
 */
export const boardCoversSpec: Check = {
	id: 'board-covers-spec',
	rules: [
		'BRD-2',
	],
	async run(context: CheckContext) {
		const found = await readBoard(context)

		if (!found) {
			return conclude('board-covers-spec', [], 0, 'board')
		}

		const declared = await declaredIds(context)
		const tasks = tasksOf(found.board).filter(live)
		const covered = new Set(tasks.flatMap((task) => task.covers ?? []))
		const violations: Violation[] = []

		for (const [index, task] of tasks.entries()) {
			if ((task.covers ?? []).length === 0) {
				violations.push({
					file: found.file,
					message: `${labelOf(task, index)} names no id — a task that satisfies nothing the docs declares cannot be audited, only believed`,
					rule: 'BRD-2',
				})
			}
		}

		for (const [id, declaration] of declared) {
			const isCovered = covered.has(id)

			if (!isCovered) {
				violations.push({
					file: declaration.file,
					message: `${id} is declared and no live task on the board names it — decided work nobody scheduled`,
					rule: 'BRD-2',
				})
			}
		}

		return conclude(
			'board-covers-spec',
			violations,
			declared.size + tasks.length,
			'id(s) and task(s)',
		)
	},
}

/**
 * `BRD-3` — `done` means a delivery report exists, where the task says it is.
 *
 * Without this, `done` is a word somebody typed. The status and the evidence are
 * written by different steps, and only one of them is hard to fake. A delivery
 * on any task that points at nothing is reported too: the evidence is where the
 * board says it is, or it is nowhere.
 */
export const boardReportLinked: Check = {
	id: 'board-report-linked',
	rules: [
		'BRD-3',
	],
	async run(context: CheckContext) {
		const found = await readBoard(context)

		if (!found) {
			return conclude('board-report-linked', [], 0, 'board')
		}

		const violations: Violation[] = []
		let inspected = 0

		for (const [index, task] of tasksOf(found.board).entries()) {
			const where = labelOf(task, index)
			const declaredDeliveries = task.deliveries
			const deliveriesIsList = Array.isArray(declaredDeliveries)
			const deliveries = deliveriesIsList ? declaredDeliveries : []

			if (task.status !== 'done' && deliveries.length === 0) {
				continue
			}

			inspected += 1

			if (task.status === 'done' && deliveries.length === 0) {
				violations.push({
					file: found.file,
					message: `${where} is done with no delivery — a status nothing produced is a claim`,
					rule: 'BRD-3',
				})
			}

			if (task.status !== 'done') {
				violations.push({
					file: found.file,
					message: `${where} is ${task.status ?? 'unset'} and carries a delivery — a delivery closes a task, so only a done task has one`,
					rule: 'BRD-3',
				})
			}

			const started = startOf(task)

			// Each delivery is reported on its own; a done task none of whose
			// deliveries reaches a report therefore always has a finding here.
			for (const delivery of deliveries) {
				if (delivery === null || typeof delivery !== 'object') {
					violations.push({
						file: found.file,
						message: `${where} has a delivery that is not an entry`,
						rule: 'BRD-3',
					})
					continue
				}

				const deliveredAt = delivery.at
				const dated = isIsoDate(deliveredAt)
				let deliveredBeforeStart = false

				if (dated && started) {
					const startedIsDate = isIsoDate(started)

					if (startedIsDate) {
						const deliveryDay = deliveredAt.slice(0, 10)
						const startDay = started.slice(0, 10)

						deliveredBeforeStart = deliveryDay < startDay
					}
				}

				if (!dated) {
					violations.push({
						file: found.file,
						message: `${where} has a delivery dated ${JSON.stringify(delivery.at ?? null)} — a delivery carries the ISO date it was made`,
						rule: 'BRD-3',
					})
				} else if (deliveredBeforeStart) {
					violations.push({
						file: found.file,
						message: `${where} has a delivery on ${delivery.at}, before work on it started (${started}) — a delivery reports work that was done`,
						rule: 'BRD-3',
					})
				}

				const report =
					typeof delivery.report === 'string' && delivery.report !== ''
						? findBoardFile(context, found.file, delivery.report)
						: undefined

				if (!delivery.report) {
					violations.push({
						file: found.file,
						message: `${where} has a delivery${delivery.at ? ` on ${delivery.at}` : ''} with no report — a delivery nothing produced is a claim`,
						rule: 'BRD-3',
					})
					continue
				}

				if (!report) {
					violations.push({
						file: found.file,
						message: `${where} points at ${delivery.report}, which is not in the repository — the evidence is where the task says it is, or it is nowhere`,
						rule: 'BRD-3',
					})
					continue
				}

				// The report has to be this task's: a delivery pointing at
				// another task's report, or at a file that is no report at all,
				// closes the task with somebody else's evidence.
				const read = await deliveryPayload(context, report)
				let gateReport = false

				if (read) {
					gateReport = isGateReport(read.payload)
				}

				if (!read || !gateReport) {
					violations.push({
						file: found.file,
						message: `${where} points at ${delivery.report}, which is not a gate report (no ${GATE_REPORT_SCHEMA} payload beside it or inside it) — a delivery is closed by the report the runner wrote`,
						rule: 'BRD-3',
					})
				} else {
					const claimsCovers = Array.isArray(read.payload.task?.covers)

					if (!claimsCovers) {
						violations.push({
							file: found.file,
							message: `${where} points at ${delivery.report}, whose report claims no \`task.covers\` — a delivery names what it proved, or nothing can tell a cover added afterwards from one it delivered`,
							rule: 'BRD-3',
						})
					} else if (read.payload.task?.id !== task.id) {
						violations.push({
							file: found.file,
							message: `${where} points at ${delivery.report}, whose report is for ${
								typeof read.payload.task?.id === 'string'
									? read.payload.task.id
									: 'no task it names'
							} — a delivery is closed by its own task's report`,
							rule: 'BRD-3',
						})
					}

					const { ladder } = read.payload
					const red = (Array.isArray(ladder) ? ladder : []).find(
						(rung) => rung?.state === 'fail',
					)

					if (red) {
						violations.push({
							file: found.file,
							message: `${where} points at ${delivery.report}, whose ${red.id} rung is red — a delivery is closed by a run that ended green`,
							rule: 'BRD-3',
						})
					}
				}
			}
		}

		return conclude(
			'board-report-linked',
			violations,
			inspected,
			'delivered task(s) and deliveries',
		)
	},
}

type Spec = {
	spec?: string
	test?: string
}

type Report = {
	backend?: {
		specs?: Spec[]
	}
	frontend?: {
		specs?: Spec[]
	}
	task?: {
		covers?: string[]
		id?: string
	}
}

const REPORT = /(?:^|\/)gate-report\.json$/

/**
 * The report this run is about.
 *
 * The board keeps every delivered task's report under
 * `.board/reports/`, so a repository can hold many. The one
 * being produced is the one outside that archive; the archive is only read
 * when there is nothing else, which is the behaviour a project with a single
 * report always had.
 */
export function currentReport(files: string[]): string | undefined {
	const reports = files.filter((file) => REPORT.test(file))

	return (
		reports.find((file) => !file.startsWith(`${REPORTS_DIRECTORY}/`)) ??
		reports[0]
	)
}

/**
 * `BRD-4`, `DLV-16` — the report can be read by id.
 *
 * A report that lists twenty green tests and cites no id answers "did anything
 * break" and never "was this criterion implemented". The second question is the
 * only one an audit asks, and six months later it is the only one anybody
 * remembers to ask.
 */
export const ruleIdCoverage: Check = {
	id: 'rule-id-coverage',
	rules: [
		'BRD-4',
		'DLV-16',
	],
	async run(context: CheckContext) {
		const current = currentReport(context.files)
		let currentUnreadable = false

		if (current) {
			const currentPayload = await readJson<Report>(context, current)

			currentUnreadable = !currentPayload
		}

		if (current && currentUnreadable) {
			return {
				id: ruleIdCoverage.id,
				state: 'fail' as const,
				summary: `${current} is not valid JSON`,
				violations: [],
			}
		}

		const reports = await deliveredReports(context)

		if (reports.length === 0) {
			return {
				id: ruleIdCoverage.id,
				state: 'skipped' as const,
				summary:
					'no gate-report.json yet — this check runs on the report a task emits',
				violations: [],
			}
		}

		const violations: Violation[] = []
		let inspected = 0

		for (const { file, payload, task } of reports) {
			const specs = specsOf(payload)
			const proved = new Set<string>()
			const who = task?.id ? `${task.id} · ` : ''

			inspected += specs.length

			for (const entry of specs) {
				const text = typeof entry.spec === 'string' ? entry.spec : ''
				const ids = [
					...text.matchAll(CITED_ID),
				].map(([id]) => id)

				if (ids.length === 0) {
					violations.push({
						file,
						message: `${who}"${text}" cites no id — an audit has nothing to match it against in the docs`,
						rule: 'DLV-16',
					})
					continue
				}

				for (const id of ids) {
					proved.add(id)
				}
			}

			// An archived delivery answers to its task on the board; the report
			// being produced answers to the ids it claims.
			const claimed =
				task?.status === 'done' ? task.covers : payload.task?.covers

			const claimedIsList = Array.isArray(claimed)

			for (const id of claimedIsList ? claimed : []) {
				if (typeof id !== 'string') {
					continue
				}

				const isProved = proved.has(id)

				if (!isProved) {
					violations.push({
						file,
						message: `${who}the task claims ${id} and no spec in this report cites it — claimed is not proved`,
						rule: 'DLV-16',
					})
				}
			}
		}

		return conclude(
			'rule-id-coverage',
			violations,
			inspected,
			`spec(s) in ${reports.length} report(s)`,
		)
	},
}

/**
 * A task that is being built, or was built.
 *
 * `blocked` is deliberately not here. A task blocks for reasons that happen
 * before anyone reads its cases — a silent docs page, a missing slot in the
 * library — and demanding an approval there would teach people to sign the list
 * to clear a finding, which is the one outcome this check exists to prevent.
 */
export const STARTED = new Set([
	'doing',
	'done',
])

/**
 * `BRD-5` — a task carries its cases before it carries any code.
 *
 * The cases are the only part of a task a non-engineer can check, and they are
 * only worth checking while they can still change anything. Written afterwards
 * they describe the implementation, which the implementation already does, more
 * accurately. A superseded task is exempt: it was retired, not skipped.
 */
export const taskCases: Check = {
	id: 'task-cases',
	rules: [
		'BRD-5',
	],
	async run(context: CheckContext) {
		const found = await readBoard(context)

		if (!found) {
			return conclude('task-cases', [], 0, 'board')
		}

		const tasks = tasksOf(found.board).filter(live)
		const violations: Violation[] = []

		for (const [index, task] of tasks.entries()) {
			const cases = await answeredCases(context, task)
			const where = labelOf(task, index)

			if (cases.length === 0) {
				violations.push({
					file: found.file,
					message: `${where} has no cases — what gets tested would be decided during implementation, by whoever is typing`,
					rule: 'BRD-5',
				})
				continue
			}

			for (const entry of cases) {
				if (!entry.id) {
					violations.push({
						file: found.file,
						message: `${where} has a case with no id — the report has nothing to list it under`,
						rule: 'BRD-5',
					})
				}

				// A case the bar holds is read from its file, and one the file
				// does not have is `cases-approved`'s finding.
				if (!entry.text && !entry.answer) {
					violations.push({
						file: found.file,
						message: `${where} · ${entry.id ?? 'a case'} says nothing — a case names where it was answered (from), or states its text`,
						rule: 'BRD-5',
					})
				}

				if (!entry.level) {
					violations.push({
						file: found.file,
						message: `${where} · ${entry.id ?? 'a case'} names no level — where something is proved is a decision, and it is cheaper here than at review`,
						rule: 'BRD-5',
					})
				}
			}
		}

		return conclude('task-cases', violations, tasks.length, 'task(s)')
	},
}

const NOT_ANSWERED: Partial<Record<NonNullable<Case['answer']>, string>> = {
	missing:
		'is in no file of the bar — the cases are versioned with the project',
	pending: 'has no answer yet, or its text changed after the answer',
	wrong: 'was answered wrong',
}

/**
 * `BRD-6`, `HRN-35` — only a case a person answered right is work.
 *
 * The answer is read from the bar's own file, never from the board: a copy of
 * a yes is a yes nobody can take back. A task that is being built and changes
 * a screen also needs that screen settled — its cases come from the bar, and
 * no other decision is open on it. A delivered task is history: the screen
 * moves on and its answers with it. In `talk` the cases are written on the task
 * and the yes to the list answers them.
 */
export const casesApproved: Check = {
	id: 'cases-approved',
	rules: [
		'BRD-6',
		'HRN-35',
	],
	async run(context: CheckContext) {
		const found = await readBoard(context)

		if (!found) {
			return conclude('cases-approved', [], 0, 'board')
		}

		const tasks = tasksOf(found.board).filter(
			(task) => live(task) && task.status !== 'done',
		)
		const violations: Violation[] = []
		const flag = (rule: string, message: string) =>
			violations.push({
				file: found.file,
				message,
				rule,
			})

		for (const [index, task] of tasks.entries()) {
			const where = labelOf(task, index)
			const delivery = isDelivery(task)
			const conversing = task.mode === 'together' && !buildStarted(task)

			// The person is still answering, or answered in the list, once.
			if (delivery && (conversing || task.mode === 'talk')) {
				continue
			}

			const cases = await answeredCases(context, task)

			for (const entry of cases) {
				const problem = entry.answer && NOT_ANSWERED[entry.answer]

				if (problem) {
					flag(
						'BRD-6',
						`${where} · ${entry.id ?? 'a case'} (${entry.from}) ${problem} — only a case a person answered right is in a task`,
					)
				}
			}

			const changesScreen = (task.impact?.screens ?? []).length > 0

			if (task.status !== 'doing' || !changesScreen) {
				continue
			}

			const fromTheBar = cases.some((entry) => entry.answer)

			if (!fromTheBar) {
				flag(
					'HRN-35',
					`${where} is doing with a screen and none of its cases comes from the bar (from: .review/cases/<feature>.json#<case>) — the backend of a screen starts once a person answered what the screen does`,
				)
			}

			for (const open of await openOnTheSameScreens(context, task)) {
				flag(
					'HRN-35',
					`${where} is doing and "${open.text}" is ${open.answer} on its screen (${open.file}) — the backend of a screen starts once every case of it is answered`,
				)
			}
		}

		return conclude('cases-approved', violations, tasks.length, 'open task(s)')
	},
}

/**
 * Whether a text cites an id as a whole token.
 *
 * `TC-1` is not cited by `TC-19`, nor by `XTC-1`, nor by `TC-1.1`: a
 * substring match would let one case's test vouch for every case whose id
 * starts with the same digits. A full stop that ends a sentence still ends
 * the token — `proves TC-1.` cites `TC-1`.
 */
export function citesToken(text: string, id: string): boolean {
	const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

	return new RegExp(`(?<![\\w-])${escaped}(?![\\w-]|\\.\\w)`).test(text)
}

/**
 * `DLV-17` — every approved case reached a test, and the report says which.
 *
 * The case most likely to disappear between approval and delivery is the one
 * that was hardest to write a test for, which is the one that was worth the
 * most. Nothing about a green report shows the gap: the tests that exist all
 * pass, and the one that was dropped leaves no trace anywhere but here.
 */
export const caseTestLink: Check = {
	id: 'case-test-link',
	rules: [
		'DLV-17',
	],
	async run(context: CheckContext) {
		const found = await readBoard(context)

		if (!found) {
			return conclude('case-test-link', [], 0, 'report and board')
		}

		const violations: Violation[] = []
		let inspected = 0

		// Every done task's last delivery, each against its own task's cases,
		// and the report being produced against the task it names.
		for (const { file, payload, task } of await deliveredReports(context)) {
			if (!task) {
				continue
			}

			const specs = specsOf(payload)
			const approved = await answeredCases(context, task)
			const who = task.id ? `${task.id} · ` : ''

			inspected += approved.length

			for (const entry of approved) {
				const entryId = entry.id
				const proved = specs.find((spec) => {
					const hasId = typeof entryId === 'string' && entryId !== ''

					if (!hasId) {
						return false
					}

					return citesToken(
						typeof spec.spec === 'string' ? spec.spec : '',
						entryId,
					)
				})

				if (!proved) {
					violations.push({
						file,
						message: `${who}${entry.id ?? 'a case'} was approved and this report proves nothing under it — "${entry.text ?? ''}"`,
						rule: 'DLV-17',
					})
					continue
				}

				if (!proved.test) {
					violations.push({
						file,
						message: `${who}${entry.id} is listed with no test — a spec with no test is a requirement nobody proved`,
						rule: 'DLV-17',
					})
				}
			}
		}

		return conclude('case-test-link', violations, inspected, 'approved case(s)')
	},
}

export const HARNESS_CHECKS: Check[] = [
	boardCoversSpec,
	boardReportLinked,
	bootstrapComplete,
	caseTestLink,
	casesApproved,
	ruleIdCoverage,
	taskCases,
]
