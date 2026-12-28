import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { auditActorFromEnvelope } from '@/checks/audit-actor.js'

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

const MANIFEST =
	'{ "name": "@acme/api", "dependencies": { "@turystack/nestjs-context": "^1.3.0" } }'

const CATALOGUE =
	"export const roleChanged = defineAuditAction({\n  action: 'role_changed',\n  from: [RoleUpdated, RoleRenamed],\n  map: () => null,\n  subject: z.object({ role_id: z.string() }),\n})"

const USE_CASE =
	'domains/iam/src/use-cases/role/update-role/update-role.use-case.ts'

async function run(files: Record<string, string>) {
	return auditActorFromEnvelope.run(
		contextOf({
			'apps/api/package.json': MANIFEST,
			'domains/audit/src/audit.catalogue.ts': CATALOGUE,
			...files,
		}),
	)
}

async function findings(files: Record<string, string>) {
	return (await run(files)).violations.map((violation) => [
		violation.file,
		violation.line,
		violation.message.split(' — ')[0],
	])
}

describe('gate:audit-actor-from-envelope (ADT-6)', () => {
	it('is skipped in a project with no audit catalogue', async () => {
		const result = await auditActorFromEnvelope.run(
			contextOf({
				[USE_CASE]:
					'export class X { async execute() { this.publisherService.publish(E, { actor_kind: "user" }) } }',
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('is skipped in the libraries that carry the block', async () => {
		const result = await auditActorFromEnvelope.run(
			contextOf({
				'package.json': '{ "name": "@turystack/nestjs-events" }',
				'src/a.ts': CATALOGUE,
			}),
		)

		expect(result.state).toBe('skipped')
		expect(result.summary).toContain('the library that carries the block')
	})

	it('passes a catalogue whose facts and producers leave the actor to the envelope', async () => {
		const result = await run({
			'domains/iam/src/entities/role/role.event.ts':
				"const roleEventSchema = z.object({ identifier: z.string(), role_id: z.string(), session_id: z.string() })\nexport const RoleUpdated = defineEvent('iam.role_updated', roleEventSchema)\nexport const RoleRenamed = defineEvent('iam.role_renamed', roleEventSchema)",
			[USE_CASE]:
				'export class UpdateRoleUseCase {\n  async execute(input: UpdateRoleInput) {\n    // actor_kind: never here\n    this.publisherService.publish(RoleUpdated, { identifier: id, role_id: role.role_id, session_id: input.session_id })\n  }\n}',
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toBe('1 audit action(s) inspected')
	})

	it('refuses a project where nothing reads the context', async () => {
		expect(
			await findings({
				'apps/api/package.json': '{ "name": "@acme/api" }',
			}),
		).toEqual([
			[
				'domains/audit/src/audit.catalogue.ts',
				1,
				'the project declares audit actions but no package has @turystack/nestjs-context in its dependencies',
			],
		])
	})

	it('refuses an audited fact whose schema carries the actor — inline or in a same-file const', async () => {
		expect(
			await findings({
				'domains/iam/src/entities/role/role.event.ts':
					"const roleEventSchema = z.object({\n  identifier: z.string(),\n  actor_kind: z.string(),\n})\nexport const RoleUpdated = defineEvent('iam.role_updated', roleEventSchema)\nexport const RoleRenamed = defineEvent('iam.role_renamed', z.object({ identifier: z.string(), user_agent: z.string() }))\nexport const RoleDeleted = defineEvent('iam.role_deleted', z.object({ actor_user_id: z.string() }))",
			}),
		).toEqual([
			[
				'domains/iam/src/entities/role/role.event.ts',
				3,
				'RoleUpdated is an audited fact and declares actor_kind',
			],
			[
				'domains/iam/src/entities/role/role.event.ts',
				6,
				'RoleRenamed is an audited fact and declares user_agent',
			],
		])
	})

	it('refuses a producer that writes the actor into an audited fact, inline, held in a const, quoted or shorthand', async () => {
		expect(
			await findings({
				'domains/iam/src/entities/role/role.event.ts':
					"export const RoleUpdated = defineEvent('iam.role_updated', z.object({ identifier: z.string() }))",
				[USE_CASE]:
					'export class UpdateRoleUseCase {\n  async execute(input: UpdateRoleInput) {\n    this.publisherService.publish(RoleUpdated, {\n      identifier: id,\n      actor_user_id: input.user_id,\n      "ip_address": request.ip,\n    })\n    const payload = { identifier: id, user_agent }\n    this.publisherService.publish(events.RoleUpdated, payload)\n    this.publisherService.publish(RoleUpdated, { identifier: id, actor: auditActor() })\n    encodePayload(data, { actor: block })\n  }\n}',
			}),
		).toEqual([
			[
				USE_CASE,
				11,
				'encodePayload( in a producer writes the envelope by hand',
			],
			[
				USE_CASE,
				5,
				'the payload of RoleUpdated, an audited fact, writes actor_user_id',
			],
			[
				USE_CASE,
				6,
				'the payload of RoleUpdated, an audited fact, writes ip_address',
			],
			[
				USE_CASE,
				8,
				'the payload of RoleUpdated, an audited fact, writes user_agent',
			],
			[
				USE_CASE,
				10,
				'auditActor( in the payload of RoleUpdated, an audited fact, builds the actor block by hand',
			],
		])
	})

	it('leaves an event no action audits free to carry an address, and auditActor() outside a payload', async () => {
		expect(
			await findings({
				[USE_CASE]:
					'export class SignInUseCase {\n  async execute(input: SignInInput) {\n    this.publisherService.publish(SessionCreated, { identifier: id, ip_address: input.ip, user_agent: input.agent })\n    this.logger.info("signed in", auditActor())\n  }\n}',
			}),
		).toEqual([])
	})

	it('follows the same-file schemas an audited fact extends, and counts what it cannot read', async () => {
		const result = await run({
			'domains/iam/src/entities/role/role.event.ts':
				"import { shared } from './shared.js'\nconst base = z.object({\n  actor_kind: z.string(),\n})\nconst roleEventSchema = base.extend({ identifier: z.string() })\nexport const RoleUpdated = defineEvent('iam.role_updated', roleEventSchema)\nexport const RoleRenamed = defineEvent('iam.role_renamed', shared.extend({ identifier: z.string() }))",
		})

		expect(
			result.violations.map((violation) => [
				violation.line,
				violation.message.split(' — ')[0],
			]),
		).toEqual([
			[
				3,
				'RoleUpdated is an audited fact and declares actor_kind',
			],
		])
		expect(result.summary).toContain(
			'1 schema(s) imported from another file not read',
		)
	})

	it('needs nestjs-context at runtime: a dev dependency proves nothing', async () => {
		expect(
			(
				await findings({
					'apps/api/package.json':
						'{ "name": "@acme/api", "devDependencies": { "@turystack/nestjs-context": "^1.3.0" } }',
				})
			).map((finding) => finding[2]),
		).toEqual([
			'the project declares audit actions but no package has @turystack/nestjs-context in its dependencies',
		])
	})

	it('reads the facts of a single from, and ignores a test or a declaration it cannot find', async () => {
		const result = await auditActorFromEnvelope.run(
			contextOf({
				'apps/api/package.json': MANIFEST,
				'domains/audit/src/audit.catalogue.test.ts':
					'defineAuditAction({ from: Gone, action: "x_created" })',
				'domains/audit/src/audit.catalogue.ts':
					"defineAuditAction({ action: 'x_created', from: Missing, map: () => null, subject })",
				'node_modules/x/package.json':
					'{ "dependencies": { "@turystack/nestjs-context": "1" } }',
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toContain(
			"1 fact(s) declared outside this project's source not read (Missing)",
		)
	})

	it('reads an audited fact once, however many actions name it, and an action with no fact', async () => {
		expect(
			await findings({
				'domains/audit/src/audit.catalogue.ts':
					"defineAuditAction({ action: 'a_created', from: RoleUpdated })\ndefineAuditAction({ action: 'b_created', from: [RoleUpdated] })\ndefineAuditAction({ action: 'c_created' })",
				'domains/iam/src/entities/role/role.event.ts':
					"export const RoleUpdated = defineEvent('iam.role_updated', z.object({ ip_address: z.string() }))",
			}),
		).toEqual([
			[
				'domains/iam/src/entities/role/role.event.ts',
				1,
				'RoleUpdated is an audited fact and declares ip_address',
			],
		])
	})

	it('reads a schema two others build on once, and a fact declared with no schema', async () => {
		expect(
			await findings({
				'domains/iam/src/entities/role/role.event.ts':
					"const base = z.object({\n  user_agent: z.string(),\n})\nconst roleEventSchema = base.extend({ ...base.shape })\nexport const RoleUpdated = defineEvent('iam.role_updated', roleEventSchema)\nexport const RoleRenamed = defineEvent('iam.role_renamed')",
			}),
		).toEqual([
			[
				'domains/iam/src/entities/role/role.event.ts',
				2,
				'RoleUpdated is an audited fact and declares user_agent',
			],
		])
	})

	it('lets a publish with nothing in it pass: there is no fact to read', async () => {
		expect(
			await findings({
				[USE_CASE]:
					'export class X {\n  async execute() {\n    this.publisherService.publish()\n    this.publisherService.publish(RoleUpdated)\n  }\n}',
			}),
		).toEqual([])
	})
})
