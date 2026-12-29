import { expect, it } from 'vitest'

import { isDatabaseEnums, isDatabaseSchema } from '@/checks/database-files.js'

it('knows the tables and the enums in one file, and in one file per domain', () => {
	for (const file of [
		'packages/database/src/database.schema.ts',
		'packages/database/src/schema/billing-invoice.ts',
	]) {
		expect(isDatabaseSchema(file), file).toBe(true)
		expect(isDatabaseEnums(file), file).toBe(false)
	}

	for (const file of [
		'packages/database/src/database.enums.ts',
		'packages/database/src/schema/iam.enums.ts',
	]) {
		expect(isDatabaseEnums(file), file).toBe(true)
		expect(isDatabaseSchema(file), file).toBe(false)
	}

	for (const file of [
		'packages/database/src/schema/columns.test.ts',
		'packages/database/src/queries/list-condition.ts',
		'domains/iam/src/entities/user/user.schema.ts',
	]) {
		expect(isDatabaseSchema(file) || isDatabaseEnums(file), file).toBe(false)
	}
})
