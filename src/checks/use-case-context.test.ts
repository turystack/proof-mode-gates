import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import {
	operationComposition,
	useCaseShape,
} from '@/checks/backend-structure.js'
import { domainAnatomy } from '@/checks/domain-anatomy.js'
import {
	contextOwnsTable,
	supportNoRepository,
	useCaseFolderContext,
	useCaseOwnContext,
	useCasePathOf,
} from '@/checks/use-case-context.js'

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
		(violation) => `${violation.rule} ${violation.file}`,
	)
}

const injecting = (...tables: string[]) =>
	`export class X {\n  constructor(\n${tables
		.map(
			(table) =>
				`    @InjectRepository('${table}') private readonly r${table}: Repository<'${table}'>,`,
		)
		.join('\n')}\n  ) {}\n}`

describe('use-case-folder-context · PRJ-5', () => {
	it('reads the context and the operation of a file', () => {
		expect(
			useCasePathOf('domains/iam/src/use-cases/role/create-role/index.ts'),
		).toEqual({
			context: 'role',
			domain: 'domains/iam',
			file: 'index.ts',
			operation: 'create-role',
		})
		expect(
			useCasePathOf('domains/iam/src/use-cases/create-role/create-role.ts'),
		).toBeUndefined()
	})

	it('refuses the flat layout and a folder inside an operation, never the barrels', async () => {
		expect(
			await findingsOf(useCaseFolderContext, {
				'domains/iam/src/use-cases/.gitkeep': '',
				'domains/iam/src/use-cases/create-role/create-role.ts': '',
				'domains/iam/src/use-cases/index.ts': '',
				'domains/iam/src/use-cases/role/create-role/create-role.ts': '',
				'domains/iam/src/use-cases/role/create-role/steps/validate.ts': '',
				'domains/iam/src/use-cases/role/index.ts': '',
			}),
		).toEqual([
			'PRJ-5 domains/iam/src/use-cases/create-role/create-role.ts',
			'PRJ-5 domains/iam/src/use-cases/role/create-role/steps/validate.ts',
		])
	})
})

describe('use-case-own-context · UC-8', () => {
	it.each([
		[
			'role',
			'role',
			true,
		],
		[
			'role',
			'role_permission',
			true,
		],
		[
			'permission',
			'role_permission',
			true,
		],
		[
			'social-identity',
			'user_social_identity',
			true,
		],
		[
			'user',
			'user_social_identity',
			true,
		],
		[
			'user',
			'session',
			false,
		],
		[
			'organization',
			'membership',
			false,
		],
		[
			'role',
			'roles_archive',
			false,
		],
	])('the %s context owns %s: %s', (context, table, expected) => {
		expect(contextOwnsTable(context, table)).toBe(expected)
	})

	it('refuses another context’s table, wherever in the file', async () => {
		const result = await useCaseOwnContext.run(
			contextOf({
				'domains/iam/src/use-cases/organization/create-organization/create-organization.test.ts':
					injecting('membership'),
				'domains/iam/src/use-cases/organization/create-organization/create-organization.ts':
					injecting('organization', 'workspace', 'membership'),
			}),
		)

		expect(
			result.violations.map(
				(violation) =>
					`${violation.line} ${/injecting the (\w+) repository/.exec(violation.message)?.[1]}`,
			),
		).toEqual([
			'4 workspace',
			'5 membership',
		])
	})

	it.each([
		[
			'role',
			'iam_role',
			true,
		],
		[
			'role',
			'iam_role_permission',
			true,
		],
		[
			'permission',
			'iam_role_permission',
			true,
		],
		[
			'social-identity',
			'iam_user_social_identity',
			true,
		],
		[
			'user',
			'iam_user',
			true,
		],
		[
			'organization',
			'iam_membership',
			false,
		],
		[
			'role',
			'billing_invoice',
			false,
		],
	])(
		'in domains/iam the %s context owns %s: %s',
		(context, table, expected) => {
			expect(contextOwnsTable(context, table, 'iam')).toBe(expected)
		},
	)

	it('reads a prefixed table without the domain prefix, across a project', async () => {
		const result = await useCaseOwnContext.run(
			contextOf({
				'domains/iam/src/use-cases/role/create-role/create-role.ts': injecting(
					'iam_role',
					'iam_role_permission',
					'iam_membership',
				),
			}),
		)

		expect(
			result.violations.map(
				(violation) =>
					`${violation.line} ${/injecting the (\w+) repository/.exec(violation.message)?.[1]}`,
			),
		).toEqual([
			'5 iam_membership',
		])
	})

	it('does not read a decorator quoted in a comment or a string', async () => {
		const result = await useCaseOwnContext.run(
			contextOf({
				'domains/iam/src/use-cases/role/get-role/get-role.ts':
					"// not @InjectRepository('user')\nconst text = \"@InjectRepository('user')\"\nexport class GetRoleUseCase {}",
			}),
		)

		expect(result.state).toBe('pass')
	})
})

describe('support-no-repository · PRJ-11', () => {
	it('refuses a function taking a Repository and a class injecting one; the seed stays', async () => {
		expect(
			await findingsOf(supportNoRepository, {
				'domains/iam/src/support/crypto/iam.hash.ts':
					'export function hash() {}',
				'domains/iam/src/support/iam.authority.ts':
					"export class Authority {\n  constructor(@InjectRepository('role') private readonly roleRepository) {}\n}",
				'domains/iam/src/support/iam.seed.ts': injecting('role'),
				'domains/iam/src/support/iam.sessions.test.ts':
					"const sessionRepository: Repository<'session'> = fake()",
				'domains/iam/src/support/iam.sessions.ts':
					"export function revoke(input: { repository: Pick<Repository<'session'>, 'update'> }) {}",
			}),
		).toEqual([
			'PRJ-11 domains/iam/src/support/iam.authority.ts',
			'PRJ-11 domains/iam/src/support/iam.sessions.ts',
		])
	})

	it('does not read a UserRepository-like name or a comment', async () => {
		const result = await supportNoRepository.run(
			contextOf({
				'domains/iam/src/support/iam.providers.ts':
					'// takes a Repository<x>\nexport type UserRepository<T> = T',
			}),
		)

		expect(result.state).toBe('pass')
	})
})

describe('the operation checks read the context layout', () => {
	const CONTEXT_LAYOUT = {
		'domains/order/src/orchestrators/checkout/place-order/index.ts': '',
		'domains/order/src/orchestrators/checkout/place-order/place-order.ts':
			'export class PlaceOrderOrchestrator {\n  execute() {}\n}',
		'domains/order/src/use-cases/index.ts': '',
		'domains/order/src/use-cases/order/cancel-order/cancel-order.ts':
			"import type { CancelOrderInput } from '@/use-cases/order/cancel-order/cancel-order.types.js'\nexport class CancelOrderUseCase {\n  execute(input: CancelOrderInput) {}\n  preview() {}\n}",
		'domains/order/src/use-cases/order/cancel-order/index.ts': '',
		'domains/order/src/use-cases/order/index.ts': '',
	}

	it('use-case-shape judges an operation under its context', async () => {
		expect(await findingsOf(useCaseShape, CONTEXT_LAYOUT)).toEqual([
			'UC-1 domains/order/src/use-cases/order/cancel-order/cancel-order.ts',
		])
	})

	it('domain-anatomy takes a context barrel for no operation', async () => {
		const result = await domainAnatomy.run(contextOf(CONTEXT_LAYOUT))

		expect(result.violations).toEqual([])
	})

	it('domain-anatomy still asks an operation under its context for its barrel', async () => {
		expect(
			await findingsOf(domainAnatomy, {
				'domains/order/src/entities/order/index.ts': '',
				'domains/order/src/entities/order/order.entity.ts': '',
				'domains/order/src/entities/order/order.mock.ts': '',
				'domains/order/src/entities/order/order.schema.ts': '',
				'domains/order/src/entities/order/order.types.ts': '',
				'domains/order/src/use-cases/order/cancel-order/cancel-order.ts': '',
			}),
		).toEqual([
			'PRJ-5 domains/order/src/use-cases/order/cancel-order',
		])
	})

	it('operation-composition sees an operation of another context, not its own files', async () => {
		expect(
			await findingsOf(operationComposition, {
				'domains/order/src/use-cases/order/cancel-order/cancel-order.ts':
					"import { refund } from '../../payment/refund-payment/refund-payment.js'\nimport { shape } from '@/use-cases/order/cancel-order/cancel-order.helpers.js'\nexport class CancelOrderUseCase {}",
				'domains/order/src/use-cases/order/close-order/close-order.ts':
					"import { x } from '@/use-cases/order/cancel-order/index.js'\nimport { y } from '../../../entities/order/order.entity.js'\nexport class CloseOrderUseCase {}",
			}),
		).toEqual([
			'ARC-LAY-9 domains/order/src/use-cases/order/cancel-order/cancel-order.ts',
			'ARC-LAY-9 domains/order/src/use-cases/order/close-order/close-order.ts',
		])
	})
})
