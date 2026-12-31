import { describe, expect, it } from 'vitest'

import type { Task } from '@/board-model.js'
import { sectionsOf } from '@/panel-sections.js'
import { plain } from '@/panel-text.js'
import { agentOf, newRun } from '@/run-model.js'

const START = new Date('2026-10-30T10:00:00Z')
const LATER = new Date('2026-10-30T10:12:00Z')

const TASK: Task = {
	id: 'T-1',
	subtasks: [
		{
			part: 'contract',
			status: 'doing',
		},
		{
			part: 'backend',
			status: 'open',
		},
	],
	title: 'cancel an order',
}

describe('the sections of the panel', () => {
	it('shows who is on a part in the part alone, and still counts it', () => {
		const run = newRun('T-1', 'b', START)

		run.delivery = true
		Object.assign(agentOf(run, 'framer'), {
			doing: 'the routes',
			part: 'contract',
			started_at: START.toISOString(),
			status: 'running',
		})

		const sections = sectionsOf(
			[
				run,
			],
			[
				TASK,
			],
			LATER,
			plain,
		)

		expect(sections.working).toBe(1)
		expect(sections.blocks).toEqual([])
		expect(sections.deliveries.slice(2)).toEqual([
			'   🔵 contract    🔨 Framer  the routes · for 12m',
			'   API  0/1',
			'      ⚪ backend  🔨 Framer  after contract',
		])
	})

	it('puts a run stopped at the third failure in the hands of the person', () => {
		const run = newRun('T-1', 'b', START)

		run.delivery = true
		run.status = 'pending-hitl'
		Object.assign(agentOf(run, 'framer'), {
			part: 'contract',
			reason: 'the types do not match',
			status: 'failed',
		})

		const { deliveries, failed, people } = sectionsOf(
			[
				run,
			],
			[
				TASK,
			],
			LATER,
			plain,
		)

		expect(failed).toBe(1)
		expect(people).toEqual([
			'   🔴 T-1 stopped at the third failure; decide what to do',
		])
		expect(deliveries[1]).toMatch(/^🔴 T-1 {2}cancel an order/)
		expect(deliveries[2]).toBe(
			'   🔴 contract    🔨 Framer  stopped · the types do not match',
		)
	})
})
