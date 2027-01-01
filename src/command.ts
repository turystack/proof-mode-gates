import { execFile } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

import { boardCover } from '@/board-cover.js'
import { impactOf } from '@/board-model.js'
import {
	changeBase,
	type RunScope,
	runScope,
	scopeNotes,
	scopeRecord,
} from '@/change-scope.js'
import { LADDER } from '@/ladder.js'
import { load, mark, recordFailure, save } from '@/ledger.js'
import type { NextRow } from '@/next.js'
import { LEDGER_FILE, next, notBootstrapped } from '@/next.js'
import { runPart } from '@/part-report.js'
import type { GateReport } from '@/report.js'
import { emit, summaryLine, type VerdictOptions } from '@/report.js'
import { describeRung, runLadder } from '@/run.js'
import { changedFiles, runCommand } from '@/run-commands.js'
import { skillCommand } from '@/skill.js'
import { hashOfAll, specHashesFor } from '@/spec-hash.js'
import type { CheckContext, CheckResult, RungResult } from '@/types.js'
import { isUnwalked, walk } from '@/walk.js'

import { existsInRepository } from '@/checks/board.js'
import { isHarnessProject, readBoard } from '@/checks/harness.js'
import {
	BOARD_FILE,
	REPORTS_DIRECTORY,
	RUNS_DIRECTORY,
	resolveBlueprint,
} from '@/checks/project-root.js'
import {
	CHECKS,
	pendingChecks,
	runChecks,
	unknownChecks,
} from '@/checks/registry.js'

const run = promisify(execFile)

const HELP = `turystack-proof

Usage:
  turystack-proof run [--out <dir>]      the ladder, in order, on what changed since
                                         the base and what depends on it, then the
                                         report; the whole project is the pipeline's
  turystack-proof run --task T-n --part <part|T-n.m>
                                         only the gates of one item of a delivery:
                                         the part's name (contract, frontend-draft,
                                         backend, frontend, e2e) when it has one
                                         item, into reports/T-n/<part>.json, or the
                                         item's id when it has several, into
                                         reports/T-n/<m>.json. A piece reads only
                                         the files in its places and runs no E2E;
                                         e2e runs the ones of the API and of the
                                         screens, for all that changed;
                                         --task T-2,T-3 runs them once and writes
                                         a report for each, red if any is red, and
                                         so does --part T-2.3,T-2.4 for several
                                         items of one task
  turystack-proof run --dry-run          each rung, with the files or packages it
                                         would read - runs nothing; with --part,
                                         its rungs and gates
  turystack-proof next [--json]          what is open, and why - no LLM
  turystack-proof next --markdown        the same, as a digest to paste or pipe
  turystack-proof structure [--json]     only the structural checks
  turystack-proof report [--out <dir>]   emit gate-report.json and .html
  turystack-proof board-cover --task T-n [--write]
                                         every declared id no other live task
                                         names, as ranges (ADV-1..ADV-24) - with
                                         --write, on the task: one task for a
                                         system built before its board
  turystack-proof skill [<dir>]          validate one skill package on its own
  turystack-proof --help

Who is working, and on what: a run is recorded whenever work is handed to an
agent (${RUNS_DIRECTORY}/<id>/run.json, turystack-harness 05-implementation.md):
  turystack-proof status [--json]         who works now, who finished, who waits
  turystack-proof status --task <id> [--json]
                                          the same for one, with its questions
  turystack-proof run-start --task T-n --branch <b> [--base <ref>] [--pr <url>]
                                          the base is the task's
                                          designValidatedCommit; with none, --base
                                          names the commit the work starts from;
                                          where HEAD left it is kept as base_sha
  turystack-proof run-start --title <text> --branch <b> [--base <ref>]
                                          work with no task: a discovery, a
                                          defect, a change of look. Prints its
                                          id, W-n; only who works is part of it
  turystack-proof run-event --task <id> --agent <name> --kind <kind> [...]
      start --doing <text> [--part <part|T-n.m>] [--files <glob>...] [--covers <name>...]
                                          the agent runs, on its slice of the plan;
                                          only once every agent upstream of it in
                                          the flow is passed or n/a; on a small
                                          change framer covers mason, plumber,
                                          surveyor, and owes their proof. On a
                                          delivery, --part says which item: framer
                                          leads contract and backend, finisher the
                                          frontend, commissioner the e2e; it moves
                                          the item on the board, and waits for the
                                          person's yes. A piece waits for the
                                          contract, and for one at work in the same
                                          place; the e2e, for every piece. Two of
                                          one agent work at once, each on its item.
                                          dependsOn never holds the contract nor the
                                          draft; it holds the frontend until the
                                          contract of each dependency is done, the
                                          backend until its code is, and the e2e
                                          until all of it is
      any other kind [--part <T-n.m>]     which item it is about, when the agent has
                                          several at work
      rung --rung <name> -- <command...>  runs the command, records its exit, and
                                          lists files changed since the base
                                          outside every slice - the base ref while
                                          it resolves, else base_sha (says which);
                                          refused when neither does
      evidence --evidence-kind test|gate|report|capture --ref <file[:line]>
      finish                              passed only with every last rung exit 0
                                          and evidence; who leads a part passes
                                          on its green report; otherwise exit 1
      fail --reason <r> --route-to <id|T-n.m>
                                          back to the root cause's owner, or to who
                                          leads that item; cycle+1;
                                          every passed or running agent downstream
                                          back to pending; the third routed failure
                                          stops the run at pending-hitl
      na --reason <r>                     nothing to do; --agent takes several, with
                                          one reason. On a task with no parts, who
                                          its impact gives no work is n/a from the start
      block --reason <r>
      question --id Q-n --text <t> --option <o>... [--blocks <id|T-n.m>...]
      answer --id Q-n --answer <t> [--decided-as <docs id>]
      gap --symbol <s> [--close] · scope --file <f> --decision accepted|reverted
      close                               done only with every agent passed or n/a,
                                          a pull request and nothing undecided
      resume --by <person> --reason <decision> --route-to <id|T-n.m>
                                          only from pending-hitl; records the
                                          decision of the person named (it cannot
                                          prove who typed it); cycle back to 1
      rebase --base <ref>                 foreman only: re-point the run at a new
                                          base; recomputes base_sha
  agents: foreman architect mason framer plumber inspector surveyor finisher
          commissioner certifier

Options:
  --base <ref>       what "changed" is measured from. run: where the task's run
                     left its base, else where the branch left main, the files
                     not committed included; the others: origin/main
  --only <a,b>       run only these structural checks
  --pm <manager>     package manager used to run the scripts (default: pnpm)
  --declared <a,b>   gate: bindings a skill declares, so unimplemented ones
                     appear as pending rather than silently absent
  --task <a,b>       the board task(s) delivered together: the ladder runs once,
                     and each task gets its own report in
                     ${REPORTS_DIRECTORY}/<task>/ and its outcome in the
                     ledger beside the board, so red survives the session
  --covers <a,b>     the ids this report claims, when there is no --task to read
                     them from; their docs digests travel with it, so a later
                     'next' can tell proved from moved
  --limit <n>        show at most n rows, and say how many were dropped
  --no-merge         overwrite the report instead of keeping the evidence blocks
                     the runner did not produce
`

async function git(workingDirectory: string, args: string[]): Promise<string> {
	try {
		const { stdout } = await run('git', args, {
			cwd: workingDirectory,
			// Past Node's 1 MB the listing of a large repository would come back
			// as "not a repository".
			maxBuffer: 256 * 1024 * 1024,
		})
		return stdout
	} catch {
		return ''
	}
}

async function buildContext(
	workingDirectory: string,
	readChanged: () => Promise<string[]>,
): Promise<CheckContext> {
	// Tracked **and** untracked-but-not-ignored. `ls-files` alone hides exactly
	// the files a gate exists for: the ones just written. A new component with
	// no test, a new element with no slot, a new route with no ACL — all of them
	// are untracked at the moment they most need checking, and a runner that
	// reads only the index reports green on work it never opened.
	const tracked = await git(workingDirectory, [
		'ls-files',
		'--cached',
		'--others',
		'--exclude-standard',
	])
	// A file deleted in the working tree is still in the index until the
	// deletion is committed. It is not there to read, and reading it as an
	// empty file reports findings about a page that no longer exists.
	const deleted = new Set(
		(
			await git(workingDirectory, [
				'ls-files',
				'--deleted',
			])
		)
			.split('\n')
			.filter(Boolean),
	)
	const cache = new Map<string, string>()
	const listed = tracked.split('\n').filter((file) => {
		if (file === '') {
			return false
		}

		const wasDeleted = deleted.has(file)

		if (wasDeleted) {
			return false
		}

		const unwalked = isUnwalked(file)

		return !unwalked
	})
	const files = listed.length > 0 ? listed : await walk(workingDirectory)
	const inRepository = listed.length > 0

	return {
		// Only inside a repository: outside one there is no last commit, and a
		// check that compares against history must say it could not.
		...(inRepository
			? {
					async atHead(file: string) {
						const contents = await git(workingDirectory, [
							'show',
							`HEAD:./${file}`,
						])

						return contents === '' ? undefined : contents
					},
					async filesAtHead(folder: string) {
						const listing = await git(workingDirectory, [
							'ls-tree',
							'-r',
							'--name-only',
							'HEAD',
							'--',
							`${folder}/`,
						])

						return listing.split('\n').filter(Boolean)
					},
				}
			: {}),
		blueprint: resolveBlueprint(workingDirectory),
		changed: (await readChanged()).filter((file) => !isUnwalked(file)),
		files,
		async read(file: string) {
			const cached = cache.get(file)

			if (cached !== undefined) {
				return cached
			}

			const contents = await readFile(
				resolve(workingDirectory, file),
				'utf8',
			).catch(() => '')
			cache.set(file, contents)

			return contents
		},
		workingDirectory,
	}
}

function print(results: CheckResult[]): void {
	for (const result of results) {
		const mark =
			result.state === 'pass'
				? '✓'
				: result.state === 'fail'
					? '✖'
					: result.state === 'pending'
						? '·'
						: '~'

		process.stdout.write(
			`  ${mark} gate:${result.id.padEnd(24)} ${result.summary}\n`,
		)

		for (const violation of result.violations) {
			const where = violation.line
				? `${violation.file}:${violation.line}`
				: violation.file
			process.stdout.write(
				`      ${violation.rule}  ${where}\n        ${violation.message}\n`,
			)
		}
	}
}

const MARK: Record<NextRow['kind'], string> = {
	ready: '\u2192',
	stale: '~',
	uncovered: '!',
	unproven: '\u00b7',
	waiting: '\u00b7',
}

function markdownNext(rows: NextRow[]): string {
	const open = rows.filter((row) => row.actionable)

	if (rows.length === 0) {
		return '**Nothing open.** Every declared id is scheduled, and every report still matches the docs.\n'
	}

	return [
		`**${open.length} open** · ${rows.length - open.length} waiting on somebody`,
		'',
		'| | id | why |',
		'|---|---|---|',
		...rows.map((row) => `| ${row.kind} | \`${row.key}\` | ${row.evidence} |`),
		'',
	].join('\n')
}

function printNext(rows: NextRow[]): void {
	for (const row of rows) {
		process.stdout.write(
			`  ${MARK[row.kind]} ${row.key.padEnd(12)} ${row.kind.padEnd(10)} ${row.evidence}\n`,
		)
	}

	const open = rows.filter((row) => row.actionable).length

	process.stdout.write(
		rows.length === 0
			? '\n\u2713 nothing open - every declared id is scheduled, and every report still matches the docs\n'
			: `\n${open} actionable, ${rows.length - open} waiting on somebody\n`,
	)
}

function readOption(args: string[], name: string, fallback: string): string {
	const index = args.indexOf(name)

	return index === -1 ? fallback : (args[index + 1] ?? fallback)
}

/**
 * Which skills this report was produced under.
 *
 * A green report from one version of the law is not evidence under another, so
 * the versions travel with it.
 */
async function installedSkills(context: CheckContext): Promise<
	{
		name: string
		version: string
	}[]
> {
	const manifests = context.files.filter((file) =>
		/^\.(?:claude|codex)\/skills\/[^/]+\/SKILL\.md$/.test(file),
	)

	const skills: {
		name: string
		version: string
	}[] = []

	for (const file of manifests) {
		const source = await context.read(file)
		const name = /^name:\s*"?([^"\n]+)"?/m.exec(source)?.[1]

		if (name) {
			skills.push({
				name: name.trim(),
				version: 'installed',
			})
		}
	}

	return skills
}

/**
 * Write what this run concluded about the task, beside the board.
 *
 * Only on `--task`: a run that does not say which task it is for has nothing to
 * key an entry on, and inventing one would produce history about a task nobody
 * can find again.
 *
 * The failing rung is the signature. It is already known here, exactly, which
 * beats scraping a log for a phrase that might mean auth and might mean a test
 * that printed the word "forbidden".
 */
async function record(
	context: CheckContext,
	task: string,
	verdict: string,
	ladder: RungResult[],
	claimed: Record<string, unknown>,
): Promise<void> {
	if (task === '') {
		return
	}

	const board = await readBoard(context)

	if (!board) {
		process.stderr.write(
			'  no board to record against — the outcome was not written\n',
		)
		return
	}

	const file = resolve(
		context.workingDirectory,
		board.file.slice(0, board.file.lastIndexOf('/')),
		LEDGER_FILE,
	)
	const ledger = await load(file)
	const digests = Object.values(
		(claimed.specHash as Record<string, string> | undefined) ?? {},
	)

	if (verdict === 'pass') {
		mark(ledger, task, {
			contentHash: digests.length > 0 ? hashOfAll(digests) : undefined,
			outcome: 'proved',
		})
	} else {
		recordFailure(ledger, task, {
			rung: ladder.find((rung) => rung.state === 'fail')?.id,
		})
	}

	await save(file, ledger)

	process.stdout.write(`  recorded ${task} → ${verdict} in ${file}\n`)
}

/**
 * One run of the command: what it prints goes to stdout and stderr, and its
 * verdict to `process.exitCode`.
 */
export async function command(
	args: string[],
	workingDirectory: string,
): Promise<void> {
	// A rung's command follows `--` and is never read as an option here: a
	// rung running `vitest --help` must not print this help instead.
	const hasCommandSeparator = args.includes('--')
	const own = hasCommandSeparator ? args.slice(0, args.indexOf('--')) : args
	let wantsHelp = args.length === 0

	if (!wantsHelp) {
		wantsHelp = own.includes('--help')
	}

	if (wantsHelp) {
		process.stdout.write(HELP)
		return
	}

	// The run commands read the board and the runs directly; they need none of
	// the file listing the gates are built on, and a rung must not wait for it.
	const ran = await runCommand(args[0], args.slice(1), {
		columns: process.stdout.columns,
		errorOutput: (text) => process.stderr.write(text),
		standardOutput: (text) => process.stdout.write(text),
		terminal: process.stdout.isTTY === true && !process.env.NO_COLOR,
		workingDirectory,
	})

	if (ran !== undefined) {
		process.exitCode = ran
		return
	}

	// `skill` reads one directory, never the gate context: building that context
	// walks the whole working directory and runs every check over it, which from
	// a checkout's root (no git, a pnpm store beside the packages) ran out of
	// memory before the skill was ever read.
	const inspected = await skillCommand(args, {
		standardOutput: (text) => process.stdout.write(text),
		workingDirectory,
	})

	if (inspected !== undefined) {
		process.exitCode = inspected
		return
	}

	const name = args[0]
	const taskIds = args.includes('--task')
		? [
				...new Set(readOption(args, '--task', '').split(',').filter(Boolean)),
			]
		: []
	const base =
		name === 'run'
			? await changeBase(workingDirectory, {
					given: readOption(args, '--base', ''),
					tasks: taskIds,
				})
			: undefined

	// Without a base nothing says what changed, and reading everything instead is
	// what no agent does.
	if (name === 'run' && !base) {
		throw new Error(
			'nothing says what changed: git finds no base here — name the commit the work starts from with --base',
		)
	}

	const hasOnly = args.includes('--only')
	const only = hasOnly
		? readOption(args, '--only', '').split(',').filter(Boolean)
		: undefined

	const context = await buildContext(workingDirectory, async () => {
		if (base) {
			return (await changedFiles(workingDirectory, base.sha)) ?? []
		}

		const committed = await git(workingDirectory, [
			'diff',
			'--name-only',
			`${readOption(args, '--base', 'origin/main')}...HEAD`,
		])

		return committed.split('\n').filter(Boolean)
	})

	if (base && context.changed.length === 0) {
		throw new Error(
			`nothing changed since ${base.from}, so there is nothing to prove`,
		)
	}

	if (name === 'board-cover') {
		process.exitCode = await boardCover(
			context,
			readOption(args, '--task', ''),
			args.includes('--write'),
			{
				errorOutput: (text) => process.stderr.write(text),
				standardOutput: (text) => process.stdout.write(text),
			},
		)
		return
	}

	if (name === 'next') {
		const harnessProject = isHarnessProject(context)

		if (!harnessProject) {
			process.stdout.write(
				'not a harness project — there is no board to select from\n',
			)
			return
		}

		/**
		 * A selector that cannot read its own inputs says so, loudly.
		 *
		 * Silence here would be indistinguishable from "nothing to do", and a
		 * detector that fails quietly is how a broken one passes for a quiet week.
		 */
		const board = await readBoard(context)

		if (!board) {
			process.stderr.write(
				`harness project with no readable board at ${BOARD_FILE} — derive it before asking what is open\n`,
			)
			process.exitCode = 1
			return
		}

		const unready = await notBootstrapped(context)

		if (unready) {
			process.stderr.write(`${unready}\n`)
			process.exitCode = 1
			return
		}

		const all = await next(context)
		const hasLimit = args.includes('--limit')
		const limit = hasLimit
			? Number(readOption(args, '--limit', '0'))
			: Number.POSITIVE_INFINITY
		const finiteLimit = Number.isFinite(limit)
		const capped = finiteLimit && limit > 0
		const rows = capped ? all.slice(0, limit) : all
		const wantsJson = args.includes('--json')

		if (wantsJson) {
			process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`)
		} else {
			const wantsMarkdown = args.includes('--markdown')

			if (wantsMarkdown) {
				process.stdout.write(markdownNext(rows))
			} else {
				printNext(rows)
			}
		}

		/**
		 * A cap that hides its own effect is a lie about coverage.
		 *
		 * `--limit` exists so a digest stays readable, and the moment it silently
		 * drops a row the list starts reading as "this is everything".
		 */
		if (rows.length < all.length) {
			process.stdout.write(
				`\n${all.length - rows.length} more row(s) not shown - raise --limit to see them\n`,
			)
		}

		return
	}

	// Selecting a gate that does not exist would run nothing and exit green.
	const unknown = unknownChecks(only ?? [])

	if (unknown.length > 0) {
		throw new Error(
			`--only names no gate of this runner: ${unknown.join(', ')}`,
		)
	}

	if (base && args.includes('--part')) {
		if (only) {
			throw new Error(
				'--part runs every gate of the part — --only would call a part green on some of them',
			)
		}

		const found = await readBoard(context)
		const asked =
			taskIds.length > 0
				? taskIds
				: [
						'',
					]

		process.exitCode = await runPart(
			context,
			asked.map((id) => ({
				id,
				task: found?.board.tasks?.find((task) => task?.id === id),
			})),
			readOption(args, '--part', ''),
			{
				base,
				checkIds: CHECKS.map((check) => check.id),
				checks: () => runChecks(context),
				dryRun: args.includes('--dry-run'),
				packageManager: readOption(args, '--pm', 'pnpm'),
			},
			{
				errorOutput: (text) => process.stderr.write(text),
				standardOutput: (text) => process.stdout.write(text),
			},
		)
		return
	}

	const isDry = base !== undefined && args.includes('--dry-run')
	const results = isDry ? [] : await runChecks(context, only)
	const hasDeclared = args.includes('--declared')
	const declared = hasDeclared
		? readOption(args, '--declared', '').split(',').filter(Boolean)
		: []
	const hasCovers = args.includes('--covers')
	const givenCovers = hasCovers
		? readOption(args, '--covers', '').split(',').filter(Boolean)
		: undefined
	/** The reports to write: one per task, or one that names none. */
	const reported =
		taskIds.length > 0
			? taskIds
			: [
					'',
				]
	const board = taskIds.length > 0 ? await readBoard(context) : undefined
	const boardTask = (id: string) =>
		board?.board.tasks?.find((candidate) => candidate?.id === id)

	/** What a task's report claims: what the board says it covers. */
	const coversOf = (id: string): string[] =>
		givenCovers ??
		(boardTask(id)?.covers ?? []).filter(
			(covered) => typeof covered === 'string',
		)

	/** Where a task's report goes: beside the board, unless `--out` says where. */
	const outOf = (id: string): string => {
		const given = readOption(args, '--out', '')

		if (given !== '') {
			return taskIds.length > 1 ? `${given}/${id}` : given
		}

		return board
			? resolve(workingDirectory, REPORTS_DIRECTORY, id)
			: workingDirectory
	}

	/**
	 * What the verdict needs from outside the payload: the task's impact, from
	 * the board, so the report's phases are judged against it (`BRD-10`), and
	 * the disk, so evidence that names a file names one that exists.
	 */
	const verdictOptions = (task: string): VerdictOptions => {
		const impact = impactOf(boardTask(task))

		return {
			fileExists: (file) => existsInRepository(context, file),
			...(impact
				? {
						impact,
					}
				: {}),
		}
	}

	/**
	 * What the report claims, and what those decisions said when it claimed them.
	 *
	 * The digests are computed here, from the disk, rather than accepted from
	 * whoever assembles the payload. A hash a report supplies about itself proves
	 * the same amount as a verdict a report declares about itself.
	 */
	const claim = async (task: string): Promise<Record<string, unknown>> => {
		const covers = coversOf(task)

		// The task this report is for, stamped by the runner: a delivery is
		// closed by its own task's report (`board-report-linked`), and that is
		// read off this id.
		const which = task
			? {
					id: task,
				}
			: {}

		if (covers.length === 0) {
			return {
				...which,
				finishedAt: new Date().toISOString(),
			}
		}

		const specHash = await specHashesFor(context, covers)
		const missing = covers.filter((id) => specHash[id] === undefined)

		/**
		 * A claimed id the docs does not declare gets no digest, and saying so is
		 * the difference between a report that cannot be audited and one that
		 * looks like it can.
		 *
		 * The common cause is not a typo: the runner reads tracked files, so a
		 * report emitted before the docs is committed records nothing and looks
		 * exactly like a report of a task with no decisions behind it.
		 */
		if (missing.length > 0) {
			process.stderr.write(
				`  no digest for ${missing.join(', ')} — not declared in any tracked docs page.\n` +
					'  The report will carry no proof of what those decisions said; commit the docs, or check the ids.\n',
			)
		}

		return {
			...which,
			covers,
			finishedAt: new Date().toISOString(),
			specHash,
		}
	}

	/**
	 * One report per task, from one ladder. Tasks delivered together share the
	 * ladder and nothing else: each is closed by a report of its own, claiming
	 * its own ids. Returns the exit code.
	 */
	const emitReports = async (
		ladder: RungResult[],
		run?: {
			raw: Record<string, string>
			scope: RunScope
		},
	): Promise<number> => {
		const verdicts: string[] = []

		for (const task of reported) {
			const claimed = await claim(task)
			const report: GateReport = {
				ladder,
				provenance: {
					runner: '@turystack/proof-mode-gates',
					skills: await installedSkills(context),
				},
				...(run
					? {
							raw: run.raw,
							scope: scopeRecord(run.scope),
						}
					: {}),
				schema: 'turystack.gate-report/1',
				structure: [
					...results,
					...pendingChecks(declared),
				],
				task: claimed,
			}
			const options = verdictOptions(task)
			const directory = outOf(task)

			await mkdir(directory, {
				recursive: true,
			})

			const written = await emit(report, directory, {
				merge: !args.includes('--no-merge'),
				...options,
			})

			// The verdict is read off what was written: a merge that brings back a
			// screen with a missing capture fails a payload that had no screens,
			// and the terminal may not disagree with the artifact beside it.
			verdicts.push(written.verdict)
			process.stdout.write(
				`\n${summaryLine(written.payload, options)}\n  ${written.json}\n  ${written.html}\n`,
			)

			if (written.merged.length > 0) {
				process.stdout.write(
					`  kept from the report already there: ${written.merged.join(', ')}\n`,
				)
			}

			if (ladder.length > 0) {
				await record(context, task, written.verdict, ladder, claimed)
			}
		}

		return verdicts.every((verdict) => verdict === 'pass') ? 0 : 1
	}

	if (base) {
		const scope = await runScope(context, {
			base,
			caseTests: taskIds.flatMap((id) =>
				(boardTask(id)?.cases ?? []).flatMap(({ test }) => test ?? []),
			),
		})

		process.stdout.write(
			`  since ${base.from}: ${scope.changed.length} changed file(s)\n`,
		)

		/**
		 * The rung before the ladder.
		 *
		 * Everything below runs commands, writes a report and records an outcome.
		 * Being able to see what that would be, without any of it happening, is
		 * what makes the first live run on a new project supervisable.
		 */
		if (isDry) {
			for (const rung of LADDER) {
				process.stdout.write(await describeRung(rung, scope, workingDirectory))
			}

			for (const note of scopeNotes(scope)) {
				process.stdout.write(`  ! ${note}\n`)
			}

			const pending = pendingChecks(declared)

			process.stdout.write(
				`\n${LADDER.length} rung(s), ${only?.length ?? CHECKS.length} structural check(s), ${pending.length} declared and not implemented\n` +
					`${reported
						.map(
							(id) =>
								`  would write ${resolve(outOf(id), 'gate-report.json')}\n`,
						)
						.join('')}` +
					`${taskIds.length > 0 ? `  would record ${taskIds.join(', ')} in the ledger beside the board\n` : ''}` +
					'nothing ran\n',
			)
			return
		}

		const { raw, results: ladder } = await runLadder({
			packageManager: readOption(args, '--pm', 'pnpm'),
			scope,
			structure: async () => [
				...results,
				...pendingChecks(declared),
			],
			workingDirectory,
		})

		for (const rung of ladder) {
			const mark =
				rung.state === 'pass' ? '✓' : rung.state === 'fail' ? '✖' : '·'

			process.stdout.write(
				`  ${mark} ${rung.name.padEnd(20)} ${rung.result}${rung.note ? `\n      ${rung.note}` : ''}\n`,
			)
		}

		for (const note of scopeNotes(scope)) {
			process.stdout.write(`  ! ${note}\n`)
		}

		process.exitCode = await emitReports(ladder, {
			raw,
			scope,
		})
		return
	}

	if (name === 'structure') {
		const wantsJson = args.includes('--json')

		if (wantsJson) {
			process.stdout.write(`${JSON.stringify(results, null, 2)}\n`)
		} else {
			print(results)
		}

		const failed = results.some((result) => result.state === 'fail')

		process.exitCode = failed ? 1 : 0
		return
	}

	if (name === 'report') {
		// A skill declares more `gate:` bindings than this runner implements. The
		// unimplemented ones are carried into the report as `pending`, never as
		// absent — a report that drops what it cannot check claims coverage it
		// does not have.
		process.exitCode = await emitReports([])
		return
	}

	throw new Error(`Unknown command: ${name}`)
}
