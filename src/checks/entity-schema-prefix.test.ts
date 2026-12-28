import { describe, expect, it } from 'vitest'

import {
	camelOf,
	carriesName,
	entitySchemaPrefix,
} from '@/checks/entity-schema-prefix.js'

async function runOn(files: Record<string, string>) {
	return entitySchemaPrefix.run({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})
}

async function messagesOf(files: Record<string, string>): Promise<string[]> {
	const result = await runOn(files)

	return result.violations.map((violation) => violation.message)
}

const ENTITIES = 'domains/iam/src/entities'

describe('entity-schema-prefix', () => {
	it('reads a kebab folder as its camelCase name', () => {
		expect(camelOf('user-social-identity')).toBe('userSocialIdentity')
		expect(camelOf('product')).toBe('product')
	})

	it('needs the next letter after the name to open a word', () => {
		expect(carriesName('productSchema', 'product')).toBe(true)
		expect(carriesName('productServiceTypeSchema', 'product')).toBe(true)
		expect(carriesName('productionSchema', 'product')).toBe(false)
		expect(carriesName('serviceTypeSchema', 'product')).toBe(false)
	})

	it('passes the entity schema, its prefixed closed sets, Identity and event data', async () => {
		expect(
			await messagesOf({
				[`${ENTITIES}/permission/permission.schema.ts`]: [
					"import { z } from 'zod'",
					"export const permissionAudienceSchema = z.enum(['a']).meta({ id: 'PermissionAudience' })",
					"export const permissionGroupSchema = z.enum(['b'])",
					'export const permissionSchema = z.object({ audience: permissionAudienceSchema })',
					'export const permissionIdentitySchema = permissionSchema.pick({})',
					'export const permissionEventDataSchema = permissionSchema',
					"export const PERMISSION_KEYS = ['x'] as const",
					'export type Unrelated = string',
				].join('\n'),
			}),
		).toEqual([])
	})

	it('passes a multi-word folder prefixed by its camelCase name', async () => {
		expect(
			await messagesOf({
				[`${ENTITIES}/user-social-identity/user-social-identity.schema.ts`]: [
					"export const userSocialIdentityProviderSchema = z.enum(['google'])",
					'export const userSocialIdentitySchema = z.object({})',
					'export const userSocialIdentityEventDataSchema = userSocialIdentitySchema',
				].join('\n'),
			}),
		).toEqual([])
	})

	it('passes a re-export prefixed by the entity that owns it', async () => {
		expect(
			await messagesOf({
				[`${ENTITIES}/session/session.schema.ts`]: [
					"import { userTimeZoneSchema } from '@/entities/user/user.schema.js'",
					"export { userSchema } from '@/entities/user/user.schema.js'",
					'export { userTimeZoneSchema }',
					'export const sessionSchema = z.object({})',
				].join('\n'),
			}),
		).toEqual([])
	})

	it('flags a bare closed set and an input named by its verb', async () => {
		expect(
			await messagesOf({
				[`${ENTITIES}/permission/permission.schema.ts`]:
					"export const audienceSchema = z.enum(['a'])\nexport const permissionSchema = z.object({})",
				[`${ENTITIES}/workspace/workspace.schema.ts`]:
					'export const workspaceSchema = z.object({})\nexport const createWorkspaceSchema = z.object({})',
			}),
		).toEqual([
			"`audienceSchema` in permission.schema.ts — a closed set or sub-schema carries its entity's name: `permission…Schema`",
			"`createWorkspaceSchema` in workspace.schema.ts — a closed set or sub-schema carries its entity's name: `workspace…Schema`",
		])
	})

	it('flags a re-export not prefixed by the entity that owns it', async () => {
		const result = await runOn({
			[`${ENTITIES}/user-social-identity/user-social-identity.schema.ts`]: [
				"export { socialProviderSchema as providerSchema } from '../user/user.schema.js'",
				'export const userSocialIdentitySchema = z.object({})',
			].join('\n'),
		})

		expect(result.state).toBe('fail')
		expect(result.violations).toEqual([
			{
				file: `${ENTITIES}/user-social-identity/user-social-identity.schema.ts`,
				message:
					"`providerSchema` in user-social-identity.schema.ts is re-exported from user/ — a closed set or sub-schema carries its entity's name: `user…Schema`",
				rule: 'SCH-5',
			},
		])
	})

	it('ignores a name in a comment or a string', async () => {
		expect(
			await messagesOf({
				[`${ENTITIES}/role/role.schema.ts`]: [
					'// export const kindSchema = z.enum([])',
					"const text = 'export const kindSchema = 1'",
					'export const roleSchema = z.object({})',
				].join('\n'),
			}),
		).toEqual([])
	})

	it('reads only the entity schema file of an entities folder', async () => {
		const result = await runOn({
			'apps/api/src/controllers/console/iam/workspace/workspace.controller.contract.ts':
				'export const createWorkspaceSchema = z.object({})',
			[`${ENTITIES}/user/user.types.ts`]: 'export const audienceSchema = 1',
			'domains/iam/src/support/iam.schema.ts':
				'export const audienceSchema = z.enum([])',
		})

		expect(result.state).toBe('skipped')
	})

	it('reads the schemas of a list with a trailing comma, a type and a name that is no schema', async () => {
		expect(
			await messagesOf({
				[`${ENTITIES}/session/session.schema.ts`]: [
					"import { type userRoleSchema, } from '@/entities/user/user.schema.js'",
					'export { type userRoleSchema, SESSION_KEYS, }',
					'export { kindSchema }',
				].join('\n'),
			}),
		).toEqual([
			"`kindSchema` in session.schema.ts — a closed set or sub-schema carries its entity's name: `session…Schema`",
		])
	})

	it('holds a schema re-exported from a package to the name of this entity', async () => {
		expect(
			await messagesOf({
				[`${ENTITIES}/session/session.schema.ts`]: [
					"import { addressSchema } from '@/entities/user/user.schema.js'",
					"export { addressSchema } from '@acme/fields'",
				].join('\n'),
			}),
		).toEqual([
			"`addressSchema` in session.schema.ts — a closed set or sub-schema carries its entity's name: `session…Schema`",
		])
	})
})
