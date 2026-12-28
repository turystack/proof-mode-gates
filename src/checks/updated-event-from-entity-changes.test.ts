import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { updatedEventFromEntityChanges } from '@/checks/updated-event-from-entity-changes.js'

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

const EVENTS = 'domains/iam/src/entities/role/role.event.ts'

const EVENT_FILE = [
	"export const RoleUpdated = defineEvent(\n  'iam.role_updated',\n  roleUpdatedEventSchema,\n)",
	"export const RolePermissionsReplaced = defineEvent('iam.role_permissions_updated', schema)",
	"export const RoleRenamed = defineEvent('iam.role_renamed', schema)",
].join('\n')

function useCase(body: string): string {
	return `export class UpdateRoleUseCase {\n  async execute(input: UpdateRoleInput) {\n${body}\n  }\n\n  other() {\n    return 1\n  }\n}`
}

const CANONICAL = [
	'    role.rename(input.name)',
	'',
	'    if (!role.isDirty()) {',
	'      return role',
	'    }',
	'',
	'    const changes = role.changes()',
	'    const saved = await this.roleRepository.update(role)',
	'',
	'    this.publisherService.publish(RoleUpdated, {',
	'      ...roleEventDataSchema.parse(saved),',
	'      changes,',
	'      identifier: eventIdentifier(saved.role_id, saved.updated_at),',
	'    })',
	'',
	'    return saved',
].join('\n')

async function run(source: string, file = USE_CASE) {
	return updatedEventFromEntityChanges.run(
		contextOf({
			[EVENTS]: EVENT_FILE,
			[file]: source,
		}),
	)
}

async function findings(source: string, file = USE_CASE) {
	const result = await run(source, file)

	return result.violations.map((violation) => [
		violation.line,
		violation.rule,
		violation.message,
	])
}

describe('updated-event-from-entity-changes', () => {
	it('accepts the canonical use-case: isDirty() guard, changes() through a const', async () => {
		const result = await run(useCase(CANONICAL))

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
		expect(result.summary).toBe('1 update event(s) carrying changes inspected')
	})

	it('accepts changes() written at the publish and a payload built in a const', async () => {
		const result = await run(
			useCase(
				[
					'    if (!this.role.isDirty()) {',
					'      return',
					'    }',
					'    const payload = {',
					'      ...data,',
					'      changes: this.role.changes(),',
					'      identifier,',
					'    }',
					'    this.publisherService.publish(RoleUpdated, payload)',
				].join('\n'),
			),
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('accepts an aggregate merging extra entries, guarded with another condition', async () => {
		const result = await run(
			useCase(
				[
					'    const permissionChanges = permissionsChanged ? { permission_keys: { after, before } } : {}',
					'',
					'    if (!role.isDirty() && !permissionsChanged) {',
					'      return role.describe()',
					'    }',
					'',
					'    this.publisherService.publish(RoleUpdated, {',
					'      ...data,',
					'      changes: { ...role.changes(), ...permissionChanges },',
					'      identifier,',
					'    })',
				].join('\n'),
			),
		)

		expect(result.violations).toEqual([])
	})

	it('accepts a publish inside if (x.isDirty() …), a guard through a const, and a throw', async () => {
		const wrapped = await run(
			useCase(
				[
					'    if (role.isDirty() && permissionsChanged !== undefined) {',
					'      this.publisherService.publish(RoleUpdated, { ...data, changes: role.changes(), identifier })',
					'    }',
				].join('\n'),
			),
		)
		const aliased = await run(
			useCase(
				[
					'    const dirty = role.isDirty()',
					'    if (!dirty) {',
					'      throw new NothingToUpdate()',
					'    }',
					'    this.publisherService.publish(RoleUpdated, { ...data, changes: role.changes(), identifier })',
				].join('\n'),
			),
		)
		const wholeNegated = await run(
			useCase(
				[
					'    if (!(role.isDirty() || permissionsChanged)) {',
					'      return',
					'    }',
					'    this.publisherService.publish(RoleUpdated, { ...data, changes: role.changes(), identifier })',
				].join('\n'),
			),
		)

		expect(wrapped.violations).toEqual([])
		expect(aliased.violations).toEqual([])
		expect(wholeNegated.violations).toEqual([])
	})

	it('refuses a helper that diffs two copies, naming it, the line and EVT-13', async () => {
		const found = await findings(
			useCase(
				[
					'    if (!role.isDirty()) {',
					'      return',
					'    }',
					'    this.publisherService.publish(RoleUpdated, {',
					'      ...data,',
					'      changes: changesOf(fields, role, updated),',
					'      identifier,',
					'    })',
				].join('\n'),
			),
		)

		expect(found).toEqual([
			[
				8,
				'EVT-13',
				expect.stringContaining('`changesOf(...)`'),
			],
		])
		expect(found[0]?.[2]).toContain('EVT-13')
		expect(found[0]?.[2]).toContain('.changes()')
	})

	it('refuses a hand-built object and a const holding one', async () => {
		const inline = await findings(
			useCase(
				[
					'    if (!role.isDirty()) {',
					'      return',
					'    }',
					'    this.publisherService.publish(RoleUpdated, { ...data, changes: { name: { after, before } }, identifier })',
				].join('\n'),
			),
		)
		const viaConst = await findings(
			useCase(
				[
					'    if (!role.isDirty()) {',
					'      return',
					'    }',
					'    const changes = { name: { after: input.name, before: role.name } }',
					'    this.publisherService.publish(RoleUpdated, { ...data, changes, identifier })',
				].join('\n'),
			),
		)

		expect(inline).toEqual([
			[
				6,
				'EVT-13',
				expect.stringContaining('an object built by hand'),
			],
		])
		expect(viaConst).toEqual([
			[
				7,
				'EVT-13',
				expect.stringContaining('an object built by hand'),
			],
		])
	})

	it('refuses changes received as a parameter, which cannot be traced', async () => {
		const found = await findings(
			'export class X {\n  private announce(saved: Role, changes: RoleChanges) {\n    if (!saved.isDirty()) {\n      return\n    }\n    this.publisherService.publish(RoleUpdated, { ...data, changes, identifier })\n  }\n}',
		)

		expect(found).toEqual([
			[
				6,
				'EVT-13',
				expect.stringContaining('a value this function received'),
			],
		])
	})

	it('refuses a publish with no isDirty() guard, on the publish line', async () => {
		const found = await findings(
			useCase(
				[
					'    const changes = role.changes()',
					'    const saved = await this.roleRepository.update(role)',
					'    this.publisherService.publish(RoleUpdated, { ...data, changes, identifier })',
				].join('\n'),
			),
		)

		expect(found).toEqual([
			[
				5,
				'EVT-13',
				expect.stringContaining('without a role.isDirty() guard'),
			],
		])
	})

	it('refuses a guard on another entity, a guard that does not exit, and a guard in another method', async () => {
		const otherEntity = await findings(
			useCase(
				[
					'    if (!workspace.isDirty()) {',
					'      return',
					'    }',
					'    this.publisherService.publish(RoleUpdated, { ...data, changes: role.changes(), identifier })',
				].join('\n'),
			),
		)
		const noExit = await findings(
			useCase(
				[
					'    if (!role.isDirty()) {',
					"      this.logger.info('nothing')",
					'    }',
					'    this.publisherService.publish(RoleUpdated, { ...data, changes: role.changes(), identifier })',
				].join('\n'),
			),
		)
		const otherMethod = await findings(
			'export class X {\n  check() {\n    if (!role.isDirty()) {\n      return\n    }\n  }\n\n  async execute() {\n    this.publisherService.publish(RoleUpdated, { ...data, changes: role.changes(), identifier })\n  }\n}',
		)

		expect(otherEntity).toHaveLength(1)
		expect(noExit).toHaveLength(1)
		expect(otherMethod).toEqual([
			[
				9,
				'EVT-13',
				expect.stringContaining('guard'),
			],
		])
	})

	it('reports both findings when changes are hand-built and nothing guards', async () => {
		const found = await findings(
			useCase(
				'    this.publisherService.publish(RoleUpdated, { ...data, changes: changesOf(a, b), identifier })',
			),
		)

		expect(found.map((finding) => finding[2])).toEqual([
			expect.stringContaining('`changesOf(...)`'),
			expect.stringContaining('<entity>.isDirty()'),
		])
	})

	it('recognises an update event by its defineEvent name, whatever the constant is called', async () => {
		const found = await findings(
			useCase(
				'    this.publisherService.publish(RolePermissionsReplaced, { ...data, changes: changesOf(a, b), identifier })',
			),
		)

		expect(found).toHaveLength(2)
	})

	it('recognises an event declared in the file itself and a string event name', async () => {
		const sameFile = await findings(
			"const Moved = defineEvent('spot.spot_updated', schema)\nexport class X {\n  run() {\n    this.publisherService.publish(Moved, { changes: diff(a, b), identifier })\n  }\n}",
		)
		const literal = await findings(
			"export class X {\n  run() {\n    this.publisherService.publish('spot.spot_updated', { changes: diff(a, b), identifier })\n  }\n}",
		)

		expect(sameFile).toHaveLength(2)
		expect(literal).toHaveLength(2)
	})

	it('does not inspect an update event without changes, nor any other event', async () => {
		const cart = await run(
			'export class UpdateCartUseCase {\n  async execute() {\n    this.publisherService.publish(CartUpdated, { ...cartEventDataSchema.parse(cart), identifier })\n  }\n}',
		)
		const other = await run(
			useCase(
				'    this.publisherService.publish(RoleRenamed, { ...data, changes: changesOf(a, b), identifier })',
			),
		)
		const unreadable = await run(
			useCase(
				'    this.publisherService.publish(RoleUpdated, buildPayload(role))\n    this.publisherService.publish(RoleUpdated)',
			),
		)

		expect(cart.state).toBe('skipped')
		expect(other.state).toBe('skipped')
		expect(unreadable.state).toBe('skipped')
	})

	it('reads changes carried by a spread of a same-file const', async () => {
		const found = await findings(
			useCase(
				[
					'    if (!role.isDirty()) {',
					'      return',
					'    }',
					'    const base = { changes: changesOf(a, b), identifier }',
					'    this.publisherService.publish(RoleUpdated, { ...data, ...base })',
				].join('\n'),
			),
		)

		expect(found).toEqual([
			[
				6,
				'EVT-13',
				expect.stringContaining('`changesOf(...)`'),
			],
		])
	})

	it('reads handlers and schedulers, never tests', async () => {
		const dirty = useCase(
			'    this.publisherService.publish(RoleUpdated, { ...data, changes: changesOf(a, b), identifier })',
		)
		const result = await updatedEventFromEntityChanges.run(
			contextOf({
				'apps/workers/src/domains/iam/consumer.ts': `@Handler('eventbridge-sqs', { name: 'x' })\n${dirty}`,
				'apps/workers/src/domains/iam/nightly.scheduler.ts': dirty,
				'apps/workers/src/domains/iam/plain.ts': dirty,
				'apps/workers/src/domains/iam/sync-roles.handler.ts': dirty,
				[USE_CASE.replace('.ts', '.test.ts')]: dirty,
			}),
		)

		expect(
			[
				...new Set(result.violations.map((violation) => violation.file)),
			].sort(),
		).toEqual([
			'apps/workers/src/domains/iam/consumer.ts',
			'apps/workers/src/domains/iam/nightly.scheduler.ts',
			'apps/workers/src/domains/iam/sync-roles.handler.ts',
		])
	})

	describe('an event whose contract declares changes', () => {
		const MEMBERSHIP_EVENTS =
			'domains/iam/src/entities/membership/membership.event.ts'
		const MEMBERSHIP_SCHEMA =
			'domains/iam/src/entities/membership/membership.schema.ts'
		const CHANGE_ROLE =
			'domains/iam/src/use-cases/membership/change-membership-role/change-membership-role.use-case.ts'

		function publishingWith(event: string, guard = ''): string {
			return `export class ChangeMembershipRoleUseCase {\n  async execute() {\n${guard}    this.publisherService.publish(${event}, { ...data, changes: changesOf(a, b), identifier })\n  }\n}`
		}

		async function inspect(source: string, events: string, schema = '') {
			return updatedEventFromEntityChanges.run(
				contextOf({
					[CHANGE_ROLE]: source,
					[MEMBERSHIP_EVENTS]: events,
					[MEMBERSHIP_SCHEMA]: schema,
				}),
			)
		}

		const SCHEMA = [
			"export const membershipEventDataSchema = z.object({ membership_id: PrefixedIdSchema('mbr') })",
			'export const membershipRoleChangedEventDataSchema =',
			'  membershipEventDataSchema.extend({',
			'    changes: membershipChangesSchema,',
			'  })',
			'export const membershipMovedSchema = membershipRoleChangedEventDataSchema.extend({ to: z.string() })',
		].join('\n')

		it('reads a *_changed event whose schema, in a *.schema.ts, declares changes', async () => {
			const result = await inspect(
				publishingWith('MembershipRoleChanged'),
				"export const MembershipRoleChanged = defineEvent(\n  'iam.membership_role_changed',\n  membershipRoleChangedEventDataSchema\n    .extend({\n      identifier: eventIdentifierSchema,\n    })\n    .strict(),\n)",
				SCHEMA,
			)

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining(
					'MembershipRoleChanged carries changes from `changesOf(...)`',
				),
				expect.stringContaining('MembershipRoleChanged is published without'),
			])
		})

		it('reads an event of any name when its contract declares changes, through a chain of consts or inline', async () => {
			const chained = await inspect(
				publishingWith('MembershipMoved'),
				"export const MembershipMoved = defineEvent('iam.membership_moved', membershipMovedSchema)",
				SCHEMA,
			)
			const inline = await inspect(
				publishingWith('MembershipMoved'),
				"export const MembershipMoved = defineEvent('iam.membership_moved', z.object({ changes: membershipChangesSchema }))",
			)

			expect(chained.violations).toHaveLength(2)
			expect(inline.violations).toHaveLength(2)
		})

		it('falls back to the name when the contract cannot be read', async () => {
			const byEventName = await inspect(
				publishingWith('MembershipAvailabilityChanged'),
				"export const MembershipAvailabilityChanged = defineEvent('iam.membership_availability_changed', importedSchema)",
			)
			const byConstant = await inspect(
				publishingWith('MembershipAvailabilityChanged'),
				'',
			)

			expect(byEventName.violations).toHaveLength(2)
			expect(byConstant.violations).toHaveLength(2)
		})

		it('leaves out an event whose readable contract has no changes, unless its name is *_updated', async () => {
			const changed = await inspect(
				publishingWith('MembershipAvailabilityChanged'),
				"export const MembershipAvailabilityChanged = defineEvent('iam.membership_availability_changed', membershipEventDataSchema)",
				SCHEMA,
			)
			const moved = await inspect(
				publishingWith('MembershipMoved'),
				"export const MembershipMoved = defineEvent('iam.membership_moved', membershipEventDataSchema)",
				SCHEMA,
			)
			const updated = await inspect(
				publishingWith('MembershipUpdated'),
				"export const MembershipUpdated = defineEvent('iam.membership_updated', membershipEventDataSchema)",
				SCHEMA,
			)

			expect(changed.state).toBe('skipped')
			expect(moved.state).toBe('skipped')
			expect(updated.violations).toHaveLength(2)
		})

		it('accepts the acme form: the result named first, the guard an early return', async () => {
			const result = await updatedEventFromEntityChanges.run(
				contextOf({
					[CHANGE_ROLE]:
						'export class ChangeMembershipRoleUseCase {\n  async execute() {\n    held.changeRole(input.role.role_id)\n\n    const dirty = held.isDirty()\n\n    if (!dirty) {\n      return held.describe(held, input.actor)\n    }\n\n    const changes = held.changes()\n    const saved = await this.membershipRepository.update(held)\n\n    this.publisherService.publish(MembershipRoleChanged, {\n      ...membershipEventDataSchema.parse(saved),\n      changes,\n      identifier: eventIdentifier(saved.membership_id, saved.updated_at),\n    })\n  }\n}',
					[MEMBERSHIP_EVENTS]:
						"export const MembershipRoleChanged = defineEvent('iam.membership_role_changed', membershipRoleChangedEventDataSchema)",
					[MEMBERSHIP_SCHEMA]: SCHEMA,
				}),
			)

			expect(result.violations).toEqual([])
			expect(result.state).toBe('pass')
		})
	})

	describe('the guard: the negated isDirty() result as an || or && operand of an early return', () => {
		function guarded(guard: string, publish = PUBLISH): string {
			return useCase(`    const changed = role.isDirty()\n${guard}\n${publish}`)
		}

		const PUBLISH =
			'    this.publisherService.publish(RoleUpdated, { ...data, changes: role.changes(), identifier })'

		it.each([
			'    if (!changed) {\n      return\n    }',
			'    if (!changed && !permissionsChanged) {\n      return\n    }',
			'    if (!permissionsChanged && (!changed)) {\n      return\n    }',
			'    if (!(changed || permissionsChanged)) {\n      return\n    }',
			'    if (!changed || somethingElse) {\n      return\n    }',
			'    if (somethingElse || !changed) {\n      throw new Stale()\n    }',
			'    if (!(changed && permissionsChanged)) {\n      return\n    }',
			'    if (!role.isDirty() || somethingElse) {\n      return\n    }',
		])('accepts %s', async (guard) => {
			const result = await run(guarded(guard))

			expect(result.violations).toEqual([])
		})

		it.each([
			'    if (changed) {\n      return\n    }',
			'    if (somethingElse || (!changed && other)) {\n      return\n    }',
			'    if (!changed) {\n      this.logger.info(changed)\n    }',
			'    if (!workspace.isDirty() || somethingElse) {\n      return\n    }',
			'',
		])('refuses %s: no guard of role', async (guard) => {
			const found = await findings(guarded(guard))

			expect(found).toEqual([
				[
					expect.any(Number),
					'EVT-13',
					expect.stringContaining('without a role.isDirty() guard'),
				],
			])
		})

		it('accepts a publish inside if (changed && other), refuses it inside if (changed || moved)', async () => {
			const both = await run(
				guarded(`    if (changed && other) {\n  ${PUBLISH}\n    }`, ''),
			)
			const either = await findings(
				guarded(`    if (changed || moved) {\n  ${PUBLISH}\n    }`, ''),
			)

			expect(both.violations).toEqual([])
			expect(either).toHaveLength(1)
		})
	})
})
