import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { runChecks } from '@/checks/registry.js'

const contextOf = (files: Record<string, string>): CheckContext => ({
	changed: [],
	files: Object.keys(files),
	read: async (file) => files[file] ?? '',
	workingDirectory: '/virtual',
})

async function run(id: string, files: Record<string, string>) {
	const [result] = await runChecks(contextOf(files), [
		id,
	])

	return result
}

const operation = (name: string, receives: string[] = []) =>
	`${receives
		.map((dependency) => `import { ${dependency} } from '@acme/any'`)
		.join('\n')}
@Injectable()
export class ${name} {
  constructor(
${receives
	.map(
		(dependency, index) =>
			`    @Inject(${dependency})\n    private readonly dependency${index}: ${dependency},`,
	)
	.join('\n')}
  ) {}
}
`

const PACKAGES = {
	'domains/~orchestration/package.json': '{"name":"@acme/orchestration"}',
	'domains/billing/package.json': '{"name":"@acme/billing"}',
	'domains/rental/package.json': '{"name":"@acme/rental"}',
}
const CREATE_RENTAL =
	'domains/rental/src/use-cases/rental/create-rental/create-rental.use-case.ts'
const FLOWS = 'domains/~orchestration/src/flows'
const STEPS = 'domains/~orchestration/src/steps'

describe('ARC-LAY-4 · gate:domain-no-other-operation', () => {
	it("refuses another domain's use-case, orchestrator and their types, whatever the alias", async () => {
		for (const statement of [
			"import { GetPlanUseCase } from '@acme/billing'",
			"import { GetPlanUseCase as Plan } from '@acme/billing'",
			"import type { RenewPlanOrchestrator } from '@acme/billing'",
		]) {
			const result = await run('domain-no-other-operation', {
				...PACKAGES,
				[CREATE_RENTAL]: `import { z } from 'zod'\n${statement}\n`,
			})

			expect(result.state).toBe('fail')
			expect(result.violations).toEqual([
				expect.objectContaining({
					file: CREATE_RENTAL,
					line: 2,
					rule: 'ARC-LAY-4',
				}),
			])
		}
	})

	it('refuses them through a subpath, a path, a namespace and a dynamic import', async () => {
		for (const statement of [
			"import { GetPlanUseCase } from '@acme/billing/plan'",
			"import { GetPlanUseCase } from '../../../../../billing/src/index.js'",
			"import * as billing from '@acme/billing'\nconst plan = billing.GetPlanUseCase",
			"const { GetPlanUseCase } = await import('@acme/billing')",
		]) {
			const result = await run('domain-no-other-operation', {
				...PACKAGES,
				[CREATE_RENTAL]: statement,
			})

			expect(result.violations).toEqual([
				expect.objectContaining({
					line: 1,
					rule: 'ARC-LAY-4',
				}),
			])
		}
	})

	it('passes a type that only ends like a flow or a step', async () => {
		const result = await run('domain-no-other-operation', {
			...PACKAGES,
			[CREATE_RENTAL]:
				"import type { OnboardingStep, OAuthFlow } from '@acme/billing'\nimport * as billing from '@acme/billing'\nbilling.planSchema",
		})

		expect(result.state).toBe('pass')
	})

	it('refuses anything of the orchestration package in a domain', async () => {
		const result = await run('domain-no-other-operation', {
			...PACKAGES,
			[CREATE_RENTAL]:
				"import { orchestrationProviders } from '@acme/orchestration'",
		})

		expect(result.violations[0]?.message).toContain('no domain imports it')
	})

	it("passes another domain's schema, its own operations, a flow, and a test", async () => {
		const result = await run('domain-no-other-operation', {
			...PACKAGES,
			[`${FLOWS}/rental/create-rental/create-rental.flow.ts`]:
				"import { GetPlanUseCase } from '@acme/billing'",
			'domains/rental/src/support/test/plan.ts':
				"import { GetPlanUseCase } from '@acme/billing'",
			[CREATE_RENTAL]:
				"import { planSchema } from '@acme/billing'\nimport { GetRentalUseCase } from '@acme/rental'",
			[CREATE_RENTAL.replace('.ts', '.test.ts')]:
				"import { GetPlanUseCase } from '@acme/billing'",
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toBe('1 domain file(s) inspected')
	})
})

describe('UC-16 · gate:orchestration-only-composes', () => {
	it('passes flows, steps, the barrel, the providers list and the tests', async () => {
		const result = await run('orchestration-only-composes', {
			[`${FLOWS}/rental/create-rental/create-rental.flow.test.ts`]:
				'new Repository<Rental>()',
			[`${FLOWS}/rental/create-rental/create-rental.flow.ts`]: operation(
				'CreateRentalFlow',
				[
					'CreateRentalUseCase',
				],
			),
			'domains/~orchestration/src/index.ts': "export * from './flows'",
			'domains/~orchestration/src/support/orchestration.providers.ts':
				'export const orchestrationProviders = []',
			'domains/~orchestration/src/support/test/directory.ts':
				'defineDatabaseTables({})',
		})

		expect(result.state).toBe('pass')
	})

	it('refuses what a domain owns: the file and the reach', async () => {
		const flow = `${FLOWS}/rental/create-rental/create-rental.flow.ts`
		const result = await run('orchestration-only-composes', {
			[flow]:
				'constructor(@InjectRepository(tables.rental) private readonly rentals: Repository<Rental>, @Inject(PAYMENT_PORT) private readonly payment: PaymentPort) {}',
			'domains/~orchestration/src/database.tables.ts': '',
			'domains/~orchestration/src/entities/rental/rental.entity.ts': '',
			'domains/~orchestration/src/support/rental.rules.ts': '',
		})

		expect(result.violations.map(({ file }) => file)).toEqual([
			flow,
			flow,
			flow,
			'domains/~orchestration/src/database.tables.ts',
			'domains/~orchestration/src/entities/rental/rental.entity.ts',
			'domains/~orchestration/src/support/rental.rules.ts',
		])
	})

	it('says nothing where the project has no such package', async () => {
		const result = await run('orchestration-only-composes', {
			[CREATE_RENTAL]: '',
		})

		expect(result.state).toBe('skipped')
	})
})

describe('UC-15 · gate:step-reused', () => {
	const step = {
		[`${STEPS}/rental/charge-rental/charge-rental.step.ts`]:
			operation('ChargeRentalStep'),
	}
	const flow = (name: string, receives: string[]) => ({
		[`${FLOWS}/rental/${name}/${name}.flow.ts`]: operation(
			`${name
				.split('-')
				.map((word) => word[0]?.toUpperCase() + word.slice(1))
				.join('')}Flow`,
			receives,
		),
	})

	it('asks for two flows', async () => {
		const once = await run('step-reused', {
			...step,
			...flow('create-rental', [
				'ChargeRentalStep',
			]),
		})
		const never = await run('step-reused', step)
		const twice = await run('step-reused', {
			...step,
			...flow('create-rental', [
				'ChargeRentalStep',
			]),
			...flow('extend-rental', [
				'ChargeRentalStep',
			]),
		})

		expect(once.violations[0]?.message).toContain(
			'used by CreateRentalFlow alone',
		)
		expect(never.violations[0]?.message).toContain('used by no flow')
		expect(twice.state).toBe('pass')
	})
})

describe('UC-17 · gate:operation-called', () => {
	const CONTROLLER = 'apps/api/src/controllers/console/rental.controller.ts'

	it('counts a route, a handler, another operation and a seed as callers', async () => {
		for (const caller of [
			CONTROLLER,
			'apps/workers/src/domains/rental/consumers/create-rental.handler.ts',
			`${FLOWS}/rental/open-rental/open-rental.flow.ts`,
			'domains/rental/src/support/rental.seed.ts',
			'apps/api/src/app.module.ts',
			'apps/api/src/testing/rental.test-factories.ts',
		]) {
			const result = await run('operation-called', {
				[caller]:
					'constructor(private readonly create: CreateRentalUseCase) {}',
				[CREATE_RENTAL]: operation('CreateRentalUseCase'),
			})

			expect(result.state).toBe('pass')
		}
	})

	it('counts a port it answers as a call, which is the port gate to refuse', async () => {
		const result = await run('operation-called', {
			'apps/api/src/modules/billing.module.ts':
				'@Module({ providers: [{ provide: RENTAL_PORT, useExisting: CreateRentalUseCase }] })',
			[CREATE_RENTAL]: operation('CreateRentalUseCase'),
		})

		expect(result.state).toBe('pass')
	})

	it('reads only the operation of its file, and tells two of one name apart', async () => {
		const LIST = 'use-cases/setting/list-settings/list-settings.use-case.ts'
		const result = await run('operation-called', {
			...PACKAGES,
			'apps/api/src/controllers/settings.controller.ts':
				"import { ListSettingsUseCase } from '@acme/billing'\nnew ListSettingsUseCase()",
			[`domains/billing/src/${LIST}`]: `class SettingPolicy {}\n${operation('ListSettingsUseCase')}`,
			[`domains/rental/src/${LIST}`]: operation('ListSettingsUseCase'),
		})

		expect(result.violations.map(({ file }) => file)).toEqual([
			`domains/rental/src/${LIST}`,
		])
	})

	it('refuses an operation only listed, tested or named in a comment', async () => {
		const result = await run('operation-called', {
			[CONTROLLER]: '// CreateRentalUseCase was here',
			[CREATE_RENTAL]: operation('CreateRentalUseCase'),
			[CREATE_RENTAL.replace('.use-case.ts', '.types.ts')]:
				'type Of = CreateRentalUseCase',
			[CREATE_RENTAL.replace('.ts', '.test.ts')]: 'new CreateRentalUseCase()',
			'domains/rental/src/index.ts': 'export { CreateRentalUseCase }',
			'domains/rental/src/rental.module.ts': '[CreateRentalUseCase]',
			'domains/rental/src/support/rental.providers.ts': '[CreateRentalUseCase]',
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				file: CREATE_RENTAL,
				rule: 'UC-17',
			}),
		])
	})
})

describe('~orchestration is no domain', () => {
	it('owes no code, and holds no handler', async () => {
		const codes = await run('domain-codes', {
			...PACKAGES,
			'package.json':
				'{"turystack":{"domainCodes":{"billing":"bil","rental":"ren"}}}',
		})
		const handler = await run('handler-placement', {
			...PACKAGES,
			'apps/workers/src/domains/~orchestration/consumers/open-rental.handler.ts':
				"@Handler('eventbridge-sqs', { event: RentalCreated })\nclass OpenRentalHandler {}",
		})

		expect(codes.state).toBe('pass')
		expect(handler.state).toBe('fail')
	})
})
