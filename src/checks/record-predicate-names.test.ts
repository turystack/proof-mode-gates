import { describe, expect, it } from 'vitest'

import { recordPredicateNames } from '@/checks/record-predicate-names.js'

const USE_CASE =
	'domains/iam/src/use-cases/role/update-role/update-role.use-case.ts'

async function refusedIn(source: string, file = USE_CASE) {
	const { violations } = await recordPredicateNames.run({
		changed: [
			file,
		],
		files: [
			file,
		],
		async read() {
			return source
		},
		workingDirectory: '/virtual',
	})

	return violations.map(({ line, message }) => {
		const [name, question, suggestion] = [
			...message.matchAll(/`([^`]+)`/g),
		].map(([, text]) => text)

		return `${line}:${name} ← ${question} → ${suggestion}`
	})
}

describe('PRJ-21 · the answer of a record names the record', () => {
	it.each([
		[
			'const dirty = product.isDirty()',
			'1:dirty ← product.isDirty() → productDirty',
		],
		[
			'const clean = !product.isDirty()',
			'1:clean ← product.isDirty() → productNotDirty',
		],
		[
			'const dirty = !!product.isDirty()',
			'1:dirty ← product.isDirty() → productDirty',
		],
		[
			'let hasItems: boolean = order.hasItems()',
			'1:hasItems ← order.hasItems() → orderHasItems',
		],
		[
			'const allowed = order.canCancel(now)',
			'1:allowed ← order.canCancel() → orderCanCancel',
		],
		[
			'\nconst owner = membership.role.isOwner()\n\nif (!owner) {}',
			'2:owner ← role.isOwner() → roleOwner',
		],
		[
			'const active = product?.isActive() ?? false',
			'1:active ← product.isActive() → productActive',
		],
		[
			'const active = product\n  .isActive()\nreturn active',
			'1:active ← product.isActive() → productActive',
		],
		[
			'const campaignActive = campaignEvaluator.isActive()',
			'1:campaignActive ← campaignEvaluator.isActive() → campaignEvaluatorActive',
		],
		[
			'const covered = stay.isCoveredBy(term)',
			'1:covered ← stay.isCoveredBy() → stayCovered',
		],
		[
			'const paid = orderCreated.isPaid()',
			'1:paid ← orderCreated.isPaid() → orderCreatedPaid',
		],
	])('%s', async (source, expected) => {
		expect(await refusedIn(source)).toEqual([
			expected,
		])
	})
})

describe('PRJ-21 · what passes', () => {
	it.each([
		'const productDirty = product.isDirty()',
		'const isProductDirty = product.isDirty()',
		'const productClean = !product.isDirty()',
		'const evaluatorActive = campaignEvaluator.isActive()',
		'const orderPaid = orderCreated.isPaid()',
		'const orderHasItems = orders.hasItems()',
		// The class is the record.
		'const draft = this.isDraft()',
		'const open = this.clockService.isOpen()',
		'const open = clockService.isOpen()',
		'const enabled = config.isEnabled(key)',
		// Utilities and the language's own values.
		'const list = Array.isArray(input.items)',
		'const open = Calendar.current.isOpen()',
		'const whole = Number.isInteger(value)',
		"import { z, dayjs } from 'x'\nconst valid = dayjs.isValid(value)",
		'const known = seats.has(id)',
		'const inside = seats.isSubsetOf(others)',
		'const own = record.hasOwnProperty(key)',
		// Only a part of the value.
		'const blocked = order.isPaid() && order.hasItems()',
		'const blocked = order.isPaid() ||\n  held',
		"const label = order.isPaid() ? 'paid' : 'open'",
		'const blocked = order.isPaid() !== true',
		'const blocked = held || order.isPaid()',
		// No answer of a question.
		'const cancelled = order.cancel()',
		'const issued = order.issue()',
		'const allowed = order.can.cancel.allowed',
		'// const dirty = product.isDirty()',
		"const text = 'const dirty = product.isDirty()'",
	])('%s', async (source) => {
		expect(await refusedIn(source)).toEqual([])
	})

	it('a file that is no operation', async () => {
		const source = 'const dirty = product.isDirty()'

		expect(
			await refusedIn(source, USE_CASE.replace('.use-case.ts', '.test.ts')),
		).toEqual([])
		expect(
			await refusedIn(source, 'domains/iam/src/entities/role/role.entity.ts'),
		).toEqual([])
	})
})
