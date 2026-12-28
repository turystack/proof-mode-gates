import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { contractChanges } from '@/contract-freeze.js'
import { PART_RULES } from '@/parts.js'
import {
	agentName,
	closeProblems,
	contractFrozenFor,
	isBoardless,
	isContractPath,
	MAX_CYCLES,
	NEEDS_REASON,
	passProblems,
	type Run,
	runPath,
	shapeProblems,
	sliceNamesContract,
	taskOfRunPath,
} from '@/run-model.js'
import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'
import { readBoard, tasksOf } from '@/checks/harness.js'

const exec = promisify(execFile)

/**
 * `HRN-33`, `HRN-30`, `HRN-34` — a run's file says what the runner saw.
 *
 * `run-event` refuses the moves that would make a run lie, but nothing stops
 * a hand edit of `run.json`, a merge that kept the wrong side, or a run left
 * behind when the board moved on. This reads every run the project carries
 * and checks the state it ends in, with the pass and close rules taken from
 * `@/run-model.js` so the two cannot drift. It checks a snapshot, not the
 * history: it cannot tell whether a rung really ran, whether a slice overlap
 * was refused at the time, or whether the file was edited by hand into a
 * state that happens to be consistent. What it does check:
 *
 * - `HRN-33` — the file is a run (schema, agents, shapes), for a task on the
 *   board or for work that has none (`W-n`); every `passed` agent shows, for its current attempt, the rungs and
 *   evidence its phase owes and every latest exit 0; every `failed`,
 *   `blocked` and `n/a` agent has a reason; a `done` run has every
 *   agent passed or n/a, and nothing open; a board task `done` whose run exists has that run `done`.
 * - `HRN-30` — the cycle is 1…3; past that the run is `pending-hitl`.
 * - `HRN-34` — a `done` run names its pull request (one delivery, one PR) and has
 *   no out-of-scope file left undecided.
 * - `HRN-39` — on a task whose Design a person validated, no agent declares
 *   the contract (a route contract beside a controller, the API's assembly and
 *   documents, an entity schema), no write there was accepted, and it equals
 *   what they validated, read from git and not from the run's movable base,
 *   unless the task records a person's approval of that change. A closed run
 *   of another branch is history: a later Design may change the contract.
 */
async function currentBranch(
	workingDirectory: string,
): Promise<string | undefined> {
	const { stdout } = await exec(
		'git',
		[
			'rev-parse',
			'--abbrev-ref',
			'HEAD',
		],
		{
			cwd: workingDirectory,
		},
	).catch(() => ({
		stdout: '',
	}))

	const trimmed = stdout.trim()

	return trimmed || undefined
}

export const runConsistent: Check = {
	id: 'run-consistent',
	rules: [
		'HRN-30',
		'HRN-33',
		'HRN-34',
		'HRN-39',
	],
	async run(context: CheckContext) {
		const files = context.files.filter((file) => taskOfRunPath(file))
		const violations: Violation[] = []
		const found = await readBoard(context)
		const tasks = found ? tasksOf(found.board) : []
		const flag = (file: string, rule: string, message: string) =>
			violations.push({
				file,
				message,
				rule,
			})
		const runs = new Map<string, Run>()
		const current = await currentBranch(context.workingDirectory)

		for (const file of files) {
			const folder = taskOfRunPath(file) ?? ''
			let parsed: unknown

			try {
				parsed = JSON.parse(await context.read(file))
			} catch {
				flag(
					file,
					'HRN-33',
					'run.json is not JSON — a run changes only through run-event, which writes it whole',
				)
				continue
			}

			const problems = shapeProblems(parsed)

			if (problems.length > 0) {
				flag(
					file,
					'HRN-33',
					`run.json is not a run this runner wrote: ${problems.join('; ')}`,
				)
				continue
			}

			const run = parsed as Run

			runs.set(run.task, run)

			if (run.task !== folder) {
				flag(
					file,
					'HRN-33',
					`the run is for ${run.task} but sits under runs/${folder}/`,
				)
			}

			let missingFromBoard = false

			const boardless = isBoardless(run.task)

			if (found && !boardless) {
				const onBoard = tasks.some((task) => task.id === run.task)

				missingFromBoard = !onBoard
			}

			if (missingFromBoard) {
				flag(
					file,
					'HRN-33',
					`${run.task} is not on the board — a run is for a task the board has`,
				)
			}

			for (const agent of run.agents) {
				const name = agentName(agent.id)

				// Who leads a part passed on its report, which `delivery-parts` reads.
				const provedByReport =
					agent.part !== undefined && PART_RULES[agent.part].lead === agent.id

				if (agent.status === 'passed' && !provedByReport) {
					const owed = passProblems(agent)

					if (owed.length > 0) {
						flag(
							file,
							'HRN-33',
							`${name} is passed with ${owed.join('; ')} — passed is what run-event writes from exit codes and evidence, never a word`,
						)
					}
				}

				const needsReason = NEEDS_REASON.includes(agent.status)

				if (needsReason) {
					const reason = agent.reason?.trim()

					if (!reason) {
						flag(file, 'HRN-33', `${name} is ${agent.status} with no reason`)
					}
				}
			}

			const task = tasks.find((candidate) => candidate.id === run.task)

			const contractFrozen = contractFrozenFor(task)

			if (contractFrozen) {
				const slices = run.agents.flatMap((agent) =>
					agent.files.filter(sliceNamesContract),
				)
				const accepted = run.out_of_scope
					.filter((entry) => {
						if (entry.decision !== 'accepted') {
							return false
						}

						return isContractPath(entry.file)
					})
					.map((entry) => entry.file)

				const written =
					run.status === 'done' && run.branch !== current
						? undefined
						: await contractChanges(context.workingDirectory, task)

				if (written?.kind === 'no-baseline') {
					flag(
						file,
						'HRN-39',
						`${run.task} froze the contract and git has no baseline to compare it with — record designValidatedCommit on the task`,
					)
				}

				for (const path of new Set([
					...slices,
					...accepted,
					...(written?.kind === 'read' ? written.files : []),
				])) {
					flag(
						file,
						'HRN-39',
						`${path} changes the frozen contract, and ${run.task} records no person's approval — contractChangeApprovedBy and contractChangeApprovedAt on the task`,
					)
				}
			}

			if (run.status !== 'pending-hitl' && run.cycle > MAX_CYCLES) {
				flag(
					file,
					'HRN-30',
					`the run is on cycle ${run.cycle} and still ${run.status} — the third routed failure stops the run at pending-hitl`,
				)
			}

			if (run.status === 'done') {
				for (const problem of closeProblems(run, task)) {
					flag(
						file,
						problem.kind === 'scope' || problem.kind === 'pr'
							? 'HRN-34'
							: 'HRN-33',
						`the run is done, yet ${problem.message}`,
					)
				}
			}
		}

		for (const task of tasks) {
			const run = task.id ? runs.get(task.id) : undefined

			if (task.status === 'done' && run && run.status !== 'done') {
				flag(
					runPath(run.task),
					'HRN-33',
					`${run.task} is done on the board while its run is ${run.status} — the run closes before the task does`,
				)
			}
		}

		return conclude('run-consistent', violations, files.length, 'run(s)')
	},
}
