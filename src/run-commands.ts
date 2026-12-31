import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { constants } from 'node:os'
import { dirname, isAbsolute, posix, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

import {
	helpersOn,
	itemOfAgent,
	recordOn,
	recordsInHand,
	recordsOf,
	recordsToReturnTo,
	recordToStart,
} from '@/agent-items.js'
import { type Impact, impactOf, type Task } from '@/board-model.js'
import { type ContractChanges, contractChanges } from '@/contract-freeze.js'
import {
	type Item,
	itemName,
	itemNamed,
	itemsOf,
	unknownItem,
} from '@/items.js'
import { deliveriesOf, loadPanelState } from '@/panel-state.js'
import { partReportProblems, readPartReport } from '@/part-report.js'
import {
	finishItem,
	heldBy,
	isDelivery,
	itemStartProblems,
	neededOf,
	PART_RULES,
	partsAfter,
	startItem,
} from '@/parts.js'
import {
	AGENT_IDS,
	AGENTS,
	type AgentId,
	type AgentRun,
	agentName,
	agentOf,
	agentTitle,
	boardTasks,
	COVERABLE,
	calledSince,
	closeProblems,
	contractFrozenFor,
	downstreamOf,
	EVIDENCE_KINDS,
	type EventKind,
	type EvidenceKind,
	eventOf,
	isAgentId,
	isBlockable,
	isContractPath,
	isHeldBy,
	MAX_CYCLES,
	newRun,
	outsideSlices,
	ownerOf,
	passProblems,
	QUESTION_ID,
	type Question,
	RUN_ID,
	type Run,
	readRun,
	runPath,
	settle,
	settleByImpact,
	sliceNamesContract,
	slicesOverlap,
	stamp,
	waitsFor,
	withRunLock,
	writeWhole,
} from '@/run-model.js'
import { renderOverview, renderStatus } from '@/run-view.js'

import {
	BOARD_FILE,
	RUNS_DIRECTORY,
	TASKS_DIRECTORY,
} from '@/checks/project-root.js'

/**
 * The commands that move a run: `run-start`, `run-event` and `status`.
 *
 * Every write goes through here, and that is the whole of `HRN-33`'s
 * mechanism: an agent cannot set `passed`, it can only ask `finish`, and
 * `finish` reads exit codes this process recorded from commands this process
 * ran. A refusal still leaves an event behind where it is a move someone
 * attempted (`finish`, `close`), so the timeline shows the attempt and not
 * only the success.
 */

const exec = promisify(execFile)

export type RunIO = {
	workingDirectory: string
	errorOutput(text: string): void
	now?(): Date
	standardOutput(text: string): void
	/** How wide that terminal is; a longer line is folded under itself. */
	columns?: number
	/** Whether a person reads the output in a terminal: it may use colour. */
	terminal?: boolean
}

export const RUN_COMMANDS = [
	'run-start',
	'run-event',
	'status',
] as const

/** Options before `--`; what follows `--` is a rung's command, never an option. */
function split(args: string[]): {
	command: string[]
	options: string[]
} {
	const index = args.indexOf('--')

	return index === -1
		? {
				command: [],
				options: args,
			}
		: {
				command: args.slice(index + 1),
				options: args.slice(0, index),
			}
}

function one(options: string[], name: string): string | undefined {
	const index = options.indexOf(name)
	const value = index === -1 ? undefined : options[index + 1]

	if (value === undefined) {
		return undefined
	}

	const anotherOption = value.startsWith('--')

	return anotherOption ? undefined : value
}

/**
 * Every value a repeatable option was given: `--option a --option b`, and
 * also `--files a b` — the skill writes the first form, a shell glob that
 * expanded writes the second, and both mean the same list.
 */
function many(options: string[], name: string): string[] {
	const values: string[] = []

	for (const [index, option] of options.entries()) {
		if (option !== name) {
			continue
		}

		for (const value of options.slice(index + 1)) {
			const anotherOption = value.startsWith('--')

			if (anotherOption) {
				break
			}

			values.push(value)
		}
	}

	return values
}

class Refusal extends Error {}

function refuse(message: string): never {
	throw new Refusal(message)
}

/** A run's id: a task of the board, or work that has none. */
function runIdOf(options: string[]): string {
	const id = required(options, '--task')
	const known = RUN_ID.test(id)

	return known ? id : refuse(`${id} is not a T-n task or a W-n work id`)
}

function required(options: string[], name: string): string {
	return one(options, name) ?? refuse(`${name} is required`)
}

/** What this move owes the frozen contract (`HRN-39`). */
type Freeze = {
	changes?: ContractChanges
	frozen: boolean
}

async function taskOf(workingDirectory: string, id: string) {
	return (await boardTasks(workingDirectory))?.find((task) => task.id === id)
}

/** Unknown is not unchanged: outside a repository nothing can be verified. */
function isUnchanged(changes: ContractChanges | undefined, file: string) {
	if (changes?.kind !== 'read') {
		return false
	}

	const changed = changes.files.includes(file)

	return !changed
}

/** Why a frozen contract holds a run open. */
function freezeProblems({ changes, frozen }: Freeze): string[] {
	if (!frozen) {
		return []
	}

	if (changes?.kind !== 'read') {
		return [
			'the frozen contract cannot be compared with what the person validated — no baseline in git (HRN-39)',
		]
	}

	return changes.files.map(
		(file) =>
			`${file} differs from what the person validated, and the task records no approval of that change (HRN-39)`,
	)
}

async function git(workingDirectory: string, args: string[]): Promise<string> {
	const { stdout } = await exec('git', args, {
		cwd: workingDirectory,
		maxBuffer: 64 * 1024 * 1024,
	})

	return stdout
}

/** NUL-separated porcelain or name lists, skipping a rename's source path. */
function porcelainPaths(stdout: string): string[] {
	const fields = stdout.split('\0')
	const files: string[] = []

	for (let index = 0; index < fields.length; index++) {
		const entry = fields[index]

		if (entry.length < 4) {
			continue
		}

		files.push(entry.slice(3))

		// A rename or copy is followed by its source path; the source is
		// gone, the destination is what was written.
		if (entry[0] === 'R' || entry[0] === 'C') {
			index++
		}
	}

	return files
}

/**
 * The files this task's branch has changed, project-relative.
 *
 * Two sources, because either alone misses work: the working tree
 * (`status --porcelain -z --untracked-files=all` — `-z` so a path with a space
 * is not quoted, `all` so a new folder is listed file by file), and what was
 * already committed since the branch left its base (`diff --name-only` against
 * the merge-base). An agent that commits before the rung would otherwise slip
 * everything it wrote past the check.
 *
 * Git answers relative to the repository root, and the slices are relative to
 * the project, which need not be the root; `--show-prefix` translates. A file
 * outside the project comes back as `../…`, which no slice covers — it is out
 * of scope, and says where it is.
 *
 * `undefined` outside a repository: the caller says it could not look rather
 * than reporting that nothing was out of scope.
 */
export async function changedFiles(
	workingDirectory: string,
	fork: string,
): Promise<string[] | undefined> {
	try {
		const prefix = (
			await git(workingDirectory, [
				'rev-parse',
				'--show-prefix',
			])
		).trim()
		const listed = [
			...porcelainPaths(
				await git(workingDirectory, [
					'status',
					'--porcelain',
					'-z',
					'--untracked-files=all',
				]),
			),
			...(
				await git(workingDirectory, [
					'diff',
					'--name-only',
					'-z',
					fork,
				])
			)
				.split('\0')
				.filter(Boolean),
		]

		return [
			...new Set(
				listed.map((file) => {
					const underPrefix = file.startsWith(prefix)

					if (underPrefix) {
						return file.slice(prefix.length)
					}

					const folder = prefix.replace(/\/$/, '')

					return posix.relative(folder || '.', file)
				}),
			),
		]
	} catch {
		return undefined
	}
}

/**
 * Where HEAD left the run's base — the commit committed work is measured
 * from — or undefined when git cannot say. A rung refuses to run without it:
 * checking only the uncommitted files would pass everything an agent
 * committed, silently.
 */
/** The full id of the commit a ref names, or undefined. */
async function commitOf(
	workingDirectory: string,
	ref: string,
): Promise<string | undefined> {
	try {
		return (
			await git(workingDirectory, [
				'rev-parse',
				'--verify',
				'--quiet',
				`${ref}^{commit}`,
			])
		).trim()
	} catch {
		return undefined
	}
}

/**
 * What a run's out-of-scope check is measured from.
 *
 * The base ref when git still resolves it — a base that moved is followed —
 * and otherwise the `base_sha` recorded at start: GitHub deletes a merged
 * branch, and a stack built on it must keep working rather than refuse every
 * rung from then on. `from` says which was used, for the person reading.
 */
export async function forkOf(
	workingDirectory: string,
	run: Run,
): Promise<
	| {
			from: string
			sha: string
	  }
	| undefined
> {
	const live = await mergeBase(workingDirectory, run.base)

	if (live) {
		return {
			from: `${run.base} (${live.slice(0, 7)})`,
			sha: live,
		}
	}

	const baseShaResolves = await commitOf(workingDirectory, run.base_sha)

	if (baseShaResolves) {
		return {
			from: `base_sha ${run.base_sha.slice(0, 7)} — ${run.base} no longer resolves`,
			sha: run.base_sha,
		}
	}

	return undefined
}

export async function mergeBase(
	workingDirectory: string,
	base: string,
	head = 'HEAD',
): Promise<string | undefined> {
	try {
		return (
			await git(workingDirectory, [
				'merge-base',
				base,
				head,
			])
		).trim()
	} catch {
		return undefined
	}
}

/**
 * Run a rung's command and return its exit code.
 *
 * No shell: the arguments reach the program exactly as given, so a rung
 * records the command that ran and not a string a shell reinterpreted. The
 * output goes straight to the terminal — the run records the exit, the log is
 * the person's. A command that cannot start is 127 and one killed by a signal
 * is 128 + its number, as a shell would say.
 */
function execute(command: string[], workingDirectory: string): Promise<number> {
	return new Promise((resolvePromise) => {
		const child = spawn(command[0], command.slice(1), {
			cwd: workingDirectory,
			shell: false,
			stdio: 'inherit',
		})

		child.once('error', () => resolvePromise(127))
		child.once('exit', (code, signal) =>
			resolvePromise(
				code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1),
			),
		)
	})
}

/**
 * The command as a person would type it back. The rung ran without a shell,
 * but the record is read by people and pasted into terminals, and
 * `node -e process.exit(2)` is not the command that ran.
 */
export function quoted(command: string[]): string {
	return command
		.map((part) => {
			const plain = /^[\w@%+=:,./-]+$/.test(part)

			return plain ? part : `'${part.replace(/'/g, `'\\''`)}'`
		})
		.join(' ')
}

/**
 * Why a ref cannot be evidence, or nothing: it must name an existing file
 * inside the project. `../` and absolute paths elsewhere are refused — a
 * reviewer opens evidence from the project, and a file outside it is not part
 * of what is being delivered.
 */
function refProblem(workingDirectory: string, ref: string): string | undefined {
	const path = ref.replace(/:\d+(?::\d+)?$/, '')
	const inside = relative(workingDirectory, resolve(workingDirectory, path))

	if (inside === '') {
		return `${ref} is outside the project`
	}

	const climbsOut = inside.startsWith('..')

	if (climbsOut) {
		return `${ref} is outside the project`
	}

	const absolute = isAbsolute(inside)

	if (absolute) {
		return `${ref} is outside the project`
	}

	const exists = existsSync(resolve(workingDirectory, path))

	return exists ? undefined : `${ref} does not name a file in the project`
}

async function loadRun(workingDirectory: string, task: string): Promise<Run> {
	const file = resolve(workingDirectory, runPath(task))
	const exists = existsSync(file)

	if (!exists) {
		refuse(`${task} has no run — \`turystack-proof run-start\` starts one`)
	}

	const read = await readRun(file)

	if ('problems' in read) {
		refuse(
			`${runPath(task)} is not a run this runner wrote — ${read.problems.join('; ')}. A run changes only through run-event (HRN-33)`,
		)
	}

	return read.run
}

/**
 * The parts an agent takes with its own. Only the Framer does, on a small
 * change, and only parts nobody started: a part at work has its own agent.
 */
function coveredBy(run: Run, agent: AgentRun, asked: string[]): AgentId[] {
	const kept = agent.covers ?? []

	if (asked.length === 0) {
		return kept
	}

	if (agent.id !== 'framer') {
		refuse(`--covers is the Framer's; ${agentName(agent.id)} does its own part`)
	}

	const covers = asked.map((id) => {
		const known = isAgentId(id)

		if (!known) {
			return refuse(`--covers names ${id}, not an agent of the harness`)
		}

		const coverable = COVERABLE.includes(id)

		if (!coverable) {
			return refuse(
				`--covers ${id}: the Framer covers ${COVERABLE.join(', ')} and nothing else`,
			)
		}

		const { status } = agentOf(run, id)

		if (status !== 'pending' && status !== 'n/a') {
			return refuse(`--covers ${id}: ${agentName(id)} is ${status}`)
		}

		return id
	})

	return [
		...new Set([
			...kept,
			...covers,
		]),
	]
}

function blockingQuestion(run: Run, agent: AgentRun): string | undefined {
	return run.questions.find((question) => isHeldBy(question, agent))?.id
}

/** A person, by name — never one of the agents, however it is spelled. */
function namesAnAgent(value: string): boolean {
	const lower = value.toLowerCase()

	return AGENTS.some(
		(agent) => agent.id === lower || agent.name.toLowerCase() === lower,
	)
}

/** Two starts at the same moment would take the same number; the lock refuses the second. */
async function nextWorkId(workingDirectory: string): Promise<string> {
	const names = await readdir(resolve(workingDirectory, RUNS_DIRECTORY)).catch(
		() => [],
	)
	const numbers = names.map((name) => Number(/^W-(\d+)$/.exec(name)?.[1] ?? 0))

	return `W-${Math.max(0, ...numbers) + 1}`
}

/** What the run is of: the task named, or work described by its title. */
async function subjectOf(
	options: string[],
	io: RunIO,
): Promise<{
	base: string
	delivery?: boolean
	id: string
	impact?: Impact
	title?: string
}> {
	const title = one(options, '--title')
	const namesTask = options.includes('--task')

	if (title && namesTask) {
		refuse('--title is for work with no task; a task has its own')
	}

	if (title) {
		// The commit, not the name HEAD: the name moves with every commit.
		const head = await commitOf(io.workingDirectory, 'HEAD')

		return {
			base:
				one(options, '--base') ??
				head ??
				refuse('there is no commit to measure this work from'),
			id: await nextWorkId(io.workingDirectory),
			title: shortText('--title', title),
		}
	}

	if (!namesTask) {
		refuse(
			'--task <T-n> names a task of the board, or --title <text> says what the work is when it has none',
		)
	}

	const id = required(options, '--task')
	const tasks = await boardTasks(io.workingDirectory)

	if (!tasks) {
		refuse(
			`no readable board at ${BOARD_FILE} — work with no task is started with --title`,
		)
	}

	const onBoard = tasks.find((candidate) => candidate.id === id)

	if (!onBoard) {
		refuse(
			`${id} is not on the board — work with no task is started with --title`,
		)
	}

	if (onBoard.status === 'done' || onBoard.status === 'superseded') {
		refuse(`${id} is ${onBoard.status}, which is final — ${NEW_TASK}`)
	}

	const delivery = isDelivery(onBoard)
	// A delivery starts with the conversation, before anything was validated.
	const head = delivery
		? await commitOf(io.workingDirectory, 'HEAD')
		: undefined

	return {
		// What the person validated is where the build starts, and it is on the task.
		base:
			one(options, '--base') ??
			onBoard.designValidatedCommit ??
			head ??
			refuse('--base is required on a task with no designValidatedCommit'),
		delivery,
		id,
		impact: impactOf(onBoard),
	}
}

const SHORT_TEXT = 100

/** One line of the panel: a person reads it at a glance. */
function shortText(option: string, value: string): string {
	const text = value.trim()

	if (text === '') {
		refuse(`${option} is empty`)
	}

	// Control characters would let a text move the cursor of who reads it.
	const oneLine = !/\p{Cc}/u.test(text)

	if (!oneLine) {
		refuse(`${option} is one line of plain text`)
	}

	return text.length <= SHORT_TEXT
		? text
		: refuse(`${option} has ${text.length} characters, over ${SHORT_TEXT}`)
}

async function runStart(options: string[], io: RunIO, now: Date) {
	const branch = required(options, '--branch')
	const {
		base,
		delivery,
		id: task,
		impact,
		title,
	} = await subjectOf(options, io)

	// The base is what committed work is measured from; a ref git cannot
	// resolve here (a repo on `master` asked for `main`) would make every
	// rung's check meaningless, so the run does not start on it.
	try {
		await git(io.workingDirectory, [
			'rev-parse',
			'--verify',
			'--quiet',
			`${base}^{commit}`,
		])
	} catch {
		refuse(
			`--base ${base} does not name a commit in this repository — name the branch this task's branch starts from`,
		)
	}

	const baseSha = await mergeBase(io.workingDirectory, base)

	if (!baseSha) {
		refuse(
			`HEAD shares no history with ${base} — a task's branch starts from its base`,
		)
	}

	const file = resolve(io.workingDirectory, runPath(task))

	return withRunLock(
		dirname(file),
		async () => {
			// Whatever its status: a done run is the record of a delivery, and a
			// change to delivered work is a new task, not a second run of this one.
			const exists = existsSync(file)

			if (exists) {
				refuse(
					`${runPath(task)} already exists — a task has one run; continue it with run-event, or open a new task`,
				)
			}

			const run = newRun(task, branch, now, base, baseSha)
			const pr = one(options, '--pr')

			if (pr) {
				run.pr = pr
			}

			if (title) {
				run.title = title
			}

			if (delivery) {
				run.delivery = true
			}

			const unneeded = settleByImpact(run, impact)

			await writeWhole(file, run)
			io.standardOutput(
				`started ${task} on ${branch} (base ${base}) — ${runPath(task)}\n`,
			)

			if (unneeded.length > 0) {
				io.standardOutput(
					`  not needed: ${unneeded.map(agentName).join(', ')} — the task's impact gives them nothing\n`,
				)
			}

			return 0
		},
		io.errorOutput,
	)
}

/**
 * What a move of an agent means for a delivery: the task, the part it is on, and
 * why that part may not start or be done. Read under the lock: another agent may
 * have just started the part this one is built on.
 */
const NEW_TASK = 'a change to delivered work is a new task'

type DeliveryMove = {
	item?: Item
	problems: string[]
	task: Task
}

const STILL_NEEDED = {
	code: 'whose code is not done yet',
	contract: 'whose contract is not done yet',
	task: 'not done yet',
}

/** Why who leads an item may not start it, the other tasks included. */
function leadStartProblems(tasks: Task[], task: Task, item: Item): string[] {
	const final = task.status === 'done' || task.status === 'superseded'

	if (final) {
		return [
			`${task.id} is ${task.status}, which is final — ${NEW_TASK}`,
		]
	}

	const reopened = item.status === 'done'

	if (item.part === 'contract' && reopened && contractFrozenFor(task)) {
		return [
			'the contract froze when a person validated it — their yes to the change goes first in contractChangeApprovedBy and contractChangeApprovedAt (HRN-39)',
		]
	}

	const held = heldBy(tasks, task, item.part)

	return [
		...itemStartProblems(task, item),
		...(held.length > 0
			? [
					`${task.id} depends on ${held
						.map(
							(id) =>
								`${id}, ${STILL_NEEDED[neededOf(tasks, item.part, id) ?? 'task']}`,
						)
						.join('; ')}`,
				]
			: []),
	]
}

/** The item `--part` names on a start; an instruction is for one. */
function partToStart(options: string[]): string | undefined {
	const named = many(options, '--part')

	if (named.length > 1) {
		refuse(
			`--part names ${named.join(' and ')} — an instruction is for one part: who does the contract ends there, and the next part is another start (HRN-59)`,
		)
	}

	return named[0]
}

/** `--part names one: T-48.2, T-48.3`, when an agent has several items in hand. */
function onlyOne(records: AgentRun[], option: string): AgentRun {
	if (records.length > 1) {
		refuse(
			`${agentName(records[0].id)} is on ${records.length} items — ${option} names one: ${records.map(({ item, part }) => item ?? part).join(', ')}`,
		)
	}

	return records[0]
}

/**
 * The record of the agent a move is about: on a start, the one for the item; on
 * any other, the item `--part` names or the only one it has in hand.
 */
function agentFor(
	run: Run,
	task: Task | undefined,
	agentId: AgentId,
	kind: string,
	options: string[],
): AgentRun {
	const name = kind === 'start' ? partToStart(options) : one(options, '--part')
	const item = task && name ? itemNamed(task, name) : undefined

	if (kind === 'start') {
		return task && item
			? recordToStart(run, agentId, task, item)
			: agentOf(run, agentId)
	}

	if (!task || !name) {
		return onlyOne(recordsInHand(run, agentId), '--part')
	}

	return item
		? (recordOn(run, agentId, task, item) ??
				refuse(`${agentName(agentId)} is not on ${name}`))
		: refuse(unknownItem(task, name))
}

/** Who a failure goes back to: an agent of the harness, or the lead of an item. */
function returnedTo(
	run: Run,
	task: Task | undefined,
	target: string,
): AgentRun {
	const item = task ? itemNamed(task, target) : undefined

	if (task && item) {
		const { lead } = PART_RULES[item.part]

		return (
			recordOn(run, lead, task, item) ??
			refuse(`--route-to ${target}: ${agentName(lead)} has not worked on it`)
		)
	}

	const known = isAgentId(target)

	if (!known) {
		return refuse(`--route-to ${target} is not an agent of the harness`)
	}

	// A failure goes to the owner of its root cause, and the Foreman owns no
	// code (HRN-29).
	if (target === 'foreman') {
		return refuse(
			`--route-to ${target}: a failure goes back to the agent that owns its root cause, and ${agentName(target)} owns no code`,
		)
	}

	const owner = ownerOf(run, target)

	return owner.id === target
		? onlyOne(recordsToReturnTo(run, target), '--route-to')
		: owner
}

async function deliveryMove(
	run: Run,
	tasks: Task[],
	agent: AgentRun,
	kind: string,
	options: string[],
	io: RunIO,
): Promise<DeliveryMove | undefined> {
	const task = tasks.find(({ id }) => id === run.task)
	const parted = isDelivery(task)

	if (!parted && options.includes('--part')) {
		refuse(`${run.task} is not a delivery: it has no parts`)
	}

	const builds = kind === 'start' || kind === 'finish' || kind === 'close'

	if (builds && parted !== (run.delivery === true)) {
		refuse(
			task
				? `${run.task} ${parted ? 'gained' : 'lost'} its parts after its run started — delete ${runPath(run.task)} and start the run again`
				: `${run.task} is a delivery, and no readable ${TASKS_DIRECTORY}/${run.task}.json says where its parts are`,
		)
	}

	if (!task || !parted) {
		return undefined
	}

	const name = agentName(agent.id)
	const asked =
		kind === 'start' ? one(options, '--part') : (agent.item ?? agent.part)
	const nothingToMove =
		agent.id === 'foreman' || (kind === 'finish' && asked === undefined)

	if (nothingToMove) {
		return {
			problems: [],
			task,
		}
	}

	// They work on the whole delivery, before it and after it.
	if (agent.id === 'architect' || agent.id === 'certifier') {
		if (asked) {
			refuse(`${name} works on the whole delivery; --part is not for it`)
		}

		const unfinished = itemsOf(task).filter(({ status }) => status !== 'done')

		return {
			problems:
				agent.id === 'certifier' && kind === 'start' && unfinished.length > 0
					? [
							`it reviews the whole delivery, once, and ${unfinished.map((item) => itemName(task, item)).join(', ')} ${unfinished.length === 1 ? 'is' : 'are'} not done`,
						]
					: [],
			task,
		}
	}

	if (kind !== 'start' && kind !== 'finish') {
		return {
			problems: [],
			task,
		}
	}

	const item =
		kind === 'start' ? itemNamed(task, asked ?? '') : itemOfAgent(task, agent)

	if (!item) {
		return refuse(unknownItem(task, asked))
	}

	const { lead } = PART_RULES[item.part]
	const leads = lead === agent.id

	if (kind === 'start') {
		return {
			item,
			problems: leads
				? leadStartProblems(tasks, task, item)
				: item.status === 'doing'
					? []
					: [
							`the ${asked} part is ${item.status} — ${agentName(lead)} leads it and starts it first`,
						],
			task,
		}
	}

	return {
		item,
		problems: leads
			? [
					...helpersOn(run, lead, task, item).map(
						({ id }) => `${agentName(id)} is still on this part`,
					),
					...partReportProblems(
						await readPartReport(io.workingDirectory, task, item),
						task,
						item,
					),
				]
			: passProblems(agent),
		task,
	}
}

/** Moves an item on the board's own file, as it is written there. */
async function moveItem(
	workingDirectory: string,
	{ item, task }: DeliveryMove,
	kind: string,
	at: string,
): Promise<void> {
	if (!item) {
		return
	}

	const file = resolve(workingDirectory, TASKS_DIRECTORY, `${task.id}.json`)
	const written = JSON.parse(await readFile(file, 'utf8')) as Task
	const name = itemName(task, item)

	if (kind === 'start') {
		startItem(written, name, at)
	} else {
		finishItem(written, name, at)
	}

	await writeWhole(file, written)
}

const HALTED = `the third routed failure stopped the run at pending-hitl, and no agent moves until a person decides (HRN-30) — \`run-event --kind resume\``

/** What no move may do to a run in its current status. */
function guard(run: Run, kind: string): void {
	if (run.status === 'done') {
		refuse(
			`${run.task}'s run is done — done is final; a change to delivered work is a new task`,
		)
	}

	if (run.status === 'pending-hitl') {
		const haltedKind = [
			'start',
			'rung',
			'evidence',
			'finish',
			'fail',
			'close',
		].includes(kind)

		if (haltedKind) {
			refuse(`${run.task}: ${HALTED}`)
		}
	}
}

/**
 * Send every passed or running agent downstream of `owner` back to pending.
 *
 * A routed failure reopens the owner's work, and what was proved on top of it
 * was proved against code that is about to change.
 */
function invalidateDownstream(
	run: Run,
	owner: AgentId,
	by: string,
	log: (kind: EventKind, message: string) => void,
): void {
	for (const id of downstreamOf(owner)) {
		const agent = agentOf(run, id)

		// Running too: its rung in flight is then refused on record, because
		// it was proving work built on what is about to change.
		if (agent.status === 'passed' || agent.status === 'running') {
			agent.status = 'pending'
			agent.reason = `invalidated: ${agentName(owner)} reopened by ${by}`
			delete agent.ended_at
			log('route', `${agentName(id)} back to pending — ${agent.reason}`)
		}
	}
}

/** The impact grew: who it now gives work to is back, and what stood on that reopens. */
function recall(run: Run, task: Task | undefined, io: RunIO, at: string): void {
	for (const agent of calledSince(run, impactOf(task))) {
		const name = agentName(agent.id)
		const log = (kind: EventKind, message: string) =>
			run.events.push(eventOf(agent, at, kind, message))

		agent.status = 'pending'
		agent.reason = "the task's impact now has work for it"
		log('route', `${name} back to pending — ${agent.reason}`)
		invalidateDownstream(run, agent.id, "the task's impact", log)
		io.errorOutput(`  ${name} is back: ${agent.reason}\n`)
	}
}

/** An item that was done starts again: whoever built on it goes back to waiting. */
function reopen(
	run: Run,
	task: Task,
	item: Item,
	leadBack: AgentId,
	log: (kind: EventKind, message: string) => void,
): void {
	if (item.status !== 'done' || PART_RULES[item.part].lead !== leadBack) {
		return
	}

	const after = partsAfter(item.part)

	for (const agent of run.agents) {
		const builtOnIt =
			agent.id === 'certifier' ||
			(agent.part !== undefined && after.includes(agent.part))
		const settled = agent.status === 'passed' || agent.status === 'running'

		if (builtOnIt && settled) {
			agent.status = 'pending'
			agent.reason = `the ${itemName(task, item)} part was reopened`
			delete agent.ended_at
			log('route', `${agentTitle(agent)} back to pending — ${agent.reason}`)
		}
	}
}

/**
 * Apply one event to a run. Returns the exit code; a refusal that leaves
 * nothing behind throws instead.
 *
 * Every move is load → apply → write under the run's lock, so two moves never
 * interleave and lose one. A rung is the exception in one way only: its
 * command runs outside the lock (it may take minutes), and the result is
 * applied under the lock to the run as it is then.
 */
async function runEvent(
	options: string[],
	command: string[],
	io: RunIO,
	clock: () => Date,
) {
	const task = runIdOf(options)

	required(options, '--agent')

	const kind = required(options, '--kind')
	const agentIds = [
		...new Set(many(options, '--agent')),
	].map((id) => {
		const known = isAgentId(id)

		return known
			? id
			: refuse(`${id} is not an agent of the harness (${AGENT_IDS.join(', ')})`)
	})
	const agentId = agentIds[0]

	if (agentIds.length > 1 && kind !== 'na') {
		refuse(`--kind ${kind} is for one agent; only na takes several`)
	}

	const file = resolve(io.workingDirectory, runPath(task))

	if (kind === 'rung') {
		return runRung(task, agentId, options, command, io, clock)
	}

	// A scope decision reads git, which is done before the lock is taken so
	// the lock is held only for the write.
	let changed: string[] | undefined

	if (kind === 'scope') {
		const run = await loadRun(io.workingDirectory, task)
		const fork = await forkOf(io.workingDirectory, run)

		changed = fork
			? await changedFiles(io.workingDirectory, fork.sha)
			: undefined

		if (changed === undefined) {
			refuse(
				`cannot read what this branch changed since ${run.base} — a scope decision is checked against git`,
			)
		}
	}

	// What a frozen contract owes `scope` and `close`, read before the lock too.
	const freeze: Freeze = {
		frozen: false,
	}

	// Before the lock, which would leave an empty folder of a run nobody started.
	await loadRun(io.workingDirectory, task)

	const board = await taskOf(io.workingDirectory, task)

	if (kind === 'start' || kind === 'scope' || kind === 'close') {
		freeze.frozen = contractFrozenFor(board)

		if (freeze.frozen && kind !== 'start') {
			freeze.changes = await contractChanges(io.workingDirectory, board)
		}
	}

	// A rebase re-points the run at a new base; the ref is read here, before
	// the lock, like every other git question.
	let rebase:
		| {
				base: string
				sha: string
		  }
		| undefined

	if (kind === 'rebase') {
		const ref = required(options, '--base')
		const commit = await commitOf(io.workingDirectory, ref)
		let sha: string | undefined

		if (commit) {
			sha = await mergeBase(io.workingDirectory, ref)
		}

		if (!sha) {
			refuse(
				`--base ${ref} does not name a commit HEAD shares history with — name the branch the task's branch now starts from`,
			)
		}

		rebase = {
			base: ref,
			sha,
		}
	}

	return withRunLock(
		dirname(file),
		async () => {
			const run = await loadRun(io.workingDirectory, task)
			const tasks = (await boardTasks(io.workingDirectory)) ?? []

			if (run.status === 'running' || run.status === 'blocked') {
				recall(
					run,
					tasks.find(({ id }) => id === task),
					io,
					stamp(run, clock()),
				)
			}

			const onBoard = tasks.find(({ id }) => id === task)
			const agent = agentFor(run, onBoard, agentId, kind, options)
			const move = await deliveryMove(run, tasks, agent, kind, options, io)
			const at = stamp(run, clock())
			const code = apply(
				run,
				agent,
				kind,
				options,
				io,
				at,
				changed,
				rebase,
				freeze,
				move,
			)

			// Several agents, one reason: refused for one is refused for all.
			for (const other of agentIds.slice(1)) {
				apply(
					run,
					agentFor(run, onBoard, other, kind, options),
					kind,
					options,
					io,
					stamp(run, clock()),
				)
			}

			settle(run)
			await writeWhole(file, run)

			const moves =
				kind === 'start' || kind === 'finish'
					? move?.item && PART_RULES[move.item.part].lead === agentId
					: false

			if (move && moves && code === 0) {
				await moveItem(io.workingDirectory, move, kind, at)
			}

			return code
		},
		io.errorOutput,
	)
}

async function runRung(
	task: string,
	agentId: AgentId,
	options: string[],
	command: string[],
	io: RunIO,
	clock: () => Date,
): Promise<number> {
	const rungName = required(options, '--rung')

	if (command.length === 0) {
		refuse('a rung runs a command: `--rung <name> -- <command...>`')
	}

	const before = await loadRun(io.workingDirectory, task)

	guard(before, 'rung')

	const chosen = agentFor(
		before,
		await taskOf(io.workingDirectory, task),
		agentId,
		'rung',
		options,
	)
	const name = agentTitle(chosen)
	const attempt = chosen.started_at
	const statusBefore = chosen.status

	if (statusBefore !== 'running') {
		refuse(`${name} is ${statusBefore}, not running — start it first`)
	}

	// Without the fork point the check below would see only uncommitted
	// files and pass everything committed; the rung does not run blind.
	const fork = await forkOf(io.workingDirectory, before)

	if (!fork) {
		refuse(
			`cannot find where HEAD left ${before.base}, and base_sha ${before.base_sha.slice(0, 7)} is not a commit here — out-of-scope files cannot be checked, so the rung does not run; \`run-event --agent foreman --kind rebase --base <ref>\` re-points the run`,
		)
	}

	io.errorOutput(`  out of scope measured from ${fork.from}\n`)

	const exit = await execute(command, io.workingDirectory)
	const changed = await changedFiles(io.workingDirectory, fork.sha)
	const board = await taskOf(io.workingDirectory, task)
	const frozen = contractFrozenFor(board)
	// The run's base can be moved; what a frozen contract is measured from cannot.
	const frozenWrites: ContractChanges = frozen
		? await contractChanges(io.workingDirectory, board)
		: {
				kind: 'no-git',
			}
	const file = resolve(io.workingDirectory, runPath(task))

	return withRunLock(
		dirname(file),
		async () => {
			// The command took its time and other agents wrote meanwhile: the
			// result is applied to the run as it is now, and only if the agent
			// is still on the attempt the command was run for.
			const run = await loadRun(io.workingDirectory, task)
			const agent =
				recordsOf(run, agentId).find(
					({ item, part }) => item === chosen.item && part === chosen.part,
				) ?? agentOf(run, agentId)
			const at = stamp(run, clock())
			const log = (eventKind: EventKind, message: string) =>
				run.events.push(eventOf(agent, at, eventKind, message))
			const outside =
				changed === undefined
					? []
					: outsideSlices(
							run,
							[
								...new Set([
									...changed,
									...(frozenWrites.kind === 'read' ? frozenWrites.files : []),
								]),
							],
							frozen,
						)

			if (changed === undefined) {
				io.errorOutput(
					'  git could not list the changed files — files outside the slices were not checked\n',
				)
			}

			for (const path of outside) {
				io.errorOutput(
					`  out of scope: ${path} — outside every slice; accept or revert it before the run can close\n`,
				)
			}

			const stale =
				run.status === 'done' ||
				run.status === 'pending-hitl' ||
				agent.status !== 'running' ||
				agent.started_at !== attempt

			// A file written outside the plan is a side effect whether or not
			// the rung's exit still counts, so it is recorded either way —
			// except on a done run, which is final; then it is only reported.
			if (run.status !== 'done') {
				for (const entry of outside) {
					run.out_of_scope.push({
						agent: agentId,
						at,
						decision: null,
						file: entry,
						...(agent.item
							? {
									item: agent.item,
								}
							: {}),
					})
					log('scope', `${entry} written outside every slice`)
				}
			}

			if (stale) {
				if (run.status !== 'done' && outside.length > 0) {
					settle(run)
					await writeWhole(file, run)
				}

				io.errorOutput(
					`refused: ${name}'s ${rungName} exited ${exit} but was not recorded — while it ran, the run became ${run.status} and ${name} ${agent.status === 'running' ? 'started a new attempt' : `became ${agent.status}`}\n`,
				)

				return 1
			}

			agent.rungs.push({
				at,
				command: quoted(command),
				exit,
				name: rungName,
			})
			log('rung', `${rungName} exit ${exit} · ${quoted(command)}`)

			settle(run)
			await writeWhole(file, run)
			io.standardOutput(`${name} · ${rungName} exit ${exit}\n`)

			return exit === 0 ? 0 : 1
		},
		io.errorOutput,
	)
}

/** The rule every reader states the same way (`HRN-30`). */
const THIRD_FAILURE = 'the third routed failure stops the run at pending-hitl'

function apply(
	run: Run,
	agent: AgentRun,
	kind: string,
	options: string[],
	io: RunIO,
	at: string,
	changed?: string[],
	rebase?: {
		base: string
		sha: string
	},
	freeze: Freeze = {
		frozen: false,
	},
	move?: DeliveryMove,
): number {
	guard(run, kind)

	const task = run.task
	const agentId = agent.id
	const name = agentTitle(agent)
	const log = (eventKind: EventKind, message: string) =>
		run.events.push(eventOf(agent, at, eventKind, message))

	const pr = one(options, '--pr')

	if (pr) {
		run.pr = pr
	}

	switch (kind) {
		case 'start': {
			if (agent.status === 'running') {
				refuse(`${name} is running — it finishes what it has before it starts`)
			}

			// On a delivery a part may start again, and what was built on it reopens.
			if (agent.status === 'passed' && !move?.item) {
				refuse(
					`${name} is passed — a passed agent goes back to work only when a failure is routed to it`,
				)
			}

			const waiting = blockingQuestion(run, agent)

			if (waiting) {
				refuse(`${name} is blocked by ${waiting}, which is still open`)
			}

			if (agentId === 'foreman') {
				refuse(
					'the Foreman hands the work out and does none of it — start the agent of the part',
				)
			}

			if (move && move.problems.length > 0) {
				refuse(`${name} cannot start: ${move.problems.join('; ')}`)
			}

			const doing = shortText('--doing', required(options, '--doing'))
			const covers = coveredBy(run, agent, many(options, '--covers'))

			// The flow is an order, not a suggestion: an agent builds on what is
			// upstream of it, so it starts only once all of that is passed or
			// does not apply.
			const waitingOn = waitsFor(run, agentId).filter(
				(upstream) => !covers.includes(upstream.id),
			)

			if (waitingOn.length > 0) {
				refuse(
					`${name} starts after ${waitingOn.map((upstream) => `${agentName(upstream.id)} (${upstream.status})`).join(', ')} — every agent upstream of it is passed or n/a first`,
				)
			}

			const running = run.agents.filter(
				(candidate) => candidate.status === 'running',
			)

			const files = many(options, '--files')
			const frozen = freeze.frozen
				? files.find((glob) => sliceNamesContract(glob))
				: undefined

			if (frozen) {
				refuse(
					`${name}'s slice ${frozen} writes the contract (a .controller.contract.ts, the API's contract.ts, openapi.ts, design.ts or openapi/, or an entity schema), which froze when a person validated the Design — a change returns to the person, and the task records it in contractChangeApprovedBy and contractChangeApprovedAt (HRN-39)`,
				)
			}

			const slice = [
				...new Set([
					...agent.files,
					...files,
				]),
			]

			// Agents running together write disjoint files (HRN-34): two
			// slices that might share a file are refused before either writes.
			for (const other of running) {
				for (const mine of slice) {
					const theirs = other.files.find((glob) => slicesOverlap(mine, glob))

					if (theirs) {
						refuse(
							`${name}'s slice ${mine} overlaps ${agentTitle(other)}'s ${theirs}, and ${agentTitle(other)} is running — agents running together write disjoint files (HRN-34)`,
						)
					}
				}
			}

			for (const id of covers) {
				Object.assign(agentOf(run, id), {
					reason: `covered by ${name}`,
					status: 'n/a',
				})
			}

			if (covers.length > 0) {
				agent.covers = covers
			}

			if (move?.item) {
				reopen(run, move.task, move.item, agentId, log)
			}

			agent.doing = doing
			agent.files = slice
			agent.status = 'running'
			agent.started_at = at
			delete agent.ended_at
			delete agent.reason
			delete agent.returned_to
			log(
				'start',
				files.length > 0 ? `${doing} · slice ${files.join(', ')}` : doing,
			)
			return 0
		}

		case 'evidence': {
			const evidenceKind = required(options, '--evidence-kind')
			const ref = required(options, '--ref')

			const knownKind = EVIDENCE_KINDS.includes(evidenceKind as EvidenceKind)

			if (!knownKind) {
				refuse(
					`--evidence-kind is ${evidenceKind}, not one of ${EVIDENCE_KINDS.join(', ')}`,
				)
			}

			// Evidence names a file a reviewer can open; a ref to nothing is a
			// claim with a path-shaped decoration.
			const problem = refProblem(io.workingDirectory, ref)

			if (problem) {
				refuse(problem)
			}

			if (agent.status !== 'running') {
				refuse(
					`${name} is ${agent.status}, not running — evidence belongs to work in progress`,
				)
			}

			agent.evidence.push({
				at,
				kind: evidenceKind as EvidenceKind,
				ref,
			})
			log('evidence', `${evidenceKind} ${ref}`)
			return 0
		}

		case 'finish': {
			if (agent.status !== 'running') {
				refuse(`${name} is ${agent.status}, not running`)
			}

			const problems =
				move?.item !== undefined ? move.problems : passProblems(agent)

			if (problems.length > 0) {
				log('finish', `refused: ${problems.join('; ')}`)
				io.errorOutput(`${name} cannot pass — ${problems.join('; ')}\n`)
				return 1
			}

			agent.status = 'passed'
			agent.ended_at = at
			log('finish', 'passed')
			io.standardOutput(`${name} passed\n`)
			return 0
		}

		case 'fail': {
			const reason = required(options, '--reason')
			const target = required(options, '--route-to')

			if (agent.status !== 'running') {
				refuse(
					`${name} is ${agent.status}, not running — a failure is found by an agent at work`,
				)
			}

			const owner = returnedTo(run, move?.task, target)

			agent.status = 'failed'
			agent.reason = reason
			agent.returned_to = owner.id
			agent.ended_at = at
			log('fail', reason)

			if (run.cycle + 1 > MAX_CYCLES) {
				// Recorded and not routed: trying again is the move HRN-30 takes
				// away from the agents.
				run.cycle += 1
				run.status = 'pending-hitl'
				log(
					'route',
					`${name} → ${agentTitle(owner)} not routed: ${THIRD_FAILURE}`,
				)
				io.errorOutput(
					`${task} is pending-hitl — ${THIRD_FAILURE}; no agent starts until a person decides\n`,
				)
				return 0
			}

			run.cycle += 1

			owner.status = 'pending'
			owner.reason = `returned by ${name}: ${reason}`
			delete owner.ended_at
			log(
				'route',
				`${name} → ${agentTitle(owner)} · ${reason} · cycle ${run.cycle}/${MAX_CYCLES}`,
			)

			// On a delivery the part reopens when its agent goes back to it.
			if (!move) {
				invalidateDownstream(run, owner.id, name, log)
			}

			io.standardOutput(
				`${name} failed → ${agentTitle(owner)} · cycle ${run.cycle}/${MAX_CYCLES}\n`,
			)
			return 0
		}

		case 'na':
		case 'block': {
			const reason = required(options, '--reason')

			if (agent.status !== 'pending' && agent.status !== 'running') {
				refuse(
					`${name} is ${agent.status} — only pending or running work can be ${kind === 'na' ? 'n/a' : 'blocked'}`,
				)
			}

			agent.status = kind === 'na' ? 'n/a' : 'blocked'
			agent.reason = reason
			log(kind, reason)
			return 0
		}

		case 'question': {
			const id = required(options, '--id')
			const text = required(options, '--text')
			const choices = many(options, '--option')
			const blocks = many(options, '--blocks')

			const questionId = QUESTION_ID.test(id)

			if (!questionId) {
				refuse(`${id} is not a Q-n question id`)
			}

			const alreadyAsked = run.questions.some((question) => question.id === id)

			if (alreadyAsked) {
				refuse(`${id} was already asked in this run`)
			}

			if (choices.length === 0) {
				refuse('a question carries its options: --option <o>...')
			}

			const unknown = blocks.filter((blocked) => !isBlockable(blocked))

			if (unknown.length > 0) {
				refuse(
					`--blocks names ${unknown.join(', ')}, not an agent of the harness nor an item`,
				)
			}

			const question: Question = {
				blocks,
				id,
				options: choices,
				status: 'open',
				text,
			}

			run.questions.push(question)

			// Only the branch that needs the answer stops; the rest go on.
			for (const waiting of run.agents.filter((entry) =>
				isHeldBy(question, entry),
			)) {
				if (waiting.status === 'running') {
					waiting.status = 'blocked'
					waiting.reason = `waiting on ${id}`
				} else if (waiting.status === 'blocked') {
					const waitingOnQuestion = waiting.reason?.startsWith('waiting on Q-')

					if (waitingOnQuestion) {
						waiting.reason = `${waiting.reason}, ${id}`
					}
				}
			}

			log('question', `${id} · ${text}`)
			return 0
		}

		case 'answer': {
			const id = required(options, '--id')
			const answer = required(options, '--answer')
			const question = run.questions.find((candidate) => candidate.id === id)

			if (question?.status !== 'open') {
				refuse(`${id} is not an open question in this run`)
			}

			question.status = 'answered'
			question.answer = answer

			const decided = one(options, '--decided-as')

			if (decided) {
				question.decided_as = decided
			}

			// An agent waiting on several questions goes back to work when the
			// last of them is answered, whichever order they are answered in.
			for (const waiting of run.agents) {
				if (waiting.status !== 'blocked') {
					continue
				}

				const waitingOnQuestion = waiting.reason?.startsWith('waiting on Q-')

				if (!waitingOnQuestion) {
					continue
				}

				const stillBlocked = blockingQuestion(run, waiting)

				if (!stillBlocked) {
					waiting.status = 'pending'
					delete waiting.reason
				}
			}

			log('answer', `${id} → ${answer}${decided ? ` (${decided})` : ''}`)
			return 0
		}

		case 'gap': {
			const symbol = required(options, '--symbol')
			const open = run.gaps.find(
				(gap) => gap.symbol === symbol && gap.status === 'open',
			)

			const closing = options.includes('--close')

			if (closing) {
				if (!open) {
					refuse(`no open gap for ${symbol}`)
				}

				open.status = 'closed'
				log('gap', `${symbol} closed`)
				return 0
			}

			if (open) {
				refuse(`${symbol} is already an open gap`)
			}

			run.gaps.push({
				needed_by: agentId,
				status: 'open',
				symbol,
			})
			log('gap', `${name} needs ${symbol}`)
			return 0
		}

		case 'scope': {
			const target = required(options, '--file')
			const decision = required(options, '--decision')

			if (decision !== 'accepted' && decision !== 'reverted') {
				refuse(`--decision is ${decision}, not accepted or reverted`)
			}

			const entry = run.out_of_scope.find(
				(candidate) => candidate.file === target && candidate.decision === null,
			)

			if (!entry) {
				refuse(`${target} is not an undecided out-of-scope file in this run`)
			}

			// "Reverted" is a claim about the branch, so it is checked against
			// what the branch has changed.
			if (decision === 'reverted') {
				const stillChanged = changed?.includes(target)

				if (stillChanged) {
					refuse(`${target} is still changed on this branch — revert it first`)
				}
			}

			if (decision === 'reverted' && freeze.frozen) {
				const contractFile = isContractPath(target)

				if (contractFile) {
					const unchanged = isUnchanged(freeze.changes, target)

					if (!unchanged) {
						refuse(
							`${target} still differs from what the person validated — a file of the frozen contract is reverted to it, whatever the run's base says (HRN-39)`,
						)
					}
				}
			}

			if (decision === 'accepted' && freeze.frozen) {
				const contractFile = isContractPath(target)

				if (contractFile) {
					refuse(
						`${target} is in the contract, which froze when a person validated the Design — revert it, or record their yes in the task's contractChangeApprovedBy and contractChangeApprovedAt first (HRN-39)`,
					)
				}
			}

			entry.decision = decision

			// Accepting a file is the plan gaining it: the agent's slice grows,
			// so the next rung does not report the same file again.
			if (decision === 'accepted') {
				const writer =
					recordsOf(run, entry.agent).find(({ item }) => item === entry.item) ??
					agentOf(run, entry.agent)

				writer.files = [
					...new Set([
						...writer.files,
						target,
					]),
				]
			}

			log('scope', `${target} ${decision}`)
			return 0
		}

		case 'close': {
			if (run.status !== 'running') {
				refuse(
					`${task} is ${run.status}, not running — a run closes from running, with nothing blocked`,
				)
			}

			const problems = [
				...closeProblems(run, move?.task).map((problem) => problem.message),
				...freezeProblems(freeze),
			]

			if (problems.length > 0) {
				log('close', `refused: ${problems.join('; ')}`)
				io.errorOutput(`${task} cannot close — ${problems.join('; ')}\n`)
				return 1
			}

			run.status = 'done'
			run.ended_at = at
			log('close', 'done')
			io.standardOutput(`${task} done\n`)
			return 0
		}

		/**
		 * The only way out of `pending-hitl`, and it records a person's
		 * decision.
		 *
		 * `--by` names who decided and is refused when it names an agent,
		 * however spelled: the point of the stop is that the agents do not
		 * try again on their own say-so (`HRN-30`). The runner cannot prove
		 * who typed the command; it records the decision of the person named.
		 * The decision starts a new budget, so the cycle goes back to 1; the
		 * spent cycles stay in the timeline.
		 */
		case 'resume': {
			const by = (one(options, '--by') ?? '').trim()
			const reason = required(options, '--reason')
			const target = required(options, '--route-to')

			if (run.status !== 'pending-hitl') {
				refuse(
					`${task} is ${run.status}, not pending-hitl — resume answers a stopped run and nothing else`,
				)
			}

			if (agentId !== 'foreman') {
				refuse("the Foreman records a person's decision; --agent foreman")
			}

			if (by === '') {
				refuse('--by names the person who decided')
			}

			const byAgent = namesAnAgent(by)

			if (byAgent) {
				refuse(
					`--by ${by} is an agent — only a person resumes a run stopped at pending-hitl (HRN-30)`,
				)
			}

			const owner = returnedTo(run, move?.task, target)

			owner.status = 'pending'
			owner.reason = `resumed by ${by}: ${reason}`
			delete owner.ended_at
			run.cycle = 1
			run.status = 'running'
			log(
				'resume',
				`${by} decided: ${reason} → ${agentTitle(owner)} · cycle 1/${MAX_CYCLES}`,
			)

			if (!move) {
				invalidateDownstream(run, owner.id, by, log)
			}

			io.standardOutput(`${task} resumed by ${by} → ${agentTitle(owner)}\n`)
			return 0
		}

		/**
		 * Re-point the run at a new base — after a lower PR of a stack merged
		 * and the stack was rebased onto main. Only the Foreman moves it: the
		 * base decides what counts as this task's work.
		 */
		case 'rebase': {
			if (agentId !== 'foreman') {
				refuse('the Foreman re-points a run; --agent foreman')
			}

			if (!rebase) {
				refuse('--base <ref> is required')
			}

			const from = `${run.base} (${run.base_sha.slice(0, 7)})`

			run.base = rebase.base
			run.base_sha = rebase.sha
			log('rebase', `base ${from} → ${rebase.base} (${rebase.sha.slice(0, 7)})`)
			io.standardOutput(`${task} now measured from ${rebase.base}\n`)
			return 0
		}

		default:
			refuse(
				`--kind ${kind} is not one of start, rung, evidence, finish, fail, na, block, question, answer, gap, scope, close, resume, rebase`,
			)
	}

	return 0
}

/** Everything at work now, one line per agent; the runs that ended are left out. */
async function overview(options: string[], io: RunIO, now: Date) {
	const state = await loadPanelState(io.workingDirectory)
	const live = state.runs.flatMap(({ run }) =>
		run && run.status !== 'done'
			? [
					run,
				]
			: [],
	)
	const unreadable = state.runs.filter(({ problems }) => problems)
	const asJson = options.includes('--json')
	const idle = live.length === 0 && state.runs.length > 0
	const panel = () =>
		renderOverview(
			live,
			state.tasks,
			now,
			io.terminal,
			io.columns,
			state.project,
		)

	if (asJson) {
		io.standardOutput(`${JSON.stringify(live, null, 2)}\n`)
	} else if (!idle) {
		io.standardOutput(panel())
	} else if (unreadable.length === 0) {
		const planned = deliveriesOf(state.tasks).length > 0

		io.standardOutput(
			`Nobody is working now: every recorded work is done.\n${planned ? `\n${panel()}` : ''}`,
		)
	}

	for (const { problems, task } of unreadable) {
		io.errorOutput(`refused: ${runPath(task)} ${problems?.join('; ')}\n`)
	}

	return unreadable.length > 0 ? 1 : 0
}

async function status(options: string[], io: RunIO, now: Date) {
	const namesTask = options.includes('--task')

	if (!namesTask) {
		return overview(options, io, now)
	}

	const task = runIdOf(options)
	const run = await loadRun(io.workingDirectory, task)
	const asJson = options.includes('--json')

	if (asJson) {
		io.standardOutput(`${JSON.stringify(run, null, 2)}\n`)
		return 0
	}

	const board = await boardTasks(io.workingDirectory)

	io.standardOutput(
		renderStatus(
			run,
			board?.find((candidate) => candidate.id === task),
			now,
			io.terminal,
			io.columns,
			board,
		),
	)

	return 0
}

/**
 * Dispatch a run command. Returns the exit code, or undefined when the
 * command is not one of these.
 */
export async function runCommand(
	name: string,
	args: string[],
	io: RunIO,
): Promise<number | undefined> {
	const now = io.now?.() ?? new Date()
	const { command, options } = split(args)

	try {
		switch (name) {
			case 'run-start':
				return await runStart(options, io, now)
			case 'run-event':
				return await runEvent(
					options,
					command,
					io,
					() => io.now?.() ?? new Date(),
				)
			case 'status':
				return await status(options, io, now)
			default:
				return undefined
		}
	} catch (error) {
		if (error instanceof Refusal) {
			io.errorOutput(`refused: ${error.message}\n`)
			return 1
		}

		throw error
	}
}
