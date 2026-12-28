import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Task } from '@/board-model.js'

import { contractChanges, defaultBranch } from './contract-freeze.js'

const CONTRACT = 'apps/api/openapi/console.json'

let root: string

function git(...args: string[]): string {
	return execFileSync(
		'git',
		[
			'-c',
			'user.name=t',
			'-c',
			'user.email=t@t',
			'-c',
			'commit.gpgsign=false',
			...args,
		],
		{
			cwd: root,
			encoding: 'utf8',
		},
	).trim()
}

function repositoryOn(branch: string) {
	git('init', '-q', '-b', branch)
	git('commit', '-q', '--allow-empty', '-m', 'first')
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'contract-freeze-'))
})

afterEach(() => {
	rmSync(root, {
		force: true,
		recursive: true,
	})
})

describe('defaultBranch', () => {
	it('is the one the remote declares, when the clone knows it', async () => {
		repositoryOn('main')
		git('update-ref', 'refs/remotes/origin/trunk', 'HEAD')
		git(
			'symbolic-ref',
			'refs/remotes/origin/HEAD',
			'refs/remotes/origin/trunk',
		)

		expect(await defaultBranch(root)).toBe('origin/trunk')
	})

	it.each([
		'main',
		'master',
	])('falls back to %s', async (branch) => {
		repositoryOn(branch)

		expect(await defaultBranch(root)).toBe(branch)
	})

	it('is unknown when no conventional branch exists', async () => {
		repositoryOn('work')

		expect(await defaultBranch(root)).toBeUndefined()
	})
})

describe('contractChanges', () => {
	it('says there is no repository', async () => {
		expect(await contractChanges(root, undefined)).toEqual({
			kind: 'no-git',
		})
	})

	it('says there is no baseline, which is not clean', async () => {
		repositoryOn('work')

		expect(await contractChanges(root, undefined)).toEqual({
			kind: 'no-baseline',
		})
	})

	it('reads the changes since the commit the person validated', async () => {
		repositoryOn('work')
		const validated = git('rev-parse', 'HEAD')
		mkdirSync(join(root, 'apps/api/openapi'), {
			recursive: true,
		})
		writeFileSync(join(root, CONTRACT), '{}')
		writeFileSync(join(root, 'apps/api/notes.md'), 'not the contract')

		expect(
			await contractChanges(root, {
				designValidatedCommit: validated,
			} as Task),
		).toEqual({
			baseline: validated,
			files: [
				CONTRACT,
			],
			kind: 'read',
		})
	})
})
