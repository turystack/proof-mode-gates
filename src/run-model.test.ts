import { describe, expect, it } from 'vitest'

import {
	AGENTS,
	agentName,
	agentOf,
	closeProblems,
	downstreamOf,
	isAgentId,
	latestRungs,
	matchesGlob,
	newRun,
	OWED,
	outsideSlices,
	passProblems,
	type RungRecord,
	shapeProblems,
	taskOfRunPath,
	upstreamOf,
} from '@/run-model.js'

const AT = '2026-10-30T10:00:00.000Z'

function rung(name: string, exit: number): RungRecord {
	return {
		at: AT,
		command: `pnpm ${name}`,
		exit,
		name,
	}
}

describe('matchesGlob · a slice of the plan', () => {
	it.each([
		[
			'domains/sales/src/order.ts',
			'domains/sales/**',
			true,
		],
		[
			'domains/sales/src/order.ts',
			'domains/sales',
			true,
		],
		[
			'domains/sales/src/order.ts',
			'domains/sales/',
			true,
		],
		[
			'domains/salesman/x.ts',
			'domains/sales',
			false,
		],
		[
			'domains/sales/src/order.ts',
			'domains/*/src/*.ts',
			true,
		],
		[
			'domains/sales/src/deep/order.ts',
			'domains/*/src/*.ts',
			false,
		],
		[
			'domains/sales/src/deep/order.ts',
			'domains/**/order.ts',
			true,
		],
		[
			'order.ts',
			'**/order.ts',
			true,
		],
		[
			'apps/web/src/ui/a.tsx',
			'apps/web/src/ui/?.tsx',
			true,
		],
		[
			'apps/web/src/ui/a.tsx',
			'./apps/web/src/ui/a.tsx',
			true,
		],
		[
			'apps/web/src/uiXa.tsx',
			'apps/web/src/ui.a.tsx',
			false,
		],
	])('%s in %s → %s', (file, glob, expected) => {
		expect(matchesGlob(file, glob)).toBe(expected)
	})
})

describe('HRN-33 · passed is earned, never declared', () => {
	it('refuses with no rung and no evidence', () => {
		const agent = agentOf(newRun('T-1', 'b', new Date(AT)), 'mason')

		expect(passProblems(agent)).toEqual([
			'no rung ran in this attempt — nothing was executed to prove the work',
			'Mason needs a test rung',
			'no evidence in this attempt — nothing names what proves the work',
		])
	})

	it('refuses green rungs with no evidence', () => {
		const agent = agentOf(newRun('T-1', 'b', new Date(AT)), 'mason')

		agent.rungs.push(rung('test', 0))

		expect(passProblems(agent)).toEqual([
			'no evidence in this attempt — nothing names what proves the work',
		])
	})

	it('refuses evidence when the last run of a rung is red', () => {
		const agent = agentOf(newRun('T-1', 'b', new Date(AT)), 'mason')

		agent.rungs.push(rung('test', 0), rung('lint', 0), rung('test', 1))
		agent.evidence.push({
			at: AT,
			kind: 'test',
			ref: 'a.test.ts:3',
		})

		expect(passProblems(agent)).toEqual([
			'its last test rung exited 1 (pnpm test)',
		])
	})

	it('accepts a red that was fixed: the latest run of each rung is what counts', () => {
		const agent = agentOf(newRun('T-1', 'b', new Date(AT)), 'mason')

		agent.rungs.push(rung('test', 1), rung('lint', 0), rung('test', 0))
		agent.evidence.push({
			at: AT,
			kind: 'test',
			ref: 'a.test.ts:3',
		})

		expect(passProblems(agent)).toEqual([])
		expect(latestRungs(agent).map((record) => record.name)).toEqual([
			'lint',
			'test',
		])
	})
})

describe('closeProblems', () => {
	it('names each obstacle with its kind', () => {
		const run = newRun('T-1', 'b', new Date(AT))

		run.questions.push({
			blocks: [],
			id: 'Q-1',
			options: [
				'a',
			],
			status: 'open',
			text: 'what now?',
		})
		run.gaps.push({
			needed_by: 'finisher',
			status: 'open',
			symbol: 'useCancelOrder',
		})
		run.out_of_scope.push({
			agent: 'plumber',
			at: AT,
			decision: null,
			file: 'x.ts',
		})

		expect([
			...new Set(closeProblems(run).map((problem) => problem.kind)),
		]).toEqual([
			'agents',
			'pr',
			'question',
			'gap',
			'scope',
		])
	})
})

describe('outsideSlices', () => {
	it('lists what no slice covers, skipping the harness files and undecided repeats', () => {
		const run = newRun('T-1', 'b', new Date(AT))

		agentOf(run, 'mason').files.push('packages/database/**')
		run.out_of_scope.push({
			agent: 'mason',
			at: AT,
			decision: null,
			file: 'already.ts',
		})

		expect(
			outsideSlices(
				run,
				[
					'packages/database/src/order.ts',
					'.board/runs/T-1/run.json',
					'already.ts',
					'packages/exceptions/src/catalog.ts',
				],
				false,
			),
		).toEqual([
			'packages/exceptions/src/catalog.ts',
		])
	})
})

describe('shapeProblems', () => {
	it('accepts a fresh run', () => {
		expect(shapeProblems(newRun('T-1', 'b', new Date(AT)))).toEqual([])
	})

	it('names what a hand edit broke', () => {
		const run = JSON.parse(JSON.stringify(newRun('T-1', 'b', new Date(AT))))

		run.agents[0].status = 'done'
		run.agents.pop()

		expect(shapeProblems(run)).toEqual([
			'foreman has status "done"',
			'has no certifier in its agents',
		])
		expect(shapeProblems([])).toEqual([
			'is not a JSON object',
		])
	})

	it('reads the task off a run path', () => {
		expect(taskOfRunPath('.board/runs/T-14/run.json')).toBe('T-14')
		expect(taskOfRunPath('.board/board.json')).toBeUndefined()
		expect(taskOfRunPath('blueprint/.board/runs/T-2/run.json')).toBeUndefined()
	})
})

describe('the agents', () => {
	it('are the ten names of the harness, and no Joiner', () => {
		expect(AGENTS.map(({ name }) => name)).toEqual([
			'Foreman',
			'Architect',
			'Mason',
			'Framer',
			'Plumber',
			'Inspector',
			'Surveyor',
			'Finisher',
			'Commissioner',
			'Certifier',
		])
		expect(agentName('certifier')).toBe('Certifier')
		expect(isAgentId('joiner')).toBe(false)
	})

	it('build in one line, the screens beside it, and the review reads the end', () => {
		expect(downstreamOf('mason')).toEqual([
			'framer',
			'plumber',
			'inspector',
			'surveyor',
			'commissioner',
			'certifier',
		])
		expect(downstreamOf('finisher')).toEqual([
			'commissioner',
			'certifier',
		])
		expect(upstreamOf('finisher')).toEqual([
			'architect',
		])
		expect(upstreamOf('certifier')).toHaveLength(8)
	})

	it('each owes the proof of its part, and of the parts it covers', () => {
		expect(Object.keys(OWED)).toHaveLength(AGENTS.length - 1)

		const framer = agentOf(newRun('T-1', 'b', new Date(AT)), 'framer')

		framer.rungs.push(rung('test', 0))
		framer.evidence.push({
			at: AT,
			kind: 'test',
			ref: 'a.test.ts:3',
		})
		expect(passProblems(framer)).toEqual([])
		framer.covers = [
			'plumber',
		]
		expect(passProblems(framer)).toEqual([
			'Framer needs a e2e rung',
			'Framer needs a typecheck rung',
		])
	})
})

describe('a run.json that still has a Joiner', () => {
	it('is refused with one sentence', () => {
		const run = JSON.parse(JSON.stringify(newRun('T-1', 'b', new Date(AT))))

		run.agents[1].id = 'joiner'
		expect(shapeProblems(run)).toEqual([
			expect.stringMatching(
				/^names joiner, not an agent of the harness .*delete the file and start the run again$/,
			),
		])
	})
})
