import { describe, expect, it } from 'vitest'

import { runChecks } from '@/checks/registry.js'

const FILE = 'domains/billing/src/entities/invoice/invoice.entity.test.ts'

async function run(id: string, body: string) {
	const [result] = await runChecks(
		{
			changed: [],
			files: [
				FILE,
			],
			read: async () => body,
			workingDirectory: '/virtual',
		},
		[
			id,
		],
	)

	return result
}

describe('TST-21 · gate:no-silent-skip', () => {
	it.each([
		[
			"it.skipIf(!process.env.TEST_DATABASE_URL)('writes', () => {})",
			'fail',
		],
		[
			"describe.runIf(redisIsUp)('cache', () => {})",
			'fail',
		],
		[
			"it.skipIf(process.platform === 'win32')('links', () => {})",
			'pass',
		],
		[
			"describe.skipIf(process.platform === 'win32' || !process.env.TEST_DATABASE_URL)('db', () => {})",
			'fail',
		],
		[
			'const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip',
			'fail',
		],
		[
			"it('writes', () => { if (!process.env.TEST_DATABASE_URL) return; write() })",
			'fail',
		],
		[
			"it('writes', () => { if (!process.env.TEST_DATABASE_URL) { return } write() })",
			'fail',
		],
		[
			"it('writes', (context) => { context.skip() })",
			'fail',
		],
		[
			"it('writes', ({ skip }) => { skip() })",
			'fail',
		],
		[
			'const url = () => { if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL }',
			'pass',
		],
		[
			"smoke.runIf(outsideProduction())('writes', () => {})",
			'pass',
		],
		[
			"it('explains it.skipIf(condition)', () => {})",
			'pass',
		],
	])('%s → %s', async (body, state) => {
		expect((await run('no-silent-skip', body)).state).toBe(state)
	})

	it('reports every skip of a file in the order it is read', async () => {
		const result = await run(
			'no-silent-skip',
			"it('reads', () => {\n  if (!process.env.TEST_DATABASE_URL) return\n})\nit.skipIf(!redisIsUp)('writes', () => {})\nit('deletes', (context) => {\n  context.skip()\n})",
		)

		expect(result?.violations.map(({ line }) => line)).toEqual([
			2,
			4,
			6,
		])
	})
})

describe('TST-22 · gate:failure-spy-used', () => {
	const failing =
		"vi.spyOn(audit, 'record').mockRejectedValue(new Error('down'))"

	it.each([
		[
			`it('goes on', async () => { ${failing}; await pay(); expect(row.status).toBe('paid') })`,
			'warn',
		],
		[
			"it('goes on', async () => { send.mockImplementation(() => { throw new Error('down') }); await pay() })",
			'warn',
		],
		[
			`it('goes on', async () => { const spy = ${failing}; await pay(); expect(spy).toHaveBeenCalledOnce() })`,
			'pass',
		],
		[
			`it('refuses', async () => { ${failing}; await expect(pay()).rejects.toThrow('down') })`,
			'pass',
		],
		[
			"it('retries', async () => { const upsert = vi.fn().mockRejectedValueOnce(taken); await pay(); expect(slugsWritten(upsert)).toEqual([]) })",
			'pass',
		],
		[
			`it.each([[1], [2]])('goes on %s', async () => { ${failing}; await pay(); expect(row.status).toBe('paid') })`,
			'warn',
		],
		[
			`it.each([[1], [2]])('goes on %s', async () => { const spy = ${failing}; await pay(); expect(spy).toHaveBeenCalledOnce() })`,
			'pass',
		],
		[
			"it('answers', () => { now.mockImplementation(() => 1); expect(pay()).toBe(1) })",
			'skipped',
		],
	])('%s → %s', async (body, state) => {
		expect((await run('failure-spy-used', body)).state).toBe(state)
	})
})

describe('TST-23 · gate:no-private-in-test', () => {
	it.each([
		[
			"it('starts', () => { expect(service._runtime).toBeDefined() })",
			'fail',
		],
		[
			"it('starts', () => { service['_runtime'] = null })",
			'fail',
		],
		[
			"it('starts', () => { const { _runtime } = service })",
			'fail',
		],
		[
			"it('starts', () => { const { a, _runtime: runtime } = service })",
			'fail',
		],
		[
			"it('starts', () => { service?.['_runtime'] })",
			'fail',
		],
		[
			"it('renames', () => { const { a: _ignored, b } = service })",
			'pass',
		],
		[
			"it('lists', () => { expect(tables).toEqual(['_journal', 'user']) })",
			'pass',
		],
		[
			'class FakeStore { private readonly _rows = []; all() { return this._rows } sizeOf(other: FakeStore) { return other._rows.length } }',
			'pass',
		],
		[
			"it('ignores', () => { on((..._args) => null) })",
			'pass',
		],
		[
			"it('reads the shape', () => { schema._zod.output })",
			'pass',
		],
		[
			"it('names service._runtime', () => { service.start() }) // service._runtime",
			'pass',
		],
	])('%s → %s', async (body, state) => {
		expect((await run('no-private-in-test', body)).state).toBe(state)
	})
})
