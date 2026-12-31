import { describe, expect, it } from 'vitest'

import type { Task } from '@/board-model.js'
import { visibleWidth } from '@/panel-text.js'
import { type AgentId, newRun, type Run } from '@/run-model.js'
import { renderOverview, renderStatus } from '@/run-view.js'

const START = new Date('2026-10-30T10:00:00Z')

describe('the view of a run', () => {
	it('says pending-hitl and what was tried, in order', () => {
		const run = newRun('T-14', 'task/T-14', START)

		run.cycle = 4
		run.status = 'pending-hitl'
		run.events.push(
			{
				agent: 'commissioner',
				at: START.toISOString(),
				kind: 'fail',
				message: 'retry in the handler',
			},
			{
				agent: 'commissioner',
				at: START.toISOString(),
				kind: 'fail',
				message: 'idempotency key',
			},
		)

		const text = renderStatus(
			run,
			{
				id: 'T-14',
				title: 'operator cancels an order',
			},
			new Date('2026-10-30T10:42:00Z'),
		)

		expect(text).toMatch(
			/^━━━ 🔴 T-14 · operator cancels an order ━+\n {2}pending-hitl · cycle 3\/3 · 42m\n/,
		)
		expect(text).toContain('T-14 stopped at the third failure')
		expect(text).toContain('1) 🧪 Commissioner: retry in the handler')
		expect(text).toContain('2) 🧪 Commissioner: idempotency key')
	})

	it('is plain, unless a person reads it in a terminal', () => {
		const run = newRun('T-1', 'b', START)

		expect(
			renderOverview(
				[
					run,
				],
				[],
				START,
			),
		).not.toContain('\u001B')
		expect(
			renderOverview(
				[
					run,
				],
				[],
				START,
				true,
			),
		).toContain('\u001B[1m⏳ Waiting')
	})

	it('shows the base and every rebase', () => {
		const run = newRun('T-2', 'task/T-2', START, 'main', 'abcdef1234567')

		run.events.push({
			agent: 'foreman',
			at: START.toISOString(),
			kind: 'rebase',
			message: 'base task/T-1 (1234567) → main (abcdef1)',
		})

		const text = renderStatus(run, undefined, START)

		expect(text).toContain('branch task/T-2 · base main (abcdef1)')
		expect(text).toContain('base task/T-1 (1234567) → main (abcdef1)')
	})

	it('keeps a hostile title on one line, whole characters only', () => {
		const run = newRun('T-3', 'b', START)

		Object.assign(run.agents[3] ?? {}, {
			doing: 'x',
			started_at: START.toISOString(),
			status: 'running',
		})

		const text = renderOverview(
			[
				run,
			],
			[
				{
					id: 'T-3',
					title: `a\n\u001B[2J ${'🛒'.repeat(60)}`,
				},
			],
			START,
		)

		expect(text).not.toContain('\u001B')
		expect(text).not.toContain('\uFFFD')
		expect(text).toContain(`T-3 a [2J ${'🛒'.repeat(16)}…  x · for <1m`)
		expect(() => encodeURIComponent(text)).not.toThrow()
	})

	it('folds a long line at a word in a narrow terminal', () => {
		const run = newRun('W-1', 'b', START)

		run.title = 'the button is blue in every one of the lists'
		Object.assign(run.agents[7] ?? {}, {
			doing: 'the blue of the theme on the button of the orders list',
			started_at: START.toISOString(),
			status: 'running',
		})

		const lines = renderOverview(
			[
				run,
			],
			[],
			START,
			true,
			60,
		).split('\n')

		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(60)
		}

		expect(lines.length).toBeGreaterThan(3)
		expect(lines.some((line) => /^ {6}\S/.test(line))).toBe(true)
	})
})

const LATER = new Date('2026-10-30T11:12:00Z')
const AT = START.toISOString()

const TASK = {
	cases: [
		{
			answer: 'right',
			id: 'C-1',
			level: 'e2e',
			proves: 'SALES-9',
			text: 'the operator cancels <an order>',
		},
		{
			id: 'C-2',
			level: 'unit',
			text: 'a shipped order stays',
		},
	],
	id: 'T-14',
	title: 'operator cancels an order',
} as const

function agentOf(run: Run, id: AgentId) {
	const agent = run.agents.find((candidate) => candidate.id === id)

	if (!agent) {
		throw new Error(`no ${id} in the run`)
	}

	return agent
}

/** A run with everything a run can carry: work, returns, questions and gaps. */
function busyRun(): Run {
	const run = newRun('T-14', 'task/T-14', START)

	run.pr = 'https://github.com/acme/app/pull/14'
	run.cycle = 2
	Object.assign(agentOf(run, 'mason'), {
		ended_at: LATER.toISOString(),
		evidence: [
			{
				at: AT,
				kind: 'report',
				ref: 'reports/T-14.md',
			},
		],
		files: [
			'domains/sales/**',
		],
		rungs: [
			{
				at: AT,
				command: 'pnpm typecheck',
				exit: 0,
				name: 'types',
			},
		],
		started_at: AT,
		status: 'passed',
	})
	Object.assign(agentOf(run, 'commissioner'), {
		reason: 'C-2 is not proven',
		returned_to: 'mason',
		rungs: [
			{
				at: AT,
				command: 'pnpm test',
				exit: 1,
				name: 'tests',
			},
		],
		started_at: AT,
		status: 'failed',
	})
	Object.assign(agentOf(run, 'finisher'), {
		doing: 'fixing the cancel dialog',
		started_at: AT,
		status: 'running',
	})
	Object.assign(agentOf(run, 'framer'), {
		doing: 'writing the cancel use-case',
		started_at: new Date('2026-10-30T11:00:00Z').toISOString(),
		status: 'running',
	})
	Object.assign(agentOf(run, 'surveyor'), {
		reason: 'the staging key is missing',
		status: 'blocked',
	})
	run.questions.push(
		{
			blocks: [
				'commissioner',
			],
			id: 'Q-1',
			options: [
				'refund',
				'credit',
			],
			status: 'open',
			text: 'What does the customer get back?',
		},
		{
			blocks: [],
			id: 'Q-2',
			options: [],
			status: 'open',
			text: 'Who is told?',
		},
		{
			blocks: [],
			decided_as: 'SALES-9',
			id: 'Q-3',
			options: [],
			status: 'answered',
			text: 'decided',
		},
		{
			answer: 'only the owner',
			blocks: [],
			id: 'Q-4',
			options: [],
			status: 'answered',
			text: 'answered',
		},
		{
			blocks: [],
			id: 'Q-5',
			options: [],
			status: 'answered',
			text: 'no words kept',
		},
	)
	run.gaps.push(
		{
			needed_by: 'mason',
			status: 'open',
			symbol: 'cancelOrder',
		},
		{
			needed_by: 'mason',
			status: 'closed',
			symbol: 'refundOrder',
		},
	)
	run.out_of_scope.push(
		{
			agent: 'mason',
			at: AT,
			decision: null,
			file: 'package.json',
		},
		{
			agent: 'mason',
			at: AT,
			decision: 'reverted',
			file: 'tsconfig.json',
		},
	)
	run.events.push(
		{
			agent: 'commissioner',
			at: AT,
			kind: 'fail',
			message: 'typo in the message',
		},
		{
			agent: 'commissioner',
			at: AT,
			kind: 'route',
			message: 'Commissioner → Mason',
		},
	)

	return run
}

describe('a run with everything in it, as text', () => {
	const text = renderStatus(busyRun(), TASK as never, LATER)

	it('says who works, on what, doing what and for how long: two at once', () => {
		expect(text).toContain(
			`👷 Working now
   🔨 Framer    domain   T-14 operator cancels an order  writing the cancel use-case · for 12m
   🎨 Finisher  screens  T-14 operator cancels an order  fixing the cancel dialog · for 1h12m
`,
		)
	})

	it('says who finished, with the result', () => {
		expect(text).toContain(
			`🏁 Finished
   ✅ 🧱 Mason         data  T-14  passed · checks 1 · evidence 1 · took 1h12m
   🔴 🧪 Commissioner  e2e   T-14  failed: C-2 is not proven · sent to Mason
`,
		)
	})

	it('says who waits, and for what', () => {
		expect(text).toContain(
			`🙋 Waiting for you
   ❓ T-14 Q-1: What does the customer get back?
   ❓ T-14 Q-2: Who is told?

⏳ Waiting
   🔧 Plumber    routes, events  T-14  after Framer
   👮 Inspector  security        T-14  after Plumber
   📏 Surveyor   contract        T-14  🟡 the staging key is missing
   🔍 Certifier  review          T-14  after Commissioner
`,
		)
	})

	it('puts the open question with its options, and the answered with its answer', () => {
		expect(text).toContain(
			'   🟡 Q-1 · blocks Commissioner · What does the customer get back?\n      (a) refund\n      (b) credit',
		)
		expect(text).toContain('   🟡 Q-2 · blocks nobody · Who is told?')
		expect(text).toContain('   ✅ Q-3 → SALES-9')
		expect(text).toContain('   ✅ Q-4 → only the owner')
		expect(text).toContain('   ✅ Q-5 → answered')
	})

	it('lists what is missing, what was written outside and what came back', () => {
		expect(text).toContain('   🟡 cancelOrder · needed by Mason · open')
		expect(text).toContain('   ✅ refundOrder · needed by Mason · closed')
		expect(text).toContain('   🟡 package.json · Mason')
		expect(text).toContain('· reverted')
		expect(text).toContain('Commissioner → Mason')
	})
})

const NOON = new Date('2026-10-30T12:00:00Z')

const delivery = (id: string, change: Partial<Task> = {}): Task => ({
	approvedAt: '2026-10-20',
	approvedBy: 'Ana',
	id,
	status: 'open',
	subtasks: [
		{
			part: 'backend',
			status: 'open',
		},
	],
	title: `delivery ${id}`,
	...change,
})

const overview = (runs: Run[], tasks: Task[], columns?: number) =>
	renderOverview(runs, tasks, NOON, false, columns, 'acme')

describe('the whole board on the panel', () => {
	it('heads with the project, the deliveries done and the counts', () => {
		const text = overview(
			[
				busyRun(),
			],
			[
				delivery('T-1', {
					status: 'done',
				}),
				delivery('T-2'),
				delivery('T-3', {
					status: 'superseded',
				}),
				{
					id: 'T-14',
					status: 'done',
				},
			],
		)

		expect(text.split('\n').slice(0, 3)).toEqual([
			`━━━ 🏗  acme ${'━'.repeat(54)}`,
			'  Deliveries  ██████████░░░░░░░░░░  1 of 2',
			'  🔵 2 working   🟡 2 wait for you   🔴 1 failed   ✅ 1 done',
		])
	})

	it('leaves out every section with no line, the deliveries among them', () => {
		const run = newRun('W-1', 'b', START)

		Object.assign(agentOf(run, 'architect'), {
			covers: [
				'mason',
			],
			doing: 'writing the rules',
			started_at: START.toISOString(),
			status: 'running',
		})

		expect(
			overview(
				[
					run,
				],
				[],
			),
		).toBe(`━━━ 🏗  acme ${'━'.repeat(54)}
  🔵 1 working   🟡 0 wait for you   🔴 0 failed

👷 Working now
   📐 Architect  W-1  writing the rules · for 2h00m · covers data
`)
	})

	it('lists what comes next, with what each waits for', () => {
		const text = overview(
			[],
			[
				delivery('T-1', {
					status: 'done',
				}),
				delivery('T-10', {
					dependsOn: [
						'T-1',
						'T-2',
						'T-9',
					],
				}),
				delivery('T-2', {
					dependsOn: [
						'T-1',
					],
					title: 'a\n\u001B[2J',
				}),
			],
		)

		expect(text).toContain(`📋 Next
   ⚪ T-2   a [2J          ready to start
   ⚪ T-10  delivery T-10  after T-2 and T-9
`)
	})

	it('puts the contracts that may start first, even of a delivery another one holds', () => {
		const parted = (id: string, change: Partial<Task> = {}) =>
			delivery(id, {
				cases: [
					{
						id: 'TC-1',
					},
				],
				subtasks: [
					{
						part: 'contract',
						status: 'open',
					},
					{
						part: 'backend',
						status: 'open',
					},
				],
				...change,
			})
		const text = overview(
			[],
			[
				delivery('T-1', {
					cases: [
						{
							id: 'TC-9',
						},
					],
				}),
				parted('T-2'),
				parted('T-3', {
					cases: [],
					dependsOn: [
						'T-2',
					],
				}),
				parted('T-4', {
					dependsOn: [
						'T-3',
					],
				}),
			],
		)

		expect(text).toContain(`📋 Next
   ⚪ T-2  delivery T-2  contract ready to start
   ⚪ T-4  delivery T-4  contract ready to start · backend after T-3 code
   ⚪ T-1  delivery T-1  ready to start
   ⚪ T-3  delivery T-3  after T-2
`)
	})

	it('stops the next ones at eight and says how many more', () => {
		const text = overview(
			[],
			Array.from(
				{
					length: 13,
				},
				(_, index) => delivery(`T-${index + 1}`),
			),
		)

		expect(text).toContain('⚪ T-8 ')
		expect(text).not.toContain('⚪ T-9 ')
		expect(text).toMatch(/\n {3}\+5 more\n$/)
	})

	it('says nothing is recorded only when there is nothing to show', () => {
		expect(overview([], [])).toMatch(/^No work is recorded/)
	})

	it('paints the bar green and the count of a place dim, in a terminal', () => {
		const run = newRun('T-1', 'b', START)

		run.delivery = true

		const text = renderOverview(
			[
				run,
			],
			[
				delivery('T-1', {
					subtasks: [
						{
							part: 'contract',
							status: 'done',
						},
						{
							part: 'backend',
							status: 'open',
						},
					],
				}),
			],
			START,
			true,
		)

		expect(text).toContain('\u001B[32m█████\u001B[0m\u001B[2m░░░░░\u001B[0m')
		expect(text).toContain('\u001B[1mAPI\u001B[0m  \u001B[2m0/1\u001B[0m')
	})
})
