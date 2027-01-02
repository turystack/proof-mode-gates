import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runScope } from '@/change-scope.js'
import { describeRung, planOf } from '@/run.js'

let root: string
let sha: string
let files: Record<string, string>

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

async function write(file: string, contents: string) {
	files[file] = contents
	await mkdir(dirname(join(root, file)), {
		recursive: true,
	})
	await writeFile(join(root, file), contents)
}

/** `sales`, every module behind one index, as a package of the real world is. */
const PROJECT: Record<string, string> = {
	'apps/api/package.json': JSON.stringify({
		dependencies: {
			'@acme/sales': 'workspace:*',
		},
		name: '@acme/api',
		scripts: {
			test: 'vitest run',
		},
	}),
	'apps/api/src/cancel.test.ts': "import './cancel.js'\n",
	'apps/api/src/cancel.ts':
		"import { stop } from '@acme/sales'\nexport const cancel = () => stop()\n",
	'apps/api/src/list.test.ts': "import './list.js'\n",
	'apps/api/src/list.ts':
		"import { list } from '@acme/sales'\nexport const all = () => list()\n",
	'domains/sales/package.json': JSON.stringify({
		exports: './dist/index.js',
		name: '@acme/sales',
		scripts: {
			test: 'vitest run',
		},
	}),
	'domains/sales/src/cancel.test.ts': "import { cancel } from './index.js'\n",
	'domains/sales/src/cancel.ts': 'export const cancel = () => 1\n',
	'domains/sales/src/deep.test.ts': "import { refund } from './index.js'\n",
	'domains/sales/src/flow.test.ts':
		"import { cancel, refund } from '@/index.js'\n",
	'domains/sales/src/index.ts':
		"export { cancel, cancel as stop } from './cancel.js'\nexport * from './list.js'\nexport * from './refund.js'\n",
	'domains/sales/src/list.test.ts': "import { list } from './list.js'\n",
	'domains/sales/src/list.ts': 'export const list = () => 2\n',
	'domains/sales/src/order.types.ts': 'export type Order = string\n',
	'domains/sales/src/orphan.ts': 'export const orphan = 1\n',
	'domains/sales/src/other.ts': 'export const list = () => 3\n',
	'domains/sales/src/refund.test.ts': "import { refund } from './refund.js'\n",
	'domains/sales/src/refund.ts':
		"import { cancel } from './index.js'\nimport type { Order } from './order.types.js'\nexport const refund = (_: Order) => cancel()\n",
	'domains/sales/src/register.ts': 'globalThis.ready = true\n',
	'domains/sales/src/support/test/order.fixture.ts': 'export const order = 1\n',
	'domains/sales/src/texts.json': '{}',
	'domains/sales/src/worker.ts':
		"import './register.js'\nexport const work = 1\n",
	'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - domains/*\n',
}

const scopeOf = (...changed: string[]) =>
	runScope(
		{
			changed,
			files: Object.keys(files),
			read: async (file) => files[file] ?? '',
			workingDirectory: root,
		},
		{
			base: {
				from: 'main',
				sha,
			},
		},
	)
const chosen = async (...changed: string[]) =>
	(await scopeOf(...changed)).unit.flatMap(({ related, tests }) => [
		...tests,
		...related.map((file) => `related ${file}`),
	])

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'proof-selection-'))
	files = {}

	for (const [file, contents] of Object.entries(PROJECT)) {
		await write(file, contents)
	}

	git('init', '-q', '-b', 'main')
	git('add', '-A')
	git('commit', '-q', '-m', 'first')
	sha = git('rev-parse', 'HEAD')
})

afterEach(async () => {
	await rm(root, {
		force: true,
		recursive: true,
	})
})

describe('the tests of a change', () => {
	it('are the one beside it, those of who uses it by name, and those that import it', async () => {
		// `deep.test.ts` reaches `cancel` through `refund` alone, and `list.test.ts`
		// through nothing: an index would have brought both.
		expect(await chosen('domains/sales/src/cancel.ts')).toEqual([
			'apps/api/src/cancel.test.ts',
			'domains/sales/src/cancel.test.ts',
			'domains/sales/src/flow.test.ts',
			'domains/sales/src/refund.test.ts',
		])
	})

	it('are, past a user with none of its own, those nearest to it', async () => {
		await write('domains/sales/src/limit.ts', 'export const limit = 1\n')
		await write(
			'domains/sales/src/order.schema.ts',
			"import { limit } from './limit.js'\nexport const orderSchema = { limit }\n",
		)
		await write(
			'domains/sales/src/order.parts.ts',
			"import { orderSchema } from './order.schema.js'\nimport { limit } from './limit.js'\nexport const parts = [orderSchema]\n",
		)
		// A cycle, and a tested user that ends the way before `far.test.ts`.
		await write(
			'domains/sales/src/index.ts',
			"export * from './order.parts.js'\nexport { near } from './near.js'\n",
		)
		await write(
			'domains/sales/src/near.ts',
			"import { parts } from './index.js'\nexport const near = parts\n",
		)
		await write('domains/sales/src/near.test.ts', "import './near.js'\n")
		await write(
			'domains/sales/src/far.test.ts',
			"import { near } from './near.js'\n",
		)
		await write(
			'apps/api/src/order.contract.ts',
			"import { parts } from '@acme/sales'\nexport const contract = { parts }\n",
		)
		await write(
			'apps/api/src/order.ts',
			"import { contract } from './order.contract.js'\nexport const order = contract\n",
		)
		await write('apps/api/src/order.test.ts', "import './order.js'\n")

		expect(await chosen('domains/sales/src/order.parts.ts')).toEqual([
			'apps/api/src/order.test.ts',
			'domains/sales/src/near.test.ts',
		])
		expect(await chosen('domains/sales/src/limit.ts')).toEqual([
			'domains/sales/src/near.test.ts',
		])
		expect((await scopeOf('domains/sales/src/limit.ts')).untested).toEqual([])
	})

	it('end, and the module is named, when modules with no test use each other', async () => {
		await write(
			'domains/sales/src/one.ts',
			"import { two } from './two.js'\nexport const one = () => two\n",
		)
		await write(
			'domains/sales/src/two.ts',
			"import { one } from './one.js'\nimport { orphan } from './orphan.js'\nexport const two = () => [one, orphan]\n",
		)

		const scope = await scopeOf('domains/sales/src/orphan.ts')

		expect(scope.unit).toEqual([])
		expect(scope.untested).toEqual([
			'domains/sales/src/orphan.ts',
		])
	})

	it('are those that import a fixture using the value, the fixture unchanged', async () => {
		await write(
			'domains/sales/src/support/test/orphan.fixture.ts',
			"import { orphan } from '../../orphan.js'\nexport const withOrphan = () => orphan\n",
		)
		await write(
			'domains/sales/src/deep.test.ts',
			"import { withOrphan } from './support/test/orphan.fixture.js'\n",
		)

		expect(await chosen('domains/sales/src/orphan.ts')).toEqual([
			'domains/sales/src/deep.test.ts',
		])
	})

	it('are not those behind a list of everything, which the note names', async () => {
		await write(
			'domains/sales/src/tables.ts',
			"import { list } from './list.js'\nimport { orphan } from './orphan.js'\nexport const tables = { list, orphan }\n",
		)

		for (let at = 0; at < 21; at += 1) {
			await write(
				`domains/sales/src/many/${at}.test.ts`,
				"import { tables } from '../tables.js'\n",
			)
		}

		const scope = await scopeOf(
			'domains/sales/src/list.ts',
			'domains/sales/src/orphan.ts',
		)

		expect(scope.unit.flatMap(({ tests }) => tests)).toEqual([
			'apps/api/src/list.test.ts',
			'domains/sales/src/list.test.ts',
		])
		expect(planOf('test', scope, {}, root).note).toContain(
			'domains/sales/src/orphan.ts — left to the pipeline, too many tests behind a module with none of its own: domains/sales/src/tables.ts (21)',
		)
	})

	it('are those of who takes a name no declaration was read for', async () => {
		await write(
			'domains/sales/src/list.ts',
			'export const list = () => 2, size = 3\n',
		)
		await write(
			'domains/sales/src/deep.test.ts',
			"import { size } from './list.js'\n",
		)

		expect(await chosen('domains/sales/src/list.ts')).toContain(
			'domains/sales/src/deep.test.ts',
		)
	})

	it('are the changed test alone when only it changed', async () => {
		expect(await chosen('domains/sales/src/deep.test.ts')).toEqual([
			'domains/sales/src/deep.test.ts',
		])
	})

	it('are none for a type and for a barrel that gained a line', async () => {
		await write(
			'domains/sales/src/index.ts',
			`${files['domains/sales/src/index.ts']}export * from './orphan.js'\n`,
		)

		const scope = await scopeOf(
			'domains/sales/src/index.ts',
			'domains/sales/src/order.types.ts',
		)

		expect(scope.unit).toEqual([])
		expect(scope.untested).toEqual([])
	})

	it('are those of a name a barrel now takes from another module', async () => {
		await write(
			'domains/sales/src/index.ts',
			"export { cancel, cancel as stop } from './cancel.js'\nexport { list } from './other.js'\nexport * from './refund.js'\n",
		)
		expect(await chosen('domains/sales/src/index.ts')).toEqual([
			'apps/api/src/list.test.ts',
		])

		// A whole module in the place of another: no name says what moved.
		await write(
			'domains/sales/src/index.ts',
			"export { cancel, cancel as stop } from './cancel.js'\nexport * from './other.js'\nexport * from './refund.js'\n",
		)
		expect(await chosen('domains/sales/src/index.ts')).toEqual([
			'apps/api/src/cancel.test.ts',
			'apps/api/src/list.test.ts',
			'related domains/sales/src/index.ts',
		])
	})

	it('are left to `vitest related` for a fixture, a JSON and a module that only runs, and said so', async () => {
		const changed = [
			'domains/sales/src/register.ts',
			'domains/sales/src/support/test/order.fixture.ts',
			'domains/sales/src/texts.json',
		]
		const scope = await scopeOf(...changed, 'domains/sales/src/list.ts')
		const plan = planOf('test', scope, {}, root)
		const sales = scope.unit.find(
			({ package: { dir } }) => dir === 'domains/sales',
		)

		expect(sales).toMatchObject({
			related: changed,
			tests: [
				'domains/sales/src/list.test.ts',
			],
		})
		expect(plan.note).toContain(
			`left to vitest related, no name ties them to a test: ${changed.join(', ')}`,
		)
		expect(plan).toMatchObject({
			steps: [
				{
					shown: 'apps/api: vitest run <1 test file(s)>',
				},
				{
					shown:
						'domains/sales: vitest related <1 test file(s), 3 changed file(s)>',
				},
			],
		})
	})

	it('names a changed module no test was found for, beside others or alone', async () => {
		const note = async (...changed: string[]) =>
			planOf('test', await scopeOf(...changed), {}, root)

		expect(await note('domains/sales/src/orphan.ts')).toMatchObject({
			note: expect.stringContaining(
				'no test found for 1 changed file(s): domains/sales/src/orphan.ts',
			),
			state: 'n/a',
		})
		expect(
			await note('domains/sales/src/orphan.ts', 'domains/sales/src/list.ts'),
		).toMatchObject({
			note: expect.stringContaining('domains/sales/src/orphan.ts'),
			state: 'runs',
		})
	})

	it('counts the generated files no test was found for', async () => {
		await write('domains/sales/src/~sdk/one.ts', 'export const one = 1\n')

		const scope = await scopeOf('domains/sales/src/~sdk/one.ts')

		expect(scope.untested).toEqual([])
		expect(planOf('test', scope, {}, root)).toMatchObject({
			note: expect.stringContaining('1 generated file(s)'),
			state: 'n/a',
		})
	})

	it('are listed one by one in a dry run', async () => {
		const text = await describeRung(
			{
				command: '',
				id: 'test',
				name: 'Unit Tests',
				proves: '',
			},
			await scopeOf(
				'domains/sales/src/refund.ts',
				'domains/sales/src/texts.json',
			),
			root,
		)

		expect(text).toContain(
			'$ domains/sales: vitest related <3 test file(s), 1 changed file(s)>',
		)
		expect(text).toContain('        domains/sales/src/refund.test.ts\n')
		expect(text).toContain(
			'        domains/sales/src/texts.json (vitest related)\n',
		)
	})

	it('take the place of the filter of the script, and keep its options', async () => {
		await write(
			'domains/sales/package.json',
			JSON.stringify({
				name: '@acme/sales',
				scripts: {
					test: 'vitest run src/unit --config unit.config.ts && echo done',
				},
			}),
		)

		expect(
			planOf('test', await scopeOf('domains/sales/src/deep.test.ts'), {}, root),
		).toMatchObject({
			steps: [
				{
					args: [
						'exec',
						'sh',
						'-c',
						'vitest run "$@" --config unit.config.ts && echo done',
						'sh',
						join(root, 'domains/sales/src/deep.test.ts'),
					],
				},
			],
		})
	})
})
