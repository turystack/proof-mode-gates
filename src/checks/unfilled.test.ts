import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { isDocsPage as isDocsPageIn } from '@/checks/project-root.js'
import { isUnfilled, stripFences, unfilled } from '@/checks/unfilled.js'

function contextWith(files: string[], blueprint?: string): CheckContext {
	return {
		...(blueprint
			? {
					blueprint,
				}
			: {}),
		changed: [],
		files,
		read: async () => '',
		workingDirectory: '/project',
	}
}

/** A project that keeps its blueprint where projects made before the move do. */
const LEGACY = contextWith([
	'apps/blueprint/content/index.mdx',
])

function isDocsPage(file: string): boolean {
	return isDocsPageIn(LEGACY, file)
}

describe('the unfilled marker', () => {
	it('is looked for in the docs, not in a law skill', () => {
		expect(isDocsPage('apps/blueprint/content/domains/sales/order.mdx')).toBe(
			true,
		)
		expect(
			isDocsPage(
				'.claude/skills/turystack-backend-pattern/01-project-structure.md',
			),
		).toBe(false)
	})

	it('ignores a marker that is being documented rather than used', () => {
		const source = [
			'# A skill',
			'```markdown',
			'<!-- turystack:unfilled -->',
			'```',
			'prose',
		].join('\n')

		expect(stripFences(source)).not.toContain('turystack:unfilled')
	})

	it('keeps line numbers true so a violation points at the right line', () => {
		const source = [
			'one',
			'```',
			'a',
			'b',
			'```',
			'<!-- turystack:unfilled -->',
		].join('\n')
		const stripped = stripFences(source)

		expect(stripped.split('\n').length).toBe(source.split('\n').length)
		expect(stripped.slice(0, stripped.indexOf('<!--')).split('\n').length).toBe(
			6,
		)
	})
})

describe('the docs, whose pages are MDX', () => {
	it('reads both spellings of the marker', () => {
		expect(isUnfilled('x\n{/* turystack:unfilled */}\n')).toBe(true)
		expect(isUnfilled('x\n{/*turystack:unfilled*/}\n')).toBe(true)
		expect(isUnfilled('x\n<!-- turystack:unfilled -->\n')).toBe(true)
		expect(isUnfilled('{/* turystack:howto */}')).toBe(false)
	})

	it('counts .mdx pages under apps/blueprint/content, and nothing else', () => {
		expect(isDocsPage('apps/blueprint/content/overview/index.mdx')).toBe(true)
		expect(isDocsPage('apps/blueprint/content/domains/_meta.ts')).toBe(false)
		expect(isDocsPage('.board/tasks/T-1.json')).toBe(false)
		expect(isDocsPage('docs/content/overview/index.mdx')).toBe(false)
	})

	it('counts the pages under blueprint/content when the blueprint is at the root', () => {
		const atRoot = contextWith([
			'apps/blueprint/content/index.mdx',
			'blueprint/content/index.mdx',
		])

		expect(isDocsPageIn(atRoot, 'blueprint/content/overview/index.mdx')).toBe(
			true,
		)
		expect(
			isDocsPageIn(atRoot, 'apps/blueprint/content/overview/index.mdx'),
		).toBe(false)
	})

	it('counts the pages where the root package.json puts the blueprint', () => {
		const configured = contextWith(
			[
				'blueprint/content/index.mdx',
			],
			'docs/site',
		)

		expect(isDocsPageIn(configured, 'docs/site/content/index.mdx')).toBe(true)
		expect(isDocsPageIn(configured, 'blueprint/content/index.mdx')).toBe(false)
	})

	it('reports an MDX marker on the line it sits on', async () => {
		const files: Record<string, string> = {
			'.claude/skills/turystack-harness/SKILL.md': '---\nname: x\n---\n',
			'apps/blueprint/content/domains/sales/order.mdx':
				'---\ntitle: Order\ndescription: x\n---\n\n{/* turystack:unfilled */}\nprose\n',
		}
		const result = await unfilled.run({
			changed: [],
			files: Object.keys(files),
			read: async (file) => files[file] ?? '',
			workingDirectory: '/virtual',
		})

		expect(result.state).toBe('warn')
		expect(result.violations[0].line).toBe(6)
	})

	it('fails a harness project with no docs, and skips a repository that is not one', async () => {
		const run = (files: Record<string, string>) =>
			unfilled.run({
				changed: [],
				files: Object.keys(files),
				read: async (file) => files[file] ?? '',
				workingDirectory: '/virtual',
			})

		expect(
			(
				await run({
					'.claude/skills/turystack-harness/SKILL.md': 'x',
				})
			).state,
		).toBe('fail')
		expect(
			(
				await run({
					'src/index.ts': 'export {}',
				})
			).state,
		).toBe('skipped')
	})
})
