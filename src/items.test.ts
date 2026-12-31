import { describe, expect, it } from 'vitest'

import { itemOfAgent, recordsToReturnTo } from '@/agent-items.js'
import type { Task } from '@/board-model.js'
import { itemName, itemNamed, itemsOf, unknownItem } from '@/items.js'
import type { AgentRun, Run } from '@/run-model.js'

const record = (change: Partial<AgentRun>): AgentRun => ({
	evidence: [],
	files: [],
	id: 'finisher',
	phase: 'build',
	rungs: [],
	status: 'passed',
	...change,
})

describe('the items of a task', () => {
	const flat: Task = {
		id: 'T-1',
	}

	it('are none on a flat task, and its message says so', () => {
		expect(itemsOf(flat)).toEqual([])
		expect(unknownItem(flat, undefined)).toBe(
			'T-1 has no part (none named) — it is a flat task',
		)
	})

	it('go by the part when one of several has no id', () => {
		const task: Task = {
			id: 'T-1',
			subtasks: [
				{
					part: 'backend',
				},
				{
					id: 'T-1.2',
					part: 'backend',
				},
			],
		}

		expect(itemsOf(task).map((item) => itemName(task, item))).toEqual([
			'backend',
			'T-1.2',
		])
		expect(itemNamed(task, 'T-1.2')?.id).toBe('T-1.2')
	})
})

describe('the record of an agent', () => {
	it('is on no item before it takes one', () => {
		expect(
			itemOfAgent(
				{
					id: 'T-1',
				},
				record({}),
			),
		).toBeUndefined()
	})

	it('goes back to the part it was last on, whatever the order', () => {
		const first = record({
			part: 'frontend-draft',
			started_at: '2026-10-20T10:00:00.000Z',
		})
		const last = record({
			part: 'frontend',
			started_at: '2026-10-20T11:00:00.000Z',
		})
		const never = record({
			part: 'e2e',
		})

		for (const agents of [
			[
				first,
				last,
				never,
			],
			[
				never,
				last,
				first,
			],
		]) {
			expect(
				recordsToReturnTo(
					{
						agents,
					} as Run,
					'finisher',
				),
			).toEqual([
				last,
			])
		}
	})
})
