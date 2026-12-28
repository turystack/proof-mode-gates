import { describe, expect, it } from 'vitest'

import { compactCovers, expandCovers } from '@/covers.js'

describe('expandCovers', () => {
	it('names every id between the two ends, and keeps the single ones', () => {
		expect(
			expandCovers([
				'SALES-2..SALES-4',
				'SALES-AC-9',
				'SALES-AC-1..SALES-AC-2',
			]),
		).toEqual([
			'SALES-2',
			'SALES-3',
			'SALES-4',
			'SALES-AC-9',
			'SALES-AC-1',
			'SALES-AC-2',
		])
	})

	it.each([
		'SALES-4..SALES-2',
		'SALES-4..SALES-4',
		'SALES-1..BIL-3',
		'SALES-1..SALES-AC-3',
		'SALES-1..SALES-999999',
		'SALES-*',
	])('leaves what is not a range for the board to refuse: %s', (entry) => {
		expect(
			expandCovers([
				entry,
			]),
		).toEqual([
			entry,
		])
	})
})

describe('compactCovers', () => {
	it('joins consecutive numbers and breaks where one is missing', () => {
		expect(
			compactCovers([
				'SALES-10',
				'SALES-1',
				'SALES-2',
				'SALES-3',
				'SALES-AC-1',
				'BIL-7',
				'BIL-8',
				'BIL-7',
			]),
		).toEqual([
			'BIL-7..BIL-8',
			'SALES-1..SALES-3',
			'SALES-10',
			'SALES-AC-1',
		])
	})

	it('comes back as the same ids', () => {
		const ids = [
			'BIL-7',
			'BIL-8',
			'SALES-1',
			'SALES-3',
		]

		expect(expandCovers(compactCovers(ids))).toEqual(ids)
	})

	it('keeps what carries no number as it came, after the ranges', () => {
		expect(
			compactCovers([
				'draft',
				'SALES-2',
				'a-note',
				'SALES-1',
			]),
		).toEqual([
			'SALES-1..SALES-2',
			'a-note',
			'draft',
		])
	})
})
