import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { pipelineInSync } from '@/checks/pipeline-in-sync.js'

const roots: string[] = []

/** A project whose `turystack-pipeline` stand-in prints `output` and exits `code`. */
function project(script?: string): string {
	const root = mkdtempSync(join(tmpdir(), 'pipeline-in-sync-'))

	roots.push(root)

	if (script !== undefined) {
		const bin = join(root, 'node_modules', '.bin')

		mkdirSync(bin, {
			recursive: true,
		})
		writeFileSync(join(bin, 'turystack-pipeline'), `#!/bin/sh\n${script}\n`, {
			mode: 0o755,
		})
	}

	return root
}

function contextOf(workingDirectory: string, files: string[]): CheckContext {
	return {
		changed: files,
		files,
		async read() {
			return ''
		},
		workingDirectory,
	}
}

const APPLICATION = [
	'apps/api/package.json',
	'pipeline/pipeline.ts',
]

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, {
			force: true,
			recursive: true,
		})
	}
})

describe('gate:pipeline-in-sync', () => {
	it('passes when turystack-pipeline check exits 0', async () => {
		const result = await pipelineInSync.run(
			contextOf(project('echo "pipeline in sync"; exit 0'), APPLICATION),
		)

		expect(result.state).toBe('pass')
	})

	it('reports every line turystack-pipeline check printed when it exits 1, filed by path', async () => {
		const result = await pipelineInSync.run(
			contextOf(
				project(
					[
						'echo ".github/workflows/pull-request.yml: differs from pipeline/pipeline.ts from line 40 — never edit it by hand"',
						'echo "apps/partner: has no pipeline — add it to pipeline/pipeline.ts"',
						'echo ".github/workflows/deploy.yml: not generated — every workflow comes from pipeline/pipeline.ts; declare what it runs there and delete this file"',
						'echo "domains/order: its package.json has no test:coverage script"',
						'echo "infra/infra.ts: apps/partner (spa) is not deployed — add it as sites: { <name>: site({ … }) }"',
						'exit 1',
					].join('\n'),
				),
				APPLICATION,
			),
		)

		expect(result.state).toBe('fail')
		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.rule,
			]),
		).toEqual([
			[
				'.github/workflows/pull-request.yml',
				'ARC-TOP-9',
			],
			[
				'apps/partner',
				'ARC-TOP-9',
			],
			[
				'.github/workflows/deploy.yml',
				'ARC-TOP-9',
			],
			[
				'domains/order',
				'ARC-TOP-9',
			],
			[
				'infra/infra.ts',
				'ARC-TOP-10',
			],
		])
	})

	it('fails on a silent non-zero exit too, rather than reading it as clean', async () => {
		const result = await pipelineInSync.run(
			contextOf(project('exit 3'), APPLICATION),
		)

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.message).toBe(
			'turystack-pipeline check exited 3',
		)
	})

	it('reads stderr when stdout is empty, without Node warnings', async () => {
		const result = await pipelineInSync.run(
			contextOf(
				project(
					[
						'echo "(node:1) ExperimentalWarning: Type Stripping is an experimental feature" >&2',
						'echo "pipeline/pipeline.ts is not a valid declaration:" >&2',
						'exit 1',
					].join('\n'),
				),
				APPLICATION,
			),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			'pipeline/pipeline.ts is not a valid declaration:',
		])
	})

	it('fails when the generator is not installed', async () => {
		const result = await pipelineInSync.run(contextOf(project(), APPLICATION))

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.message).toContain('not installed')
	})

	it('skips a repository with neither apps nor a declaration', async () => {
		const result = await pipelineInSync.run(
			contextOf(project(), [
				'src/index.ts',
			]),
		)

		expect(result.state).toBe('skipped')
	})
})
