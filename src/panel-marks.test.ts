import { describe, expect, it } from 'vitest'

import type { Task } from '@/board-model.js'
import type { Item } from '@/items.js'
import { agentLabel, itemMark, runMark } from '@/panel-marks.js'
import { AGENT_IDS, agentOf, newRun, type Run } from '@/run-model.js'

const NOW = new Date('2026-10-30T10:00:00Z')

const question = {
	blocks: [
		'framer' as const,
	],
	id: 'Q-1',
	options: [],
	status: 'open' as const,
	text: 'which one?',
}

function working(): Run {
	const run = newRun('T-1', 'b', NOW)

	Object.assign(agentOf(run, 'framer'), {
		part: 'backend',
		status: 'running',
	})

	return run
}

describe('the marks of the panel', () => {
	it('gives every agent its own icon', () => {
		expect(new Set(AGENT_IDS.map(agentLabel)).size).toBe(AGENT_IDS.length)
		expect(agentLabel('framer')).toBe('🔨 Framer')
	})

	it('marks a run by what stopped it, then what moves, then what holds it', () => {
		const run = newRun('T-1', 'b', NOW)

		expect(runMark(run)).toBe('⚪')
		run.questions.push(question)
		expect(runMark(run)).toBe('🟡')
		agentOf(run, 'commissioner').status = 'failed'
		expect(runMark(run)).toBe('🔴')
		agentOf(run, 'framer').status = 'running'
		expect(runMark(run)).toBe('🔵')
		run.status = 'pending-hitl'
		expect(runMark(run)).toBe('🔴')
		run.status = 'done'
		expect(runMark(run)).toBe('✅')
	})

	it('marks a part by who is on it and what it waits for', () => {
		const task: Task = {
			approvedAt: '2026-10-20',
			approvedBy: 'Ana',
			cases: [
				{
					id: 'TC-1',
				},
			],
			id: 'T-1',
		}
		const mark = (
			status: string,
			run: Run = working(),
			change: Partial<Task> = {},
		) => {
			const subtask: Item = {
				part: 'backend',
				status,
			}

			return itemMark(
				run,
				{
					...task,
					subtasks: [
						subtask,
					],
					...change,
				},
				subtask,
			)
		}

		expect(mark('done')).toBe('✅')
		expect(mark('open')).toBe('⚪')
		expect(
			mark('open', working(), {
				approvedBy: null,
			}),
		).toBe('🟡')
		expect(mark('doing')).toBe('🔵')
		expect(mark('doing', newRun('T-1', 'b', NOW))).toBe('🟡')
		expect(mark('great')).toBe('❓')

		const asked = working()
		const failed = working()
		const stopped = working()

		asked.questions.push(question)
		agentOf(failed, 'framer').status = 'failed'
		stopped.status = 'pending-hitl'

		expect(mark('doing', asked)).toBe('🟡')
		expect(mark('doing', failed)).toBe('🔴')
		expect(mark('doing', stopped)).toBe('🔴')
	})
})
