import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

import { survivesClosedReader } from '@/closed-reader.js'

const MODULE = pathToFileURL(resolve(__dirname, 'closed-reader.ts')).href

function writer(guarded: boolean) {
	return `
		${
			guarded
				? `const { survivesClosedReader } = await import(${JSON.stringify(MODULE)})
		survivesClosedReader(process.stdout)`
				: ''
		}
		let line = 0
		function next() {
			if (line === 300) {
				process.exitCode = 3
				return
			}
			process.stdout.write('  ✓ gate:line-' + line + ' inspected\\n')
			line += 1
			setTimeout(next, 1)
		}
		next()
	`
}

function readFirstChunkThenClose(guarded: boolean) {
	return new Promise<{
		code: number | null
		errorOutput: string
	}>((done) => {
		const child = spawn(
			process.execPath,
			[
				'--input-type=module',
				'--eval',
				writer(guarded),
			],
			{
				stdio: [
					'ignore',
					'pipe',
					'pipe',
				],
			},
		)
		let errorOutput = ''

		child.stderr.on('data', (chunk) => {
			errorOutput += String(chunk)
		})
		child.stdout.once('data', () => child.stdout.destroy())
		child.on('close', (code) =>
			done({
				code,
				errorOutput,
			}),
		)
	})
}

describe('survivesClosedReader', () => {
	it('a reader that stops early crashes an unguarded writer with EPIPE, before its verdict', async () => {
		const unguarded = await readFirstChunkThenClose(false)

		expect(unguarded.errorOutput).toContain('EPIPE')
		expect(unguarded.code).toBe(1)
	})

	it('keeps the verdict as the exit code and prints no stack when the reader stops early', async () => {
		const guarded = await readFirstChunkThenClose(true)

		expect(guarded.errorOutput).toBe('')
		expect(guarded.code).toBe(3)
	})

	it('still throws a write failure that is not the reader going away', () => {
		const listeners: ((error: NodeJS.ErrnoException) => void)[] = []

		survivesClosedReader({
			on: (_event, listener) => listeners.push(listener),
		})

		const [listener] = listeners
		const closed = Object.assign(new Error('closed'), {
			code: 'EPIPE',
		})
		const full = Object.assign(new Error('no space left'), {
			code: 'ENOSPC',
		})

		expect(() => listener?.(closed)).not.toThrow()
		expect(() => listener?.(full)).toThrow('no space left')
		expect(() => listener?.(new Error('no code at all'))).toThrow(
			'no code at all',
		)
	})
})
