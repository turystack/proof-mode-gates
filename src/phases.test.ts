import { describe, expect, it } from 'vitest'

import { passedGatesOf, phaseProblems, specTestsOf } from '@/phases.js'

const DATA = {
	data: [
		'order',
	],
}

describe('phaseProblems', () => {
	it('owes a phases block only when the impact implies a phase', () => {
		expect(phaseProblems(undefined, DATA)).toEqual([
			'the report has no phases block, and the impact implies data',
		])
		expect(phaseProblems(undefined, undefined)).toEqual([])
	})

	it('refuses a phase it does not know, and an entry that names none', () => {
		expect(
			phaseProblems(
				[
					{
						phase: 'deploy',
					},
					null,
				],
				undefined,
			),
		).toEqual([
			expect.stringContaining('"deploy" is not a phase'),
			expect.stringContaining('null is not a phase'),
		])
	})

	it('refuses a phase that is neither done nor n/a', () => {
		expect(
			phaseProblems(
				[
					{
						phase: 'data',
						state: 'doing',
					},
					{
						phase: 'async',
					},
				],
				undefined,
			),
		).toEqual([
			'phase data is "doing" — a delivered phase is done or n/a',
			'phase async is null — a delivered phase is done or n/a',
		])
	})

	it('refuses evidence that is not a list', () => {
		expect(
			phaseProblems(
				[
					{
						evidence: 'a.ts',
						phase: 'data',
						state: 'done',
					},
				],
				DATA,
			),
		).toEqual([
			expect.stringContaining('the data phase lists its evidence as "a.ts"'),
		])
		expect(
			phaseProblems(
				[
					{
						phase: 'data',
						state: 'done',
					},
				],
				DATA,
			),
		).toEqual([
			expect.stringContaining('the data phase lists its evidence as null'),
		])
	})

	it('refuses an evidence item that is no object, names nothing or is the whole repository', () => {
		const problems = phaseProblems(
			[
				{
					evidence: [
						'a.ts',
						{
							file: '  ',
						},
						{
							file: './',
						},
					],
					phase: 'data',
					state: 'done',
				},
			],
			DATA,
		)

		expect(problems).toEqual([
			expect.stringContaining('an evidence item that is not an object'),
			expect.stringContaining('names no file, test or gate'),
			expect.stringContaining('file ./, which is the repository'),
			expect.stringContaining('the data phase is done with no evidence'),
		])
	})

	it('accepts a file when nobody can tell whether it exists, and judges it when somebody can', () => {
		const phases = [
			{
				evidence: [
					{
						file: 'a.ts',
					},
				],
				phase: 'data',
				state: 'done',
			},
		]

		expect(phaseProblems(phases, DATA)).toEqual([])
		expect(
			phaseProblems(phases, DATA, {
				fileExists: () => false,
			}),
		).toEqual([
			expect.stringContaining('file a.ts, which is not in the repository'),
			expect.stringContaining('done with no evidence'),
		])
	})

	it('refuses a required phase that is missing, listed twice or n/a with no reason', () => {
		const skipped = {
			phase: 'data',
			reason: 'no column changes',
			state: 'n/a',
		}

		expect(phaseProblems([], DATA)).toEqual([
			'impact.data implies the data phase, and the report says nothing about it',
		])
		expect(
			phaseProblems(
				[
					skipped,
					skipped,
				],
				DATA,
			),
		).toEqual([
			'the data phase is listed 2 times — one phase, one entry',
		])
		expect(
			phaseProblems(
				[
					{
						...skipped,
						reason: ' ',
					},
				],
				DATA,
			),
		).toEqual([
			expect.stringContaining('the data phase is n/a with no reason'),
		])
		expect(
			phaseProblems(
				[
					skipped,
				],
				DATA,
			),
		).toEqual([])
	})
})

describe('what a payload shows', () => {
	it('counts only the rungs and checks that passed', () => {
		expect(
			passedGatesOf({
				ladder: [
					{
						id: 'check',
						state: 'pass',
					},
					{
						id: 'test',
						state: 'fail',
					},
					null,
				],
				structure: [
					{
						id: 'route-shape',
						state: 'pass',
					},
				],
			}),
		).toEqual(
			new Set([
				'check',
				'route-shape',
			]),
		)
		expect(passedGatesOf(null)).toEqual(new Set())
	})

	it('lists the tests of both sides, and skips a spec that names none', () => {
		expect(
			specTestsOf({
				backend: {
					specs: [
						{
							test: 'a.test.ts',
						},
						{
							test: '',
						},
						null,
					],
				},
				frontend: {
					specs: [
						{
							test: 'b.test.tsx',
						},
					],
				},
			}),
		).toEqual(
			new Set([
				'a.test.ts',
				'b.test.tsx',
			]),
		)
		expect(specTestsOf(undefined)).toEqual(new Set())
	})
})
