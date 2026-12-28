import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { writeOperationEffects } from '@/checks/write-operation-effects.js'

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

const MEMBER_SPEC = 'apps/api/openapi/member.json'
const CHECKOUT_SPEC = 'apps/api/openapi/checkout.json'
const ASYNCAPI = 'apps/blueprint/public/asyncapi/events.json'
const CATALOGUE = 'packages/database/src/database.enums.ts'
const PAGE = 'apps/blueprint/content/domains/audit/coverage.mdx'

const MEMBER = JSON.stringify(
	{
		openapi: '3.1.0',
		paths: {
			'/account': {
				delete: {
					operationId: 'deleteAccount',
				},
				get: {
					operationId: 'getAccount',
				},
			},
			'/sessions': {
				post: {
					operationId: 'signIn',
				},
			},
		},
	},
	null,
	2,
)

const CHECKOUT = JSON.stringify(
	{
		openapi: '3.1.0',
		paths: {
			'/account': {
				delete: {
					operationId: 'deleteAccount',
				},
			},
		},
	},
	null,
	2,
)

const EVENTS = JSON.stringify({
	asyncapi: '3.0.0',
	channels: {
		session_created: {
			address: 'iam.session_created',
		},
		user_deleted: {
			address: 'iam.user_deleted',
			title: 'iam.user_deleted',
		},
	},
})

const ACTIONS =
	"export const AUDIT_EVENT_ACTIONS = [\n  // IAM ['not', 'an', 'action']\n  'user_deleted',\n  \"session_created\",\n] as const\n"

const COVERED =
	'| Operação | Audiences | Auditoria | Evento |\n|---|---|---|---|'
const OUT = '| Operação | Audiences | Motivo | Evento |\n|---|---|---|---|'

function page(...lines: string[]): string {
	return [
		'---',
		'title: Cobertura por operação',
		'description: x',
		'---',
		'',
		...lines,
		'',
	].join('\n')
}

const CLEAN_PAGE = page(
	'## Cobertas',
	'',
	COVERED,
	'| `deleteAccount` | `checkout` · `member` | `user_deleted` | `iam.user_deleted` |',
	'',
	'## Fora',
	'',
	OUT,
	'| `signIn` | `member` | Autenticação: a sessão é registrada pelo evento. | `iam.session_created` |',
)

function project(overrides: Project = {}): Project {
	return {
		[ASYNCAPI]: EVENTS,
		[CATALOGUE]: ACTIONS,
		[CHECKOUT_SPEC]: CHECKOUT,
		[MEMBER_SPEC]: MEMBER,
		[PAGE]: CLEAN_PAGE,
		...overrides,
	}
}

async function run(files: Project) {
	return writeOperationEffects.run(contextOf(files))
}

async function findings(files: Project) {
	return (await run(files)).violations.map((violation) => [
		violation.file,
		violation.line,
		violation.message.split(' — ')[0],
	])
}

describe('gate:write-operation-effects (DOC-15)', () => {
	it('passes when every write operation has its row', async () => {
		const result = await run(project())

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
		expect(result.summary).toBe('3 write operation(s) inspected')
	})

	it('reports a write operation with no row, naming audience, method, path and operationId', async () => {
		const result = await run(
			project({
				[PAGE]: page(
					COVERED,
					'| `deleteAccount` | `member` | `user_deleted` | `iam.user_deleted` |',
					'',
					OUT,
					'| `signIn` | `member` | Autenticação. | `iam.session_created` |',
				),
			}),
		)

		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.line,
				violation.rule,
			]),
		).toEqual([
			[
				CHECKOUT_SPEC,
				6,
				'DOC-15',
			],
		])
		expect(result.violations[0].message).toContain(
			'`checkout` DELETE /account (`deleteAccount`) is a write operation with no row',
		)
		expect(result.violations[0].message).toContain(
			'| Operação | Audiences | Motivo | Evento |',
		)
	})

	it('reports a stale row and an audience the operation does not have', async () => {
		expect(
			await findings(
				project({
					[PAGE]: `${CLEAN_PAGE}| \`getAccount\` | \`member\` | Leitura. | — |\n| \`renameAccount\` | \`console\` | Removida. | — |\n`,
				}),
			),
		).toEqual([
			[
				PAGE,
				17,
				'`getAccount` is no write operation (POST, PUT, PATCH or DELETE) of any OpenAPI document',
			],
			[
				PAGE,
				18,
				'`renameAccount` is no write operation (POST, PUT, PATCH or DELETE) of any OpenAPI document',
			],
		])

		expect(
			await findings(
				project({
					[PAGE]: CLEAN_PAGE.replace(
						'| `signIn` | `member` |',
						'| `signIn` | `member` · `checkout` |',
					),
				}),
			),
		).toEqual([
			[
				PAGE,
				16,
				'`signIn` is no write operation of the `checkout` audience (it is one of `member`)',
			],
		])
	})

	it('reports the same operation and audience declared twice', async () => {
		expect(
			await findings(
				project({
					[PAGE]: `${CLEAN_PAGE}\n${COVERED}\n| \`signIn\` | \`member\` | \`session_created\` | \`iam.session_created\` |\n`,
				}),
			),
		).toEqual([
			[
				PAGE,
				20,
				`\`member\` \`signIn\` is declared twice`,
			],
		])
	})

	it('reports an audit action outside the catalogue and an event outside the AsyncAPI document', async () => {
		expect(
			await findings(
				project({
					[PAGE]: CLEAN_PAGE.replace(
						'| `user_deleted` | `iam.user_deleted` |',
						'| `user_deleted` · `account_deleted` | `iam.user_deleted` · `iam.account_deleted` |',
					),
				}),
			),
		).toEqual([
			[
				PAGE,
				10,
				'`deleteAccount` names audit action `account_deleted`, which the audit catalogue does not declare',
			],
			[
				PAGE,
				10,
				'`deleteAccount` names event `iam.account_deleted`, which apps/blueprint/public/asyncapi/events.json does not declare',
			],
		])
	})

	it('reads defineAuditAction in both spellings, and no test file', async () => {
		const result = await run(
			project({
				[CATALOGUE]: '',
				'domains/audit/src/audit.catalogue.test.ts':
					"defineAuditAction('session_created')",
				'domains/audit/src/audit.catalogue.ts':
					'export const a = defineAuditAction(\'user_deleted\', {})\nexport const b = defineAuditAction({\n  action: "session_created",\n})\n',
			}),
		)

		expect(result.violations).toEqual([])

		expect(
			await findings(
				project({
					[CATALOGUE]: '',
					'domains/audit/src/audit.catalogue.test.ts':
						"defineAuditAction('user_deleted')",
					'domains/audit/src/audit.catalogue.ts':
						"export const b = defineAuditAction({ action: 'session_created' })",
				}),
			),
		).toEqual([
			[
				PAGE,
				10,
				'`deleteAccount` names audit action `user_deleted`, which the audit catalogue does not declare',
			],
		])
	})

	it('refuses `—` as the event of a covered row, and an empty audit action', async () => {
		expect(
			await findings(
				project({
					[PAGE]: CLEAN_PAGE.replace(
						'| `user_deleted` | `iam.user_deleted` |',
						'| — | — |',
					),
				}),
			),
		).toEqual([
			[
				PAGE,
				10,
				'`deleteAccount` is covered with no audit action',
			],
			[
				PAGE,
				10,
				'`deleteAccount` is covered with `—` as its event',
			],
		])
	})

	it('accepts `—` as the event of an out row', async () => {
		const result = await run(
			project({
				[PAGE]: CLEAN_PAGE.replace('| `iam.session_created` |', '| — |'),
			}),
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('refuses an out row with no reason', async () => {
		expect(
			await findings(
				project({
					[PAGE]: CLEAN_PAGE.replace(
						'| Autenticação: a sessão é registrada pelo evento. |',
						'| — |',
					),
				}),
			),
		).toEqual([
			[
				PAGE,
				16,
				'`signIn` is out with no reason',
			],
		])

		expect(
			await findings(
				project({
					[PAGE]: CLEAN_PAGE.replace(
						'| Autenticação: a sessão é registrada pelo evento. |',
						'|  |',
					),
				}),
			),
		).toEqual([
			[
				PAGE,
				16,
				'`signIn` is out with no reason',
			],
		])
	})

	it('asks nothing of a project created without audit, and everything of one that said yes', async () => {
		const withAnswer = (audit: string) => {
			const files = project({
				'.turystack/create.json': JSON.stringify({
					audit,
				}),
			})

			delete files[CATALOGUE]

			return files
		}

		expect(await findings(withAnswer('no'))).toEqual([])
		expect(await findings(withAnswer('yes'))).not.toEqual([])
	})

	it('reports one finding when the project has no audit catalogue, and one when it has no AsyncAPI document', async () => {
		const files = project()

		delete files[CATALOGUE]
		delete files[ASYNCAPI]

		expect(await findings(files)).toEqual([
			[
				'.',
				undefined,
				'the project has 3 write operation(s) and no audit catalogue',
			],
			[
				ASYNCAPI,
				undefined,
				'is missing',
			],
		])
	})

	it('accepts names wrapped in markdown links', async () => {
		const result = await run(
			project({
				[PAGE]: CLEAN_PAGE.replace(
					'| `iam.user_deleted` |',
					'| [`iam.user_deleted`](/events/iam/user-deleted) |',
				).replace(
					'| `deleteAccount` | `checkout` · `member` |',
					'| [`deleteAccount`](/api-reference/member/delete-account) | `checkout` · `member` |',
				),
			}),
		)

		expect(result.violations).toEqual([])
	})

	it('does not read a table inside fenced code', async () => {
		expect(
			await findings(
				project({
					[PAGE]: `${CLEAN_PAGE}\n\`\`\`mdx\n${COVERED}\n| \`ghostOperation\` | \`member\` | \`nope\` | — |\n\`\`\`\n`,
				}),
			),
		).toEqual([])

		const onlyFenced = await findings(
			project({
				[PAGE]: page('```mdx', CLEAN_PAGE, '```'),
			}),
		)

		expect(onlyFenced.map((finding) => finding[2])).toEqual([
			'`checkout` DELETE /account (`deleteAccount`) is a write operation with no row',
			'`member` DELETE /account (`deleteAccount`) is a write operation with no row',
			'`member` POST /sessions (`signIn`) is a write operation with no row',
		])
	})

	it('passes vacuously with no OpenAPI write operation', async () => {
		const result = await run({
			[PAGE]: CLEAN_PAGE,
			'apps/api/openapi/public.json': JSON.stringify({
				paths: {
					'/health': {
						get: {
							operationId: 'health',
						},
					},
				},
			}),
			'apps/blueprint/public/openapi/member.json': MEMBER,
		})

		expect(result.state).toBe('skipped')
		expect(result.violations).toEqual([])
		expect(result.summary).toBe('no write operation(s) to inspect')
	})

	it('fails on an OpenAPI document it cannot read, even with no write operation', async () => {
		const result = await run({
			[MEMBER_SPEC]: '{ not json',
		})

		expect(result.state).toBe('fail')
		expect(result.violations.map((violation) => violation.file)).toEqual([
			MEMBER_SPEC,
		])
	})

	it('reports a malformed cell instead of guessing', async () => {
		expect(
			await findings(
				project({
					[PAGE]: CLEAN_PAGE.replace(
						'| `signIn` | `member` |',
						'| signIn | `member` |',
					),
				}),
			),
		).toEqual([
			[
				PAGE,
				16,
				'the Operação cell "signIn" is not one backticked operationId (`deleteAccount`)',
			],
			[
				MEMBER_SPEC,
				14,
				'`member` POST /sessions (`signIn`) is a write operation with no row',
			],
		])
	})
})

describe('write-operation-effects · a cell that declares nothing', () => {
	const COVERED_ROW =
		'| `deleteAccount` | `checkout` · `member` | `user_deleted` | `iam.user_deleted` |'
	const OUT_ROW =
		'| `signIn` | `member` | Autenticação: a sessão é registrada pelo evento. | `iam.session_created` |'

	it.each([
		[
			'a row with a cell missing',
			COVERED_ROW,
			'| `deleteAccount` | `checkout` · `member` | `user_deleted` |',
			'has 3 cell(s), not 4',
		],
		[
			'an audience without its backticks',
			COVERED_ROW,
			'| `deleteAccount` | member | `user_deleted` | `iam.user_deleted` |',
			'the Audiences cell "member" is not backticked audiences',
		],
		[
			'no audience',
			COVERED_ROW,
			'| `deleteAccount` | | `user_deleted` | `iam.user_deleted` |',
			'the Audiences cell "" is not backticked audiences',
		],
		[
			'an audit action without its backticks',
			COVERED_ROW,
			'| `deleteAccount` | `checkout` · `member` | user_deleted | `iam.user_deleted` |',
			'the Auditoria cell "user_deleted" is not backticked audit actions',
		],
		[
			'no audit action',
			COVERED_ROW,
			'| `deleteAccount` | `checkout` · `member` | — | `iam.user_deleted` |',
			'is covered with no audit action',
		],
		[
			'a covered row whose event is —',
			COVERED_ROW,
			'| `deleteAccount` | `checkout` · `member` | `user_deleted` | — |',
			'is covered with `—` as its event',
		],
		[
			'a covered row with no event',
			COVERED_ROW,
			'| `deleteAccount` | `checkout` · `member` | `user_deleted` | |',
			'is covered with no event — name the domain event',
		],
		[
			'a covered row whose event has no backticks',
			COVERED_ROW,
			'| `deleteAccount` | `checkout` · `member` | `user_deleted` | iam.user_deleted |',
			'is not backticked event names separated by ` · `',
		],
		[
			'an out row whose event has no backticks',
			OUT_ROW,
			'| `signIn` | `member` | Autenticação. | iam.session_created |',
			'separated by ` · `, nor `—`',
		],
		[
			'an out row with no event',
			OUT_ROW,
			'| `signIn` | `member` | Autenticação. | |',
			'has an empty Evento cell',
		],
		[
			'an out row with no reason',
			OUT_ROW,
			'| `signIn` | `member` | - | `iam.session_created` |',
			'is out with no reason',
		],
	])('refuses %s', async (_, row, written, text) => {
		const result = await writeOperationEffects.run(
			contextOf(
				project({
					[PAGE]: CLEAN_PAGE.replace(row, written),
				}),
			),
		)

		expect(
			result.violations.filter(({ message }) => message.includes(text)),
		).toHaveLength(1)
	})

	it('reads no other table of the page, nor a header without its separator', async () => {
		expect(
			await findings(
				project({
					[PAGE]: `${CLEAN_PAGE}\n| Nome | Valor |\n|---|---|\n| a | b |\n\n${COVERED.split('\n')[0]}\nOperação`,
				}),
			),
		).toEqual([])
	})
})

describe('write-operation-effects · the catalogues it reads', () => {
	it('takes an action from defineAuditAction, by its name or by its action option', async () => {
		expect(
			await findings(
				project({
					[CATALOGUE]:
						"defineAuditAction(\n  'user_deleted', {})\ndefineAuditAction({ action: 'session_created' })\ndefineAuditAction({ label })\ndefineAuditAction(NAME)\ndefineAuditAction({ action: NAME })",
				}),
			),
		).toEqual([])
	})

	it('has no catalogue in a list that never closes', async () => {
		const result = await writeOperationEffects.run(
			contextOf(
				project({
					[CATALOGUE]: "export const AUDIT_EVENT_ACTIONS = ['user_deleted'",
				}),
			),
		)

		expect(result.violations.map(({ message }) => message)).toEqual([
			expect.stringContaining('and no audit catalogue'),
		])
	})

	it('takes an event from the address of a channel, or from its title', async () => {
		expect(
			await findings(
				project({
					[ASYNCAPI]: JSON.stringify({
						channels: {
							broken: null,
							session_created: {
								title: 'iam.session_created',
							},
							unnamed: {},
							user_deleted: {
								address: 'iam.user_deleted',
							},
						},
					}),
				}),
			),
		).toEqual([])
	})

	it('has no event in a document that declares no channel', async () => {
		const result = await writeOperationEffects.run(
			contextOf(
				project({
					[ASYNCAPI]: '{}',
				}),
			),
		)

		expect(result.violations.map(({ message }) => message)).toEqual([
			expect.stringContaining('names event `iam.user_deleted`'),
			expect.stringContaining('names event `iam.session_created`'),
		])
	})

	it('has no write to judge in a document with no path, or whose path is no object', async () => {
		for (const document of [
			'{}',
			'{ "paths": { "/account": null } }',
		]) {
			const result = await writeOperationEffects.run(
				contextOf({
					[MEMBER_SPEC]: document,
				}),
			)

			expect(result.state).toBe('skipped')
		}
	})
})
