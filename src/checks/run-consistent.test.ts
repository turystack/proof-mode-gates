import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { boardFiles } from '@/board-files.fixture.js'
import { newRun, type Run } from '@/run-model.js'
import type { CheckContext } from '@/types.js'

import { contractFrozen } from '@/checks/board.js'
import { runConsistent } from '@/checks/run-consistent.js'

const RUN = '.board/runs/T-1/run.json'

function contextOf(files: Record<string, string>): CheckContext {
	return {
		changed: [],
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

function boardWith(status: string, id = 'T-1'): Record<string, string> {
	return boardFiles('.board', {
		project: 'acme',
		schema: 'turystack.board/3',
		tasks: [
			{
				id,
				status,
				title: 'Cancel a paid order',
			},
		],
	})
}

function runWith(edit: (run: Run) => void = () => {}): string {
	const run = newRun('T-1', 'task/T-1', new Date('2026-10-30T10:00:00Z'))

	edit(run)

	return JSON.stringify(run)
}

/** An Commissioner that earned its pass, and everybody else accounted for. */
function finished(run: Run): void {
	const last = run.agents[8]

	last.status = 'passed'
	last.started_at = '2026-10-30T10:50:00.000Z'
	last.rungs.push({
		at: '2026-10-30T11:00:00.000Z',
		command: 'pnpm test:e2e',
		exit: 0,
		name: 'e2e',
	})
	last.evidence.push({
		at: '2026-10-30T11:00:00.000Z',
		kind: 'report',
		ref: 'reports/T-1/report.html',
	})

	// A run closes with everyone else accounted for and a pull request.
	for (const agent of run.agents.slice(1)) {
		if (agent !== last) {
			agent.status = 'n/a'
			agent.reason = 'not in the impact'
		}
	}

	run.pr = '#1'
}

async function findings(files: Record<string, string>) {
	const result = await runConsistent.run(contextOf(files))

	return {
		messages: result.violations.map(
			(violation) => `${violation.rule} ${violation.message}`,
		),
		state: result.state,
	}
}

describe('gate:run-consistent', () => {
	it('skips a project with no run', async () => {
		expect(
			(
				await findings({
					...boardWith('open'),
				})
			).state,
		).toBe('skipped')
	})

	it('passes a run in progress and a run that closed properly', async () => {
		expect(
			await findings({
				...boardWith('doing'),
				[RUN]: runWith(),
			}),
		).toEqual({
			messages: [],
			state: 'pass',
		})
		expect(
			await findings({
				...boardWith('done'),
				[RUN]: runWith((run) => {
					finished(run)
					run.status = 'done'
				}),
			}),
		).toEqual({
			messages: [],
			state: 'pass',
		})
	})

	it('accepts cycle 4 only at pending-hitl', async () => {
		expect(
			(
				await findings({
					...boardWith('doing'),
					[RUN]: runWith((run) => {
						run.cycle = 4
						run.status = 'pending-hitl'
					}),
				})
			).messages,
		).toEqual([])
		expect(
			(
				await findings({
					...boardWith('doing'),
					[RUN]: runWith((run) => {
						run.cycle = 4
					}),
				})
			).messages,
		).toEqual([
			'HRN-30 the run is on cycle 4 and still running — the third routed failure stops the run at pending-hitl',
		])
	})

	it('accepts the cycle a resume reset, with three failures behind it', async () => {
		expect(
			(
				await findings({
					...boardWith('doing'),
					[RUN]: runWith((run) => {
						for (const attempt of [
							1,
							2,
							3,
						]) {
							run.events.push({
								agent: 'commissioner',
								at: '2026-10-30T10:10:00.000Z',
								kind: 'fail',
								message: `timeout ${attempt}`,
							})
						}

						run.events.push({
							agent: 'foreman',
							at: '2026-10-30T10:30:00.000Z',
							kind: 'resume',
							message:
								'christopher decided: raise the timeout → Plumber · cycle 1/3',
						})
						run.agents[4].reason = 'resumed by christopher: raise the timeout'
						run.cycle = 1
					}),
				})
			).messages,
		).toEqual([])
	})

	it('HRN-33 · a pass by word, a status without a reason', async () => {
		const { messages } = await findings({
			...boardWith('doing'),
			[RUN]: runWith((run) => {
				run.agents[2].status = 'passed'
				run.agents[2].evidence.push({
					at: '2026-10-30T10:10:00.000Z',
					kind: 'test',
					ref: 'x.test.ts:1',
				})
				run.agents[2].rungs.push({
					at: '2026-10-30T10:10:00.000Z',
					command: 'pnpm test',
					exit: 1,
					name: 'test',
				})
				run.agents[7].status = 'n/a'
				run.agents[8].status = 'failed'
				run.agents[8].reason = '  '
			}),
		})

		expect(messages).toEqual([
			'HRN-33 Mason is passed with its last test rung exited 1 (pnpm test) — passed is what run-event writes from exit codes and evidence, never a word',
			'HRN-33 Finisher is n/a with no reason',
			'HRN-33 Commissioner is failed with no reason',
		])
	})

	it('a done run with open work; HRN-34 for the undecided file', async () => {
		const { messages } = await findings({
			...boardWith('done'),
			[RUN]: runWith((run) => {
				finished(run)
				run.agents[8].status = 'pending'
				run.status = 'done'
				run.gaps.push({
					needed_by: 'finisher',
					status: 'open',
					symbol: 'useCancelOrder',
				})
				run.out_of_scope.push({
					agent: 'plumber',
					at: '2026-10-30T10:20:00.000Z',
					decision: null,
					file: 'packages/exceptions/src/catalog.ts',
				})
			}),
		})

		expect(messages).toEqual([
			'HRN-33 the run is done, yet Commissioner is pending, not passed or n/a',
			'HRN-33 the run is done, yet the gap useCancelOrder (needed by Finisher) is still open',
			'HRN-34 the run is done, yet packages/exceptions/src/catalog.ts, written by Plumber outside every slice, is undecided — accept or revert it',
		])
	})

	it('a task done on the board whose run is not', async () => {
		expect(
			(
				await findings({
					...boardWith('done'),
					[RUN]: runWith(),
				})
			).messages,
		).toEqual([
			'HRN-33 T-1 is done on the board while its run is running — the run closes before the task does',
		])
	})

	it('a run for a task the board lacks, filed under another folder', async () => {
		expect(
			(
				await findings({
					...boardWith('doing', 'T-2'),
					'.board/runs/T-3/run.json': runWith(),
				})
			).messages,
		).toEqual([
			'HRN-33 the run is for T-1 but sits under runs/T-3/',
			'HRN-33 T-1 is not on the board — a run is for a task the board has',
		])
	})

	it('a file that is not a run', async () => {
		const { messages } = await findings({
			...boardWith('doing'),
			[RUN]: '{"schema":"turystack.run/1"',
			'.board/runs/T-2/run.json': '{"schema":"other"}',
		})

		expect(messages[0]).toMatch(/^HRN-33 run\.json is not JSON/)
		expect(messages[1]).toMatch(
			/^HRN-33 run\.json is not a run this runner wrote: declares schema "other"/,
		)
	})
})

describe('HRN-39 · a run that wrote the frozen contract', () => {
	const boardFor = (fields: Record<string, unknown>) =>
		boardFiles('.board', {
			project: 'acme',
			schema: 'turystack.board/3',
			tasks: [
				{
					id: 'T-1',
					status: 'doing',
					title: 'Cancel a paid order',
					...fields,
				},
			],
		})
	const validated = boardFor({
		designValidatedAt: '2026-11-03',
		designValidatedBy: 'ana',
	})
	const approved = boardFor({
		contractChangeApprovedAt: '2026-11-04',
		contractChangeApprovedBy: 'joao',
		designValidatedAt: '2026-11-03',
		designValidatedBy: 'ana',
	})
	const declared = runWith((run) => {
		run.agents[2].files = [
			'apps/api/src/controllers/**/*.controller.contract.ts',
		]
	})
	const accepted = runWith((run) => {
		run.out_of_scope.push({
			agent: 'mason',
			at: '2026-10-30T10:10:00.000Z',
			decision: 'accepted',
			file: 'domains/order/src/order.schema.ts',
		})
	})

	it('refuses a slice on it, with no approval on the task', async () => {
		const { messages } = await findings({
			...validated,
			[RUN]: declared,
		})

		expect(messages).toEqual([
			expect.stringMatching(
				/^HRN-39 apps\/api\/src\/controllers\/\*\*\/\*\.controller\.contract\.ts changes/,
			),
		])
	})

	it('refuses an accepted write, with no approval on the task', async () => {
		const { messages } = await findings({
			...validated,
			[RUN]: accepted,
		})

		expect(messages).toEqual([
			expect.stringMatching(/^HRN-39 domains\/order\/src\/order\.schema\.ts/),
		])
	})

	it('accepts both once the task records it, and on a task with no Design', async () => {
		for (const board of [
			approved,
			boardWith('doing'),
		]) {
			for (const run of [
				declared,
				accepted,
			]) {
				expect(
					(
						await findings({
							...board,
							[RUN]: run,
						})
					).messages,
				).toEqual([])
			}
		}
	})

	describe('read from git', () => {
		let root: string
		const git = (...args: string[]) =>
			execFileSync(
				'git',
				[
					'-c',
					'user.name=t',
					'-c',
					'user.email=t@t',
					...args,
				],
				{
					cwd: root,
					stdio: 'pipe',
				},
			)

		beforeEach(() => {
			root = mkdtempSync(join(tmpdir(), 'freeze-'))
			git('init', '-q', '-b', 'main')
			writeFileSync(join(root, 'a.txt'), 'x')
			git('add', '-A')
			git('commit', '-q', '-m', 'base')
			git('checkout', '-q', '-b', 'task/T-1')
			mkdirSync(join(root, 'apps/api/src/controllers/console/order'), {
				recursive: true,
			})
			// The controller beside it is the Plumber's code, not the contract.
			writeFileSync(
				join(
					root,
					'apps/api/src/controllers/console/order/order.controller.ts',
				),
				'export {}\n',
			)
			writeFileSync(
				join(
					root,
					'apps/api/src/controllers/console/order/order.controller.contract.ts',
				),
				'export {}\n',
			)
			git('add', '-A')
			git('commit', '-q', '-m', 'contract')
		})

		afterEach(() => {
			rmSync(root, {
				force: true,
				recursive: true,
			})
		})

		const gate = async (run: string) => {
			const result = await runConsistent.run({
				...contextOf({
					...validated,
					[RUN]: run,
				}),
				workingDirectory: root,
			})

			return result.violations.map((violation) => violation.message)
		}

		it('holds a task with no run to the same contract', async () => {
			const frozen = async (fields: Record<string, unknown>) => {
				const result = await contractFrozen.run({
					...contextOf({
						...boardFor({
							designValidatedAt: '2026-11-03',
							designValidatedBy: 'ana',
							...fields,
						}),
					}),
					workingDirectory: root,
				})

				return result.violations.map(
					({ file, message, rule }) => `${rule} ${file} ${message}`,
				)
			}
			const head = git('rev-parse', 'HEAD').toString().trim()

			expect(await frozen({})).toEqual([
				expect.stringMatching(
					/^HRN-39 .*order\.controller\.contract\.ts T-1 is being built .*no designValidatedCommit/,
				),
			])
			expect(
				await frozen({
					designValidatedCommit: head,
				}),
			).toEqual([])
			expect(
				await frozen({
					contractChangeApprovedAt: '2026-11-04',
					contractChangeApprovedBy: 'ana',
				}),
			).toEqual([])
			expect(
				await frozen({
					status: 'done',
				}),
			).toEqual([])
		})

		// The run's base moved to HEAD: nothing in the run shows the write.
		it('sees the package differ from the default branch, whatever the run says', async () => {
			expect(
				await gate(
					runWith((run) => {
						run.base = 'HEAD'
						run.branch = 'task/T-1'
					}),
				),
			).toEqual([
				expect.stringContaining(
					'apps/api/src/controllers/console/order/order.controller.contract.ts changes the frozen',
				),
			])
		})

		it('leaves a closed run of another branch alone: a later Design may move on', async () => {
			expect(
				await gate(
					runWith((run) => {
						run.branch = 'task/T-old'
						run.pr = '#1'
						finished(run)
						run.status = 'done'
					}),
				),
			).toEqual([])
		})
	})
})

describe('a run that still has a Joiner', () => {
	it('is refused, and says what to do', async () => {
		const run = JSON.parse(runWith())

		run.agents[1].id = 'joiner'

		const { messages } = await findings({
			...boardWith('done'),
			[RUN]: JSON.stringify(run),
		})

		expect(messages).toEqual([
			expect.stringMatching(
				/^HRN-33 .*names joiner, not an agent of the harness .*delete the file/,
			),
		])
	})
})

describe('a run of work that has no task', () => {
	it('owes the board nothing', async () => {
		const run = newRun('W-1', 'fix/button', new Date('2026-10-30T10:00:00Z'))

		expect(
			await findings({
				...boardWith('doing'),
				'.board/runs/W-1/run.json': JSON.stringify(run),
			}),
		).toEqual({
			messages: [],
			state: 'pass',
		})
	})
})
