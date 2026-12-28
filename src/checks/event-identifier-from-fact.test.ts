import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { eventIdentifierFromFact } from '@/checks/event-identifier-from-fact.js'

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

const USE_CASE =
	'domains/iam/src/use-cases/role/update-role/update-role.use-case.ts'

function publishing(value: string, before = ''): string {
	return `export class UpdateRoleUseCase {\n  async execute(input: UpdateRoleInput) {\n${before}    this.publisherService.publish(RoleUpdated, {\n      ...roleEventDataSchema.parse(updated),\n      identifier: ${value},\n    })\n  }\n}`
}

async function run(source: string, file = USE_CASE) {
	return eventIdentifierFromFact.run(
		contextOf({
			[file]: source,
		}),
	)
}

async function findings(source: string, file = USE_CASE) {
	const result = await run(source, file)

	return result.violations.map((violation) => [
		violation.line,
		violation.message,
	])
}

describe('event-identifier-from-fact', () => {
	it.each([
		[
			'uuidv7()',
			'uuidv7(',
		],
		[
			'randomUUID()',
			'randomUUID(',
		],
		[
			'crypto.randomUUID()',
			'randomUUID',
		],
		[
			'String(Date.now())',
			'Date.now',
		],
		[
			'new Date().toISOString()',
			'newDate(',
		],
		[
			'eventIdentifier(role.role_id, this.clockService.now())',
			'clockService.now(',
		],
		[
			'nanoid()',
			'nanoid(',
		],
		[
			// A row id made by hand is a new value on every retry too.
			"generateId('evt')",
			'generateId(',
		],
	])('refuses %s, naming the token and the line', async (value, token) => {
		const found = await findings(publishing(value))

		expect(found).toHaveLength(1)
		expect(found[0]?.[0]).toBe(5)
		expect(found[0]?.[1]).toContain(`\`${token}`)
		expect(found[0]?.[1]).toContain('eventIdentifier(...)')
	})

	it.each([
		[
			'a random value held by a name',
			publishing('identifier', '    const identifier = uuidv7()\n'),
			'uuidv7(',
		],
		[
			'a random value held by a name the helper receives',
			publishing('eventIdentifier(key)', '    const key = uuidv7()\n'),
			'uuidv7(',
		],
		[
			'one side of a choice',
			publishing(
				'input.retry ? key : role.role_id',
				'    const key = nanoid()\n',
			),
			'nanoid(',
		],
		[
			'a literal',
			publishing("'role-updated'"),
			'is a literal',
		],
		[
			'a join by hand',
			publishing('role.role_id + role.version'),
			'built by hand',
		],
	])('refuses %s', async (_, source, reason) => {
		const found = await findings(source)

		expect(found).toHaveLength(1)
		expect(found[0]?.[1]).toContain(reason)
	})

	it.each([
		[
			'a name the operation received',
			publishing('identifier'),
		],
		[
			'a name that holds itself',
			publishing('key', '    let key = key\n'),
		],
		[
			'a name the helper receives, held from the fact',
			publishing('eventIdentifier(key, key)', '    const key = role.role_id\n'),
		],
		[
			'a choice between two facts',
			publishing('input.previous ? role.previous_id : role.role_id'),
		],
	])('passes %s', async (_, source) => {
		expect((await run(source)).state).toBe('pass')
	})

	it("judges the identifier an event declares, and passes one made of the fact's fields", async () => {
		const file = 'domains/iam/src/events/role-updated.event.ts'
		const declaring = (identifier: string) =>
			`export const RoleUpdated = defineEvent('iam.role.updated', schema, {\n  identifier: ${identifier},\n})`

		expect(
			await findings(declaring('(role) => [role.role_id, Date.now()]'), file),
		).toEqual([
			[
				2,
				expect.stringContaining("the event's identifier uses `Date.now"),
			],
		])
		expect(
			(await run(declaring('(role) => [role.role_id, role.version]'), file))
				.state,
		).toBe('pass')
	})

	it('refuses a random source inside the helper arguments', async () => {
		const found = await findings(
			publishing('eventIdentifier(role.role_id, uuidv7())'),
		)

		expect(found).toHaveLength(1)
		expect(found[0]?.[1]).toContain('random id')
	})

	it('refuses a forbidden source reached through a same-file const', async () => {
		const found = await findings(
			publishing('identifier', '    const identifier = uuidv7()\n'),
		)

		expect(found).toHaveLength(1)
	})

	it.each([
		'eventIdentifier(role.role_id, updated.updated_at)',
		"eventIdentifier(invoice.invoice_id, 'paid')",
		'event.id',
		'input.provider_event_id',
		'created.role_id',
	])('accepts %s', async (value) => {
		const result = await run(publishing(value))

		expect(result.state).toBe('pass')
		expect(result.summary).toBe('1 event identifier(s) inspected')
	})

	it('accepts a shorthand identifier resolved to a same-file const built by the helper', async () => {
		const result = await run(
			publishing(
				'identifier',
				'    const identifier = eventIdentifier(\n      role.role_id,\n      updated.updated_at,\n    )\n',
			),
		)

		expect(result.state).toBe('pass')
	})

	it('refuses a string literal: every occurrence collapses into one key', async () => {
		const found = await findings(publishing("'role-updated'"))

		expect(found).toHaveLength(1)
		expect(found[0]?.[1]).toContain('literal')
	})

	it('refuses a template literal and a hand-made join', async () => {
		expect(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the source under test holds a template literal
			await findings(publishing('`${role.role_id}#${updated.updated_at}`')),
		).toEqual([
			[
				5,
				expect.stringContaining('built by hand'),
			],
		])
		expect(await findings(publishing("role.role_id + '#' + version"))).toEqual([
			[
				5,
				expect.stringContaining('built by hand'),
			],
		])
	})

	it('reads no comment and no string as code', async () => {
		const result = await run(
			publishing(
				'eventIdentifier(role.role_id, updated.updated_at)',
				"    // identifier: uuidv7() was the old way\n    const note = 'identifier: uuidv7()'\n",
			),
		)

		expect(result.state).toBe('pass')
	})

	it('never scans a test, nor a file that is no operation and no handler', async () => {
		const dirty = publishing('uuidv7()')
		const result = await eventIdentifierFromFact.run(
			contextOf({
				'apps/workers/src/domains/iam/sync.handler.test.ts': dirty,
				'domains/iam/src/support/role.publisher.ts': dirty,
				'domains/iam/src/use-cases/role/update-role/update-role.use-case.test.ts':
					dirty,
				'node_modules/@x/dist/thing.handler.ts': dirty,
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('scans background handlers and schedulers: by name and by @Handler(', async () => {
		const dirty = publishing('uuidv7()')
		const result = await eventIdentifierFromFact.run(
			contextOf({
				'apps/workers/src/domains/billing/close-invoices.scheduler.ts': dirty,
				'apps/workers/src/domains/iam/consumer.ts': `@Handler('schedule', { name: 'nightly' })\n${dirty}`,
				'apps/workers/src/domains/iam/sync-roles.handler.ts': dirty,
			}),
		)

		expect(result.violations.map((violation) => violation.file).sort()).toEqual(
			[
				'apps/workers/src/domains/billing/close-invoices.scheduler.ts',
				'apps/workers/src/domains/iam/consumer.ts',
				'apps/workers/src/domains/iam/sync-roles.handler.ts',
			],
		)
	})

	it('accepts a clean handler', async () => {
		const result = await run(
			publishing('eventIdentifier(role.role_id, updated.updated_at)'),
			'apps/workers/src/domains/iam/sync-roles.handler.ts',
		)

		expect(result.state).toBe('pass')
	})

	it.each([
		[
			'dayjs().toISOString()',
			'dayjs()',
		],
		[
			'eventIdentifier(role.role_id, dayjs.utc())',
			'dayjs.utc()',
		],
		[
			'DateTime.now().toISO()',
			'DateTime.now()',
		],
		[
			'eventIdentifier(role.role_id, DateTime.utc())',
			'DateTime.utc()',
		],
		[
			'moment().valueOf()',
			'moment()',
		],
		[
			'Temporal.Now.instant().toString()',
			'Temporal.Now',
		],
	])('refuses the clock read %s', async (value, token) => {
		const found = await findings(publishing(value))

		expect(found).toHaveLength(1)
		expect(found[0]?.[1]).toContain(`\`${token}\``)
	})

	it.each([
		'eventIdentifier(role.role_id, dayjs(updated.updated_at).toISOString())',
		'eventIdentifier(role.role_id, DateTime.fromJSDate(updated.updated_at))',
		'eventIdentifier(role.role_id, moment(updated.updated_at))',
	])(
		'accepts a date library reading a persisted instant: %s',
		async (value) => {
			const result = await run(publishing(value))

			expect(result.state).toBe('pass')
		},
	)

	it('reads a payload built in a const before the publish', async () => {
		const source =
			'export class X {\n  async execute() {\n    const payload = {\n      ...data,\n      identifier: randomUUID(),\n    }\n    this.publisherService.publish(RoleUpdated, payload)\n  }\n}'
		const found = await findings(source)

		expect(found).toEqual([
			[
				5,
				expect.stringContaining('`randomUUID('),
			],
		])

		const clean = await run(
			source.replace('randomUUID()', 'eventIdentifier(saved.role_id)'),
		)

		expect(clean.state).toBe('pass')
	})

	it('reads an identifier carried by a spread: a const base and an inline object', async () => {
		const viaBase = await findings(
			'export class X {\n  async execute() {\n    const base = { identifier: uuidv7(), source: 1 }\n    this.publisherService.publish(RoleUpdated, {\n      ...base,\n      role_id,\n    })\n  }\n}',
		)
		const inline = await findings(
			'export class X {\n  async execute() {\n    this.publisherService.publish(RoleUpdated, {\n      ...{ identifier: new Date().toISOString() },\n      role_id,\n    })\n  }\n}',
		)

		expect(viaBase).toEqual([
			[
				3,
				expect.stringContaining('`uuidv7('),
			],
		])
		expect(inline).toEqual([
			[
				4,
				expect.stringContaining('`newDate('),
			],
		])
	})

	it('judges the identifier the object ends up with: a later key overrides a spread', async () => {
		const overridden = await run(
			'export class X {\n  async execute() {\n    const base = { identifier: uuidv7() }\n    this.publisherService.publish(RoleUpdated, {\n      ...base,\n      identifier: eventIdentifier(saved.role_id),\n    })\n  }\n}',
		)
		const overriding = await findings(
			'export class X {\n  async execute() {\n    const base = { identifier: uuidv7() }\n    this.publisherService.publish(RoleUpdated, {\n      identifier: eventIdentifier(saved.role_id),\n      ...base,\n    })\n  }\n}',
		)

		expect(overridden.state).toBe('pass')
		expect(overriding).toHaveLength(1)
	})

	it('does not follow a spread it cannot read', async () => {
		const result = await run(
			'export class X {\n  async execute() {\n    this.publisherService.publish(RoleUpdated, { ...envelopeOf(saved), role_id })\n  }\n}',
		)

		expect(result.state).toBe('skipped')
	})

	it('refuses a default parameter that feeds the identifier', async () => {
		const shorthand = await findings(
			'export class X {\n  async announce(saved: Role, identifier = randomUUID()) {\n    this.publisherService.publish(RoleUpdated, { ...data, identifier })\n  }\n}',
		)
		const helperArgument = await findings(
			'export class X {\n  async announce(saved: Role, at: Date = new Date()) {\n    this.publisherService.publish(RoleUpdated, {\n      ...data,\n      identifier: eventIdentifier(saved.role_id, at),\n    })\n  }\n}',
		)
		const destructured = await findings(
			'export class X {\n  async announce({ saved, at = Date.now() }: Input) {\n    this.publisherService.publish(RoleUpdated, { ...data, identifier: eventIdentifier(saved.role_id, at) })\n  }\n}',
		)

		expect(shorthand).toEqual([
			[
				3,
				expect.stringContaining('`randomUUID('),
			],
		])
		expect(helperArgument).toEqual([
			[
				5,
				expect.stringContaining('`newDate('),
			],
		])
		expect(destructured).toEqual([
			[
				3,
				expect.stringContaining('`Date.now'),
			],
		])
	})

	it('accepts a default parameter read from persisted data, and a plain parameter', async () => {
		const persisted = await run(
			'export class X {\n  async announce(saved: Role, at = saved.updated_at) {\n    this.publisherService.publish(RoleUpdated, { ...data, identifier: eventIdentifier(saved.role_id, at) })\n  }\n}',
		)
		const plain = await run(
			'export class X {\n  async announce(saved: Role, identifier: string) {\n    this.publisherService.publish(RoleUpdated, { ...data, identifier })\n  }\n}',
		)

		expect(persisted.state).toBe('pass')
		expect(plain.state).toBe('pass')
	})

	it('scans an orchestrator', async () => {
		const found = await findings(
			publishing('uuidv7()'),
			'domains/iam/src/orchestrators/sign-up/sign-up.orchestrator.ts',
		)

		expect(found).toHaveLength(1)
	})

	it('does not count a publish without an identifier', async () => {
		const result = await run(
			'export class X {\n  async execute() {\n    this.notificationService.send(invitationCreated, { payload: { link }, recipients })\n  }\n}',
		)

		expect(result.state).toBe('skipped')
	})

	describe('notificationService.send — the notification identifier (EVT-7)', () => {
		function notifying(value: string, before = ''): string {
			return `export class CreateOtpUseCase {\n  async execute(input: CreateOtpInput) {\n${before}    this.notificationService.send(\n      codeRequested,\n      {\n        identifier: ${value},\n        payload: { code },\n        recipients: { email: input.target, locale: input.locale },\n      },\n    )\n  }\n}`
		}

		it.each([
			[
				'randomUUID()',
				'randomUUID(',
			],
			[
				'uuidv7()',
				'uuidv7(',
			],
			[
				'eventIdentifier(input.target, new Date())',
				'newDate(',
			],
			[
				'eventIdentifier(user.user_id, this.clockService.now())',
				'clockService.now(',
			],
			[
				'String(Date.now())',
				'Date.now',
			],
		])('refuses %s as a notification identifier', async (value, fragment) => {
			const found = await findings(
				notifying(value),
				'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts',
			)

			expect(found).toEqual([
				[
					6,
					expect.stringContaining(fragment),
				],
			])
			expect(found[0]?.[1]).toContain('notification identifier')
		})

		it('refuses a literal and a hand-made join as a notification identifier', async () => {
			const literal = await findings(notifying("'welcome'"))
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
			const join = await findings(notifying('`${user.user_id}:${to}`'))

			expect(literal).toEqual([
				[
					6,
					expect.stringContaining('literal'),
				],
			])
			expect(join).toEqual([
				[
					6,
					expect.stringContaining('by hand'),
				],
			])
		})

		it('refuses a random value reached through a const of the input', async () => {
			const found = await findings(
				'export class X {\n  async execute() {\n    const input = { identifier: randomUUID(), payload: { code }, recipients }\n    this.notificationService.send(codeRequested, input)\n  }\n}',
			)

			expect(found).toEqual([
				[
					3,
					expect.stringContaining('randomUUID('),
				],
			])
		})

		it.each([
			'eventIdentifier(user.email)',
			'eventIdentifier(created.otp_id)',
			'eventIdentifier(invitation.invitation_id, invitation.updated_at)',
			'eventIdentifier(changed.user_id, changed.updated_at, to)',
			'identifier',
		])('accepts %s, built from the fact', async (value) => {
			const before =
				value === 'identifier'
					? '    const identifier = eventIdentifier(created.otp_id)\n'
					: ''
			const result = await run(notifying(value, before))

			expect(result.state).toBe('pass')
			expect(result.violations).toEqual([])
		})

		it('accepts a loop recipient as a part, and judges each notification of the loop', async () => {
			const result = await run(
				'export class X {\n  async execute() {\n    for (const to of recipients) {\n      this.notificationService.send(emailChanged, { identifier: eventIdentifier(changed.user_id, changed.updated_at, to), payload: { email }, recipients: { email: to, locale } })\n    }\n  }\n}',
			)

			expect(result.state).toBe('pass')
		})

		it('reads the notification identifier from the input, never from the payload', async () => {
			const result = await run(
				"export class X {\n  async execute() {\n    this.notificationService.send(codeRequested, { identifier: eventIdentifier(created.otp_id), payload: { identifier: 'shown-in-the-body', code }, recipients })\n  }\n}",
			)

			expect(result.state).toBe('pass')
			expect(result.violations).toEqual([])
		})

		it('labels only the notification sender, and a send of another client is no publication', async () => {
			const notifier = await findings(
				'export class X {\n  async execute() {\n    this.notifications.send(codeRequested, { identifier: uuidv7(), payload: { code }, recipients })\n  }\n}',
			)
			const client = await run(
				'export class X {\n  async execute() {\n    this.sesClient.send({ identifier: uuidv7() })\n  }\n}',
			)
			const publisher = await findings(
				'export class X {\n  async execute() {\n    this.emailPublisher.publish(EmailBounced, { ...data, identifier: uuidv7() })\n  }\n}',
			)

			expect(notifier[0]?.[1]).toContain('notification identifier')
			expect(client.state).toBe('skipped')
			expect(publisher).toHaveLength(1)
			expect(publisher[0]?.[1]).not.toContain('notification identifier')
		})

		it('judges the notification and the event of one use-case apart', async () => {
			const found = await findings(
				'export class X {\n  async execute() {\n    this.publisherService.publish(OtpCreated, { ...data, identifier: eventIdentifier(created.otp_id) })\n    this.notificationService.send(codeRequested, { identifier: uuidv7(), payload: { code }, recipients })\n  }\n}',
			)

			expect(found).toEqual([
				[
					4,
					expect.stringContaining('notification'),
				],
			])
		})
	})
})
