import { describe, expect, it } from 'vitest'

import { componentFiles } from '@/checks/component-files.js'

const BUTTON = [
	'src/components/button/button.tsx',
	'src/components/button/button.types.ts',
	'src/components/button/button.test.tsx',
	'src/components/button/index.ts',
]

async function run(files: string[]) {
	return componentFiles.run({
		changed: files,
		files,
		async read() {
			return ''
		},
		workingDirectory: '/virtual',
	})
}

describe('component-files', () => {
	it('accepts a hook, an asset, a nested folder and a file named after the component', async () => {
		const result = await run([
			...BUTTON,
			'src/components/button/button.styles.ts',
			'src/components/button/use-button-group.ts',
			'src/components/button/spinner.svg',
			'src/components/button/parts/label.tsx',
		])

		expect(result.violations).toEqual([])
		expect(result.summary).toBe('1 component folder(s) inspected')
	})

	it('refuses an auxiliary module that answers to another name', async () => {
		const result = await run([
			...BUTTON,
			'src/components/button/helpers.ts',
		])

		expect(
			result.violations.map(({ file, rule }) => [
				rule,
				file,
			]),
		).toEqual([
			[
				'CMP-3',
				'src/components/button/helpers.ts',
			],
		])
	})

	it('names each file missing from the set', async () => {
		const result = await run([
			'src/ui/card/card.tsx',
		])

		expect(
			result.violations.map(({ file, rule }) => [
				rule,
				file,
			]),
		).toEqual([
			[
				'CMP-1',
				'src/ui/card/card.types.ts',
			],
			[
				'CMP-1',
				'src/ui/card/card.test.tsx',
			],
			[
				'CMP-1',
				'src/ui/card/index.ts',
			],
		])
	})

	it('is skipped where no folder is a component', async () => {
		expect(
			(
				await run([
					'src/index.ts',
				])
			).state,
		).toBe('skipped')
	})
})
