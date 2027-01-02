import { describe, expect, it } from 'vitest'

import { readVitest } from '@/vitest-output.js'

const GREEN = ' Test Files  2 passed (2)\n      Tests  9 passed (9)\n'
const RED = [
	'\u001b[31m FAIL \u001b[39m src/price.test.ts > answers',
	' FAIL  src/price.test.ts > answers twice',
	' FAIL  |unit| src/$id.test.tsx [ src/$id.test.tsx ]',
	'',
	' Test Files  2 failed | 3 passed (5)',
].join('\n')

describe('what the output of a run says', () => {
	it('names the files that failed, when it counts as many', () => {
		expect(readVitest(RED)).toEqual({
			failed: [
				'src/price.test.ts',
				'src/$id.test.tsx',
			],
			hasFailed: true,
			isEmpty: false,
			ran: 5,
			skipped: 0,
		})
	})

	it('names none when the counts differ, or when an error belongs to no test', () => {
		for (const output of [
			RED.replace('2 failed', '3 failed'),
			`${RED}\n     Errors  1 error\n`,
			`Vitest caught 1 unhandled error\n${RED}`,
			`${RED}\n${RED}`,
			'Error: no config',
		]) {
			expect(readVitest(output).failed).toBeUndefined()
		}
	})

	it('counts what ran, and tells a run of nothing', () => {
		expect(readVitest(GREEN)).toEqual({
			hasFailed: false,
			isEmpty: false,
			ran: 2,
			skipped: 0,
		})
		expect(readVitest('No test files found, exiting with code 0')).toEqual({
			hasFailed: false,
			isEmpty: true,
			skipped: 0,
		})
	})

	it('counts the tests the code left out', () => {
		expect(
			readVitest(
				' Test Files  1 passed | 1 skipped (2)\n      Tests  9 passed | 12 skipped (21)\n',
			).skipped,
		).toBe(12)
		expect(
			readVitest(
				' Test Files  1 passed (1)\n      Tests  2 passed | 1 todo (3)\n',
			).skipped,
		).toBe(0)
	})
})
