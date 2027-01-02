import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
	changeBase,
	runScope,
	scopeNotes,
	scopeRecord,
	workspacePackages,
} from '@/change-scope.js'
import { exportedValues } from '@/module-links.js'
import { describeRung, planOf } from '@/run.js'
import { newRun, runPath, writeWhole } from '@/run-model.js'
import type { CheckContext } from '@/types.js'

const BASE = {
	from: 'main (1234567)',
	sha: '1234567',
}
const SCRIPTS = {
	build: 'tsc -b',
	test: 'pnpm prepare && vitest run --config unit.config.ts',
	'test:coverage': 'vitest run --coverage',
	typecheck: 'tsc --noEmit',
}
const manifest = (
	name: string,
	uses: string[] = [],
	scripts: Record<string, string> = SCRIPTS,
) =>
	JSON.stringify({
		dependencies: Object.fromEntries(
			uses.map((used) => [
				used,
				'workspace:*',
			]),
		),
		name,
		scripts,
	})

/** api and console use sales, sales uses money, money uses nothing; iam stands alone. */
const PROJECT: Record<string, string> = {
	'apps/api/package.json': manifest(
		'@acme/api',
		[
			'@acme/sales',
		],
		{
			...SCRIPTS,
			'test:e2e': 'vitest run --config vitest.e2e.config.ts',
		},
	),
	'apps/api/src/main.ts': "import { priceOf } from '@acme/sales'\n",
	'apps/console/e2e/orders/$orderId.e2e.test.ts': '@evidence',
	'apps/console/package.json': manifest('@acme/console', [], {
		'test:e2e': 'playwright test --project=local',
		'test:visual': 'playwright test --grep @evidence',
		typecheck: 'tsc --noEmit',
	}),
	'apps/console/src/routes/orders/$orderId.tsx': 'export const Route = 1\n',
	'domains/iam/package.json': manifest('@acme/iam'),
	'domains/sales/package.json': manifest('@acme/sales', [
		'@acme/money',
	]),
	'domains/sales/src/index.ts': "export * from './price.js'\n",
	'domains/sales/src/other.ts': "import { roundOf } from '@acme/money'\n",
	'domains/sales/src/price.test.ts': '',
	'domains/sales/src/price.ts':
		"import { rateOf } from '@acme/money'\nexport const priceOf = () => rateOf()\n",
	'infra/infra.ts': '',
	'infra/tsconfig.json': '{}',
	'package.json': JSON.stringify({
		scripts: {
			check: 'biome check .',
			format: 'biome format --write .',
		},
	}),
	'packages/money/e2e/helper.ts': '',
	'packages/money/package.json': manifest('@acme/money'),
	'packages/money/src/rate.test.ts': '',
	'packages/money/src/rate.ts':
		'export const rateOf = () => 1\nexport type Rate = number\n',
	'packages/money/vitest.config.ts': '',
	'pnpm-workspace.yaml':
		"packages:\n  - 'apps/*'\n  - domains/* # each its own\n  - packages/*\n  - '!packages/skipped'\ncatalog:\n  - not/a/glob\n",
	'scripts/tunnel.ts': '',
}

function project(
	changed: string[],
	extra: Record<string, string> = {},
): CheckContext {
	const files: Record<string, string> = {
		...PROJECT,
		...extra,
	}

	return {
		changed,
		files: Object.keys(files),
		read: async (file) => files[file] ?? '',
		workingDirectory: '/nowhere',
	}
}

const scopeOfChange = (...changed: string[]) =>
	runScope(project(changed), {
		base: BASE,
	})
const names = (
	packages: {
		name: string
	}[],
) => packages.map(({ name }) => name)

describe('the packages of a workspace', () => {
	it('come from its globs, the refused ones aside, with who uses whom', async () => {
		const packages = await workspacePackages(
			project([], {
				'packages/skipped/package.json': manifest('@acme/skipped'),
				'tools/package.json': manifest('@acme/tools'),
			}),
		)

		expect(names(packages)).toEqual([
			'@acme/api',
			'@acme/console',
			'@acme/iam',
			'@acme/sales',
			'@acme/money',
		])
		expect(packages.find(({ dir }) => dir === 'domains/sales')?.uses).toEqual([
			'packages/money',
		])
	})

	it('are the root alone with no workspace, and `workspaces` counts as one', async () => {
		const single = await workspacePackages({
			...project([]),
			files: [
				'package.json',
			],
			read: async (file) => (file === 'package.json' ? manifest('acme') : ''),
		})
		const npm = await workspacePackages({
			...project([]),
			read: async (file) =>
				file === 'package.json'
					? '{"workspaces":["packages/*"]}'
					: file === 'pnpm-workspace.yaml'
						? ''
						: (PROJECT[file] ?? ''),
		})

		expect(single.map(({ dir }) => dir)).toEqual([
			'',
		])
		expect(names(npm)).toEqual([
			'@acme/money',
		])
	})
})

describe('what each rung reads', () => {
	it('typechecks the package and all who depend on it, building first what they read', async () => {
		const { typecheck } = await scopeOfChange('packages/money/src/rate.ts')

		expect(names(typecheck.packages)).toEqual([
			'@acme/api',
			'@acme/sales',
			'@acme/money',
		])
		expect(names(typecheck.build)).toEqual([
			'@acme/sales',
			'@acme/money',
		])
	})

	it('keeps to the package a change that no other can see', async () => {
		for (const file of [
			'packages/money/src/rate.test.ts',
			'packages/money/e2e/helper.ts',
			'packages/money/vitest.config.ts',
			'packages/money/package.json',
		]) {
			const { typecheck, unit } = await scopeOfChange(file)

			expect(names(typecheck.packages)).toEqual([
				'@acme/money',
			])
			expect(unit.flatMap(({ files }) => files)).toEqual(
				file.endsWith('rate.test.ts')
					? [
							file,
						]
					: [],
			)
		}
	})

	it('tests, in another package, what uses a changed value by name', async () => {
		const { unit } = await scopeOfChange('packages/money/src/rate.ts')

		expect(unit.map(({ files }) => files)).toEqual([
			[
				'domains/sales/src/price.test.ts',
			],
			[
				'packages/money/src/rate.test.ts',
			],
		])
	})

	it('asks the floor of the changed business files, a declaration-only one aside', async () => {
		const { biome, coverage } = await scopeOfChange(
			'packages/money/src/rate.ts',
			'packages/money/src/rate.test.ts',
			'packages/money/src/gone.ts',
			'README.md',
		)

		expect(coverage.flatMap(({ files }) => files)).toEqual([
			'packages/money/src/rate.ts',
		])
		expect(biome).toEqual([
			'packages/money/src/rate.ts',
			'packages/money/src/rate.test.ts',
		])
	})

	it('never turns a root configuration into everything: it is the pipeline’s, and said so', async () => {
		const scope = await scopeOfChange(
			'pnpm-lock.yaml',
			'tsconfig.json',
			'biome.json',
			'package.json',
		)

		expect(scope.typecheck.packages).toEqual([])
		expect(scope.unit).toEqual([])
		expect(scopeNotes(scope)).toHaveLength(4)
		expect(scopeNotes(scope)[0]).toContain('the pipeline')
	})

	it('typechecks a folder outside the packages by its own tsconfig, and names what has none', async () => {
		const scope = await scopeOfChange('infra/infra.ts', 'scripts/tunnel.ts')

		expect(scope.typecheck.projects).toEqual([
			'infra',
		])
		expect(scope.outside).toEqual([
			'scripts/tunnel.ts',
		])
		expect(scopeNotes(scope)[0]).toContain('scripts/tunnel.ts')
	})

	it('keeps to the side of the tree it is asked for', async () => {
		const scope = await runScope(
			project([
				'packages/money/src/rate.ts',
			]),
			{
				base: BASE,
				holds: (dir) => dir.startsWith('domains/'),
			},
		)

		expect(names(scope.typecheck.packages)).toEqual([
			'@acme/sales',
		])
	})

	it('records the base, the list and what each rung read', async () => {
		expect(
			scopeRecord(await scopeOfChange('packages/money/src/rate.ts')),
		).toMatchObject({
			base: BASE,
			changed: [
				'packages/money/src/rate.ts',
			],
			rungs: {
				format: [
					'packages/money/src/rate.ts',
				],
				test: [
					'domains/sales/src/price.test.ts',
					'packages/money/src/rate.test.ts',
				],
			},
			unlinked: [
				'packages/money/src/rate.ts',
			],
		})
	})
})

describe('the values a file exports', () => {
	it('are the ones it declares, not its types nor what it passes on', () => {
		expect(
			exportedValues(
				[
					'export abstract class Order {}',
					'export async function pay() {}',
					'export const rate = 1',
					'export type Rate = number',
					'const a = 1, b = 2',
					'export { a, b as c, type Rate as R }',
					"export { other } from './other.js'",
					"export * from './more.js'",
					'// export const commented = 1',
				].join('\n'),
			),
		).toEqual([
			'Order',
			'pay',
			'rate',
			'a',
			'c',
		])
	})
})

describe('the plan of a rung', () => {
	const plan = async (rung: string, ...changed: string[]) =>
		planOf(
			rung,
			await scopeOfChange(...changed),
			JSON.parse(PROJECT['package.json']).scripts,
			'/repo',
		)

	it('is n/a, with the reason, when the change gives it nothing', async () => {
		for (const rung of [
			'format',
			'lint',
			'typecheck',
			'test',
			'coverage',
			'e2e',
			'visual',
			'unheard-of',
		]) {
			expect(await plan(rung, 'README.md')).toEqual({
				note: expect.stringMatching(/\w/),
				state: 'n/a',
			})
		}
	})

	it('is skipped, never n/a, when there is something and no script for it', async () => {
		expect(
			planOf('lint', await scopeOfChange('infra/infra.ts'), {}, '/repo'),
		).toMatchObject({
			note: 'no check or lint script in package.json',
			state: 'skipped',
		})
		expect(
			await plan('test', 'apps/console/src/routes/orders/$orderId.tsx'),
		).toMatchObject({
			note: expect.stringContaining('apps/console'),
			state: 'skipped',
		})
	})

	it('keeps the options of the test script, and hands the files as arguments', async () => {
		expect(await plan('test', 'packages/money/src/rate.ts')).toMatchObject({
			steps: [
				{
					directory: 'domains/sales',
				},
				{
					args: [
						'exec',
						'sh',
						'-c',
						'pnpm prepare && vitest run "$@" --config unit.config.ts',
						'sh',
						'/repo/packages/money/src/rate.test.ts',
					],
					directory: 'packages/money',
				},
			],
		})
		expect(await plan('coverage', 'packages/money/src/rate.ts')).toMatchObject({
			steps: [
				{
					args: expect.arrayContaining([
						'--coverage.include=src/rate.ts',
					]),
				},
			],
		})
	})

	it('gives Playwright the file as a pattern of that file alone', async () => {
		const route = 'apps/console/src/routes/orders/$orderId.tsx'

		for (const [rung, script] of [
			[
				'e2e',
				'test:e2e',
			],
			[
				'visual',
				'test:visual',
			],
		]) {
			expect(await plan(rung, route)).toMatchObject({
				steps: [
					{
						args: [
							'run',
							script,
							'e2e/orders/\\$orderId\\.e2e\\.test\\.ts',
						],
						directory: 'apps/console',
					},
				],
			})
		}
	})

	it('names what no E2E is tied to, instead of running every one', async () => {
		expect(await plan('e2e', 'packages/money/src/rate.ts')).toEqual({
			note: expect.stringMatching(
				/no E2E is tied .* 1 changed file\(s\).*packages\/money\/src\/rate\.ts/,
			),
			state: 'n/a',
		})
	})

	it('is described with its command, its files and why it is nothing', async () => {
		const scope = await scopeOfChange('infra/infra.ts')
		const rung = (id: string) =>
			describeRung(
				{
					command: 'turystack-proof structure',
					id,
					name: id,
					proves: '',
				},
				scope,
				'/nowhere',
			)

		expect(await rung('typecheck')).toContain('tsc --noEmit -p infra')
		expect(await rung('test')).toContain('n/a')
		expect(await rung('structure')).toContain('the repository')
	})
})

describe('the base', () => {
	let root: string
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
		).trim()

	async function commit(name: string): Promise<string> {
		await writeFile(join(root, name), name)
		git('add', '-A')
		git('commit', '-q', '-m', name)

		return git('rev-parse', 'HEAD')
	}

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'proof-base-'))
	})

	afterEach(async () => {
		await rm(root, {
			force: true,
			recursive: true,
		})
	})

	it('is the ref given, else the oldest run of the tasks, else where the branch left main', async () => {
		git('init', '-q', '-b', 'main')
		const main = await commit('one')
		git('checkout', '-q', '-b', 'work')
		const first = await commit('two')
		const second = await commit('three')
		await commit('four')

		for (const [task, sha] of [
			[
				'T-1',
				second,
			],
			[
				'T-2',
				first,
			],
		]) {
			await writeWhole(
				join(root, runPath(task)),
				newRun(task, 'work', new Date(), sha, sha),
			)
		}

		const base = async (options: { given?: string; tasks?: string[] }) =>
			(await changeBase(root, options))?.sha

		expect(await base({})).toBe(main)
		expect(
			await base({
				tasks: [
					'T-1',
					'T-2',
				],
			}),
		).toBe(first)
		expect(
			await base({
				tasks: [
					'T-9',
				],
			}),
		).toBe(main)
		expect(
			await base({
				given: second,
				tasks: [
					'T-2',
				],
			}),
		).toBe(second)
		expect(
			await base({
				given: 'no-such-ref',
			}),
		).toBeUndefined()
	})

	it('is none outside a repository', async () => {
		expect(await changeBase(root, {})).toBeUndefined()
	})
})
