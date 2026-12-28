import { describe, expect, it } from 'vitest'

import { conclude } from '@/checks/conclude.js'

const violation = {
	file: 'src/a.ts',
	message: 'wrong',
	rule: 'ABC-1',
}

describe('conclude', () => {
	it('skips a check that found nothing to look at', () => {
		expect(conclude('a-gate', [], 0, 'route(s)')).toEqual({
			id: 'a-gate',
			state: 'skipped',
			summary: 'no route(s) to inspect',
			violations: [],
		})
	})

	it('never drops a finding, even where nothing was counted', () => {
		expect(
			conclude(
				'a-gate',
				[
					violation,
				],
				0,
				'route(s)',
			),
		).toMatchObject({
			state: 'fail',
			violations: [
				violation,
			],
		})
	})

	it('passes what it inspected with no finding', () => {
		expect(conclude('a-gate', [], 3, 'route(s)').state).toBe('pass')
	})
})
