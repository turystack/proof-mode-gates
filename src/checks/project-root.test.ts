import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	blueprintOf,
	blueprintPaths,
	chooseBlueprint,
	configuredBlueprint,
	isBlueprintApp,
	resolveBlueprint,
	resolveBoard,
} from '@/checks/project-root.js'

function contextOf(
	files: string[],
	extra: Partial<CheckContext> = {},
): CheckContext {
	return {
		changed: [],
		files,
		read: async () => '',
		workingDirectory: '/nowhere',
		...extra,
	}
}

describe('where the blueprint is', () => {
	it('reads turystack.blueprint, and only a path inside the repository', () => {
		expect(
			configuredBlueprint({
				turystack: {
					blueprint: 'docs/site/',
				},
			}),
		).toBe('docs/site')
		expect(
			configuredBlueprint({
				turystack: {
					blueprint: './blueprint',
				},
			}),
		).toBe('blueprint')
		expect(configuredBlueprint({})).toBeUndefined()
		expect(
			configuredBlueprint({
				turystack: {
					lifecycleVerbs: [],
				},
			}),
		).toBeUndefined()

		for (const outside of [
			'',
			'/etc',
			'../blueprint',
			'apps/../..',
			'apps//blueprint',
		]) {
			expect(
				configuredBlueprint({
					turystack: {
						blueprint: outside,
					},
				}),
			).toBeUndefined()
		}
	})

	it('is the configured folder, else blueprint, else apps/blueprint when only that one exists', () => {
		const exists = (folders: string[]) => (folder: string) =>
			folders.includes(folder)

		expect(
			chooseBlueprint(
				'docs/site',
				exists([
					'blueprint',
				]),
			),
		).toBe('docs/site')
		expect(
			chooseBlueprint(
				undefined,
				exists([
					'blueprint',
					'apps/blueprint',
				]),
			),
		).toBe('blueprint')
		expect(
			chooseBlueprint(
				undefined,
				exists([
					'apps/blueprint',
				]),
			),
		).toBe('apps/blueprint')
		expect(chooseBlueprint(undefined, exists([]))).toBe('blueprint')
	})

	it('names every path from the folder', () => {
		expect(blueprintPaths('blueprint/')).toEqual({
			content: 'blueprint/content',
			domains: 'blueprint/content/domains',
			public: 'blueprint/public',
			retired: 'blueprint/ids-retired.json',
			root: 'blueprint',
		})
	})

	it('reads a context: the runner first, then the files', () => {
		expect(
			blueprintOf(
				contextOf([
					'apps/blueprint/content/index.mdx',
				]),
			).root,
		).toBe('apps/blueprint')
		expect(
			blueprintOf(
				contextOf([
					'apps/blueprint/content/index.mdx',
					'blueprint/content/index.mdx',
				]),
			).root,
		).toBe('blueprint')
		expect(
			blueprintOf(
				contextOf(
					[
						'blueprint/content/index.mdx',
					],
					{
						blueprint: 'docs/site',
					},
				),
			).root,
		).toBe('docs/site')
	})

	it('sets the blueprint aside and finds the board at the root', () => {
		const context = contextOf([
			'.board/board.json',
			'blueprint/content/index.mdx',
		])

		expect(isBlueprintApp(context, 'blueprint/src/app/page.tsx')).toBe(true)
		expect(isBlueprintApp(context, 'apps/console/src/main.tsx')).toBe(false)
		expect(resolveBoard(context)).toBe('.board/board.json')
		expect(
			resolveBoard(
				contextOf([
					'blueprint/.board/board.json',
				]),
			),
		).toBeUndefined()
	})
})

describe('the blueprint on disk', () => {
	let directory: string | undefined

	afterEach(async () => {
		if (directory) {
			await rm(directory, {
				force: true,
				recursive: true,
			})
		}
	})

	it('follows the root package.json, then the folders that exist', async () => {
		directory = await mkdtemp(join(tmpdir(), 'blueprint-root-'))

		expect(resolveBlueprint(directory)).toBe('blueprint')

		await mkdir(join(directory, 'apps/blueprint'), {
			recursive: true,
		})
		expect(resolveBlueprint(directory)).toBe('apps/blueprint')

		await mkdir(join(directory, 'blueprint'))
		expect(resolveBlueprint(directory)).toBe('blueprint')

		await writeFile(
			join(directory, 'package.json'),
			JSON.stringify({
				turystack: {
					blueprint: 'docs/site',
				},
			}),
		)
		expect(resolveBlueprint(directory)).toBe('docs/site')
	})
})
