import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	environmentExampleVersioned,
	proofNotVersioned,
} from '@/checks/versioned-files.js'

function contextOf(
	files: Record<string, string>,
	options: Partial<CheckContext> = {},
): CheckContext {
	return {
		changed: [],
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
		...options,
	}
}

const inGit: Partial<CheckContext> = {
	async atHead() {
		return undefined
	},
}

describe('gate:proof-not-versioned (HRN-60)', () => {
	const PROOFS = {
		'evidence/home.png': '',
		'evidence/order.png': '',
	}
	const filesOf = async (context: CheckContext) =>
		(await proofNotVersioned.run(context)).violations.map(({ file }) => file)

	it('reports the captures at the root once, and each working list', async () => {
		expect(
			await filesOf(
				contextOf(
					{
						...PROOFS,
						'apps/console/e2e/COBERTURA.md': '',
						'COVERAGE.md': '',
						'packages/mobile-ui/e2e/FORA.md': '',
					},
					inGit,
				),
			),
		).toEqual([
			'apps/console/e2e/COBERTURA.md',
			'COVERAGE.md',
			'packages/mobile-ui/e2e/FORA.md',
			'evidence',
		])
	})

	it('reports what git versions although .gitignore names it', async () => {
		expect(
			await filesOf(
				contextOf(
					{
						...PROOFS,
						'.gitignore': '/evidence/\n',
					},
					inGit,
				),
			),
		).toEqual([
			'evidence',
		])
	})

	it.each([
		'/evidence/',
		'# proofs\nevidence',
		'**/evidence/',
		'*.png\n*.webp',
		'!evidence\nevidence/',
	])('outside git, leaves alone what .gitignore covers: %j', async (lines) => {
		expect(
			await filesOf(
				contextOf({
					...PROOFS,
					'.gitignore': lines,
				}),
			),
		).toEqual([])
	})

	it('outside git, reports what the last word of .gitignore keeps', async () => {
		expect(
			await filesOf(
				contextOf({
					...PROOFS,
					'.gitignore': 'evidence/\n!/evidence/\n',
				}),
			),
		).toEqual([
			'evidence',
		])
	})

	it('leaves the captures and reports of the board, a domain named evidence and a doc alone', async () => {
		expect(
			await filesOf(
				contextOf(
					{
						'.board/evidence/T-1/list.webp': '',
						'.board/reports/T-1/gate-report.json': '',
						'blueprint/content/coverage.md': '',
						'domains/evidence/src/index.ts': '',
					},
					inGit,
				),
			),
		).toEqual([])
	})
})

describe('gate:env-example-versioned (PRJ-24)', () => {
	const root = mkdtempSync(join(tmpdir(), 'env-example-'))

	writeFileSync(join(root, '.env.example'), '')

	afterAll(() => {
		rmSync(root, {
			force: true,
			recursive: true,
		})
	})

	const SCHEMA = 'apps/api/src/config/config.schema.ts'
	const run = (
		files: Record<string, string>,
		options?: Partial<CheckContext>,
	) => environmentExampleVersioned.run(contextOf(files, options))

	it.each([
		'.env.example',
		'apps/api/.env.example',
	])('passes with %s', async (example) => {
		const result = await run({
			[example]: '',
			[SCHEMA]: '',
		})

		expect(result.state).toBe('pass')
	})

	it('asks each app that declares a schema for an example', async () => {
		const result = await run({
			'apps/api/.env.example': '',
			'apps/workers/src/config/config.schema.ts': '',
			[SCHEMA]: '',
		})

		expect(result.violations.map(({ file }) => file)).toEqual([
			'apps/workers/.env.example',
		])
	})

	it('says when the example is on the disk and git leaves it out', async () => {
		const result = await run(
			{
				[SCHEMA]: '',
			},
			{
				workingDirectory: root,
			},
		)

		expect(result.violations).toMatchObject([
			{
				file: '.env.example',
				message: expect.stringContaining('!.env.example'),
				rule: 'PRJ-24',
			},
		])
	})

	it('never reads an environment file', async () => {
		const read: string[] = []

		await run(
			{
				'.env': 'SECRET=1',
				'.env.example': '',
				[SCHEMA]: '',
			},
			{
				async read(file) {
					read.push(file)

					return ''
				},
			},
		)

		expect(read).toEqual([])
	})

	it('has nothing to ask where no app declares a schema', async () => {
		const result = await run({
			'apps/console/src/main.tsx': '',
		})

		expect(result.state).toBe('skipped')
	})
})
