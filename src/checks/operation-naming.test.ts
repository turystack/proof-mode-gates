import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
	LIFECYCLE_VERBS,
	ORCHESTRATOR_VERBS,
	operationNaming,
	TABLE_VERBS,
} from '@/checks/operation-naming.js'

async function messagesOf(files: Record<string, string>): Promise<string[]> {
	const result = await operationNaming.run({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})

	return result.violations.map((violation) => violation.message)
}

const FOLDER = 'domains/iam/src/use-cases'

const NAMING = readFileSync(
	path.resolve(
		import.meta.dirname,
		'../../../backend-pattern-skill/04-use-cases.md',
	),
	'utf8',
)

function listAfter(marker: string): string[] {
	const start = NAMING.indexOf(marker)
	const sentence = NAMING.slice(
		start,
		NAMING.indexOf('.', start + marker.length),
	)

	return [
		...sentence.matchAll(/`([A-Z][a-z]+)`/g),
	]
		.map((match) => match[1] ?? '')
		.sort()
}

describe('operation-naming allowlists', () => {
	it('holds the lifecycle verbs the skill declares', () => {
		expect(listAfter('and in `gate:operation-naming`:')).toEqual(
			[
				...LIFECYCLE_VERBS,
			].sort(),
		)
	})

	it('holds the orchestrator verbs the skill declares', () => {
		expect(listAfter("gate's second allowlist:")).toEqual(
			[
				...ORCHESTRATOR_VERBS,
			].sort(),
		)
	})
})

describe('operation-naming reads', () => {
	it('lists Reset among the lifecycle and the orchestrator verbs, beside the table', () => {
		expect(LIFECYCLE_VERBS).toContain('Reset')
		expect(ORCHESTRATOR_VERBS).toContain('Reset')
		expect(TABLE_VERBS).toEqual(
			expect.arrayContaining([
				'Find',
				'Get',
				'List',
			]),
		)
	})

	it('refuses a Get, Find or List use-case that writes or publishes', async () => {
		const messages = await messagesOf({
			[`${FOLDER}/user/find-social-user/find-social-user.use-case.ts`]:
				'export class FindSocialUserUseCase {\n  async execute() {\n    await this.userSocialIdentityRepository.insert(link)\n  }\n}',
			[`${FOLDER}/role/get-role/get-role.use-case.ts`]:
				'export class GetRoleUseCase {\n  execute() {\n    this.publisherService.publish(RoleRead, data)\n  }\n}',
			[`${FOLDER}/role/list-roles/list-roles.use-case.ts`]:
				'export class ListRolesUseCase {\n  execute() {\n    return this.roleRepository.softDeleteById(id)\n  }\n}',
		})

		expect(messages).toEqual([
			expect.stringContaining(
				'`FindSocialUserUseCase` reads, yet it writes (`insert`)',
			),
			expect.stringContaining('`GetRoleUseCase` reads, yet it publishes'),
			expect.stringContaining(
				'`ListRolesUseCase` reads, yet it writes (`softDeleteById`)',
			),
		])
	})

	it('refuses a Find that reads many: that read is List<Entities>By<Field>', async () => {
		const messages = await messagesOf({
			[`${FOLDER}/permission/find-permissions/find-permissions.use-case.ts`]:
				'export class FindPermissionsUseCase {\n  execute() {\n    return this.permissionRepository.findMany({})\n  }\n}',
		})

		expect(messages).toEqual([
			expect.stringContaining('reads many (`findMany`)'),
		])
	})

	it('lets a write verb write, a List read many, and a Find read one', async () => {
		const messages = await messagesOf({
			[`${FOLDER}/permission/list-permissions-by-keys/list-permissions-by-keys.use-case.ts`]:
				'export class ListPermissionsByKeysUseCase {\n  execute() {\n    return this.permissionRepository.findMany({})\n  }\n}',
			[`${FOLDER}/social-identity/create-social-identity/create-social-identity.use-case.ts`]:
				'export class CreateSocialIdentityUseCase {\n  async execute() {\n    await this.userSocialIdentityRepository.insert(link)\n    this.publisherService.publish(SocialIdentityCreated, data)\n  }\n}',
			[`${FOLDER}/user/find-user/find-user.use-case.ts`]:
				'export class FindUserUseCase {\n  execute() {\n    return this.userRepository.findFirst({})\n  }\n}',
		})

		expect(messages).toEqual([])
	})
})

describe('operation-naming · the lifecycle verbs the project declares (UC-13)', () => {
	const MANIFEST = (verbs: unknown) =>
		JSON.stringify({
			name: 'bookingshop',
			turystack: {
				lifecycleVerbs: verbs,
			},
		})
	const TAKE = {
		[`domains/custody/src/use-cases/service-request/take-service-request/take-service-request.use-case.ts`]:
			'export class TakeServiceRequestUseCase {}',
		[`domains/rental/src/use-cases/rental/hand-over-rental/hand-over-rental.use-case.ts`]:
			'export class HandOverRentalUseCase {}',
	}

	it('refuses the verb while the project has not declared it', async () => {
		expect(await messagesOf(TAKE)).toEqual([
			expect.stringContaining('`Take` is no verb of the table'),
			expect.stringContaining('`Hand` is no verb of the table'),
		])
	})

	it('accepts a declared verb, one word or several, in any of its spellings', async () => {
		expect(
			await messagesOf({
				...TAKE,
				'package.json': MANIFEST([
					'Take',
					'hand-over',
				]),
			}),
		).toEqual([])
		expect(
			await messagesOf({
				...TAKE,
				'package.json': MANIFEST([
					'take',
					'handOver',
				]),
			}),
		).toEqual([])
	})

	it('reads a multi-word verb to its word boundary, never a prefix of a word', async () => {
		expect(
			await messagesOf({
				[`domains/custody/src/use-cases/gear/handle-gear/handle-gear.use-case.ts`]:
					'export class HandleGearUseCase {}',
				'package.json': MANIFEST([
					'Hand',
				]),
			}),
		).toEqual([
			expect.stringContaining('`Handle` is no verb of the table'),
		])
	})

	it('refuses an entry that is no verb, and a synonym of the table', async () => {
		expect(
			await messagesOf({
				'package.json': MANIFEST([
					'hand_over',
					'Rename',
					42,
				]),
			}),
		).toEqual([
			'turystack.lifecycleVerbs: "hand_over" is no verb — letters only, PascalCase (HandOver), camelCase or kebab-case (hand-over)',
			"turystack.lifecycleVerbs: 'Rename' is a synonym of a row of the table — it never enters the allowlist",
			'turystack.lifecycleVerbs: 42 is no verb — letters only, PascalCase (HandOver), camelCase or kebab-case (hand-over)',
		])
		expect(
			await messagesOf({
				'package.json': MANIFEST('Take'),
			}),
		).toEqual([
			'turystack.lifecycleVerbs is not a list of verbs',
		])
	})

	it('reads no verb from a manifest without the key', async () => {
		expect(
			await messagesOf({
				...TAKE,
				'package.json': JSON.stringify({
					name: 'bookingshop',
				}),
			}),
		).toHaveLength(2)
	})
})
