import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Task } from '@/board-model.js'
import { writePackageManager } from '@/package-manager.fixture.js'
import { runPart } from '@/part-report.js'
import type { RungResult } from '@/types.js'

/** Stands for Vitest: red on each file whose text says so, in the words of Vitest. */
const VITEST = `
const fs = require('node:fs')
const files = process.argv.slice(2).filter((file) => file.startsWith('/'))
const red = files.filter((file) => fs.readFileSync(file, 'utf8').includes('RED'))
fs.appendFileSync(process.env.PROOF_ROOT + '/ran.txt', process.cwd().split('/').at(-1) + ' ')
for (const file of red) console.error(' FAIL  ' + file.slice(process.cwd().length + 1) + ' > answers')
if (fs.existsSync(process.env.PROOF_ROOT + '/mute.txt')) process.exit(red.length)
console.log(' Test Files  ' + (red.length > 0 ? red.length + ' failed | ' : '') + (files.length - red.length) + ' passed (' + files.length + ')')
process.exit(red.length)
`

const PLACES = {
	'T-48.2': 'domains/sales/src/order',
	'T-48.3': 'domains/sales/src/price',
	'T-48.4': 'domains/mail',
}

const TASK = {
	approvedAt: '2026-10-20',
	approvedBy: 'Ana',
	cases: [
		{
			id: 'TC-1',
		},
	],
	id: 'T-48',
	mode: 'talk',
	status: 'doing',
	subtasks: [
		{
			id: 'T-48.1',
			part: 'contract',
			status: 'done',
			title: 'The contract',
		},
		...Object.entries(PLACES).map(([id, place]) => ({
			id,
			part: 'backend',
			places: [
				place,
			],
			status: 'doing',
			title: place,
		})),
	],
} as unknown as Task

const PRICE_TEST = 'domains/sales/src/price/price.test.ts'
const MAIL_TEST = 'domains/mail/src/mail.test.ts'

let root: string
let files: string[]
let printed: string

async function write(file: string, contents: string) {
	files.push(file)
	await mkdir(dirname(join(root, file)), {
		recursive: true,
	})
	await writeFile(join(root, file), contents)
}

const prove = (names: string, dryRun = false) => {
	printed = ''

	return runPart(
		{
			changed: files.filter((file) => file.includes('/src/')),
			files,
			read: (file) => readFile(join(root, file), 'utf8').catch(() => ''),
			workingDirectory: root,
		},
		[
			{
				id: 'T-48',
				task: TASK,
			},
		],
		names,
		{
			base: {
				from: 'main',
				sha: '1234567',
			},
			checkIds: [],
			checks: async () => [],
			dryRun,
			packageManager: join(root, 'tools/pm'),
		},
		{
			errorOutput: (text) => {
				printed += text
			},
			standardOutput: (text) => {
				printed += text
			},
		},
	)
}

/** The unit rung of an item's report. */
async function testsOf(item: number): Promise<
	RungResult & {
		raw?: string
	}
> {
	const report = JSON.parse(
		await readFile(join(root, `.board/reports/T-48/${item}.json`), 'utf8'),
	)

	return {
		...report.ladder.find(({ id }: RungResult) => id === 'test'),
		raw: report.raw.test,
	}
}

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'proof-parts-')))
	process.env.PROOF_ROOT = root
	files = []
	await write('pnpm-workspace.yaml', 'packages:\n  - domains/*\n')

	for (const name of [
		'mail',
		'sales',
	]) {
		await write(
			`domains/${name}/package.json`,
			JSON.stringify({
				name: `@acme/${name}`,
				scripts: {
					test: 'node $PROOF_ROOT/tools/vitest.cjs vitest run',
					typecheck: 'true',
				},
			}),
		)
	}

	await write('domains/mail/src/mail.ts', 'export const mail = 1\n')
	await write(MAIL_TEST, "import './mail.js'\n")
	await write('domains/sales/src/order/order.ts', 'export const order = 1\n')
	await write('domains/sales/src/order/order.test.ts', '')
	await write('domains/sales/src/price/price.ts', 'export const price = 1\n')
	await write(PRICE_TEST, '')
	await writeFile(join(root, 'ran.txt'), '')
	await writePackageManager(join(root, 'tools/pm'))
	await writeFile(join(root, 'tools/vitest.cjs'), VITEST)
})

afterEach(async () => {
	delete process.env.PROOF_ROOT
	await rm(root, {
		force: true,
		recursive: true,
	})
})

describe('the unit tests of several parts in one run', () => {
	it('run in every package after a red one, and each part is judged by its own', async () => {
		await write('domains/sales/src/order/order.test.ts', 'RED')

		expect(await prove('T-48.2,T-48.4')).toBe(1)
		expect((await readFile(join(root, 'ran.txt'), 'utf8')).trim()).toBe(
			'mail sales',
		)
		expect(await testsOf(2)).toMatchObject({
			raw: expect.stringContaining('FAIL  src/order/order.test.ts'),
			result: 'failed, 1 package(s)',
			state: 'fail',
		})
		expect(await testsOf(4)).toMatchObject({
			result: 'passed, 1 package(s)',
			state: 'pass',
		})
		expect((await testsOf(4)).command).not.toContain('sales')
		expect(printed).toContain('✖ T-48 · T-48.2')
		expect(printed).toContain('✓ T-48 · T-48.4\n')
	})

	it('goes on after a red of the first package', async () => {
		await write(MAIL_TEST, 'RED')

		expect(await prove('T-48.2,T-48.4')).toBe(1)
		expect((await testsOf(2)).state).toBe('pass')
		expect((await testsOf(4)).state).toBe('fail')
	})

	it('give a red of a shared package to the part that has the test, and say so in the other', async () => {
		await write(PRICE_TEST, 'RED')

		expect(await prove('T-48.2,T-48.3')).toBe(1)
		expect(await testsOf(2)).toMatchObject({
			note: expect.stringContaining(
				`domains/sales is red on tests of another item of this run, in its report: ${PRICE_TEST}`,
			),
			state: 'pass',
		})
		expect((await testsOf(3)).state).toBe('fail')
	})

	it('give it also to the part whose change called for the test', async () => {
		await write(PRICE_TEST, 'RED')
		await write(
			'domains/sales/src/price/price.ts',
			"import { order } from '../order/order.js'\nexport const price = order\n",
		)

		await prove('T-48.2,T-48.3')
		expect((await testsOf(2)).state).toBe('fail')
		expect((await testsOf(3)).state).toBe('fail')
	})

	it('give it also to the part that changed a fixture, which any test may stand on', async () => {
		await write(PRICE_TEST, 'RED')
		await write(
			'domains/sales/src/order/tests/order.fixture.ts',
			'export const fixture = 1\n',
		)

		await prove('T-48.2,T-48.3')
		expect((await testsOf(2)).state).toBe('fail')
		expect((await testsOf(3)).state).toBe('fail')
	})

	it('give it to every part of the package when the output does not say which test it was', async () => {
		await write(PRICE_TEST, 'RED')
		await write('mute.txt', '')

		await prove('T-48.2,T-48.3,T-48.4')
		expect((await testsOf(2)).state).toBe('fail')
		expect((await testsOf(3)).state).toBe('fail')
		expect((await testsOf(4)).state).toBe('pass')
	})

	it('hold only the part whose package has no script for them', async () => {
		await write(
			'domains/mail/package.json',
			JSON.stringify({
				name: '@acme/mail',
				scripts: {
					typecheck: 'true',
				},
			}),
		)

		expect(await prove('T-48.2,T-48.4')).toBe(1)
		expect((await testsOf(2)).state).toBe('pass')
		expect((await testsOf(4)).state).toBe('skipped')
	})

	it('are green in a second run that has nothing left to test, and the report says since when', async () => {
		expect(await prove('T-48.2,T-48.3')).toBe(0)
		await writeFile(join(root, 'ran.txt'), '')
		expect(await prove('T-48.3', true)).toBe(0)
		expect(printed).toContain('domains/sales not run: proved already')
		expect(await prove('T-48.3')).toBe(0)
		expect(await readFile(join(root, 'ran.txt'), 'utf8')).toBe('')
		expect(await testsOf(3)).toMatchObject({
			note: expect.stringMatching(/proved already, green on this same content/),
			result: 'passed, 0 package(s), 1 proved already',
			state: 'pass',
		})
	})
})
