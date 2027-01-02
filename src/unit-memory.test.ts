import { execFileSync } from 'node:child_process'
import {
	access,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runScope, scopeNotes, scopeRecord } from '@/change-scope.js'
import { writePackageManager } from '@/package-manager.fixture.js'
import { runLadder } from '@/run.js'
import { changedFiles } from '@/run-commands.js'
import { unitMemoryFolder } from '@/unit-memory.js'

/**
 * Stands for Vitest: writes down the files it was handed, edits the one the test
 * wants edited meanwhile, and is red on any whose text says so.
 */
const VITEST = `
const fs = require('node:fs')
const root = process.env.PROOF_ROOT
const files = process.argv.slice(2).filter((file) => file.startsWith(root))
fs.appendFileSync(root + '/ran.txt', files.map((file) => file.slice(root.length + 1) + '\\n').join(''))
if (fs.existsSync(root + '/meanwhile.json')) {
  const { file, text } = JSON.parse(fs.readFileSync(root + '/meanwhile.json', 'utf8'))
  fs.writeFileSync(root + '/' + file, text)
}
const silent = fs.existsSync(root + '/silent.txt')
if (silent) {
  console.error('No test files found, exiting with code 1')
  process.exit(1)
}
const few = fs.existsSync(root + '/few.txt')
const red = files.filter((file) => fs.readFileSync(file, 'utf8').includes('RED'))
const ran = few ? 1 : files.length
console.log(' Test Files  ' + (red.length > 0 ? red.length + ' failed | ' : '') + (ran - red.length) + ' passed (' + ran + ')')
if (fs.existsSync(root + '/skipping.txt')) console.log('      Tests  1 passed | 2 skipped (3)')
process.exit(red.length > 0 && !fs.existsSync(root + '/piped.txt') ? 1 : 0)
`

const manifest = (name: string, uses: string[] = []) =>
	JSON.stringify({
		dependencies: Object.fromEntries(
			uses.map((used) => [
				used,
				'workspace:*',
			]),
		),
		name,
		scripts: {
			test: 'node $PROOF_ROOT/tools/vitest.cjs vitest run',
			typecheck: 'true',
		},
	})

const PROJECT: Record<string, string> = {
	'.gitignore':
		'node_modules\ntools\nran.txt\nmeanwhile.json\nsilent.txt\nfew.txt\nskipping.txt\npiped.txt\n',
	'domains/sales/package.json': manifest('@acme/sales', [
		'@acme/money',
	]),
	'domains/sales/src/order.test.ts': "import './order.js'\n",
	'domains/sales/src/order.ts': 'export const order = 0\n',
	'domains/sales/src/price.test.ts': "import './price.js'\n",
	'domains/sales/src/price.ts':
		"import { rate } from '@acme/money'\nexport const price = () => rate\n",
	'domains/sales/src/setup.ts': '',
	'domains/sales/vitest.config.ts':
		"export default { test: { setupFiles: ['./src/setup.ts'] } }\n",
	'package.json': '{}',
	'packages/money/migrations/one.sql': 'select 0',
	'packages/money/package.json': manifest('@acme/money'),
	'packages/money/src/rate.test.ts': "import './rate.js'\n",
	'packages/money/src/rate.ts': 'export const rate = 0\n',
	'pnpm-lock.yaml': 'lock: 0\n',
	'pnpm-workspace.yaml': "packages:\n  - 'domains/*'\n  - packages/*\n",
}

const ORDER = 'domains/sales/src/order.ts'
const ORDER_TEST = 'domains/sales/src/order.test.ts'
const PRICE = 'domains/sales/src/price.ts'
const PRICE_TEST = 'domains/sales/src/price.test.ts'
const RATE = 'packages/money/src/rate.ts'
const RATE_TEST = 'packages/money/src/rate.test.ts'

let root: string
let sha: string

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
	await mkdir(dirname(join(root, file)), {
		recursive: true,
	})
	await writeFile(join(root, file), contents)
}

const put = (file: string, value: number) =>
	write(
		file,
		`${PROJECT[file]?.includes('rate } from') ? "import { rate } from '@acme/money'\n" : ''}export const ${file.split('/').at(-1)?.replace('.ts', '')} = ${value}\n`,
	)

const exists = (file: string) =>
	access(join(root, file)).then(
		() => true,
		() => false,
	)

/** One run of the unit rung, and the test files it ran. */
async function run({
	answers = () => true,
	dry = false,
	held = () => true,
}: {
	answers?: (file: string) => boolean
	dry?: boolean
	held?: (dir: string) => boolean
} = {}) {
	const files: string[] = []

	for (const file of git(
		'ls-files',
		'--cached',
		'--others',
		'--exclude-standard',
	).split('\n')) {
		const isThere = await exists(file)

		if (isThere) {
			files.push(file)
		}
	}

	const scope = await runScope(
		{
			changed: ((await changedFiles(root, sha)) ?? []).filter(answers),
			files,
			read: (file) => readFile(join(root, file), 'utf8').catch(() => ''),
			workingDirectory: root,
		},
		{
			answers,
			base: {
				from: 'main',
				sha,
			},
			holds: held,
		},
	)

	await rm(join(root, 'ran.txt'), {
		force: true,
	})

	const ladder = dry
		? undefined
		: await runLadder({
				now: new Date('2026-10-20T10:00:00.000Z'),
				packageManager: join(root, 'tools/pm'),
				part: 'backend',
				scope,
				structure: async () => [],
				workingDirectory: root,
			})
	const rung = ladder?.results.find(({ id }) => id === 'test')

	return {
		note: rung?.note ?? '',
		ran: (await readFile(join(root, 'ran.txt'), 'utf8').catch(() => ''))
			.split('\n')
			.filter(Boolean)
			.sort(),
		result: rung?.result,
		scope,
		state: rung?.state,
	}
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'proof-memory-'))
	process.env.PROOF_ROOT = root

	for (const [file, contents] of Object.entries(PROJECT)) {
		await write(file, contents)
	}

	await write('tools/vitest.cjs', VITEST)
	await writePackageManager(join(root, 'tools/pm'))
	git('init', '-q', '-b', 'main')
	git('add', '-A')
	git('commit', '-q', '-m', 'first')
	sha = git('rev-parse', 'HEAD')
})

afterEach(async () => {
	delete process.env.PROOF_ROOT
	await rm(root, {
		force: true,
		recursive: true,
	})
})

describe('the memory of a green', () => {
	it('runs again only what differs from it, and says what it did not run and since when', async () => {
		await put(RATE, 1)
		await put(ORDER, 1)
		expect((await run()).ran).toEqual([
			ORDER_TEST,
			PRICE_TEST,
			RATE_TEST,
		])

		const again = await run()

		expect(again).toMatchObject({
			ran: [],
			result: 'passed, 0 package(s), 2 proved already',
			state: 'pass',
		})
		expect(again.note).toContain(
			'domains/sales not run: proved already, green on this same content at 2026-10-20T10:00:00.000Z',
		)
		expect(scopeRecord(again.scope).proved).toHaveLength(2)

		await put(ORDER, 2)

		const fixed = await run()

		expect(fixed.ran).toEqual([
			ORDER_TEST,
		])
		expect(fixed.note).toContain('packages/money not run: proved already')
		expect(fixed.note).toContain(
			'domains/sales: only what differs from its green of 2026-10-20T10:00:00.000Z, 1 changed file(s) the same as then',
		)
	})

	it('tests again a change of another package it was green with', async () => {
		await put(RATE, 1)
		await put(ORDER, 1)
		await run()
		await put(RATE, 2)

		expect((await run()).ran).toEqual([
			PRICE_TEST,
			RATE_TEST,
		])
	})

	it('keeps nothing of a red, and runs it until it is green', async () => {
		await put(ORDER, 1)
		await write(ORDER_TEST, '// RED\n')

		for (const _ of [
			1,
			2,
		]) {
			expect(await run()).toMatchObject({
				ran: [
					ORDER_TEST,
				],
				state: 'fail',
			})
		}

		await write(ORDER_TEST, '// fixed\n')
		expect(await run()).toMatchObject({
			ran: [
				ORDER_TEST,
			],
			state: 'pass',
		})
	})

	it('keeps the green of one package when another is red', async () => {
		await put(RATE, 1)
		await write(RATE_TEST, '// RED\n')
		await put(ORDER, 1)
		expect(await run()).toMatchObject({
			ran: [
				ORDER_TEST,
				PRICE_TEST,
				RATE_TEST,
			],
			state: 'fail',
		})
		expect(await run()).toMatchObject({
			ran: [
				RATE_TEST,
			],
			state: 'fail',
		})
	})

	it('keeps nothing of a run that found no test, or left one out', async () => {
		await put(ORDER, 1)

		for (const file of [
			'silent.txt',
			'few.txt',
		]) {
			await put(PRICE, 1)
			await write(file, '')
			expect((await run()).state).toBe(file === 'silent.txt' ? 'n/a' : 'pass')
			expect((await run()).ran).toHaveLength(2)
			await rm(join(root, file))
		}

		await write('few.txt', '')
		expect((await run()).note).toContain(
			'1 chosen test file(s) did not run in domains/sales',
		)
	})

	it('keeps nothing of a run that skipped tests, and says so', async () => {
		await put(ORDER, 1)
		await write('skipping.txt', '')

		for (const _ of [
			1,
			2,
		]) {
			const { note, ran } = await run()

			expect(ran).toEqual([
				ORDER_TEST,
			])
			expect(note).toContain('2 test(s) skipped in domains/sales')
		}
	})

	it('is red when the run counted a failure and the command hid it', async () => {
		await write(ORDER_TEST, '// RED\n')
		await write('piped.txt', '')
		expect((await run()).state).toBe('fail')
		expect((await run()).state).toBe('fail')
	})

	it('sees a file that went back to an older content, or to the one of the base', async () => {
		await put(ORDER, 1)
		await put(PRICE, 1)
		await run()
		await put(ORDER, 2)
		await run()

		await put(ORDER, 1)
		expect((await run()).ran).toEqual([
			ORDER_TEST,
		])

		// Out of what git calls changed, and not what the tests were green on.
		await write(ORDER, PROJECT[ORDER] ?? '')
		expect((await run()).ran).toEqual([
			ORDER_TEST,
		])
		expect((await run()).ran).toEqual([])
	})

	it('sees a file that was deleted, and one that came back', async () => {
		await put(PRICE, 1)
		await rm(join(root, ORDER_TEST))
		await run()
		await write(ORDER_TEST, '// back\n')

		expect((await run()).ran).toEqual([
			ORDER_TEST,
		])
	})

	it('keeps nothing when a file changed while the tests ran, put back or not', async () => {
		for (const text of [
			'export const order = 9\n',
			'export const order = 1\n',
		]) {
			await put(ORDER, 1)
			await write(
				'meanwhile.json',
				JSON.stringify({
					file: ORDER,
					text,
				}),
			)
			expect((await run()).state).toBe('pass')
			await rm(join(root, 'meanwhile.json'))
			await put(ORDER, 1)

			expect(
				(
					await run({
						dry: true,
					})
				).scope.proved,
			).toEqual([])
		}
	})

	it('of a part covers the files of that part, in a package another shares', async () => {
		const first = {
			answers: (file: string) => file.includes('/order'),
			held: (dir: string) => dir === 'domains/sales',
		}
		const second = {
			...first,
			answers: (file: string) => file.includes('/price'),
		}

		await put(ORDER, 1)
		await put(PRICE, 1)
		expect((await run(first)).ran).toEqual([
			ORDER_TEST,
		])
		expect((await run(second)).ran).toEqual([
			PRICE_TEST,
		])
		// Each proved its own, so the whole has nothing left.
		expect((await run()).ran).toEqual([])

		await put(ORDER, 2)
		expect((await run(second)).ran).toEqual([])
		expect((await run()).ran).toEqual([
			ORDER_TEST,
		])
	})

	it('of a part forgets a file of another that was not then what it was green on', async () => {
		const first = {
			answers: (file: string) => file.includes('/order'),
		}

		await put(ORDER, 1)
		await put(PRICE, 1)
		await run()
		await put(PRICE, 2)
		await put(ORDER, 2)
		expect((await run(first)).ran).toEqual([
			ORDER_TEST,
		])

		// The order of now was never seen beside this price.
		await put(PRICE, 1)
		expect((await run()).ran).toEqual([
			PRICE_TEST,
		])
	})

	it('is worth nothing once the dependencies, the configuration or a setup change', async () => {
		await put(ORDER, 1)
		await put(PRICE, 1)
		await run()

		for (const [file, contents] of [
			[
				'pnpm-lock.yaml',
				'lock: 1\n',
			],
			[
				'node_modules/.pnpm/lock.yaml',
				'lock: 1\n',
			],
			[
				'domains/sales/package.json',
				manifest('@acme/sales', [
					'@acme/money',
				]).replace('"true"', '"true "'),
			],
			[
				'domains/sales/vitest.config.ts',
				`${PROJECT['domains/sales/vitest.config.ts']}// other\n`,
			],
		] as const) {
			await write(file, contents)
			expect((await run()).ran).toEqual([
				ORDER_TEST,
				PRICE_TEST,
			])
			expect((await run()).ran).toEqual([])
		}

		await write('domains/sales/src/setup.ts', 'globalThis.zone = 1\n')
		expect((await run()).ran).toEqual(
			expect.arrayContaining([
				ORDER_TEST,
				PRICE_TEST,
			]),
		)
	})

	it('is set aside, aloud, by a changed file no selection reads', async () => {
		await put(ORDER, 1)
		await put(RATE, 1)
		await run()
		await write('packages/money/migrations/one.sql', 'select 1')

		const { ran, scope } = await run()

		expect(ran).toEqual([
			ORDER_TEST,
			PRICE_TEST,
			RATE_TEST,
		])
		expect(scopeNotes(scope).join('\n')).toMatch(
			/@acme\/sales: its last green was set aside.*one\.sql changed/,
		)
		expect((await run()).ran).toEqual([])
	})

	it('of another base is none', async () => {
		await put(ORDER, 1)
		await run()
		await write('README.md', 'x')
		git('add', 'README.md')
		git('commit', '-q', '-m', 'second')
		sha = git('rev-parse', 'HEAD')

		expect((await run()).ran).toEqual([
			ORDER_TEST,
		])
	})

	it('unreadable, or of another shape, runs everything that changed', async () => {
		await put(ORDER, 1)
		await run()

		const folder = unitMemoryFolder(root)
		const [name = ''] = await readdir(folder)

		for (const contents of [
			'{"schema":',
			'{"schema":"turystack.unit-memory/0","records":[]}',
			'{"schema":"turystack.unit-memory/1","records":[{"at":1},null]}',
		]) {
			await writeFile(join(folder, name), contents)
			expect((await run()).ran).toEqual([
				ORDER_TEST,
			])
		}
	})

	it('names a module with no test every time, proved or not', async () => {
		await put(ORDER, 1)
		await write('domains/sales/src/orphan.ts', 'export const orphan = 1\n')

		for (const _ of [
			1,
			2,
		]) {
			expect((await run()).note).toContain(
				'no test found for 1 changed file(s): domains/sales/src/orphan.ts',
			)
		}
	})

	it('names a changed file no selection reads every time, alone or not', async () => {
		await write('packages/money/migrations/one.sql', 'select 1')
		expect((await run()).note).toContain(
			'no test found for 1 changed file(s): packages/money/migrations/one.sql',
		)

		await put(RATE, 1)
		await write('domains/sales/vitest.config.ts', 'export default {}\n')

		for (const _ of [
			1,
			2,
		]) {
			expect((await run()).note).toContain(
				'no test found for 2 changed file(s): domains/sales/vitest.config.ts, packages/money/migrations/one.sql',
			)
		}
	})

	it('is neither written by a dry run nor seen by git', async () => {
		await put(ORDER, 1)
		await run({
			dry: true,
		})
		expect(await exists('node_modules')).toBe(false)

		await run()
		expect(await exists('node_modules/.cache/turystack-proof')).toBe(true)
		expect(git('status', '--porcelain')).toBe(`M ${ORDER}`)
	})
})
