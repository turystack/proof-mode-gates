import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { docsReferenceInSync } from '@/checks/docs-reference-in-sync.js'

type Project = Record<string, string>

function contextOf(files: Project): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

const SPEC = JSON.stringify({
	openapi: '3.1.0',
	paths: {
		'/members': {
			get: {
				operationId: 'listMembers',
			},
		},
	},
})

const CONTENT = 'apps/blueprint/content'

const SYNCED: Project = {
	'apps/api/openapi/console.json': SPEC,
	'apps/blueprint/public/api-reference.json': JSON.stringify({
		paths: {
			'/api/v1/console/members': {
				get: {
					operationId: 'console.listMembers',
				},
			},
		},
	}),
	'apps/blueprint/public/openapi/console.json': SPEC,
	[`${CONTENT}/api-reference/console/member/console-list-members.mdx`]:
		'<ApiReference operation="console.listMembers" spec="/api-reference.json" />\n',
	'apps/blueprint/public/asyncapi/events.json': JSON.stringify({
		channels: {
			invitation_created: {
				address: 'iam.invitation_created',
			},
		},
	}),
	[`${CONTENT}/events/iam/invitation-created.mdx`]:
		'<ApiReference channel="invitation_created" spec="/asyncapi/events.json" />\n',
	[`${CONTENT}/events/index.mdx`]:
		'| [`iam.invitation_created`](/events/iam/invitation-created) | IAM | Ninguém ainda. |\n',
	'packages/events/package.json': '{}',
}

async function findings(files: Project): Promise<string[]> {
	const result = await docsReferenceInSync.run(contextOf(files))

	return result.violations.map(
		(violation) => `${violation.file}: ${violation.message}`,
	)
}

describe('gate:docs-reference-in-sync', () => {
	it('expects no copy of an audience declared ahead of its routes', async () => {
		expect(
			await findings({
				...SYNCED,
				'apps/api/openapi/webhooks.json': JSON.stringify({
					openapi: '3.0.0',
					paths: {},
				}),
			}),
		).toEqual([])
	})

	it('passes a blueprint as api:generate left it', async () => {
		const result = await docsReferenceInSync.run(contextOf(SYNCED))

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('skips a repository without the blueprint', async () => {
		const result = await docsReferenceInSync.run(
			contextOf({
				'apps/api/openapi/console.json': SPEC,
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('reads a CRLF copy as the same spec', async () => {
		expect(
			await findings({
				...SYNCED,
				'apps/api/openapi/console.json': `${SPEC}\n`,
				'apps/blueprint/public/openapi/console.json': `${SPEC}\r\n`,
			}),
		).toEqual([])
	})

	it('fails a copy that differs from the API and an audience no app writes', async () => {
		const found = await findings({
			...SYNCED,
			'apps/blueprint/public/openapi/console.json': SPEC.replace(
				'"/members"',
				'"/people"',
			),
			'apps/blueprint/public/openapi/public.json': JSON.stringify({
				paths: {},
			}),
		})

		expect(found).toEqual([
			expect.stringMatching(
				/^apps\/blueprint\/public\/openapi\/console\.json: differs from apps\/api\/openapi\/console\.json/u,
			),
			expect.stringMatching(
				/^apps\/blueprint\/public\/openapi\/public\.json: is an audience no app writes/u,
			),
		])
	})

	it('fails an API spec the blueprint has no copy of', async () => {
		const found = await findings({
			...SYNCED,
			'apps/api/openapi/auth.json': JSON.stringify({
				paths: {
					'/sign-in': {
						post: {
							operationId: 'signIn',
						},
					},
				},
			}),
		})

		expect(found).toEqual([
			expect.stringMatching(
				/^apps\/blueprint\/public\/openapi\/auth\.json: is missing/u,
			),
		])
	})

	it('fails an operation without its page, a page of a gone operation and a stale merged reference', async () => {
		const found = await findings({
			...SYNCED,
			'apps/blueprint/public/api-reference.json': '{}',
			[`${CONTENT}/api-reference/console/member/console-list-members.mdx`]:
				'<ApiReference operation="invitation_create" spec="/api-reference.json" />\n',
		})

		expect(found).toEqual([
			expect.stringContaining(
				'console-list-members.mdx: shows operation "invitation_create"',
			),
			expect.stringContaining(
				'apps/blueprint/content/api-reference/console/: operation "console.listMembers" of apps/blueprint/public/openapi/console.json has no page',
			),
			expect.stringContaining(
				'apps/blueprint/public/api-reference.json: lacks operation "console.listMembers"',
			),
		])
	})

	it('fails an event without its page, a page of a gone event and an Overview that misses one', async () => {
		const found = await findings({
			...SYNCED,
			'apps/blueprint/public/asyncapi/events.json': JSON.stringify({
				channels: {
					invitation_created: {
						address: 'iam.invitation_created',
					},
					invitation_revoked: {
						title: 'iam.invitation_revoked',
					},
				},
			}),
			[`${CONTENT}/events/iam/member-invited.mdx`]:
				'<ApiReference channel="member_invited" spec="/asyncapi/events.json" />\n',
		})

		expect(found).toEqual([
			expect.stringContaining(
				'member-invited.mdx: shows event channel "member_invited"',
			),
			expect.stringContaining(
				'apps/blueprint/content/events/: event "iam.invitation_revoked" has no page',
			),
			expect.stringContaining(
				'apps/blueprint/content/events/index.mdx: does not list event "iam.invitation_revoked"',
			),
		])
	})

	it('fails a project whose events package wrote no AsyncAPI document', async () => {
		const withoutDocument = Object.fromEntries(
			Object.entries(SYNCED).filter(
				([file]) => file !== 'apps/blueprint/public/asyncapi/events.json',
			),
		)
		const found = await findings(withoutDocument)

		expect(found).toContainEqual(
			expect.stringMatching(
				/^apps\/blueprint\/public\/asyncapi\/events\.json: is missing/u,
			),
		)
		expect(found).toContainEqual(
			expect.stringContaining('shows event channel "invitation_created"'),
		)
	})

	it('fails a copy, a reference and an events document that hold no JSON object', async () => {
		const found = await findings({
			...SYNCED,
			'apps/blueprint/public/asyncapi/events.json': '[]',
			'apps/blueprint/public/openapi/console.json': '<html>',
		})

		expect(found).toContain(
			'apps/blueprint/public/openapi/console.json: is not a JSON object — docs:sync cannot read it',
		)
		expect(found).toContain(
			'apps/blueprint/public/asyncapi/events.json: is not a JSON object — docs:sync cannot read it',
		)
	})

	it('asks for every operation in a merged reference that is missing', async () => {
		const { 'apps/blueprint/public/api-reference.json': _reference, ...rest } =
			SYNCED

		expect(await findings(rest)).toEqual([
			expect.stringContaining(
				'apps/blueprint/public/api-reference.json: lacks operation "console.listMembers"',
			),
		])
	})

	it('names an event by its key when its channel says nothing better', async () => {
		const found = await findings({
			...SYNCED,
			'apps/blueprint/public/asyncapi/events.json': JSON.stringify({
				channels: {
					invitation_created: {
						address: 'iam.invitation_created',
					},
					member_joined: {
						address: '',
					},
					member_left: null,
				},
			}),
		})

		expect(found).toEqual(
			expect.arrayContaining([
				expect.stringContaining('event "member_left" has no page'),
				expect.stringContaining('event "member_joined" has no page'),
			]),
		)
	})
})
