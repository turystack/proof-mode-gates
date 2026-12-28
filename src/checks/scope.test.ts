import { describe, expect, it } from 'vitest'

import { aside, PATTERN_DATA, scannable } from '@/checks/scope.js'

const files: Record<string, string> = {
	'README.md': 'text',
	'src/__fixtures__/dirty.ts': "const key = 'sk_live_x'",
	'src/detector.ts': `// ${PATTERN_DATA}\nconst pattern = /sk_live_/`,
	'src/late.ts': `${' '.repeat(2000)}// ${PATTERN_DATA}`,
	'src/order.ts': 'export const order = 1',
}

describe('the files a content check reads as code', () => {
	it('sets fixtures and declared pattern data aside, and says how many', async () => {
		const scanned = await scannable(
			{
				changed: [],
				files: Object.keys(files),
				read: async (file) => files[file] ?? '',
				workingDirectory: '/virtual',
			},
			(file) => file.endsWith('.ts'),
		)

		expect(scanned.files).toEqual([
			'src/late.ts',
			'src/order.ts',
		])
		expect(aside(scanned.excluded)).toBe(' · 2 holding pattern data')
		expect(aside(0)).toBe('')
	})
})
