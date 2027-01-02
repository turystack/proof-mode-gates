import { execFileSync } from 'node:child_process'
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runScope } from '@/change-scope.js'
import { readScripts, runLadder } from '@/run.js'
import type { CheckResult } from '@/types.js'

let root: string
let tools: string

/** Stands for the package manager: each command it is given runs the script the test names for it. */
const PACKAGE_MANAGER = `#!${process.execPath}
const { spawnSync } = require('node:child_process')
const { scripts } = JSON.parse(require('node:fs').readFileSync('package.json', 'utf8'))
const [, , first, tool, verb] = process.argv
const name = first === 'run' ? tool : tool === 'sh' ? 'test' : verb
const { status } = spawnSync(scripts[name], { shell: true, stdio: 'inherit' })
process.exit(status)
`

const GREEN = {
	check: 'echo linted',
	format: 'true',
	// Read for its options alone; what the test names runs in its place.
	test: 'echo 12 passed # vitest run',
	typecheck: 'true',
}

async function project(scripts: Record<string, string>) {
	await writeFile(
		join(root, 'package.json'),
		JSON.stringify({
			scripts,
		}),
	)
	await mkdir(join(root, 'src'), {
		recursive: true,
	})
	await writeFile(join(root, 'src/order.ts'), 'const a=1\n')
	await writeFile(join(root, 'src/order.test.ts'), "import './order.js'\n")
}

/** The one file, changed, in a project of one package. */
const scopeOf = () =>
	runScope(
		{
			changed: [
				'src/order.ts',
			],
			files: [
				'package.json',
				'src/order.test.ts',
				'src/order.ts',
			],
			read: (file) => readFile(join(root, file), 'utf8').catch(() => ''),
			workingDirectory: root,
		},
		{
			base: {
				from: 'main',
				sha: '1234567',
			},
		},
	)

function check(id: string, state: CheckResult['state']): CheckResult {
	return {
		id,
		state,
		summary: 'one line',
		violations: [],
	}
}

async function ladder(
	structure: CheckResult[] = [
		check('barrel-shape', 'pass'),
	],
) {
	const { raw, results } = await runLadder({
		packageManager: join(tools, 'pm'),
		scope: await scopeOf(),
		structure: async () => structure,
		workingDirectory: root,
	})

	return {
		of: (id: string) => results.find((rung) => rung.id === id),
		raw,
		states: Object.fromEntries(
			results.map((rung) => [
				rung.id,
				rung.state,
			]),
		),
	}
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'proof-ladder-'))
	tools = await mkdtemp(join(tmpdir(), 'proof-tools-'))
	await writeFile(join(tools, 'pm'), PACKAGE_MANAGER)
	await chmod(join(tools, 'pm'), 0o755)
})

afterEach(async () => {
	await rm(root, {
		force: true,
		recursive: true,
	})
	await rm(tools, {
		force: true,
		recursive: true,
	})
})

describe('runLadder', () => {
	it('runs each rung, and says which has nothing to prove or no script', async () => {
		await project(GREEN)

		const { of, raw, states } = await ladder()

		expect(states).toEqual({
			coverage: 'n/a',
			e2e: 'n/a',
			format: 'pass',
			lint: 'pass',
			structure: 'pass',
			test: 'pass',
			typecheck: 'pass',
			visual: 'n/a',
		})
		expect(of('e2e')).toMatchObject({
			note: expect.stringContaining('src/order.ts'),
			result: 'n/a',
		})
		expect(raw.test).toBe('12 passed')

		await project({
			...GREEN,
			test: 'node --test',
		})
		expect((await ladder()).of('test')).toMatchObject({
			note: expect.stringContaining('no vitest run in the test script'),
			result: 'not configured',
			state: 'skipped',
		})
	})

	it('stops at the first red rung, with what it printed', async () => {
		await project({
			...GREEN,
			check: 'echo "order.ts:1 noVar"; echo broken >&2; exit 1',
		})

		const { of, raw, states } = await ladder()

		expect(states).toMatchObject({
			format: 'pass',
			lint: 'fail',
			structure: 'skipped',
			test: 'skipped',
			typecheck: 'skipped',
		})
		expect(raw.lint).toBe('order.ts:1 noVar\nbroken')
		expect(of('test')?.note).toContain('an earlier rung was red')
	})

	it('stops at a red structural check, and never counts a pending one as passing', async () => {
		await project(GREEN)

		const pending = await ladder([
			check('barrel-shape', 'pass'),
			check('future-gate', 'pending'),
		])
		expect(pending.states.structure).toBe('pass')
		expect(pending.of('structure')?.note).toContain('1 declared check(s)')

		const red = await ladder([
			check('barrel-shape', 'fail'),
		])
		expect(red.states).toMatchObject({
			structure: 'fail',
			test: 'skipped',
		})
		expect(red.of('structure')?.result).toBe('0/1 checks')
	})

	it('passes a run that prints more than Node keeps by default', async () => {
		await project({
			...GREEN,
			test: `${process.execPath} -e "process.stdout.write('x'.repeat(3_000_000))" # vitest run`,
		})

		const { raw, states } = await ladder()

		expect(states.test).toBe('pass')
		expect(raw.test).toHaveLength(3_000_000)
	})

	it('names a package manager that does not exist', async () => {
		await project({
			check: 'true',
		})

		const { raw, results } = await runLadder({
			packageManager: join(tools, 'nowhere'),
			scope: await scopeOf(),
			structure: async () => [],
			workingDirectory: root,
		})

		expect(results.find((rung) => rung.id === 'lint')?.state).toBe('fail')
		expect(raw.lint).toContain('ENOENT')
	})
})

describe('the format rung', () => {
	const REWRITE = `printf 'const a = 1\\n' > src/order.ts`

	it('is red when the formatter rewrote a file, in a repository or not', async () => {
		await project({
			...GREEN,
			format: REWRITE,
		})

		const { of, raw, states } = await ladder()

		expect(states).toMatchObject({
			format: 'fail',
			lint: 'skipped',
		})
		expect(of('format')?.result).toBe('1 of 1 file(s) rewritten')
		expect(raw.format).toBe('src/order.ts')

		// Nothing left to do: the same command is green the second time.
		expect((await ladder()).states.format).toBe('pass')
	})

	it('sees a rewrite of a file git already called modified', async () => {
		await project({
			...GREEN,
			format: REWRITE,
		})
		const git = (...args: string[]) =>
			execFileSync(
				'git',
				[
					'-c',
					'user.email=proof@example.com',
					'-c',
					'user.name=proof',
					...args,
				],
				{
					cwd: root,
				},
			)
		git('init', '-q')
		git('add', '-A')
		git('commit', '-q', '-m', 'first')
		await writeFile(join(root, 'src/order.ts'), 'const a=2\n')

		expect((await ladder()).states.format).toBe('fail')
	})

	it('is red when the formatter itself failed', async () => {
		await project({
			...GREEN,
			format: 'echo "bad config" >&2; exit 2',
		})

		const { of, raw, states } = await ladder()

		expect(states.format).toBe('fail')
		expect(of('format')?.note).toContain('exited with an error')
		expect(raw.format).toBe('bad config')
	})
})

describe('readScripts', () => {
	it('reads none where there is no readable package.json', async () => {
		await expect(readScripts(root)).resolves.toEqual({})
		await writeFile(join(root, 'package.json'), '{}')
		await expect(readScripts(root)).resolves.toEqual({})
	})
})
