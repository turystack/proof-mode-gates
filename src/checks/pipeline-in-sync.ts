import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'

const DECLARATION = 'pipeline/pipeline.ts'
const PIPELINE_BINARY = 'node_modules/.bin/turystack-pipeline'
const RULE = 'ARC-TOP-9'
/** The deploy half: every deployable app has its entry in `infra/infra.ts`. */
const INFRA_RULE = 'ARC-TOP-10'
const INFRA_FILE = 'infra/infra.ts'

/**
 * The exit code and what `turystack-pipeline check` reported: its findings
 * are on stdout, one per line; stderr holds why it could not check at all,
 * and is read only when stdout is empty. Node's own warnings (type stripping
 * is still announced as experimental on Node 22) are not findings.
 */
function runCheck(workingDirectory: string): Promise<{
	code: number
	output: string
}> {
	return new Promise((resolve) => {
		execFile(
			join(workingDirectory, PIPELINE_BINARY),
			[
				'check',
			],
			{
				cwd: workingDirectory,
				maxBuffer: 4 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				const code =
					error && typeof error.code === 'number' ? error.code : error ? 1 : 0

				const reported = stdout.trim()
					? stdout
					: stderr
							.split('\n')
							.filter(
								(line) => !/ExperimentalWarning|--trace-warnings/.test(line),
							)
							.join('\n')

				resolve({
					code,
					output: reported,
				})
			},
		)
	})
}

/**
 * `ARC-TOP-9` — the workflows are generated from `pipeline/pipeline.ts`, and
 * every project folder has its pipeline. `ARC-TOP-10` — every deployable app
 * has its entry in `infra/infra.ts`, and every entry an app: the same command
 * says it, on lines filed under `infra/infra.ts`.
 *
 * The comparison is `turystack-pipeline check`'s, not a second copy of it
 * here: it renders the declaration with the version of the generator the
 * repository installed and compares byte for byte, which no reading of the
 * files could do. This check makes that verdict part of the report, and adds
 * what the command cannot say about itself — a repository with apps and no
 * declaration, or without the generator installed. A repository with
 * neither apps nor a declaration is not an application and is skipped.
 */
export const pipelineInSync: Check = {
	id: 'pipeline-in-sync',
	rules: [
		RULE,
		INFRA_RULE,
	],
	async run(context: CheckContext) {
		const hasApps = context.files.some((file) =>
			/^apps\/[^/]+\/package\.json$/.test(file),
		)
		const declared = context.files.includes(DECLARATION)
		const violations: Violation[] = []

		if (!hasApps && !declared) {
			return conclude('pipeline-in-sync', violations, 0, 'pipeline')
		}

		if (!declared) {
			violations.push({
				file: DECLARATION,
				message:
					'the repository has apps and no pipeline declaration — every Turystack repository declares its workflows in pipeline/pipeline.ts',
				rule: RULE,
			})

			// The pipeline's check says this once it can run; without a
			// declaration it never does, so the gate says it here.
			if (!context.files.includes(INFRA_FILE)) {
				violations.push({
					file: INFRA_FILE,
					message:
						'the repository has apps and no infra declaration — every deployable app is deployed from infra/infra.ts',
					rule: INFRA_RULE,
				})
			}

			return conclude('pipeline-in-sync', violations, 1, 'pipeline')
		}

		const installed = existsSync(
			join(context.workingDirectory, PIPELINE_BINARY),
		)

		if (!installed) {
			violations.push({
				file: DECLARATION,
				message:
					'turystack-pipeline is not installed — add @turystack/pipeline to the root devDependencies',
				rule: RULE,
			})

			return conclude('pipeline-in-sync', violations, 1, 'pipeline')
		}

		const { code, output } = await runCheck(context.workingDirectory)

		if (code !== 0) {
			const lines = output
				.split('\n')
				.map((line) => line.trim())
				.filter(Boolean)

			for (const line of lines.length > 0
				? lines
				: [
						`turystack-pipeline check exited ${code}`,
					]) {
				const path =
					/^([\w.@/-]+\.(?:ya?ml|ts)|(?:apps|domains|packages)\/[\w.-]+): /.exec(
						line,
					)

				const file = path?.[1] ?? DECLARATION

				violations.push({
					file,
					message: line,
					rule: file === INFRA_FILE ? INFRA_RULE : RULE,
				})
			}
		}

		return conclude('pipeline-in-sync', violations, 1, 'pipeline')
	},
}
