import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import {
	commentsOf,
	constantsFile,
	importKindOf,
	noLawIdInCode,
	sectionSpacing,
} from '@/checks/code-text.js'

// turystack-proof:pattern-data — the dirty projects below are deliberate violations, held as data so the checks can be proved to fire on them.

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

async function findingsOf(check: Check, files: Record<string, string>) {
	const result = await check.run(contextOf(files))

	return result.violations.map(
		(violation) =>
			`${violation.rule} ${violation.file}${violation.line ? `:${violation.line}` : ''}`,
	)
}

const SPA = {
	'apps/console/package.json': '{}',
	'apps/console/vite.config.ts': 'export default {}',
}

describe('commentsOf', () => {
	it('reads line and block comments, never one in a string, a template or a regex', () => {
		const source = [
			"const url = 'http://x' // the host",
			'const pattern = /\\/\\/ not a comment/',
			'const text = `/* nor this */`',
			'/** a doc */',
		].join('\n')

		expect(commentsOf(source).map((comment) => comment.text)).toEqual([
			'// the host',
			'/** a doc */',
		])
	})
})

describe('constants-file · PRJ-12', () => {
	it('does not read test support, and still reads the support a product runs', async () => {
		expect(
			await findingsOf(constantsFile, {
				...SPA,
				'apps/console/src/support/route/route.ts': 'export const TABS = []',
				'apps/console/src/support/test/fixtures/plan.ts':
					"export const PLAN_ID = 'pln_1'",
				'domains/billing/src/support/test/invoice.fixtures.ts':
					'export const PAID = {}',
			}),
		).toEqual([
			'PRJ-12 apps/console/src/support/route/route.ts:1',
		])
	})

	it('refuses an exported upper-snake constant outside *.constants.ts and *.enums.ts', async () => {
		expect(
			await findingsOf(constantsFile, {
				...SPA,
				'apps/api/src/config/config.schema.ts': 'export const CONFIG_KEYS = []',
				'apps/console/src/features/orders/order-list.tsx':
					'export const PAGE_SIZE = 20\nexport const OrderList = () => null',
				'domains/billing/src/ports/invoice.port.ts':
					"export const INVOICE_PORT = Symbol('INVOICE_PORT')\nexport interface InvoicePort {}",
				'domains/billing/src/ports/payment/payment.port.ts':
					"export const PAYMENT_PORT: unique symbol = Symbol('PAYMENT_PORT')\nexport const PAYMENT_TIMEOUT = 5000\nexport interface PaymentPort {}",
				'domains/iam/src/entities/otp/otp.constants.ts':
					'export const MAX_OTP_ATTEMPTS = 5',
				'domains/iam/src/ports/iam.links.ts':
					'export const IAM_LINKS: unique symbol = Symbol()',
				'packages/database/src/database.enums.ts':
					"export const OTP_PURPOSES = ['sign_in'] as const",
				'src/registry.ts': 'export const CHECKS = []',
			}),
		).toEqual([
			'PRJ-12 apps/api/src/config/config.schema.ts:1',
			'PRJ-12 apps/console/src/features/orders/order-list.tsx:1',
			'PRJ-12 domains/billing/src/ports/invoice.port.ts:1',
			'PRJ-12 domains/billing/src/ports/payment/payment.port.ts:2',
			'PRJ-12 domains/iam/src/ports/iam.links.ts:1',
		])
	})

	it('leaves a route contract’s named mock rows alone — contract data, not domain constants', async () => {
		const result = await constantsFile.run(
			contextOf({
				'apps/api/src/controllers/auth/iam/session/session.controller.contract.ts':
					'export const SIGNED_IN = {}\nexport const EXPIRED = {}',
			}),
		)

		expect(result.violations).toEqual([])
	})

	it('does not read a test, a local constant or a camel-case export', async () => {
		const result = await constantsFile.run(
			contextOf({
				'domains/iam/src/entities/otp/otp.entity.test.ts':
					'export const FIXED_NOW = 1',
				'domains/iam/src/entities/otp/otp.entity.ts':
					"const LIMIT = 3\nexport const otpTable = 'otp'\n// export const IN_COMMENT = 1",
			}),
		)

		expect(result.violations).toEqual([])
	})
})

describe('no-law-id-in-code · PRJ-13 / STR-12 / CMP-7', () => {
	it('refuses a law id in any comment of the project, by the skill of the file', async () => {
		expect(
			await findingsOf(noLawIdInCode, {
				...SPA,
				'apps/console/e2e/settings/members.e2e.test.ts':
					'// proves TST-L1\nit("x", () => {})',
				'apps/console/src/ui/money/money.tsx':
					'// see ARC-SEC-3\nexport const Money = () => null',
				'domains/iam/src/support/iam.exceptions.ts':
					'/**\n * The catalogue (IAM-15).\n */\nexport class IamException {}',
				'packages/web-ui/src/features/account/account-menu.tsx':
					"// a menu\nconst title = 'TST-9 is a string, not a comment'",
			}),
		).toEqual([
			'STR-12 apps/console/e2e/settings/members.e2e.test.ts:1',
			'CMP-7 apps/console/src/ui/money/money.tsx:1',
			'PRJ-13 domains/iam/src/support/iam.exceptions.ts:2',
		])
	})

	it('reads a route contract as the contract: its doc comments stay, a law id does not', async () => {
		expect(
			await findingsOf(noLawIdInCode, {
				'apps/api/package.json': '{}',
				'apps/api/src/controllers/console/iam/profile/profile.controller.contract.ts':
					'/**\n * The profile the console shows.\n */\nexport const getProfileRoute = defineRoute({})\n/** Signed in (HRN-44). */\nexport const SIGNED_IN = {}',
			}),
		).toEqual([
			'PRJ-13 apps/api/src/controllers/console/iam/profile/profile.controller.contract.ts:5',
		])
	})

	it('leaves standards, the product’s own ids and a library alone', async () => {
		const result = await noLawIdInCode.run(
			contextOf({
				'apps/blueprint/content/domains/sales/index.mdx':
					'**Prefixo:** `SALES`',
				'domains/sales/src/support/sales.crypto.ts':
					'// SHA-256 over UTF-8, per RFC-7231 and ISO-8601, in GMT-3 or UTC-3\n// SALES-4 and BILLING-AC-2\nexport function hash() {}',
				'src/checks/testing.ts': '// TST-7 is the law\nexport {}',
			}),
		)

		expect(result.violations).toEqual([])
	})

	it('refuses a doc comment and a multi-line comment in the product’s plain files only', async () => {
		expect(
			await findingsOf(noLawIdInCode, {
				...SPA,
				'apps/api/package.json': '{}',
				'apps/api/src/controllers/console/iam/member/member.controller.ts':
					'/** Members. */\nexport class MemberController {}',
				'apps/console/src/features/orders/order-total.ts':
					'// biome-ignore lint/x: y\n// one line why\nexport const total = 1',
				'apps/console/src/routes/_app/orders.tsx':
					'/* first\n   second */\nexport const Route = {}',
				'domains/iam/src/entities/role/role.entity.ts':
					'// one\n// two\nexport class Role {}',
				'domains/iam/src/support/iam.crypto.ts':
					'/**\n * Shared: the doc comment stays.\n */\nexport function hash() {}',
				'domains/iam/src/use-cases/role/create-role/create-role.test.ts':
					'/** a test may explain its setup */\nit("x", () => {})',
				'packages/web-ui/src/ui/avatar/avatar.tsx':
					'/** The avatar, by initials. */\nexport const Avatar = () => null',
			}),
		).toEqual([
			'PRJ-13 apps/api/src/controllers/console/iam/member/member.controller.ts:1',
			'STR-12 apps/console/src/routes/_app/orders.tsx:1',
			'PRJ-13 domains/iam/src/entities/role/role.entity.ts:2',
		])
	})
})

describe('section-spacing · PRJ-14 / STR-13', () => {
	it('reads the import kinds Biome separates', () => {
		expect(importKindOf('node:fs')).toBe('node')
		expect(importKindOf('path')).toBe('node')
		expect(importKindOf('zod')).toBe('package')
		expect(importKindOf('@turystack/nestjs-database')).toBe('package')
		expect(importKindOf('@acme/database')).toBe('package')
		expect(importKindOf('@/entities/role/role.entity.js')).toBe('local')
		expect(importKindOf('./x.js')).toBe('local')
		expect(importKindOf('#/x')).toBe('local')
	})

	it('refuses the constructor glued to the next decorator, the owner’s case', async () => {
		expect(
			await findingsOf(sectionSpacing, {
				'domains/iam/src/use-cases/session/list-sessions/list-sessions.ts': [
					"import { Injectable } from '@nestjs/common'",
					'',
					'@Injectable()',
					'export class ListSessionsUseCase {',
					'  constructor(',
					"    @InjectRepository('session') private readonly sessionRepository: Repository<'session'>,",
					'  ) {}',
					'  @Transactional()',
					'  async execute() {}',
					'  async other() {}',
					'}',
				].join('\n'),
			}),
		).toEqual([
			'PRJ-14 domains/iam/src/use-cases/session/list-sessions/list-sessions.ts:8',
			'PRJ-14 domains/iam/src/use-cases/session/list-sessions/list-sessions.ts:10',
		])
	})

	it('ends an import after its attribute clause, so a JSON import with a blank line after it passes', async () => {
		expect(
			await findingsOf(sectionSpacing, {
				'packages/brand/src/brand.constants.ts': [
					"import brandData from '@/brand.json' with { type: 'json' }",
					'',
					'export const brand = brandData',
				].join('\n'),
			}),
		).toEqual([])
		expect(
			await findingsOf(sectionSpacing, {
				'packages/brand/src/brand.constants.ts': [
					"import brandData from '@/brand.json' with { type: 'json' }",
					'export const brand = brandData',
				].join('\n'),
			}),
		).toEqual([
			'PRJ-14 packages/brand/src/brand.constants.ts:2',
		])
	})

	it('refuses import groups glued together and code glued to the imports', async () => {
		expect(
			await findingsOf(sectionSpacing, {
				...SPA,
				'apps/console/src/features/a.ts': [
					"import { readFile } from 'node:fs'",
					"import { z } from 'zod'",
					"import { b } from './b.js'",
					'export const a = 1',
				].join('\n'),
			}),
		).toEqual([
			'STR-13 apps/console/src/features/a.ts:2',
			'STR-13 apps/console/src/features/a.ts:3',
			'STR-13 apps/console/src/features/a.ts:4',
		])
	})

	it('accepts Biome’s own grouping, fields together, overloads and a leading comment', async () => {
		const result = await sectionSpacing.run(
			contextOf({
				'domains/iam/src/a.ts': [
					'import {',
					'  readFile,',
					"} from 'node:fs'",
					'',
					"import { Injectable } from '@nestjs/common'",
					"import { Logger } from '@turystack/nestjs-logger'",
					'',
					"import { Role } from '@acme/database'",
					'',
					"import { b } from '@/b.js'",
					"import './side-effect.js'",
					'',
					'export class A {',
					'  private readonly a = 1',
					'  private readonly b = 2',
					'',
					'  constructor(private readonly logger: Logger) {}',
					'',
					'  // why it reads twice',
					'  @Get()',
					'  read() {}',
					'',
					'  write(value: string): void',
					'  write(value: unknown) {}',
					'}',
				].join('\n'),
			}),
		)

		expect(result.violations).toEqual([])
	})
})
