import { describe, expect, it } from 'vitest'

import { folderShape, forbiddenSegment } from '@/checks/folder-shape.js'

function run(files: string[]) {
	return folderShape.run({
		changed: files,
		files,
		read: async () => '',
		workingDirectory: '/virtual',
	})
}

describe('ARC-LAY-6 / ARC-LAY-7 · gate:folder-shape', () => {
	it('names a folder of a technical type once, however many files it holds', async () => {
		const result = await run([
			'apps/api/src/helpers/dates.ts',
			'apps/api/src/helpers/money/round.ts',
			'domains/iam/src/strategies/password.ts',
		])

		expect(
			result.violations.map(({ file, rule }) => [
				file,
				rule,
			]),
		).toEqual([
			[
				'apps/api/src/helpers/',
				'ARC-LAY-7',
			],
			[
				'domains/iam/src/strategies/',
				'ARC-LAY-6',
			],
		])
	})

	it('reads only what sits under src: a package may be called common', async () => {
		const result = await run([
			'packages/common/src/money/money.ts',
			'packages/common/utils/build.ts',
			'domains/iam/src/support/iam.exceptions.ts',
		])

		expect(result.state).toBe('pass')
		expect(result.summary).toBe('2 source file(s) inspected')
	})

	it('reads a file by the folders around it, never by its own name', () => {
		expect(forbiddenSegment('src/order/utils.ts')).toBeUndefined()
		expect(forbiddenSegment('src/order/utils/sum.ts')).toEqual({
			name: 'utils',
			rule: 'ARC-LAY-7',
		})
	})
})
