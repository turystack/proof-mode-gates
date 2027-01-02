import { execFileSync } from 'node:child_process'
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { changeBase, runScope } from '@/change-scope.js'
import { writePackageManager } from '@/package-manager.fixture.js'
import { runLadder } from '@/run.js'
import { changedFiles } from '@/run-commands.js'

const INSTALLED = resolve(import.meta.dirname, '../node_modules')

const TSCONFIG = JSON.stringify({
	compilerOptions: {
		declaration: true,
		module: 'nodenext',
		outDir: 'dist',
		rootDir: 'src',
		skipLibCheck: true,
		strict: true,
		target: 'es2022',
		types: [],
	},
	include: [
		'src',
	],
})

const manifest = (name: string, uses: string[] = []) =>
	JSON.stringify({
		dependencies: Object.fromEntries(
			uses.map((used) => [
				used,
				'workspace:*',
			]),
		),
		exports: './dist/index.js',
		name,
		scripts: {
			build: 'tsc -p tsconfig.json',
			test: 'vitest run',
			'test:coverage':
				'vitest run --coverage --coverage.thresholds.lines=85 --coverage.thresholds.perFile',
			typecheck: 'tsc --noEmit',
		},
		type: 'module',
		types: './dist/index.d.ts',
	})

const testOf = (name: string, expected: string) =>
	`import { expect, it } from 'vitest'\n\nimport { ${name} } from './${name}.js'\n\nit('answers', () => {\n\texpect(${name}()).toBe(${expected})\n})\n`

/** `sales` uses `money`; nothing uses `iam`, which is broken in every way a rung reads. */
const PROJECT: Record<string, string> = {
	'.gitignore': 'dist\nnode_modules\ncoverage\n',
	'biome.json': JSON.stringify({
		javascript: {
			formatter: {
				quoteStyle: 'single',
				semicolons: 'asNeeded',
			},
		},
	}),
	'domains/iam/package.json': manifest('@acme/iam'),
	'domains/iam/src/index.ts': "export  * from './session.js'\n",
	'domains/iam/src/session.test.ts': testOf('session', '2'),
	'domains/iam/src/session.ts':
		'export function session(): number {\n\tvar one: number = "one"\n\treturn one\n}\n',
	'domains/iam/tsconfig.json': TSCONFIG,
	'domains/sales/package.json': manifest('@acme/sales', [
		'@acme/money',
	]),
	'domains/sales/src/index.ts': "export * from './price.js'\n",
	'domains/sales/src/other.test.ts':
		"import { expect, it } from 'vitest'\nit('is red, and imports nothing that changed', () => {\n\texpect(1).toBe(2)\n})\n",
	'domains/sales/src/price.test.ts': testOf('price', '20'),
	'domains/sales/src/price.ts':
		"import { rate } from '@acme/money'\n\nexport function price(): number {\n\treturn rate() * 10\n}\n",
	'domains/sales/tsconfig.json': TSCONFIG.replace(
		'"include"',
		'"exclude":["src/*.test.ts"],"include"',
	),
	'package.json': JSON.stringify({
		scripts: {
			check: 'biome check .',
			format: 'biome format --write .',
		},
	}),
	'packages/money/package.json': manifest('@acme/money'),
	'packages/money/src/index.ts': "export * from './rate.js'\n",
	'packages/money/src/rate.test.ts': testOf('rate', '2'),
	'packages/money/src/rate.ts':
		'export function rate(): number {\n\treturn 2\n}\n',
	'packages/money/src/tax.ts': 'export function tax() {\n\treturn 1\n}\n',
	'packages/money/tsconfig.json': TSCONFIG.replace(
		'"include"',
		'"exclude":["src/*.test.ts"],"include"',
	),
	'pnpm-workspace.yaml': "packages:\n  - 'domains/*'\n  - packages/*\n",
}

let root: string
let tools: string

async function write(file: string, contents: string) {
	await mkdir(dirname(join(root, file)), {
		recursive: true,
	})
	await writeFile(join(root, file), contents)
}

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
			encoding: 'utf8',
		},
	)

async function ladder() {
	const base = await changeBase(root, {})

	if (!base) {
		throw new Error('no base')
	}

	const files = git('ls-files', '--cached', '--others', '--exclude-standard')
		.split('\n')
		.filter(Boolean)
	const scope = await runScope(
		{
			changed: (await changedFiles(root, base.sha)) ?? [],
			files,
			read: (file) => readFile(join(root, file), 'utf8').catch(() => ''),
			workingDirectory: root,
		},
		{
			base,
		},
	)
	const { raw, results, tests } = await runLadder({
		packageManager: join(tools, 'pm'),
		scope,
		structure: async () => [],
		workingDirectory: root,
	})

	return {
		raw,
		states: Object.fromEntries(
			results.map(({ id, state }) => [
				id,
				state,
			]),
		),
		tests,
	}
}

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'proof-scope-')))
	tools = await mkdtemp(join(tmpdir(), 'proof-tools-'))
	process.env.PROOF_ROOT = root
	await writePackageManager(join(tools, 'pm'))

	for (const [file, contents] of Object.entries(PROJECT)) {
		await write(file, contents)
	}

	await symlink(INSTALLED, join(root, 'node_modules'))
	await mkdir(join(root, 'domains/sales/node_modules/@acme'), {
		recursive: true,
	})
	await symlink(
		join(root, 'packages/money'),
		join(root, 'domains/sales/node_modules/@acme/money'),
	)
	git('init', '-q', '-b', 'main')
	git('add', '-A')
	git('commit', '-q', '-m', 'first')
})

afterEach(async () => {
	delete process.env.PROOF_ROOT
	await rm(root, {
		force: true,
		recursive: true,
	})
	await rm(tools, {
		force: true,
		recursive: true,
	})
})

/** `DLV-6` — with Biome, tsc and Vitest themselves, on a workspace of three packages. */
describe('DLV-6 · a rung reads the change and what depends on it @change-scope', () => {
	it('is green beside unchanged code that is unformatted, unlinted, untyped and red', async () => {
		await write(
			'packages/money/src/rate.ts',
			'export function rate(): number {\n\treturn 1 + 1\n}\n',
		)

		expect((await ladder()).states).toEqual({
			coverage: 'pass',
			e2e: 'n/a',
			format: 'pass',
			lint: 'pass',
			structure: 'pass',
			test: 'pass',
			typecheck: 'pass',
			visual: 'n/a',
		})
	})

	it('is red when a package nobody touched no longer compiles against the change', async () => {
		await write(
			'packages/money/src/rate.ts',
			"export function rate(): string {\n\treturn '2'\n}\n",
		)

		const { raw, states } = await ladder()

		expect(states).toMatchObject({
			lint: 'pass',
			test: 'skipped',
			typecheck: 'fail',
		})
		expect(raw.typecheck).toContain('price.ts')
	})

	it('is red when the test of whoever uses the change is, and only it', async () => {
		await write(
			'packages/money/src/rate.ts',
			'export function rate(): number {\n\treturn 3\n}\n',
		)
		await write('packages/money/src/rate.test.ts', testOf('rate', '3'))

		const { raw, states, tests } = await ladder()

		expect(states).toMatchObject({
			coverage: 'skipped',
			test: 'fail',
			typecheck: 'pass',
		})
		// Vitest's own words, read for certain: which file is red, and where.
		expect(
			tests?.map(({ directory, failed, passed }) => ({
				directory,
				failed,
				passed,
			})),
		).toEqual([
			{
				directory: 'domains/sales',
				failed: [
					'domains/sales/src/price.test.ts',
				],
				passed: false,
			},
			{
				directory: 'packages/money',
				failed: undefined,
				passed: true,
			},
		])
		expect(raw.test).toContain('price.test.ts')
		expect(raw.test).not.toContain('other.test.ts')
	})

	it('is n/a when the configuration leaves the chosen test out, and remembers nothing', async () => {
		await write(
			'packages/money/vitest.config.js',
			"export default { test: { exclude: ['src/rate.test.ts'] } }\n",
		)
		await write(
			'packages/money/src/rate.test.ts',
			`${testOf('rate', '2')}// again\n`,
		)

		for (const _ of [
			1,
			2,
		]) {
			const { states, tests } = await ladder()

			expect(states.test).toBe('n/a')
			expect(tests).toMatchObject([
				{
					isEmpty: true,
					passed: true,
				},
			])
		}
	})

	it('asks Vitest alone for a fixture, and remembers the green', async () => {
		await write(
			'packages/money/src/support/test/rate.fixture.ts',
			'export const RATE = 2\n',
		)
		await write(
			'packages/money/src/rate.test.ts',
			`import { RATE } from './support/test/rate.fixture.js'\n${testOf('rate', 'RATE')}`,
		)
		git('add', '-A')
		git('commit', '-q', '-m', 'fixture')
		await write(
			'packages/money/src/support/test/rate.fixture.ts',
			'export const RATE = 3\n',
		)

		const red = await ladder()

		expect(red.states.test).toBe('fail')
		expect(red.raw.test).toContain('rate.test.ts')

		await write(
			'packages/money/src/support/test/rate.fixture.ts',
			'export const RATE = 1 + 1\n',
		)
		expect((await ladder()).states.test).toBe('pass')

		const again = await ladder()

		expect(again.states.test).toBe('pass')
		expect(again.tests).toEqual([])
	})

	it('holds the floor on the changed file, and on no other of its package', async () => {
		await write(
			'packages/money/src/rate.ts',
			'export function rate(): number {\n\treturn 2\n}\n\nexport function idle(): number {\n\tconst one = 1\n\n\treturn one\n}\n',
		)

		const { raw, states } = await ladder()

		expect(states).toMatchObject({
			coverage: 'fail',
			test: 'pass',
		})
		expect(raw.coverage).toContain('rate.ts')
		expect(raw.coverage).not.toContain('tax.ts')
	})

	it('is red on a changed business file no test imports, and says which', async () => {
		await write(
			'packages/money/src/tax.ts',
			'export function tax() {\n\treturn 2\n}\n',
		)

		const { states } = await ladder()

		expect(states).toMatchObject({
			coverage: 'fail',
			test: 'n/a',
		})
	})
})
