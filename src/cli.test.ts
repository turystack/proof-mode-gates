import process from 'node:process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { command } from '@/command.js'

vi.mock('@/command.js', () => ({
	command: vi.fn(),
}))

const argv = process.argv

let errorOutput: string

async function run(...args: string[]) {
	process.argv = [
		'node',
		'turystack-proof',
		...args,
	]
	vi.resetModules()
	await import('@/cli.js')
}

beforeEach(() => {
	errorOutput = ''
	process.exitCode = undefined
	vi.spyOn(process.stdout, 'on').mockReturnValue(process.stdout)
	vi.spyOn(process.stderr, 'on').mockReturnValue(process.stderr)
	vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
		errorOutput += String(text)

		return true
	})
})

afterEach(() => {
	vi.restoreAllMocks()
	process.argv = argv
	process.exitCode = undefined
})

describe('the turystack-proof binary', () => {
	it('hands its arguments and the folder it runs in to the command', async () => {
		vi.mocked(command).mockResolvedValue(undefined)

		await run('structure', '--json')

		expect(command).toHaveBeenLastCalledWith(
			[
				'structure',
				'--json',
			],
			process.cwd(),
		)
		expect(process.stdout.on).toHaveBeenCalledWith(
			'error',
			expect.any(Function),
		)
		expect(process.exitCode).toBeUndefined()
	})

	it.each([
		[
			new Error('Unknown command: strcture'),
			'Unknown command: strcture\n',
		],
		[
			'no such folder',
			'no such folder\n',
		],
	])(
		'prints what failed with no stack and exits 1: %s',
		async (failure, printed) => {
			vi.mocked(command).mockRejectedValue(failure)

			await run('strcture')
			await vi.waitFor(() => expect(process.exitCode).toBe(1))

			expect(errorOutput).toBe(printed)
		},
	)
})
