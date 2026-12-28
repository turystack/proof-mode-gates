import { describe, expect, it } from 'vitest'

import type { CheckContext, CheckResult } from '@/types.js'

import {
	applyExceptions,
	declaredExceptions,
} from '@/checks/declared-exceptions.js'

function contextWith(exceptions: unknown): CheckContext {
	const files: Record<string, string> = {
		'package.json': JSON.stringify({
			turystack: {
				exceptions,
			},
		}),
	}

	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

function resultWith(...files: string[]): CheckResult {
	return {
		id: 'use-case-publishes',
		state: files.length > 0 ? 'fail' : 'pass',
		summary: '',
		violations: files.map((file) => ({
			file,
			message: 'a finding',
			rule: 'EVT-9',
		})),
	}
}

const SEQUENCE = {
	gates: [
		'use-case-publishes',
	],
	path: 'domains/billing/src/use-cases/seller/take-seller-numbers',
	reason: 'A number sequence: nobody reacts to it.',
}
const SEQUENCE_FILE = `${SEQUENCE.path}/take-seller-numbers.use-case.ts`

async function appliedTo(result: CheckResult, exceptions: unknown) {
	return applyExceptions(
		result,
		await declaredExceptions(contextWith(exceptions)),
		'EVT-9',
	)
}

describe('turystack.exceptions', () => {
	it('sets aside what the entry names, and says how much', async () => {
		const result = await appliedTo(resultWith(SEQUENCE_FILE), [
			SEQUENCE,
		])

		expect(result.state).toBe('pass')
		expect(result.violations).toEqual([])
		expect(result.summary).toContain('1 kept by turystack.exceptions')
	})

	it('keeps every finding outside the path', async () => {
		const other = 'domains/billing/src/use-cases/seller/take-seller/x.ts'
		const result = await appliedTo(resultWith(SEQUENCE_FILE, other), [
			SEQUENCE,
		])

		expect(result.state).toBe('fail')
		expect(result.violations.map(({ file }) => file)).toEqual([
			other,
		])
	})

	it('reports the entry that keeps nothing any more', async () => {
		const result = await appliedTo(resultWith(), [
			SEQUENCE,
		])

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.message).toContain('outlived')
	})

	it('leaves the gates the entry does not name alone', async () => {
		const result = await appliedTo(resultWith(SEQUENCE_FILE), [
			{
				...SEQUENCE,
				gates: [
					'full-names',
				],
			},
		])

		expect(result.violations).toHaveLength(1)
	})

	it.each([
		{
			...SEQUENCE,
			reason: ' ',
		},
		{
			...SEQUENCE,
			gates: [],
		},
		{
			...SEQUENCE,
			gates: [
				'secret-scan',
			],
		},
	])('does not honour %j', async (entry) => {
		const declared = await declaredExceptions(
			contextWith([
				entry,
			]),
		)

		expect(declared.entries).toEqual([])
		expect(declared.problems).toHaveLength(1)
	})

	it('reports a declaration that is not a list', async () => {
		const declared = await declaredExceptions(contextWith({}))

		expect(declared.problems).toHaveLength(1)
	})
})
