import { describe, expect, it } from 'vitest'

import { newRun, shapeProblems } from '@/run-model.js'

const START = new Date('2026-10-30T10:00:00Z')
const AT = START.toISOString()

const QUESTION = {
	blocks: [
		'mason',
	],
	id: 'Q-1',
	options: [
		'409',
	],
	status: 'open',
	text: 'Cancel twice?',
}
const GAP = {
	needed_by: 'mason',
	status: 'open',
	symbol: 'cancelOrder',
}
const SCOPE = {
	agent: 'mason',
	at: AT,
	decision: null,
	file: 'package.json',
}
const EVENT = {
	agent: 'foreman',
	at: AT,
	kind: 'start',
	message: 'run started',
}
const RUNG = {
	at: AT,
	command: 'pnpm test',
	exit: 0,
	name: 'test',
}
const EVIDENCE = {
	at: AT,
	kind: 'test',
	ref: 'a.test.ts',
}

type Loose = Record<string, unknown> & {
	agents: Record<string, unknown>[]
}

function edited(change: (run: Loose) => void): string[] {
	const run = structuredClone(
		newRun('T-1', 'task/T-1', START),
	) as unknown as Loose

	change(run)

	return shapeProblems(run)
}

/** Each entry broken in one way: not an object, or one field out of place. */
function broken(entry: Record<string, unknown>, fields: string[]): unknown[] {
	return [
		'not an object',
		null,
		[],
		...fields.map((field) => ({
			...entry,
			[field]: 7.5,
		})),
	]
}

describe('a run.json written by hand', () => {
	it('is accepted when every entry is the one the runner writes', () => {
		expect(
			edited((run) => {
				run.ended_at = AT
				run.pr = 'https://github.com/acme/app/pull/1'
				run.questions = [
					QUESTION,
				]
				run.gaps = [
					GAP,
				]
				run.out_of_scope = [
					SCOPE,
				]
				Object.assign(run.agents[0], {
					evidence: [
						EVIDENCE,
					],
					returned_to: 'mason',
					rungs: [
						RUNG,
					],
				})
			}),
		).toEqual([])
	})

	it.each([
		{
			entries: broken(QUESTION, [
				'blocks',
				'id',
				'options',
				'status',
				'text',
			]).concat({
				...QUESTION,
				id: 'question 1',
			}),
			list: 'questions',
			says: 'has a question that is not',
		},
		{
			entries: broken(GAP, [
				'needed_by',
				'status',
				'symbol',
			]),
			list: 'gaps',
			says: 'has a gap that is not',
		},
		{
			entries: broken(SCOPE, [
				'agent',
				'at',
				'decision',
				'file',
			]),
			list: 'out_of_scope',
			says: 'has an out_of_scope entry that is not',
		},
		{
			entries: broken(EVENT, [
				'agent',
				'at',
				'kind',
				'message',
			]),
			list: 'events',
			says: 'has an event that is not',
		},
	])('names each broken entry of $list', ({ entries, list, says }) => {
		for (const entry of entries) {
			const problems = edited((run) => {
				run[list] = [
					entry,
				]
			})

			expect(problems, JSON.stringify(entry)).toEqual([
				expect.stringContaining(says),
			])
		}
	})

	it.each([
		{
			entries: broken(RUNG, [
				'at',
				'command',
				'exit',
				'name',
			]),
			list: 'rungs',
			says: 'has a rung without a name',
		},
		{
			entries: broken(EVIDENCE, [
				'at',
				'kind',
				'ref',
			]),
			list: 'evidence',
			says: 'has evidence that is not',
		},
	])('names the agent whose $list were edited', ({ entries, list, says }) => {
		for (const entry of entries) {
			const problems = edited((run) => {
				run.agents[7] = {
					...run.agents[7],
					[list]: [
						entry,
					],
				}
			})

			expect(problems, JSON.stringify(entry)).toEqual([
				expect.stringContaining(says),
			])
		}
	})

	it('names an agent missing, repeated, made up or out of shape', () => {
		const problems = edited((run) => {
			const [first, second] = run.agents

			run.agents = [
				first as Record<string, unknown>,
				first as Record<string, unknown>,
				'mason' as never,
				{
					...second,
					covers: 'all',
					doing: 3,
					files: 'all',
					id: 'inspector',
					phase: '',
					reason: 3,
					returned_to: 'nobody',
					status: 'approved',
				},
			]
		})

		expect(problems).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/appears twice$/),
				'agent 3 is not an object',
				'inspector has a doing that is not text',
				'inspector covers something that is not an agent',
				'inspector has status "approved"',
				'inspector has no phase',
				'inspector has a files list that is not text globs',
				'inspector returned to "nobody", not an agent of the harness',
				'inspector has a reason that is not text',
				'has no certifier in its agents',
			]),
		)
	})

	it('names every header field at once', () => {
		expect(shapeProblems([])).toEqual([
			'is not a JSON object',
		])
		expect(shapeProblems({})).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^declares schema null/),
				'has no T-n or W-n id',
				'names no branch',
				'names no base ref',
				'has a pr that is not text or null',
				'has no events list',
			]),
		)
	})
})
