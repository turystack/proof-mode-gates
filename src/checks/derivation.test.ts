import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import {
	derivedInternalType,
	fieldPlaceholder,
	idSchemaOwner,
	isSchemaWrittenInPlace,
	noHandWrittenFormSchema,
	ownerOfId,
} from '@/checks/derivation.js'

// turystack-proof:pattern-data — the dirty sources below are deliberate violations, held as data so the checks can be proved to fire on them.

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

async function messagesOf(check: Check, files: Record<string, string>) {
	const result = await check.run(contextOf(files))

	return result.violations.map((violation) => violation.message)
}

const ORGANIZATION =
	"export const organizationSchema = z.object({\n  organization_id: PrefixedIdSchema('org'),\n  name: z.string(),\n})"

describe('SCH-11 · an id is declared once, by its owner', () => {
	it('names the owner of an id', () => {
		expect(ownerOfId('organization_id')).toBe('organizationSchema')
		expect(ownerOfId('user_session_id')).toBe('userSessionSchema')
	})

	it.each([
		[
			'z.uuid()',
			true,
		],
		[
			'z.string().optional()',
			true,
		],
		[
			'IdsSchema()',
			false,
		],
		[
			'z.array(organizationSchema.shape.organization_id)',
			false,
		],
		[
			'organizationSchema.shape.organization_id',
			false,
		],
		[
			'organizationSchema.shape.organization_id.optional()',
			false,
		],
		[
			'OrganizationIdSchema',
			false,
		],
		[
			"PrefixedIdSchema('org')",
			true,
		],
		[
			'IdSchema()',
			true,
		],
	])('%s written in place: %s', (value, expected) => {
		expect(isSchemaWrittenInPlace(value)).toBe(expected)
	})

	it('refuses an id written again in another schema, an extend and a contract', async () => {
		const messages = await messagesOf(idSchemaOwner, {
			'apps/api/src/controllers/console/iam/member/member.controller.contract.ts':
				'export const inviteBody = membershipSchema.pick({}).extend({\n  organization_id: z.uuid(),\n})',
			'domains/iam/src/membership.schema.ts':
				"export const membershipSchema = z.object({\n  membership_id: PrefixedIdSchema('mbr'),\n  organization_id: z.string(),\n})",
			'domains/iam/src/organization.schema.ts': ORGANIZATION,
		})

		expect(messages).toEqual([
			expect.stringContaining('organizationSchema.shape.organization_id'),
			expect.stringContaining('organizationSchema.shape.organization_id'),
		])
	})

	it("refuses the owner's PrefixedIdSchema written again, and keeps the owner's own", async () => {
		expect(
			await messagesOf(idSchemaOwner, {
				'domains/iam/src/membership.schema.ts':
					"export const membershipSchema = z.object({\n  membership_id: PrefixedIdSchema('mbr'),\n  organization_id: PrefixedIdSchema('org'),\n})",
				'domains/iam/src/organization.schema.ts': ORGANIZATION,
			}),
		).toEqual([
			expect.stringContaining(
				"`organization_id` is written again (`PrefixedIdSchema('org')`) — it is declared once, in organizationSchema",
			),
		])
	})

	it('does not judge an id whose owner the contract does not declare', async () => {
		const result = await idSchemaOwner.run(
			contextOf({
				'domains/iam/src/social.schema.ts':
					'export const socialProfileSchema = z.object({\n  provider_user_id: z.string(),\n})',
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('does not take a list filter factory for the id restated', async () => {
		expect(
			await messagesOf(idSchemaOwner, {
				'apps/api/src/controllers/console/iam/member/member.controller.contract.ts':
					'export const filter = z.object({\n  organization_id: IdsSchema(),\n})',
				'domains/iam/src/organization.schema.ts': ORGANIZATION,
			}),
		).toEqual([])
	})

	it('does not read a list filter, which is not a z.object', async () => {
		expect(
			await messagesOf(idSchemaOwner, {
				'apps/api/src/controllers/console/iam/member/member.controller.contract.ts':
					'export const listQuery = QuerySchema({\n  filter: {\n    organization_id: IdsSchema(),\n  },\n})',
				'domains/iam/src/organization.schema.ts': ORGANIZATION,
			}),
		).toEqual([])
	})
})

const ROLE =
	"export const roleSchema = z.object({\n  role_id: PrefixedIdSchema('rol'),\n  key: z.string(),\n  name: z.string(),\n})"

describe('SCH-1 / COM-2 · an internal type is derived, never restated', () => {
	it.each([
		'string',
		'readonly string[]',
		'string | null',
		'Array<string>',
	])('refuses a field the entity types, written as %s', async (type) => {
		const messages = await messagesOf(derivedInternalType, {
			'domains/iam/src/role.schema.ts': ROLE,
			'domains/iam/src/seed/seed.types.ts': `export type RoleSeed = {\n  key: ${type}\n}`,
		})

		expect(messages).toHaveLength(1)
	})

	it("does not read a component's props: they are its own API", async () => {
		expect(
			await messagesOf(derivedInternalType, {
				'apps/console/src/ui/field/field.types.ts':
					'export type FieldProps = {\n  name: string\n}',
				'domains/iam/src/role.schema.ts': ROLE,
			}),
		).toEqual([])
	})

	it('allows a derived field and a field no entity has', async () => {
		expect(
			await messagesOf(derivedInternalType, {
				'domains/iam/src/role.schema.ts': ROLE,
				'domains/iam/src/seed/seed.types.ts':
					"export type RoleSeed = {\n  key: Role['key']\n  label: string\n}",
			}),
		).toEqual([])
	})

	it('reads a domain against its own entities only: it imports no other domain and no route contract', async () => {
		const seed = 'export type LineInput = {\n  key: string\n}'

		expect(
			await messagesOf(derivedInternalType, {
				'apps/api/src/controllers/console/billing/line/line.controller.contract.ts':
					'export const lineBody = z.object({\n  key: z.string(),\n})',
				'domains/billing/src/entities/line/line.schema.ts':
					'export const lineSchema = z.object({\n  amount: z.number(),\n})',
				'domains/billing/src/use-cases/line/create-line/create-line.types.ts':
					seed,
				'domains/iam/src/role.schema.ts': ROLE,
			}),
		).toEqual([])
	})

	it('takes one common word for the entity only where the entity is the subject', async () => {
		expect(
			await messagesOf(derivedInternalType, {
				'domains/iam/src/entities/role/role.schema.ts': ROLE,
				'domains/iam/src/ports/directory/directory.types.ts':
					'export type DirectoryRole = {\n  name: string\n  role_id: string\n}',
				'domains/iam/src/use-cases/role/create-role/create-role.types.ts':
					'export type CreateRoleInput = {\n  name: string\n}\nexport type NeighbourFacts = {\n  name: string\n}',
			}),
		).toEqual([
			expect.stringContaining('DirectoryRole.role_id'),
			expect.stringContaining('CreateRoleInput.name'),
		])
	})

	it("does not take a screen's own shape for the wire", async () => {
		expect(
			await messagesOf(derivedInternalType, {
				'apps/console/package.json': '{}',
				'apps/console/src/ui/filter-tabs/filter-tabs.types.ts':
					'export type FilterTabsOption = {\n  key: string\n  name: string\n}',
				'domains/iam/src/role.schema.ts': ROLE,
			}),
		).toEqual([])
	})

	it('reads ~orchestration against every entity, and an app against the contract', async () => {
		const input = 'export type RoleInput = {\n  role_id: string\n}'

		expect(
			await messagesOf(derivedInternalType, {
				'apps/console/package.json': '{}',
				'apps/console/src/features/role/support/role/role.types.ts': input,
				'domains/~orchestration/src/flows/role/create-role/create-role.types.ts':
					input,
				'domains/iam/src/role.schema.ts': ROLE,
			}),
		).toHaveLength(2)
	})

	it("does not read an adapter's types: they are the provider's wire", async () => {
		expect(
			await messagesOf(derivedInternalType, {
				'domains/iam/src/adapters/directory/directory.types.ts':
					'export type DirectoryRole = {\n  key: string\n}',
				'domains/iam/src/role.schema.ts': ROLE,
			}),
		).toEqual([])
	})

	it('skips a project with no entity schema', async () => {
		const result = await derivedInternalType.run(
			contextOf({
				'domains/iam/src/seed/seed.types.ts':
					'export type RoleSeed = { key: string }',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('FRM-1 · the form schema comes from the SDK', () => {
	it('refuses z.object in a layout and anywhere in packages/web-ui/src, not in a test', async () => {
		const result = await noHandWrittenFormSchema.run(
			contextOf({
				'apps/console/src/layouts/root-layout/root-layout.test.tsx':
					'const fixture = z.object({})',
				'apps/console/src/layouts/root-layout/root-layout.tsx':
					'const schema = z.object({})',
				'packages/web-ui/src/features/account/components/user-name-setting/user-name-setting.test.tsx':
					'const fixture = z.object({})',
				'packages/web-ui/src/features/account/components/user-name-setting/user-name-setting.tsx':
					'const schema = z.strictObject({})',
				'packages/web-ui/src/features/account/hooks/use-user-name-form/use-user-name-form.ts':
					'const schema = z.object({})',
			}),
		)

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'apps/console/src/layouts/root-layout/root-layout.tsx',
			'packages/web-ui/src/features/account/components/user-name-setting/user-name-setting.tsx',
			'packages/web-ui/src/features/account/hooks/use-user-name-form/use-user-name-form.ts',
		])
	})

	it('sends an app to the SDK and packages/web-ui, which has none, to @turystack/fields', async () => {
		const result = await noHandWrittenFormSchema.run(
			contextOf({
				'apps/console/src/features/account/components/user-name-setting/user-name-setting.tsx':
					'const schema = z.object({})',
				'packages/web-ui/src/features/account/components/user-name-setting/user-name-setting.tsx':
					'const schema = z.object({})',
			}),
		)
		const [app, webUi] = result.violations.map((violation) => violation.message)

		expect(app).toContain('`~sdk/schemas`')
		expect(app).not.toContain('@turystack/fields')
		expect(webUi).toContain('`@turystack/fields`')
		expect(webUi).toContain('has no SDK')
		expect(webUi).not.toContain('~sdk/schemas')
	})
})

describe('FRM-12 · every form field has a placeholder', () => {
	it.each([
		"<Select {...register('kind')} />",
		'<Input placeholder="" />',
		'<Textarea value={value} />',
		'<OTPInput length={6} />',
	])('refuses %s', async (tag) => {
		const messages = await messagesOf(fieldPlaceholder, {
			'apps/console/src/ui/a/a.tsx': `export const A = () => ${tag}`,
		})

		expect(messages).toHaveLength(1)
	})

	it('does not ask a hidden input for a placeholder', async () => {
		expect(
			await messagesOf(fieldPlaceholder, {
				'apps/console/src/ui/a/a.tsx':
					'export const A = () => <Input type="hidden" value={token} />',
			}),
		).toEqual([])
	})

	it('reads attributes across lines and past arrow functions', async () => {
		expect(
			await messagesOf(fieldPlaceholder, {
				'apps/console/src/ui/a/a.tsx':
					"export const A = () => (\n  <Input\n    onChange={(value) => change(value > 1)}\n    placeholder={t('example')}\n  />\n)",
			}),
		).toEqual([])
	})

	it('does not take a compound part for the field, nor judge a forwarded spread', async () => {
		const result = await fieldPlaceholder.run(
			contextOf({
				'apps/console/src/ui/a/a.tsx':
					'export const A = (properties) => <Select.Option value="x" /> && <Input {...properties} />',
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('does not judge the react-ui library', async () => {
		const result = await fieldPlaceholder.run(
			contextOf({
				'package.json': '{"name":"@turystack/react-ui"}',
				'src/components/form/form.tsx': 'export const A = () => <Input />',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})
