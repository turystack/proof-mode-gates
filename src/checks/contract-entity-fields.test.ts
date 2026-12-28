import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { contractEntityFields } from '@/checks/contract-entity-fields.js'

const CONTRACT =
	'apps/api/src/controllers/console/billing/invoice/invoice.controller.contract.ts'

const DOMAIN = {
	'domains/billing/src/entities/invoice/invoice.schema.ts':
		'export const invoiceSchema = z.object({ invoice_id: z.string(), status: z.string() })',
	'domains/billing/src/entities/refund/refund.schema.ts':
		'export const refundSchema = z.object({ kind: z.string(), refund_id: z.string() })',
	'domains/iam/src/entities/user/user.schema.ts':
		'export const userSchema = z.object({ avatar_url: z.string(), user_id: z.string() })',
}

async function fieldsRefused(files: Record<string, string>) {
	const all: Record<string, string> = {
		...DOMAIN,
		...files,
	}
	const context = {
		files: Object.keys(all),
		read: async (file: string) => all[file] ?? '',
		workingDirectory: '/virtual',
	} as unknown as CheckContext
	const result = await contractEntityFields.run(context)

	return result.violations.map(
		({ message }) => /^`(\w+)`/.exec(message)?.[1] ?? message,
	)
}

describe('contract-entity-fields', () => {
	it('follows a constant born from the entity, in the file and in another module', async () => {
		await expect(
			fieldsRefused({
				'apps/api/src/contract/avatar.ts':
					"import { userSchema } from '@acme/iam'\nexport const avatarUrlField = userSchema.shape.avatar_url.meta({})",
				[CONTRACT]:
					"import { invoiceSchema } from '@acme/billing'\nimport { userSchema } from '@acme/iam'\nimport { avatarUrlField } from '@/contract/avatar.js'\nconst statusField = invoiceSchema.shape.status\nexport const invoiceItem = z.object({ avatar_url: avatarUrlField, status: statusField, user_id: userSchema.shape.user_id })",
			}),
		).resolves.toEqual([])
	})

	it('refuses a constant written by hand, here or in another module', async () => {
		await expect(
			fieldsRefused({
				'apps/api/src/contract/avatar.ts':
					'export const avatarUrlField = z.string()',
				[CONTRACT]:
					"import { invoiceSchema } from '@acme/billing'\nimport { userSchema } from '@acme/iam'\nimport { avatarUrlField } from '@/contract/avatar.js'\nconst statusField = z.string()\nexport const invoiceItem = z.object({ avatar_url: avatarUrlField, invoice_id: invoiceSchema.shape.invoice_id, status: statusField, user_id: userSchema.shape.user_id })",
			}),
		).resolves.toEqual([
			'avatar_url',
			'status',
		])
	})

	it('holds an object against the entities it names, not a namesake of the same domain', async () => {
		await expect(
			fieldsRefused({
				[CONTRACT]:
					"import { invoiceSchema } from '@acme/billing'\nexport const invoiceItem = invoiceSchema.pick({ invoice_id: true }).extend({ kind: z.enum(['a']) })\nexport const invoiceResponse = invoiceSchema.pick({ invoice_id: true }).extend({ status: z.string() })",
			}),
		).resolves.toEqual([
			'status',
		])
	})

	it('holds an object that names no entity against all of them', async () => {
		await expect(
			fieldsRefused({
				[CONTRACT]:
					"import { billingExceptions } from '@acme/billing'\nexport const createRefundBody = z.object({ kind: z.string() })",
			}),
		).resolves.toEqual([
			'kind',
		])
	})
})
