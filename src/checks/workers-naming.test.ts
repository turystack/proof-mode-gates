import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	domainCodes,
	HANDLER_NAME_MAX_LENGTH,
	handlerNameLength,
	handlerNameProblem,
	workersHandlerName,
} from '@/checks/workers-naming.js'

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

function manifest(domainCodes?: unknown): string {
	return JSON.stringify({
		name: 'bookingshop',
		...(domainCodes !== undefined && {
			turystack: {
				domainCodes,
			},
		}),
	})
}

describe('PRJ-17 · a workers handler is named by its intent, at most 25 characters', () => {
	it('reads the name off the entry, under any folder of the app', () => {
		expect(
			workersHandlerName(
				'apps/workers/src/domains/billing/expire-checkout-sessions.handler.ts',
			),
		).toBe('expire-checkout-sessions')
		expect(
			workersHandlerName(
				'apps/workers/src/notifications/send-notification.handler.ts',
			),
		).toBe('send-notification')
		expect(workersHandlerName('apps/api/src/x.handler.ts')).toBeUndefined()
	})

	it('accepts a kebab-case name of exactly 25 characters', () => {
		expect(HANDLER_NAME_MAX_LENGTH).toBe(25)
		expect(handlerNameProblem('a'.repeat(25))).toBeUndefined()
		expect(handlerNameProblem('expire-checkout-sessions')).toBeUndefined()
	})

	it.each([
		[
			'decline-undecided-participants',
			'30 characters',
		],
		[
			'checkout-session-expiration',
			'27 characters',
		],
		[
			'ExpireInvitations',
			'not kebab-case',
		],
		[
			'expire--invitations',
			'not kebab-case',
		],
		[
			'expire_invitations',
			'not kebab-case',
		],
	])('refuses %s: %s', (name, why) => {
		expect(handlerNameProblem(name)).toContain(why)
	})

	it('names the file of each handler over the cap, and leaves tests out', async () => {
		const result = await handlerNameLength.run(
			contextOf({
				'apps/workers/src/domains/billing/expire-checkout-sessions.handler.ts':
					'',
				'apps/workers/src/domains/event/decline-undecided-participants.handler.test.ts':
					'',
				'apps/workers/src/domains/event/decline-undecided-participants.handler.ts':
					'',
				'apps/workers/src/notifications/send-notification.handler.ts': '',
			}),
		)

		expect(result.state).toBe('fail')
		expect(result.violations.map((violation) => violation.file)).toEqual([
			'apps/workers/src/domains/event/decline-undecided-participants.handler.ts',
		])
		expect(result.summary).toBe('1 finding(s) across 3 workers handler file(s)')
	})

	it('skips a project with no workers handler', async () => {
		const result = await handlerNameLength.run(
			contextOf({
				'apps/api/src/main.ts': '',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('PRJ-17 · every domain has a 3-letter code of its own', () => {
	const packages = {
		'domains/billing-catalog/package.json': '{}',
		'domains/billing/package.json': '{}',
		'domains/iam/package.json': '{}',
	}

	it('passes a code per domain, each its own', async () => {
		const result = await domainCodes.run(
			contextOf({
				...packages,
				'package.json': manifest({
					billing: 'bil',
					'billing-catalog': 'cat',
					iam: 'iam',
				}),
			}),
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
		expect(result.summary).toBe('3 domain package(s) inspected')
	})

	it('names each domain without a code, when nothing is declared', async () => {
		const result = await domainCodes.run(
			contextOf({
				...packages,
				'package.json': manifest(),
			}),
		)

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'domains/billing/package.json',
			'domains/billing-catalog/package.json',
			'domains/iam/package.json',
		])
	})

	it('refuses a malformed code, a shared code, a library consumer’s code and a code of no domain', async () => {
		const result = await domainCodes.run(
			contextOf({
				...packages,
				'domains/notification/package.json': '{}',
				'package.json': manifest({
					billing: 'bil',
					'billing-catalog': 'bil',
					iam: 'IAM',
					notification: 'ntf',
					spot: 'spt',
				}),
			}),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([
			'turystack.domainCodes gives "bil" to billing and to billing-catalog — a code names one domain, or two of them share every AWS name',
			'turystack.domainCodes.iam is "IAM" — three lowercase letters, the domain\'s rule id prefix lowercased (BIL → bil)',
			'turystack.domainCodes gives "ntf" to the library consumer notifications/ and to notification — a code names one domain, or two of them share every AWS name',
			'turystack.domainCodes declares a code for spot, and no package of domains/ is named spot — remove it, or name the folder it belongs to',
		])
		expect(
			result.violations.every((violation) => violation.rule === 'PRJ-17'),
		).toBe(true)
	})

	it('refuses a declaration that is not a map', async () => {
		const result = await domainCodes.run(
			contextOf({
				...packages,
				'package.json': manifest([
					'bil',
				]),
			}),
		)

		expect(result.violations).toEqual([
			{
				file: 'package.json',
				message:
					'turystack.domainCodes is not a map of each domain to its 3-letter code',
				rule: 'PRJ-17',
			},
		])
	})

	it('skips a project without domains', async () => {
		const result = await domainCodes.run(
			contextOf({
				'package.json': manifest(),
			}),
		)

		expect(result.state).toBe('skipped')
	})
})
