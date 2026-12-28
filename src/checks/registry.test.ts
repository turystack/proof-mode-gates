import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

const FOLDER_SHAPE = '@/checks/folder-shape.js'

function contextOf(files: Record<string, string>): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

/** The registry assembled with another check in the place of folder-shape. */
async function registryWith(check: Check) {
	vi.resetModules()
	vi.doMock(FOLDER_SHAPE, () => ({
		folderShape: check,
	}))

	return import('@/checks/registry.js')
}

const passing: Check = {
	id: 'folder-shape',
	rules: [],
	run: () => ({
		id: 'folder-shape',
		state: 'pass',
		summary: '1 source file(s) inspected',
		violations: [],
	}),
}

afterEach(() => {
	vi.doUnmock(FOLDER_SHAPE)
	vi.resetModules()
})

describe('the registry of gates', () => {
	it('refuses to be assembled with two checks of one id', async () => {
		await expect(
			registryWith({
				...passing,
				id: 'route-order',
			}),
		).rejects.toThrow('duplicate gate id(s): route-order')
	})

	it('reports an unreadable exception beside the results, in package.json', async () => {
		const { runChecks } = await import('@/checks/registry.js')
		const results = await runChecks(
			contextOf({
				'package.json': JSON.stringify({
					turystack: {
						exceptions: [
							{
								gates: [
									'folder-shape',
								],
								path: 'src/utils',
							},
						],
					},
				}),
				'src/order/order.ts': '',
			}),
			[
				'folder-shape',
			],
		)

		expect(results.map(({ id, state }) => `${id}: ${state}`)).toEqual([
			'declared-exceptions: fail',
			'folder-shape: pass',
		])
		expect(results[0]?.violations).toEqual([
			{
				file: 'package.json',
				message: expect.stringContaining(
					'an exception names its gates, the path and the reason',
				),
				rule: 'declared-exceptions',
			},
		])
	})

	it.each([
		[
			'an error',
			new Error('bad value'),
		],
		[
			'a value that is no error',
			'bad value',
		],
	])(
		'fails a check that stops on %s, under its id, and runs the others',
		async (_, thrown) => {
			const { runChecks } = await registryWith({
				...passing,
				run: () => {
					throw thrown
				},
			})
			const results = await runChecks(
				contextOf({
					'src/order.controller.ts': "@Route({ method: 'GET' })",
				}),
				[
					'folder-shape',
					'route-order',
				],
			)

			expect(results.map(({ id, state }) => `${id}: ${state}`)).toEqual([
				'folder-shape: fail',
				'route-order: pass',
			])
			expect(results[0]?.violations).toEqual([
				{
					file: '.',
					message: expect.stringContaining(
						'gate:folder-shape could not run to the end — bad value',
					),
					rule: 'folder-shape',
				},
			])
		},
	)

	it('files a finding of an exception kept for nothing under the id of a check with no rule', async () => {
		const { runChecks } = await registryWith(passing)
		const results = await runChecks(
			contextOf({
				'package.json': JSON.stringify({
					turystack: {
						exceptions: [
							{
								gates: [
									'folder-shape',
								],
								path: 'src/utils',
								reason: 'moved next month',
							},
						],
					},
				}),
			}),
			[
				'folder-shape',
			],
		)

		expect(results).toHaveLength(1)
		expect(results[0]?.state).toBe('fail')
		expect(results[0]?.violations.map(({ rule }) => rule)).toEqual([
			'folder-shape',
		])
	})

	it('says which declared ids it does not implement, and which asked ids it does not know', async () => {
		const { pendingChecks, unknownChecks } = await import(
			'@/checks/registry.js'
		)

		expect(
			pendingChecks([
				'route-order',
				'zebra-crossing',
				'brand-new-gate',
			]).map(({ id, state }) => `${id}: ${state}`),
		).toEqual([
			'brand-new-gate: pending',
			'zebra-crossing: pending',
		])
		expect(
			unknownChecks([
				'route-order',
				'rout-order',
			]),
		).toEqual([
			'rout-order',
		])
	})
})
