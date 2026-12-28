import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { accessLog } from '@/checks/observability.js'

function contextOf(files: Record<string, string>): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

describe('gate:access-log', () => {
	it('names each way a project doubles or drops the access line', async () => {
		const result = await accessLog.run(
			contextOf({
				'apps/api/src/logging/access.middleware.ts':
					"import { Injectable } from '@nestjs/common'\n\nresponse.once('finish', () => logger.info(request.originalUrl))\n",
				'apps/api/src/main.ts':
					"import { NestFactory } from '@nestjs/core'\nimport morgan from 'morgan'\n\nconst app = await NestFactory.create(AppModule)\n",
			}),
		)

		expect(result.state).toBe('fail')
		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.line,
				violation.rule,
			]),
		).toEqual([
			[
				'apps/api/src/logging/access.middleware.ts',
				3,
				'TEL-5',
			],
			[
				'apps/api/src/main.ts',
				2,
				'TEL-5',
			],
			[
				'apps/api/src/main.ts',
				4,
				'TEL-5',
			],
		])
	})

	it('reads only backend sources, and never a test', async () => {
		const result = await accessLog.run(
			contextOf({
				'apps/api/src/main.e2e.test.ts':
					"import { NestFactory } from '@nestjs/core'\nawait NestFactory.create(AppModule)\n",
				'apps/console/src/upload.ts':
					"xhr.upload.on('finish', () => setDone(true))\n",
			}),
		)

		expect(result.state).toBe('skipped')
	})
})
