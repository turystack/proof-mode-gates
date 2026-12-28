import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	handlerSchema,
	idempotencyFingerprint,
} from '@/checks/backend-events.js'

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

const USE_CASE = 'domains/sales/src/use-cases/cancel-order.use-case.ts'

describe('idempotency-fingerprint · IDP-4, a key derived from the inputs', () => {
	it.each([
		'randomUUID()',
		'uuidv7()',
		"generateId('idk')",
		'String(Date.now())',
	])('refuses a key of %s', async (value) => {
		const result = await idempotencyFingerprint.run(
			contextOf({
				[USE_CASE]: `const idempotencyKey = ${value}`,
			}),
		)

		expect(result.violations.map((violation) => violation.rule)).toEqual([
			'IDP-4',
		])
	})

	it('accepts a key derived from the operation inputs', async () => {
		const result = await idempotencyFingerprint.run(
			contextOf({
				// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
				[USE_CASE]: 'const idempotencyKey = `cancel:${input.order_id}`',
			}),
		)

		expect(result.violations).toEqual([])
	})
})

describe('handler-schema · BGH-2, a message is parsed before it is trusted', () => {
	const HANDLER = 'apps/workers/src/domains/sales/order-created.handler.ts'

	it('points at the file when no handler class is found in it', async () => {
		const result = await handlerSchema.run(
			contextOf({
				[HANDLER]: 'export async function handle(message) { save(message) }',
			}),
		)

		expect(result.violations).toEqual([
			{
				file: HANDLER,
				message: expect.stringMatching(/^never parses its message/),
				rule: 'BGH-2',
			},
		])
	})
})
