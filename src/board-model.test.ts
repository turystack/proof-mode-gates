import { describe, expect, it } from 'vitest'

import {
	approvalProblems,
	byTaskId,
	impactOf,
	isIsoDate,
	lastDelivery,
	startOf,
	type Task,
} from '@/board-model.js'

describe('byTaskId', () => {
	it('orders by number, then by text, and puts what has no number last', () => {
		const tasks: Task[] = [
			{
				id: 'T-10',
			},
			{
				id: 'T-02',
				title: 'with a zero',
			},
			{
				id: 'T-2',
			},
		]

		expect(tasks.sort(byTaskId).map((task) => task.id)).toEqual([
			'T-02',
			'T-2',
			'T-10',
		])
		expect(
			byTaskId(
				{
					id: 'T-1',
				},
				{
					id: 'draft',
				},
			),
		).toBeLessThan(0)
	})

	it('answers zero for the same number and text, and the text decides otherwise', () => {
		expect(
			byTaskId(
				{
					id: 'T-2',
				},
				{
					id: 'T-2',
				},
			),
		).toBe(0)
		expect(
			byTaskId(
				{
					id: 'T-02',
				},
				{
					id: 'T-2',
				},
			),
		).toBe(-1)
		expect(
			byTaskId(
				{
					id: 'T-2',
				},
				{
					id: 'T-02',
				},
			),
		).toBe(1)
	})
})

describe('isIsoDate', () => {
	it.each([
		'2026-10-03',
		'2026-10-03T10:00Z',
		'2024-02-29T10:00:00.000-03:00',
	])('accepts %s', (value) => {
		expect(isIsoDate(value)).toBe(true)
	})

	it.each([
		'yesterday',
		'2026-13-01',
		'2026-02-30',
		'0050-01-01',
		20261003,
	])('refuses %s, which names no real day', (value) => {
		expect(isIsoDate(value)).toBe(false)
	})
})

describe('the history of a task', () => {
	it('starts at the first doing or done, and nowhere without a history', () => {
		expect(
			startOf({
				history: [
					{
						at: '2026-10-01',
						status: 'open',
					},
					{
						at: '2026-10-02',
						status: 'doing',
					},
					{
						at: '2026-10-03',
						status: 'done',
					},
				],
			}),
		).toBe('2026-10-02')
		expect(startOf({})).toBeUndefined()
	})

	it('was last closed by its last delivery, or by none', () => {
		expect(
			lastDelivery({
				deliveries: [
					{
						report: 'a',
					},
					{
						report: 'b',
					},
				],
			}),
		).toEqual({
			report: 'b',
		})
		expect(lastDelivery({})).toBeUndefined()
	})
})

describe('impactOf', () => {
	it('reads the rules out of what the task covers, criteria and noise aside', () => {
		const written = JSON.parse(
			'{ "covers": ["SALES-1", "SALES-AC-1", 7, "noise"], "impact": { "data": ["order"] } }',
		) as Task

		expect(impactOf(written)).toEqual({
			data: [
				'order',
			],
			rules: [
				'SALES-1',
			],
		})
	})

	it('keeps the rules the task lists itself', () => {
		expect(
			impactOf({
				covers: [
					'SALES-1',
				],
				impact: {
					rules: [
						'SALES-9',
					],
				},
			}),
		).toEqual({
			rules: [
				'SALES-9',
			],
		})
	})
})

describe('approvalProblems', () => {
	const signed: Task = {
		approvedAt: '2026-10-02',
		approvedBy: 'Ana',
		status: 'doing',
	}

	it('refuses a started task nobody signed, whatever its status says', () => {
		expect(approvalProblems({}, '2026-10-02')).toEqual([
			expect.stringContaining('is unset and nobody approved the list'),
		])
	})

	it('refuses a signature with no date, or with one that is not ISO', () => {
		expect(
			approvalProblems(
				{
					...signed,
					approvedAt: null,
				},
				'2026-10-02',
			),
		).toEqual([
			expect.stringContaining('its approval has no date'),
		])
		expect(
			approvalProblems(
				{
					...signed,
					approvedAt: 'yesterday',
				},
				'2026-10-02',
			),
		).toEqual([
			'approved on "yesterday", which is not an ISO date',
		])
	})

	it('refuses an approval after the start, and accepts the day the start was anywhere', () => {
		expect(approvalProblems(signed, '2026-10-01')).toEqual([
			expect.stringContaining('after work started on 2026-10-01'),
		])
		expect(approvalProblems(signed, '2026-10-01T12:00:00Z')).toEqual([])
		expect(approvalProblems(signed, '2026-10-02')).toEqual([])
	})

	it('has no start to compare with when the task never started', () => {
		expect(approvalProblems(signed)).toEqual([])
	})
})
