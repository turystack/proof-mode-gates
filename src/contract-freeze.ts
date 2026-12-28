import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import type { Task } from '@/board-model.js'
import { isContractPath } from '@/run-model.js'

/**
 * What a run wrote to the frozen contract, read from git (`HRN-39`).
 *
 * The run's own base cannot answer this: `run-event --kind rebase` moves it, so
 * a change committed and then rebased over disappears from every comparison made
 * against it. The baseline here is one a run cannot move: the commit the person
 * validated, or, for a task that recorded none, where HEAD left the default
 * branch. Used by `close`, by a `reverted` decision, by every rung and by
 * `gate:run-consistent`, so the four read one answer.
 */

const exec = promisify(execFile)
/**
 * Where the contract lives: the route contracts beside the API's controllers,
 * the API's assembly and documents, and the domains' entity schemas. Git lists
 * these trees; {@link isContractPath} keeps only the contract's files.
 */
const CONTRACT_TREES = [
	'apps/api',
	'domains',
]

async function git(workingDirectory: string, args: string[]): Promise<string> {
	const { stdout } = await exec('git', args, {
		cwd: workingDirectory,
		maxBuffer: 64 * 1024 * 1024,
	})

	return stdout.trim()
}

const attempt = (workingDirectory: string, args: string[]) =>
	git(workingDirectory, args).catch(() => undefined)

/** `origin/HEAD` when the clone knows it, else the conventional names. */
export async function defaultBranch(
	workingDirectory: string,
): Promise<string | undefined> {
	const remote = await attempt(workingDirectory, [
		'symbolic-ref',
		'--short',
		'refs/remotes/origin/HEAD',
	])

	if (remote) {
		return remote
	}

	for (const name of [
		'main',
		'master',
	]) {
		const branchExists = await attempt(workingDirectory, [
			'rev-parse',
			'--verify',
			'--quiet',
			`${name}^{commit}`,
		])

		if (branchExists) {
			return name
		}
	}

	return undefined
}

async function baselineOf(
	workingDirectory: string,
	task: Task | undefined,
): Promise<string | undefined> {
	const validated = task?.designValidatedCommit

	if (validated) {
		return attempt(workingDirectory, [
			'rev-parse',
			'--verify',
			'--quiet',
			`${validated}^{commit}`,
		])
	}

	const branch = await defaultBranch(workingDirectory)

	return branch
		? attempt(workingDirectory, [
				'merge-base',
				branch,
				'HEAD',
			])
		: undefined
}

export type ContractChanges =
	/** Not a repository: nothing here can be compared. */
	| {
			kind: 'no-git'
	  }
	/** A repository with no baseline: unknown, which is not clean. */
	| {
			kind: 'no-baseline'
	  }
	| {
			baseline: string
			files: string[]
			kind: 'read'
	  }

/** Every file of the contract that differs from the baseline. */
export async function contractChanges(
	workingDirectory: string,
	task: Task | undefined,
): Promise<ContractChanges> {
	const insideWorkTree = await attempt(workingDirectory, [
		'rev-parse',
		'--is-inside-work-tree',
	])

	if (!insideWorkTree) {
		return {
			kind: 'no-git',
		}
	}

	const baseline = await baselineOf(workingDirectory, task)

	if (!baseline) {
		return {
			kind: 'no-baseline',
		}
	}

	const tracked = await git(workingDirectory, [
		'diff',
		'--relative',
		'--name-only',
		baseline,
		'--',
		...CONTRACT_TREES,
	])
	const untracked = await git(workingDirectory, [
		'ls-files',
		'--others',
		'--exclude-standard',
		'--',
		...CONTRACT_TREES,
	])

	return {
		baseline,
		files: [
			...new Set(
				[
					...tracked.split('\n'),
					...untracked.split('\n'),
				].filter((file) => file !== '' && isContractPath(file)),
			),
		],
		kind: 'read',
	}
}
