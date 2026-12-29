import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import {
	contractDelta,
	domainPlacement,
	mutationInvalidates,
	realtimeOwner,
	sdkShadow,
} from '@/checks/contracts.js'

type Files = Record<string, string>

function contextOf(files: Files, changed?: string[]): CheckContext {
	return {
		changed: changed ?? Object.keys(files),
		files: Object.keys(files),
		async read(file) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

const run = async (check: Check, files: Files) => check.run(contextOf(files))

const FEATURE = 'apps/console/src/features/order'
const FILE = `${FEATURE}/cancel-order.tsx`
const PACKAGE = "import { external } from '@acme/orders'\n"

/** Whether the one mutation of `source` invalidates, does not, or is left unread. */
async function reading(source: string, files: Files = {}) {
	const { state, summary, violations } = await run(mutationInvalidates, {
		...files,
		[FILE]: source,
	})

	if (summary.includes('whose options are a parameter or a package export')) {
		return 'unread'
	}

	return state === 'pass' && violations.length === 0
		? 'invalidates'
		: `${violations.length} finding(s)`
}

describe('mutation-invalidates · options written in the file', () => {
	it.each([
		[
			'both branches of a condition',
			'const options = late ? { onSuccess: () => refetch() } : { onSettled: () => client.invalidateQueries() }\nuseMutation(options)',
		],
		[
			'a function that builds them',
			'function buildOptions() {\n  return { onSuccess: () => refetch() }\n}\nuseMutation(buildOptions())',
		],
		[
			'a property of an object',
			'const options = {\n  cancel: { onSuccess: () => refetch() },\n}\nuseMutation(options.cancel)',
		],
		[
			'the nearest of two declarations',
			'function useCancel() {\n  const options = { onSuccess: () => refetch() }\n  return useMutation(options)\n}\nconst options = { mutationFn }',
		],
		[
			'a value typed with an arrow, broken over lines',
			'const options: Options<() => void> =\n  { onSuccess: () => refetch() }\nuseMutation(options)',
		],
		[
			'a chain that goes on in the next line',
			'const options = base\n  .with({ onSuccess: () => refetch() })\nuseMutation(options)',
		],
		[
			'type arguments that hold parentheses',
			'useMutation<void, Error, (id: string) => void> ({ onSuccess: () => refetch() })',
		],
		[
			'a spread that invalidates beside one it cannot read',
			`${PACKAGE}const own = { onSuccess: () => refetch() }\nuseMutation({ ...external, ...own })`,
		],
		[
			'a call inside a condition',
			'const options = { onSuccess: () => refetch() }\nif (isLate(order)) { useMutation(options) }',
		],
	])('passes %s', async (_case, source) => {
		expect(await reading(source)).toBe('invalidates')
	})

	it.each([
		[
			'no options',
			'useMutation()',
		],
		[
			'one branch of a condition',
			'useMutation(late ? { onSuccess: () => client.x() } : { mutationFn })',
		],
		[
			'an invalidation only a comment mentions',
			'const options = { mutationFn } // refetch() later\nuseMutation(options)',
		],
		[
			"TanStack's own mutationOptions around options that do not",
			"import { mutationOptions } from '@tanstack/react-query'\nuseMutation(mutationOptions({ mutationFn }))",
		],
		[
			'an inline function that does not',
			'useMutation(() => ({ mutationFn }))',
		],
		[
			'something that is no options at all',
			"useMutation('cancel')",
		],
	])('refuses %s', async (_case, source) => {
		expect(await reading(source)).toBe('1 finding(s)')
	})

	it.each([
		[
			'a parameter, whatever the module names the same',
			'const options = { onSuccess: () => refetch() }\nexport function useCancel(options: Options) {\n  return useMutation(options)\n}',
		],
		[
			'a parameter of an arrow with a body of its own',
			'export const useCancel = (options: Options) => useMutation(options)',
		],
		[
			'a condition with a branch nobody can read',
			`${PACKAGE}useMutation(late ? external : { mutationFn })`,
		],
		[
			'a spread from a package',
			`${PACKAGE}useMutation({ ...external, mutationFn })`,
		],
		[
			'a property the object does not have, or of what is no object',
			'const options = { cancel: { mutationFn } }\nuseMutation(options.refund)',
		],
		[
			'a property of a call',
			'const options = build()\nuseMutation(options.cancel)',
		],
		[
			'a name nobody declares',
			'let pending\nuseMutation(pending)',
		],
	])('counts, and does not judge, %s', async (_case, source) => {
		expect(await reading(source)).toBe('unread')
	})

	it('names three of the calls it left unread, and says there are more', async () => {
		const result = await run(mutationInvalidates, {
			[FILE]: `${PACKAGE}${'useMutation(external)\n'.repeat(4)}useMutation({ onSuccess: () => refetch() })`,
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toContain(
			`4 whose options are a parameter or a package export, read where they are written (${FILE}:2, ${FILE}:3, ${FILE}:4, …)`,
		)
	})
})

describe('mutation-invalidates · options another file exports', () => {
	const OPTIONS = `${FEATURE}/options.ts`
	const INVALIDATES = '{ onSuccess: () => refetch() }'
	const named =
		"import { cancelOptions } from './options.js'\nuseMutation(cancelOptions)"
	const byDefault =
		"import cancelOptions from '@/features/order/options'\nuseMutation(cancelOptions)"

	it.each([
		[
			'a const',
			named,
			{
				[OPTIONS]: `export const cancelOptions = ${INVALIDATES}`,
			},
		],
		[
			'a function',
			"import { cancelOptions } from './options.js'\nuseMutation(cancelOptions(order))",
			{
				[OPTIONS]: `export function cancelOptions(order) {\n  return ${INVALIDATES}\n}`,
			},
		],
		[
			'another name',
			named,
			{
				[OPTIONS]: `const own = ${INVALIDATES}\nexport { refund, own as cancelOptions }`,
			},
		],
		[
			'a barrel that names it',
			named,
			{
				[`${FEATURE}/cancel.ts`]: `export const cancelOptions = ${INVALIDATES}`,
				[OPTIONS]: "export { cancelOptions } from './cancel.js'",
			},
		],
		[
			'a barrel that re-exports everything',
			named,
			{
				[`${FEATURE}/cancel/index.ts`]: `export const cancelOptions = ${INVALIDATES}`,
				[`${FEATURE}/refund.ts`]: 'export const refundOptions = {}',
				[OPTIONS]:
					"export * from '@acme/orders'\nexport * from './refund.js'\nexport * from './cancel'",
			},
		],
		[
			'a default written in place',
			byDefault,
			{
				[OPTIONS]: `export default ${INVALIDATES}`,
			},
		],
		[
			'a default held in a name',
			byDefault,
			{
				[OPTIONS]: `const own = ${INVALIDATES}\nexport default own`,
			},
		],
	])('follows them through %s', async (_case, source, files) => {
		expect(await reading(source, files)).toBe('invalidates')
	})

	it.each([
		[
			'a file with no default export',
			byDefault,
			{
				[OPTIONS]: 'export const own = {}',
			},
		],
		[
			'a name exported and never declared',
			named,
			{
				[OPTIONS]: 'export { cancelOptions }',
			},
		],
		[
			'a name a package declares',
			named,
			{
				[OPTIONS]: "export { cancelOptions } from '@acme/orders'",
			},
		],
		[
			'a name declared inside another function',
			named,
			{
				[OPTIONS]: `function outer() {\n  function cancelOptions() { return ${INVALIDATES} }\n}`,
			},
		],
	])('leaves unread %s', async (_case, source, files) => {
		expect(await reading(source, files)).toBe('unread')
	})

	it('reads no alias in a file outside a src folder', async () => {
		const result = await run(mutationInvalidates, {
			'scripts/cancel.ts':
				"import { cancelOptions } from '@/options'\nuseMutation(cancelOptions)",
		})

		expect(result.state).toBe('skipped')
		expect(result.summary).toContain('scripts/cancel.ts:2')
	})
})

describe('mutation-invalidates · a generated write in a project of one app', () => {
	it('calls it the app where the file has no folder of its own', async () => {
		const result = await run(mutationInvalidates, {
			'src/~sdk/order/cancel-order.ts':
				"export const cancelOrder = defineWrite({ id: 'cancelOrder' })\nexport const useCancelOrder = createWriteHook(cancelOrder)",
			'src/order.tsx':
				"import { useCancelOrder } from '@/~sdk/order/cancel-order'",
		})

		expect(result.violations.map(({ message }) => message)).toEqual([
			expect.stringContaining('no QueryClient of the app runs it'),
		])
	})
})

describe('contract-delta (DLV-15) · what an entry has to say', () => {
	const MIGRATIONS = [
		1,
		2,
		3,
		4,
	].map((step) => `src/migrations/000${step}.ts`)

	async function delta(report: string) {
		const result = await contractDelta.run(
			contextOf(
				{
					'gate-report.json': report,
				},
				MIGRATIONS,
			),
		)

		return result.violations.map(({ message }) => message)
	}

	it('counts what changed and names the first three', async () => {
		for (const report of [
			'not JSON',
			'{}',
			'{"contractDelta":[]}',
		]) {
			expect(await delta(report)).toEqual([
				expect.stringMatching(
					/^4 schema\/migration file\(s\) changed \(.*0001\.ts, .*0002\.ts, .*0003\.ts, …\)/,
				),
			])
		}
	})

	it('refuses an entry that is null, or whose kind or name is blank', async () => {
		expect(
			await delta(
				JSON.stringify({
					contractDelta: [
						null,
						{
							breaking: true,
							kind: ' ',
							name: 'order.total',
						},
						{
							breaking: true,
							kind: 'field',
							name: ' ',
						},
						{
							breaking: true,
							kind: 'field',
							name: 'order.total',
						},
					],
				}),
			),
		).toEqual([
			expect.stringContaining('entry 1 needs a kind'),
			expect.stringContaining('entry 2 needs a kind'),
			expect.stringContaining('entry 3 needs a kind'),
		])
	})
})

describe('contract-delta · the tables are not the wire', () => {
	const TABLES = 'packages/database/src/database.schema.ts'
	const EMPTY_REPORT = {
		'gate-report.json': '{"contractDelta":[]}',
	}

	const delta = async (files: Files, changed: string[]) =>
		contractDelta.run(contextOf(files, changed))

	it('reads tables moved between files, with no migration, as no change', async () => {
		const result = await delta(EMPTY_REPORT, [
			TABLES,
			'packages/database/src/schema/order.ts',
		])

		expect(result.state).toBe('skipped')
	})

	it.each([
		'packages/database/drizzle/0001_total.sql',
		'packages/database/src/migrations/0001.ts',
	])('asks the report for tables that came with %s', async (migration) => {
		const changed = [
			TABLES,
			migration,
		]

		expect((await delta({}, changed)).state).toBe('pass')
		expect(
			(await delta(EMPTY_REPORT, changed)).violations.map(({ rule }) => rule),
		).toEqual([
			'DLV-15',
		])
	})

	it('still asks a schema of the wire for its contract', async () => {
		const wire = 'domains/order/src/entities/order/order.schema.ts'
		const result = await delta({}, [
			TABLES,
			'packages/database/drizzle/0001_total.sql',
			wire,
		])

		expect(result.violations).toEqual([
			expect.objectContaining({
				file: wire,
				rule: 'ARC-CTR-6',
			}),
		])
	})
})

describe('the borders of the contract', () => {
	it('lets the generated client and a test call /api, and no other file', async () => {
		const call = "await fetch('/api/v1/orders')"
		const result = await run(sdkShadow, {
			'apps/console/src/generated/client.ts': call,
			'apps/console/src/order.css': call,
			'apps/console/src/order.test.ts': call,
			'apps/console/src/order.ts': call,
		})

		expect(result.violations.map(({ file }) => file)).toEqual([
			'apps/console/src/order.ts',
		])
	})

	it('lets a domain import another by its entry, and never what is inside it', async () => {
		const result = await run(domainPlacement, {
			'domains/order/src/order.ts':
				"import { a } from '../../billing/index.js'\nimport { b } from './item.js'\nimport { c } from '../../billing/src/invoice.js'",
		})

		expect(result.violations.map(({ line }) => line)).toEqual([
			3,
		])
	})

	it('finds the second subscriber of a channel, however the receiver is named', async () => {
		const result = await run(realtimeOwner, {
			'apps/console/src/a.ts': "socket.on('orders', update)",
			'apps/console/src/b.ts': "client.subscribe('orders', update)",
			'apps/console/src/c.ts': "child.on('exit', stop)",
		})

		expect(result.violations).toEqual([
			{
				file: 'apps/console/src/b.ts',
				message: expect.stringContaining(
					"'orders' is subscribed in 2 places (apps/console/src/a.ts, apps/console/src/b.ts)",
				),
				rule: 'API-8',
			},
		])
	})
})
