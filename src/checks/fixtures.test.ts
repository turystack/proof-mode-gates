import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { boardFiles } from '@/board-files.fixture.js'
import { newRun, type Run } from '@/run-model.js'
import type { CheckContext } from '@/types.js'

import { CHECKS } from '@/checks/registry.js'

// turystack-proof:pattern-data — every pair below is a deliberate violation, held as data so the checks can be proved to fire on it.

/**
 * The fixture pair, for structural checks.
 *
 * The GritQL rules ship one file that must fail and one that must pass, because
 * a rule written from a single example catches that example and silently
 * catches nothing after a refactor. A structural check has exactly the same
 * failure mode, and a worse one on top: it *reimplements* a law rather than
 * executing it, so when it diverges from the law the divergence always favours
 * green.
 *
 * So each check declares two virtual projects here. Nothing is mocked — the
 * check runs its real `run()` against a real `CheckContext`; only the file
 * system is in memory, which is the part that would otherwise make this
 * unaffordable at seventy-odd checks.
 *
 * The test at the bottom is the one that keeps this honest: a check in the
 * registry with no pair here fails the suite. Adding a gate without proving it
 * fires is the omission this whole file exists to prevent.
 */

type Project = Record<string, string>

function contextOf(
	files: Project,
	changed?: string[],
	workingDirectory = '/virtual',
): CheckContext {
	return {
		changed: changed ?? Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory,
	}
}

/** One gated write: what the document publishes and the controller that names its key. */
const PAGE_PERMISSION_API: Project = {
	'apps/api/openapi/console.json': JSON.stringify({
		components: {
			schemas: {
				PermissionKey: {
					enum: [
						'console:invoice.read',
						'console:invoice.void',
					],
				},
			},
		},
		paths: {
			'/api/v1/console/invoices/{invoice_id}:void': {
				post: {
					operationId: 'voidInvoice',
				},
			},
		},
	}),
	'apps/api/src/controllers/console/invoice.controller.ts':
		"@Controller({ prefix: 'console', tag: 'Invoice' })\nexport class InvoiceController {\n  @ACL(PERMISSION.console.invoice.void)\n  @Route({ method: 'POST', path: 'invoices/:invoice_id::void' })\n  async void() {}\n}",
}

const CAMPAIGN_EVALUATOR_ENTITY = `import { Entity, EntityOf } from '@turystack/entity'

import {
  campaignEvaluatorSchema,
  campaignEvaluatorUsageSchema,
} from '@/entities/campaign-evaluator/campaign-evaluator.schema.js'
import { campaignExceptions } from '@/support/campaign.exceptions.js'

@Entity('campaign.campaign_evaluator_usage')
export class CampaignEvaluatorUsage extends EntityOf(
  campaignEvaluatorUsageSchema,
) {
  remaining(): number {
    return Math.max(this.evaluation_limit - this.evaluation_count, 0)
  }

  checkIfCanEvaluate(): void {
    const remaining = this.remaining()

    if (remaining === 0) {
      throw new campaignExceptions.evaluationLimitReached()
    }
  }
}

@Entity('campaign.campaign_evaluator')
export class CampaignEvaluator extends EntityOf(campaignEvaluatorSchema) {}
`

/** An aggregate with a child entity, whole: every check reads it in the last block of this file. */
const CAMPAIGN_EVALUATOR: Project = {
	'domains/campaign/package.json': '{ "name": "@acme/campaign" }',
	'domains/campaign/src/database.tables.ts': `import { defineDatabaseTables } from '@turystack/nestjs-database'

import { databaseSchema } from '@acme/database'

import { CampaignEvaluator } from '@/entities/campaign-evaluator/campaign-evaluator.entity.js'

export const campaignTables = defineDatabaseTables(databaseSchema, {
  campaign_evaluator: { entity: CampaignEvaluator },
})
`,
	'domains/campaign/src/entities/campaign-evaluator/campaign-evaluator.entity.ts':
		CAMPAIGN_EVALUATOR_ENTITY,
	'domains/campaign/src/entities/campaign-evaluator/campaign-evaluator.mock.ts': `import { CampaignEvaluator } from '@/entities/campaign-evaluator/campaign-evaluator.entity.js'

export function mockCampaignEvaluator() {
  return new CampaignEvaluator({})
}
`,
	'domains/campaign/src/entities/campaign-evaluator/campaign-evaluator.schema.ts': `import { z } from 'zod'

import { PrefixedIdSchema } from '@turystack/fields'

export const campaignEvaluatorSchema = z.object({
  campaign_evaluator_id: PrefixedIdSchema('cev').meta({ description: 'Evaluator id', example: 'cev_00UUlydRC08yZXp08ER3ybKc' }),
  evaluation_limit: z.number().int().meta({ description: 'Evaluations the evaluator may run', example: 10 }),
  created_at: z.date().meta({ description: 'Creation', example: '2026-11-02T10:00:00.000Z' }),
})

export const campaignEvaluatorUsageSchema = campaignEvaluatorSchema
  .pick({ campaign_evaluator_id: true, evaluation_limit: true })
  .extend({
    evaluation_count: z.number().int().meta({ description: 'Evaluations already run', example: 3 }),
  })
`,
	'domains/campaign/src/entities/campaign-evaluator/campaign-evaluator.types.ts': `import type { z } from 'zod'

import type { campaignEvaluatorSchema } from '@/entities/campaign-evaluator/campaign-evaluator.schema.js'

export type CampaignEvaluatorRow = z.infer<typeof campaignEvaluatorSchema>
`,
	'domains/campaign/src/entities/campaign-evaluator/index.ts':
		"export { CampaignEvaluator, CampaignEvaluatorUsage } from './campaign-evaluator.entity.js'\n",
	'packages/database/src/schema/campaign.schema.ts': `import { schema } from '@turystack/nestjs-database/postgresql'

export const campaignEvaluator = schema.table('campaign_evaluator', {
  campaign_evaluator_id: schema.id('cev').primaryKey(),
  evaluation_limit: schema.integer().notNull(),
  created_at: schema.timestamp().notNull(),
})
`,
}

type Pair = {
	clean: Project
	dirty: Project
	changedClean?: string[]
	changedDirty?: string[]
	/** A real directory, for a check that reads what the project installed. */
	workingDirectory?: string
}

/**
 * `env-names` reads the catalog from the project's installed
 * `@turystack/nestjs-config/env`, so its pair runs in a real directory holding
 * a minimal stand-in of that module — the files themselves stay in memory.
 */
function projectWithEnvCatalog(): string {
	const root = mkdtempSync(join(tmpdir(), 'env-names-fixture-'))
	const pkg = join(root, 'node_modules', '@turystack', 'nestjs-config')

	mkdirSync(join(pkg, 'dist', 'env'), {
		recursive: true,
	})
	writeFileSync(
		join(pkg, 'package.json'),
		JSON.stringify({
			exports: {
				'./env': {
					default: './dist/env/index.js',
				},
			},
			name: '@turystack/nestjs-config',
			type: 'module',
		}),
	)
	writeFileSync(
		join(pkg, 'dist', 'env', 'index.js'),
		[
			'export const ENV = { PORT: {}, DATABASE_URL: {}, BUCKET_NAME: {} }',
			"export const ENV_ALIASES = { STORAGE_BUCKET: 'BUCKET_NAME' }",
			'export const isCatalogued = (name) => name in ENV || /^[A-Z][A-Z0-9_]*_ORIGIN$/.test(name)',
		].join('\n'),
	)

	return root
}

const ENV_PROJECT = projectWithEnvCatalog()
const ENV_CONFIG = 'apps/api/src/config.schema.ts'

afterAll(() =>
	rmSync(ENV_PROJECT, {
		force: true,
		recursive: true,
	}),
)

/**
 * `pipeline-in-sync` runs the project's installed `turystack-pipeline check`,
 * so its pair runs in a real directory whose stand-in answers in sync; the
 * dirty project fails before the command is reached.
 */
function projectWithPipeline(): string {
	const root = mkdtempSync(join(tmpdir(), 'pipeline-in-sync-fixture-'))
	const bin = join(root, 'node_modules', '.bin')

	mkdirSync(bin, {
		recursive: true,
	})
	writeFileSync(
		join(bin, 'turystack-pipeline'),
		'#!/bin/sh\necho "pipeline in sync with pipeline/pipeline.ts"\n',
		{
			mode: 0o755,
		},
	)

	return root
}

const PIPELINE_PROJECT = projectWithPipeline()

afterAll(() =>
	rmSync(PIPELINE_PROJECT, {
		force: true,
		recursive: true,
	}),
)

/**
 * The checks that run the project's code (`contract-mocks`,
 * `scenario-coverage`, `messages-match-base`) call the API's own `tsx`. Their
 * pairs run in a real directory with two APIs whose stand-ins answer as the
 * contract and the catalogue would: `apps/api` with nothing to report,
 * `apps/broken` with one finding of each kind.
 */
function projectWithTsx(): string {
	const root = mkdtempSync(join(tmpdir(), 'contract-run-fixture-'))
	const answers = {
		api: {
			catalogue: '{"problems":{}}',
			contract: '{"codes":{},"exempted":[],"mocks":[],"scenarios":[]}',
		},
		broken: {
			catalogue:
				'{"problems":{"pt-br":[{"key":"iam.welcome","problem":"placeholder"}]}}',
			contract:
				'{"codes":{},"exempted":[],"mocks":["GET /console/orders · default: total is not a number"],"scenarios":["@console.listOrders:default"]}',
		},
	}

	for (const [api, answer] of Object.entries(answers)) {
		const bin = join(root, 'apps', api, 'node_modules', '.bin')

		mkdirSync(bin, {
			recursive: true,
		})
		writeFileSync(
			join(bin, 'tsx'),
			`#!/bin/sh\ncat > /dev/null\ncase "$2" in\n  *checkMessages*) echo '${answer.catalogue}' ;;\n  *) echo '${answer.contract}' ;;\nesac\n`,
			{
				mode: 0o755,
			},
		)
	}

	return root
}

const TSX_PROJECT = projectWithTsx()

afterAll(() =>
	rmSync(TSX_PROJECT, {
		force: true,
		recursive: true,
	}),
)

const RUN_CONTRACT = {
	'apps/api/src/contract.ts': 'export const contract = defineContract({})',
}
const RUN_CONTRACT_BROKEN = {
	'apps/broken/src/contract.ts': 'export const contract = defineContract({})',
}
const RUN_CATALOGUE = {
	'apps/api/src/app.module.ts': 'export class AppModule {}',
	'apps/api/src/i18n/index.ts': 'export const locales = []',
}
const RUN_CATALOGUE_BROKEN = {
	'apps/broken/src/app.module.ts': 'export class AppModule {}',
	'apps/broken/src/i18n/index.ts': 'export const locales = []',
}

const DOCS = 'apps/blueprint/content'
const BOARD = '.board'
const CASE_OK =
	'{"id":"TC-1","proves":"SALES-AC-1","level":"unit","state":"passed","text":"a paid order becomes cancelled"}'
const CASE = JSON.parse(CASE_OK) as Record<string, unknown>
const IMPACT = {
	data: [
		'order: + cancelled_at',
	],
	effects: [],
	operations: [
		'cancel an order — operator',
	],
	rules: [
		'SALES-1',
	],
	scheduled: [],
	screens: [],
}

const SCREEN_IMPACT = {
	...IMPACT,
	screens: [
		'order detail: Cancel',
	],
}
const SCREEN_CASE = {
	from: '.review/cases/orders.json#paid',
	id: 'TC-1',
	level: 'unit',
	state: 'passed',
}

/** The bar's file with one case, answered as given. */
const reviewCases = (status: string) =>
	`{"version":1,"feature":"Orders","cases":[{"id":"paid","group":"Cancel","given":"The order is paid","then":"The seats come back","path":"/orders/:id","kind":"decision","covers":["SALES-AC-1"],"status":"${status}"}]}`

/** A v2 task with every field, overridable — the shape the harness writes. */
function task(
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		approvedAt: null,
		approvedBy: null,
		blockedBy: null,
		cases: [
			CASE,
		],
		covers: [
			'SALES-AC-1',
		],
		deliveries: [],
		dependsOn: [],
		evidence: [],
		history: [
			{
				at: '2026-10-01',
				by: 'harness',
				status: 'open',
			},
		],
		id: 'T-1',
		impact: IMPACT,
		intent: 'operator cancels a paid order',
		owner: 'Ana Lopes',
		status: 'open',
		supersededBy: null,
		title: 'Cancel a paid order',
		touches: {
			apis: [],
			apps: [],
			consumers: [],
			domains: [
				'sales',
			],
			events: [],
			schedules: [],
		},
		...overrides,
	}
}

function boardOf(...tasks: Record<string, unknown>[]): Record<string, string> {
	return boardFiles(BOARD, {
		project: 'acme',
		schema: 'turystack.board/3',
		tasks,
	})
}

const DOING = {
	approvedAt: '2026-10-02',
	approvedBy: 'christopher',
	designValidatedAt: '2026-10-01',
	designValidatedBy: 'christopher',
	history: [
		{
			at: '2026-10-01',
			by: 'harness',
			status: 'open',
		},
		{
			at: '2026-10-03',
			by: 'harness',
			status: 'doing',
		},
	],
	status: 'doing',
}

const DONE = {
	...DOING,
	deliveries: [
		{
			at: '2026-10-04',
			report: 'reports/T-1/report.html',
			specHash: 'abc123def456',
		},
	],
	history: [
		...DOING.history,
		{
			at: '2026-10-04',
			by: 'harness',
			status: 'done',
		},
	],
	status: 'done',
}

const BOARD_DIRTY = boardOf(
	task({
		covers: [],
	}),
)
/** The repository's root manifest: the name the board has to carry. */
const ROOT_PACKAGE = '{"name":"acme","private":true}'
const REACT_UI_INDEX =
	"export * from './components/alert';\nexport * from './components/button';\nexport * from './components/card';\nexport * from './components/empty-state';\n"
const REACT_UI_TYPES: Project = {
	'node_modules/@turystack/react-ui/dist/components/alert/alert.types.d.ts':
		'export type AlertProps = {\n    /** Tone. */\n    tone?: AlertTone;\n    title?: string;\n    children?: React.ReactNode;\n};',
	'node_modules/@turystack/react-ui/dist/components/button/button.types.d.ts':
		'export type ButtonProps = {\n    children?: React.ReactNode;\n    disabled?: boolean;\n    loading?: boolean;\n    onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;\n    variant?: ButtonVariant;\n};',
	'node_modules/@turystack/react-ui/dist/components/card/card.types.d.ts':
		'export type CardProps = {\n    children: React.ReactNode;\n    padding?: CardPadding;\n};',
	'node_modules/@turystack/react-ui/dist/components/empty-state/empty-state.types.d.ts':
		'export type EmptyStateProps = {\n    action?: React.ReactNode;\n    bordered?: EmptyStateBordered;\n    description?: string;\n    title: string;\n};',
	'node_modules/@turystack/react-ui/dist/components/form/form.types.d.ts':
		'export type FormProps = {\n    children: React.ReactNode;\n    onSubmit: (event: React.FormEvent) => void;\n};',
	'node_modules/@turystack/react-ui/dist/components/input/input.types.d.ts':
		'export type InputProps = {\n    disabled?: boolean;\n    onChange?: (value: string) => void;\n    placeholder?: string;\n    value?: string;\n};',
	'node_modules/@turystack/react-ui/dist/components/typography/typography.types.d.ts':
		'export type TypographyProps = {\n    children: React.ReactNode;\n    variant?: TypographyVariant;\n};',
}
/** A domain's page: what it decides and the prefix every id carries. */
const SALES_INDEX = [
	'---',
	'title: Sales',
	'description: Pedidos e o seu cancelamento',
	'---',
	'',
	'Vendas decide quando um pedido pago pode ser cancelado.',
	'',
	'**Prefixo:** `SALES`.',
	'',
].join('\n')
/** An entity page that declares criteria; the retired one left the page. */
const ORDER_PAGE = [
	'---',
	'title: Order',
	'description: Um pedido pago e o seu cancelamento',
	'---',
	'',
	'Um pedido pago pode ser cancelado antes do envio.',
	'',
	'## Critérios de aceite',
	'',
	'- `SALES-AC-1` — dado um pedido pago, quando o operador cancela, então',
	'  ele fica cancelado.',
	'',
].join('\n')
/** A flow page that declares a rule; the retired one left the page. */
const RULES_PAGE = [
	'---',
	'title: Cancelamento',
	'description: O operador cancela um pedido pago',
	'---',
	'',
	'## Regras',
	'',
	'| Id | Regra |',
	'|---|---|',
	'| `SALES-1` | um pedido enviado não pode ser cancelado |',
	'',
].join('\n')
/** Where the docs keep the ids they retired: off the pages, for the gate. */
const RETIRED_REGISTRY = JSON.stringify({
	ids: [
		{
			id: 'SALES-2',
			reason: 'O envio passou a ser o único limite do cancelamento.',
			replacedBy: [
				'SALES-1',
			],
		},
		{
			id: 'SALES-AC-2',
			reason: 'O cancelamento repetido passou a ser o mesmo caso do primeiro.',
			replacedBy: [
				'SALES-AC-1',
			],
		},
	],
})
/** The docs of a project with one domain, every page filled. */
const DOCS_SITE: Project = {
	'apps/blueprint/ids-retired.json': RETIRED_REGISTRY,
	'package.json': ROOT_PACKAGE,
	[`${DOCS}/domains/sales/index.mdx`]: SALES_INDEX,
	[`${DOCS}/domains/sales/order-cancellation.mdx`]: RULES_PAGE,
	[`${DOCS}/domains/sales/order.mdx`]: ORDER_PAGE,
}
/** A harness project: what makes `.claude/skills/` mean one. */
const HARNESS: Project = {
	'.claude/skills/turystack-harness/SKILL.md':
		'---\nname: turystack-harness\n---\n\nLeave {/* turystack:unfilled */} where the source is silent.\n',
}
const GATE_REPORT = (phases: unknown, extra: Record<string, unknown> = {}) =>
	JSON.stringify({
		phases,
		schema: 'turystack.gate-report/1',
		task: {
			covers: [
				'SALES-AC-1',
			],
			id: 'T-1',
		},
		...extra,
	})
const CONTROLLER = 'src/features/orders/orders.controller.ts'
const SCHEMA = 'src/features/orders/orders.schema.ts'

/**
 * A run as the runner writes it, edited into the state under test. Built from
 * `newRun` so the fixture carries every field a real run.json has.
 */
function runOf(edit: (run: Run) => void): string {
	const run = newRun(
		'T-1',
		'task/T-1-cancel-order',
		new Date('2026-10-04T10:00:00Z'),
	)

	edit(run)

	return JSON.stringify(run)
}

const RUN_FILE = `${BOARD}/runs/T-1/run.json`

const ACTION_CONTRACT =
	'apps/api/src/controllers/console/sales/order/order.controller.contract.ts'

/** An order with a cancel that reads its radius and publishes its verdict. */
const ACTION_ROUTES = (cancel: string, read: string) =>
	`export const orderResponse = orderSchema.extend({ can: CanSchema(['cancel']) })\nexport const orderImpactQuery = z.object({ action: z.enum(['cancel']) })\nexport const orderRoutes = [\n  defineRoute({ audience: 'console', method: 'GET', mocks: { default: {} }, path: 'orders/{order_id}', response: ${read}, summary: 'Get', tag: 'Order' }),\n  defineRoute({ audience: 'console', method: 'GET', mocks: { default: {}, notice: {}, blocked: {}, irreversible: {} }, path: 'orders/{order_id}/impact', query: orderImpactQuery, response: ActionImpactSchema(), summary: 'Impact', tag: 'Order' }),\n  defineRoute({ audience: 'console', ${cancel} method: 'POST', mocks: { default: undefined }, path: 'orders/{order_id}:cancel', summary: 'Cancel', tag: 'Order' }),\n]\nexport const orderSchema = z.object({ order_id: z.string() })\n`

/**
 * `packages/web-ui` as it must be: a component that composes react-ui and
 * talks to nobody, and `src/client/` — the one entry point allowed the HTTP
 * client and the query cache. A comment and a copy text that name the doors
 * are not doors.
 */
const WEB_UI_COMPONENT =
	'packages/web-ui/src/features/account/components/user-name-setting/user-name-setting.tsx'
const WEB_UI_CLEAN: Project = {
	'packages/web-ui/package.json': '{ "name": "@acme/web-ui" }',
	'packages/web-ui/src/client/query-client/query-client.ts':
		"import { QueryClient } from '@tanstack/react-query'\nexport const createQueryClient = () => new QueryClient()",
	'packages/web-ui/src/client/sdk-client.ts':
		"import axios from 'axios'\nimport { QueryClient } from '@tanstack/react-query'\nexport const client = axios.create()",
	[WEB_UI_COMPONENT]:
		"import { Card } from '@turystack/react-ui'\n// the app runs the request: import { useQuery } from '@tanstack/react-query'\nconst hint = \"fetch('/api/v1') is the app's\"\nexport function UserNameSetting({ onSubmit }) { const save = () => onSubmit().then(() => refetch()); return <Card /> }",
}

/**
 * `packages/mobile-ui` as it must be, on both platforms: a component that
 * takes plain fields and hands back an `async` event, a screen model that
 * derives, manifests that depend on native-ui alone. A comment and a copy
 * text that name a door are not doors.
 */
const MOBILE_UI_SWIFT_COMPONENT =
	'packages/mobile-ui/ios/Sources/MobileUI/Features/Account/Components/UserNameSetting.swift'
const MOBILE_UI_KOTLIN_COMPONENT =
	'packages/mobile-ui/android/src/main/kotlin/com/acme/mobileui/features/account/components/UserNameSetting.kt'
const MOBILE_UI_CLEAN: Project = {
	'packages/mobile-ui/android/build.gradle.kts':
		'dependencies {\n  // the app brings molda-runtime, never this package\n  implementation(project(":nativeui"))\n}',
	'packages/mobile-ui/ios/Package.swift':
		'// MoldaRuntime is the app\'s\nlet package = Package(name: "MobileUI", dependencies: [.package(path: "../../../native-ui/ios")])',
	[MOBILE_UI_KOTLIN_COMPONENT]:
		'package com.acme.mobileui.features.account.components\n\nimport com.turystack.nativeui.TuryCard\n// import io.ktor.client.HttpClient is the app\'s\n\n@Composable\nfun UserNameSetting(name: String, email: String, onSubmit: suspend (String) -> Unit) {\n  val hint = "URLSession and HttpURLConnection are the app\'s"\n}',
	[MOBILE_UI_SWIFT_COMPONENT]:
		'import NativeUI\nimport SwiftUI\n/* import MoldaRuntime — the app\'s */\n\nstruct UserNameSetting: View {\n  let name: String\n  let email: String\n  let onSubmit: (String) async throws -> Void\n  var body: some View { TuryCard { Text("URLSession is the app\'s") } }\n}',
}

/**
 * A screen model as it must be, on both platforms: state and derivation over
 * native-molda's runtime types and the generated types, and no client.
 */
const SWIFT_SCREEN_MODEL =
	'apps/customer/ios/CustomerApp/Features/Profile/ScreenModels/ProfileScreenModel.swift'
const KOTLIN_SCREEN_MODEL =
	'apps/customer/android/app/src/main/kotlin/com/acme/customer/features/profile/models/ProfileScreenModel.kt'
const SCREEN_MODEL_CLEAN: Project = {
	[KOTLIN_SCREEN_MODEL]:
		'package com.acme.customer.features.profile.models\n\nimport com.acme.customer.api.Profile\nimport com.turystack.molda.runtime.ValidationIssue\nimport kotlinx.coroutines.flow.MutableStateFlow\n\nclass ProfileScreenModel {\n  val draft = MutableStateFlow("")\n  fun issuesFor(issues: List<ValidationIssue>) = issues.issuesFor("name")\n}',
	[SWIFT_SCREEN_MODEL]:
		'import CustomerApi\nimport MoldaRuntime\nimport Observation\n\n// the screen owns the QueryClient\n@Observable final class ProfileScreenModel {\n  var draft = ""\n  func fill(from profile: Profile) { draft = profile.user.name }\n}',
}

/** One audience as `apps/api` writes it, with one operation. */
const WRITE_SPEC = JSON.stringify({
	paths: {
		'/account': {
			delete: {
				operationId: 'deleteAccount',
			},
		},
		'/sessions': {
			post: {
				operationId: 'signIn',
			},
		},
	},
})
const WRITE_EVENTS = JSON.stringify({
	channels: {
		user_deleted: {
			address: 'iam.user_deleted',
		},
	},
})
const WRITE_ACTIONS =
	"export const AUDIT_EVENT_ACTIONS = ['user_deleted'] as const\n"
const WRITE_COVERAGE =
	'---\ntitle: Cobertura por operação\ndescription: x\n---\n\n| Operação | Audiences | Auditoria | Evento |\n|---|---|---|---|\n| `deleteAccount` | `member` | `user_deleted` | [`iam.user_deleted`](/events/iam/user-deleted) |\n\n| Operação | Audiences | Motivo | Evento |\n|---|---|---|---|\n| `signIn` | `member` | Autenticação. | — |\n'

const REFERENCE_SPEC = JSON.stringify({
	openapi: '3.1.0',
	paths: {
		'/members': {
			get: {
				operationId: 'listMembers',
			},
		},
	},
})

/** The blueprint after `pnpm api:generate`: copies, pages, the Overview table. */
const REFERENCE_SYNCED: Project = {
	'apps/api/openapi/console.json': REFERENCE_SPEC,
	'apps/blueprint/public/api-reference.json': JSON.stringify({
		paths: {
			'/api/v1/console/members': {
				get: {
					operationId: 'console.listMembers',
				},
			},
		},
	}),
	'apps/blueprint/public/openapi/console.json': REFERENCE_SPEC,
	[`${DOCS}/api-reference/console/member/console-list-members.mdx`]:
		'---\ntitle: Listar membros\ndescription: x\n---\n\n<ApiReference operation="console.listMembers" spec="/api-reference.json" />\n',
	'apps/blueprint/public/asyncapi/events.json': JSON.stringify({
		asyncapi: '3.0.0',
		channels: {
			invitation_created: {
				title: 'iam.invitation_created',
			},
		},
	}),
	[`${DOCS}/events/iam/invitation-created.mdx`]:
		'---\ntitle: iam.invitation_created\ndescription: x\n---\n\n<ApiReference channel="invitation_created" spec="/asyncapi/events.json" />\n',
	[`${DOCS}/events/index.mdx`]:
		'---\ntitle: Overview\ndescription: x\n---\n\n| Evento | Domain | Quem consome |\n|---|---|---|\n| [`iam.invitation_created`](/events/iam/invitation-created) | IAM | Ninguém ainda. |\n',
	'packages/events/package.json': '{}',
}

const PAIRS: Record<string, Pair> = {
	'access-log': {
		clean: {
			// The factory writes the access line; a seed script boots no HTTP app,
			// and a stream that stops on the client's `close` logs nothing.
			'apps/api/src/database/seed.ts':
				"import { NestFactory } from '@nestjs/core'\nconst context = await NestFactory.createApplicationContext(AppModule)\n",
			'apps/api/src/main.ts':
				"import { Server } from '@turystack/nestjs-server'\nawait Server.create(AppModule, () => ({ port: 3000 }))\n",
			'apps/api/src/stream/stream.controller.ts':
				"import { Controller } from '@nestjs/common'\nresponse.on('close', () => stream.destroy())\n// response.on('finish', log) in a comment is not code\n",
		},
		dirty: {
			'apps/api/src/logging/access.middleware.ts':
				"import { Injectable } from '@nestjs/common'\nresponse.on('finish', () => logger.info(request.originalUrl))\n",
			'apps/api/src/main.ts':
				"import { NestFactory } from '@nestjs/core'\nimport morgan from 'morgan'\nconst app = await NestFactory.create(AppModule)\napp.use(morgan('combined'))\n",
		},
	},

	'acl-coverage': {
		clean: {
			[CONTROLLER]: `class C {\n  @ACL('order:cancel')\n  @Route({ method: 'POST', path: ':orderId::cancel' })\n  async cancel() {}\n}`,
			// A public route says so itself, per route (CTL-4).
			'src/features/auth/auth.controller.ts': `@Controller({ path: 'auth', prefix: 'auth', tag: 'Auth' })\nexport class AuthController {\n  @Route({ method: 'POST', path: 'sign-in', summary: 'Sign In' })\n  @Public()\n  async signIn() {}\n}`,
			// 03-controllers Scenarios 2 and 4 write @ACL below @Route.
			'src/features/invites/invites.controller.ts': `@Controller({ path: 'invites', prefix: 'console', tag: 'Invite' })\n@Auth()\nexport class InviteConsoleController {\n  @Route({ method: 'POST', path: '', summary: 'Create Invite' })\n  @ACL('invite:create', (request) => ({ workspaceId: request.params.workspace_id }))\n  async create() {}\n}`,
		},
		dirty: {
			[CONTROLLER]: `class C {\n  @Route({ method: 'POST', path: ':orderId::cancel' })\n  async cancel() {}\n}`,
			// CTL-4: surface access alone is not the resource permission.
			'src/features/profile/profile.controller.ts': `@Controller({ path: 'profile', prefix: 'console', tag: 'Profile' })\n@Auth()\nexport class ProfileConsoleController {\n  @Route({ method: 'GET', path: '', summary: 'Get Profile' })\n  @ACL('profile:read')\n  async get() {}\n\n  @Route({ method: 'PATCH', path: '', summary: 'Update Profile' })\n  async update() {}\n}`,
			// CTL-4 is per route: a @Public() on the class answers for none of them.
			'src/features/sessions/sessions.controller.ts': `@Controller({ path: 'sessions', prefix: 'auth', tag: 'Session' })\n@Public()\nexport class SessionController {\n  @Route({ method: 'DELETE', path: ':session_id', summary: 'Delete Session' })\n  async remove() {}\n}`,
		},
	},

	'action-impact': {
		clean: {
			[ACTION_CONTRACT]: ACTION_ROUTES(
				"can: 'guarded', impact: 'read',",
				'orderResponse',
			),
		},
		dirty: {
			// ARC-CON-11: an action route nobody asked what it reaches; CTL-9: a
			// delete that reads its radius from a read that does not accept it.
			[ACTION_CONTRACT]: `${ACTION_ROUTES("can: 'guarded',", 'orderResponse')}export const removeOrder = defineRoute({ audience: 'console', can: 'none', impact: 'read', method: 'DELETE', mocks: { default: undefined }, path: 'orders/{order_id}', summary: 'Delete', tag: 'Order' })\n`,
		},
	},

	'action-outcome': {
		clean: {
			'apps/api/src/controllers/auth/iam/session/session.controller.contract.ts':
				"import { nextActionResponseSchema } from '@turystack/nestjs-oauth/contract'\nexport const SIGNED_IN = { next_action: { type: 'redirect', url: CALLBACK + `?code=design` } }\nexport const requestCodeResponse = z.object({ dispatch: CodeDispatchSchema(), next_action: NextActionSchema([RedirectNextActionSchema()], { id: 'RequestCodeNextAction' }).optional() })\nexport const exportRoute = defineRoute({ method: 'POST', status: 202, response: AsyncOperationSchema() })",
		},
		dirty: {
			'apps/api/src/controllers/auth/iam/session/session.controller.contract.ts':
				"export const requestCodeResponse = z.object({ sent: z.boolean(), redirect_to: z.string(), next_action: RedirectNextActionSchema().nullable() })\nexport const exportRoute = defineRoute({ method: 'POST', status: 202, response: z.object({ ok: z.boolean() }) })\nexport const RESET = { next_action: null, required_actions: [] }",
		},
	},

	'action-permission': {
		clean: {
			'apps/api/src/controllers/console/iam/invitation/invitation.controller.ts':
				"export class InvitationConsoleController {\n  @ACL(PERMISSION.console.member.invite)\n  @Route({\n    method: 'POST',\n    path: 'invitations',\n  })\n  async create() {}\n\n  @ACL(PERMISSION.console.invitation.revoke)\n  @Route({\n    method: 'GET',\n    path: 'invitations/:invitation_id/impact',\n  })\n  async impact() {}\n\n  @ACL(PERMISSION.console.invitation.revoke)\n  @Route({\n    method: 'POST',\n    path: 'invitations/:invitation_id::revoke',\n  })\n  async revoke() {}\n\n  @ACL(PERMISSION.console.profile.update)\n  @Route({\n    method: 'DELETE',\n    path: 'sessions/:session_id',\n  })\n  async signOut() {}\n\n  @ACL(PERMISSION.console.role.delete)\n  @Route({\n    method: 'DELETE',\n    path: 'roles/:role_id',\n  })\n  async removeRole() {}\n\n  @ACL(PERMISSION.console.role.archive)\n  @Route({\n    method: 'POST',\n    path: 'roles/:role_id::archive',\n  })\n  async archiveRole() {}\n\n  @ACL({ byQuery: 'action', keys: { archive: PERMISSION.console.role.archive, delete: 'console:role.delete' } })\n  @Route({\n    method: 'GET',\n    path: 'roles/:role_id/impact',\n  })\n  async roleImpact() {}\n}",
		},
		dirty: {
			'apps/api/src/controllers/console/iam/invitation/invitation.controller.ts':
				"export class InvitationConsoleController {\n  @ACL(PERMISSION.console.member.invite)\n  @Route({\n    method: 'POST',\n    path: 'invitations',\n  })\n  async create() {}\n\n  @ACL(PERMISSION.console.member.invite)\n  @Route({\n    method: 'POST',\n    path: 'invitations/:invitation_id::resend',\n  })\n  async resend() {}\n\n  @ACL(PERMISSION.console.role.write)\n  @Route({\n    method: 'DELETE',\n    path: 'roles/:role_id',\n  })\n  async remove() {}\n\n  @ACL(PERMISSION.console.invitation.read)\n  @Route({\n    method: 'GET',\n    path: 'invitations/:invitation_id/impact',\n  })\n  async impact() {}\n\n  @ACL({ byQuery: 'action', keys: { publish: PERMISSION.console.role.publish } })\n  @Route({\n    method: 'GET',\n    path: 'roles/:role_id/impact',\n  })\n  async roleImpact() {}\n}",
		},
	},

	'adapter-imports': {
		clean: {
			'apps/api/src/modules/billing-domain.module.ts':
				"import { BillingModule } from '@acme/billing'\nexport class BillingDomainModule {}",
			'domains/billing/package.json': '{"name":"@acme/billing"}',
			'domains/billing/src/use-cases/payment/refund-payment/refund-payment.use-case.ts':
				"import { PAYMENT_GATEWAY_PORT } from '../../../ports/payment-gateway/payment-gateway.port.js'\nexport class RefundPaymentUseCase {}",
		},
		dirty: {
			'apps/api/src/modules/billing-domain.module.ts':
				"import { PaymentModule } from '@acme/billing/src/adapters/payment/payment.module.js'\nexport class BillingDomainModule {}",
			// ARC-LAY-2: a use-case reaching the adapter behind its port, and
			// an app reaching a domain's adapters by name.
			'domains/billing/package.json': '{"name":"@acme/billing"}',
			'domains/billing/src/adapters/payment/stripe/stripe.adapter.ts':
				"import { invoiceSchema } from '@/entities/invoice/invoice.schema.js'\nexport class StripePaymentAdapter {}",
			'domains/billing/src/use-cases/payment/refund-payment/refund-payment.use-case.ts':
				"import { StripePaymentGatewayAdapter } from '../../../adapters/payment-gateway/stripe/stripe.adapter.js'\nexport class RefundPaymentUseCase {}",
		},
	},

	'adapter-structure': {
		clean: {
			'domains/billing/src/adapters/payment-gateway/payment-gateway.module.ts':
				'export class PaymentGatewayModule {}',
			'domains/billing/src/adapters/payment-gateway/stripe/stripe.adapter.ts':
				'export class StripePaymentGatewayAdapter {}',
			'domains/billing/src/ports/payment-gateway/payment-gateway.port.ts':
				"export const PAYMENT_GATEWAY_PORT = Symbol('PAYMENT_GATEWAY_PORT')\nexport interface PaymentGatewayPort { refund(): Promise<void> }",
			'domains/billing/src/ports/payment-gateway/payment-gateway.types.ts':
				'export type RefundInput = { amount: number }',
		},
		dirty: {
			// ARC-LAY-8: an adapter in the app. ADP-L1: a domain adapter with
			// no module and no port, and a port flat in ports/ instead of its
			// own ports/<name>/ folder.
			'apps/api/src/adapters/payment/stripe/stripe.adapter.ts':
				'export class StripeAdapter {}',
			'domains/billing/src/adapters/payment-gateway/stripe/stripe.adapter.ts':
				'export class StripePaymentGatewayAdapter {}',
			'domains/billing/src/ports/refund.port.ts':
				"export const REFUND_PORT = Symbol('REFUND_PORT')\nexport interface RefundPort {}",
		},
	},

	'api-source-shape': {
		clean: {
			'apps/api/src/app.module.ts':
				'@Module({ imports: [ConsoleAudienceModule, DatabasePlatformModule] })\nexport class AppModule {}',
			'apps/api/src/contract/contract.ts': '',
			'apps/api/src/i18n/index.ts': '',
			'apps/api/src/main.ts': '',
			'apps/api/src/modules/audiences/console.module.ts':
				'@Module({ controllers: [OrderConsoleController] })\nexport class ConsoleAudienceModule {}',
		},
		dirty: {
			'apps/api/src/app.module.ts':
				'@Module({ controllers: [OrderConsoleController], imports: [DatabaseModule.register({})] })\nexport class AppModule {}',
			'apps/api/src/contract/counts.ts': '',
			'apps/api/src/modules/billing-domain.module.ts': '',
		},
	},

	'audience-imports': {
		clean: {
			'apps/api/src/controllers/backoffice/iam/password/password.controller.contract.ts':
				"import { PasswordSchema } from '@turystack/fields'\nexport const changePasswordBody = z.object({ password: PasswordSchema() })",
			'apps/api/src/controllers/backoffice/iam/password/password.controller.ts':
				"import { changePasswordBody } from './password.controller.contract.js'\nexport class PasswordBackofficeController {}",
		},
		dirty: {
			// CTL-16: the backoffice reads the console's contract instead of
			// declaring its own.
			'apps/api/src/controllers/backoffice/iam/password/password.controller.contract.ts':
				"import { changePasswordBody } from '@/controllers/console/iam/password/password.controller.contract.js'\nexport const routes = [changePasswordBody]",
			'apps/api/src/controllers/backoffice/iam/password/password.controller.ts':
				"import { changePasswordBody } from '../../../console/iam/password/password.controller.contract.js'\nexport class PasswordBackofficeController {}",
		},
	},

	'audience-lists': {
		clean: {
			'apps/api/src/controllers/console/iam/profile/profile.controller.contract.ts': `export const routes = [\n  defineRoute({\n    audience: 'console',\n    method: 'GET',\n    operationId: 'getProfile',\n    path: 'profile',\n  }),\n]`,
			'apps/api/src/main.ts':
				"await Server.create(AppModule, () => ({\n  projects: [\n    { name: 'console', prefix: 'console', title: 'Console API' },\n  ],\n}))\n",
		},
		dirty: {
			// CTL-2: an audience the contract serves that main.ts publishes no project for.
			'apps/api/src/controllers/console/iam/profile/profile.controller.contract.ts': `export const routes = [\n  defineRoute({\n    audience: 'console',\n    method: 'GET',\n    operationId: 'getProfile',\n    path: 'profile',\n  }),\n]`,
			'apps/api/src/main.ts':
				"await Server.create(AppModule, () => ({\n  projects: [\n    { name: 'auth', prefix: 'auth', title: 'Auth API' },\n  ],\n}))\n",
		},
	},

	'audit-actor-from-envelope': {
		clean: {
			'apps/api/package.json':
				'{ "name": "@acme/api", "dependencies": { "@turystack/nestjs-context": "^1.3.0", "@turystack/nestjs-events": "^3.1.0" } }',
			'domains/audit/src/audit.catalogue.ts':
				"export const memberRoleChanged = defineAuditAction({\n  action: 'member_role_changed',\n  from: MembershipUpdated,\n  map: (fact) => ({ organization_id: fact.organization_id, subject: { membership_id: fact.membership_id } }),\n  subject: z.object({ membership_id: z.string() }),\n})",
			'domains/iam/src/entities/membership/membership.event.ts':
				"export const MembershipUpdated = defineEvent('iam.membership_updated', z.object({ identifier: z.string(), membership_id: z.string(), organization_id: z.string() }))",
			'domains/iam/src/use-cases/membership/update-membership/update-membership.use-case.ts':
				'export class UpdateMembershipUseCase {\n  async execute(input: UpdateMembershipInput) {\n    this.publisherService.publish(MembershipUpdated, { identifier: eventIdentifier(updated.membership_id, updated.updated_at), membership_id: updated.membership_id, organization_id: updated.organization_id })\n  }\n}',
		},
		dirty: {
			// no package reads the context: every event would be the system's
			'apps/api/package.json':
				'{ "name": "@acme/api", "dependencies": { "@turystack/nestjs-events": "^3.1.0" } }',
			'domains/audit/src/audit.catalogue.ts':
				"export const memberRoleChanged = defineAuditAction({\n  action: 'member_role_changed',\n  from: [MembershipUpdated],\n  map: (fact) => ({ organization_id: fact.organization_id, subject: { membership_id: fact.membership_id } }),\n  subject: z.object({ membership_id: z.string() }),\n})",
			'domains/iam/src/entities/membership/membership.event.ts':
				"export const MembershipUpdated = defineEvent('iam.membership_updated', z.object({ actor_user_id: z.string(), identifier: z.string(), membership_id: z.string() }))",
			'domains/iam/src/use-cases/membership/update-membership/update-membership.use-case.ts':
				'export class UpdateMembershipUseCase {\n  async execute(input: UpdateMembershipInput) {\n    this.publisherService.publish(MembershipUpdated, { actor_user_id: input.actor_user_id, identifier: eventIdentifier(updated.membership_id), membership_id: updated.membership_id, ip_address: this.request.ip, actor: auditActor() })\n  }\n}',
		},
	},

	'auth-gate-placement': {
		clean: {
			'src/orders/orders.page.tsx': 'export function Page() { return null }',
		},
		dirty: {
			'src/orders/orders.page.tsx':
				'export function Page() { if (can("read")) return null }',
			// RTE-7: the session checked inside the screen.
			'src/settings/settings.page.tsx':
				'export function Page() { const { data } = useSession(); return null }',
		},
	},

	// The `.shared`/`.composed` pair is how a library composes its own
	// primitives; a barrel that publishes either hands consumers the internal
	// props back. A module whose name merely contains the word stays clean.
	'axes-published': {
		clean: {
			'src/components/bulk-actions/bulk-actions.tsx':
				'export const BulkActions = () => <div className="bulk-actions" />',
			'src/components/bulk-actions/bulk-actions.types.ts':
				"export type BulkAction = {\n  variant?: 'default' | 'destructive'\n}\n\nexport type BulkActionsProps = {\n  actions: BulkAction[]\n}",
			'src/components/button/button.tsx':
				'export const Button = ({ variant, size }) => <button className="button" {...axes(styles, { size, variant })} />',
			'src/components/button/button.types.ts':
				"export type ButtonVariant = 'solid' | 'ghost'\n\nexport type ButtonProps = {\n  variant?: ButtonVariant\n  size?: 'sm' | 'md'\n}",
			'src/components/invoice-table/invoice-table.tsx':
				'export const InvoiceTable = ({ density }) => {\n  const shared = {\n    density,\n  }\n  return <Table<Row> onRowClick={(row) => row} {...shared} />\n}',
			'src/components/invoice-table/invoice-table.types.ts':
				"export type InvoiceTableProps = {\n  density?: 'compact' | 'default'\n}",
			'src/components/member-table/member-table.tsx':
				'export const MemberTable = ({ density }) => <Table columns={[]} density={density} />',
			'src/components/member-table/member-table.types.ts':
				"export type MemberTableProps = {\n  density?: 'compact' | 'default'\n}",
			'src/components/qr-code/qr-code.tsx':
				'export const QrCode = ({ size }) => <svg className="qr-code" width={size} />',
			'src/components/qr-code/qr-code.types.ts':
				'export type QrCodeProps = {\n  size?: number\n}',
			'src/components/tag/tag.tsx':
				'export const Tag = ({ tone }) => <span className="tag" data-tone={tone} />',
			'src/components/tag/tag.types.ts':
				"export type TagProps = {\n  tone?: 'info' | 'warning'\n}",
		},
		dirty: {
			'src/components/button/button.tsx':
				'export const Button = ({ variant, size }) => <button className="button" {...axes(styles, { size })} />',
			'src/components/button/button.types.ts':
				"export type ButtonVariant = 'solid' | 'ghost'\n\nexport type ButtonProps = {\n  variant?: ButtonVariant\n  size?: 'sm' | 'md'\n}",
		},
	},

	'barrel-internals': {
		clean: {
			'src/components/input/index.ts':
				"export * from './input'\nexport * from './input.types'\n",
			'src/index.ts':
				"export * from './components/input'\nexport * from './components/shared-card'\n",
		},
		dirty: {
			'src/components/input/index.ts':
				"export * from './input'\nexport type { InputComposition } from './input.shared'\n",
			'src/index.ts':
				"export * from './components/input'\nexport {\n\tComposedInput,\n} from './components/input/input.composed.js'\n",
		},
	},

	'barrel-shape': {
		clean: {
			// The generated SDK's entry is its generator's, wherever it lives.
			'apps/api/e2e/~sdk/member/index.ts':
				'export const createMember = createSdk()\n',
			// TXT-1: use-intl dictionaries and the locale loader are `index.ts`
			// by the law's own layout, not barrels.
			'apps/web/src/i18n/en/users/index.ts':
				"export default {\n  title: 'Users',\n  count: '{count, plural, one {# user} other {# users}}',\n} as const\n",
			'apps/web/src/i18n/index.ts':
				"export const locales = ['en', 'pt'] as const\nexport type Locale = (typeof locales)[number]\nexport const baseLocale: Locale = 'en'\nexport async function loadMessages(locale: Locale) {\n  const messages = { en: () => import('./en/index.ts') }\n  return (await messages[locale]()).default\n}\n",
			'src/components/index.ts': "export * from './button.js'\n",
			// A file-based router names the `/` route `routes/index.tsx`; it is a
			// screen, and every line of it would read as a barrel violation.
			'src/routes/index.tsx':
				"import { createFileRoute } from '@tanstack/react-router'\nexport const Route = createFileRoute('/')({})\n",
		},
		dirty: {
			'apps/web/src/components/index.ts':
				"export * from './button'\nexport const DEFAULT_SIZE = 'md'\n",
			// STR-3: a feature's entry; ARC-LAY-5: a backend domain's barrel.
			'apps/web/src/features/orders/index.ts': 'export const LIMIT = 10\n',
			'domains/sales/src/index.ts': 'export const VERSION = 1\n',
			'src/components/index.ts': 'export const VERSION = 1\n',
		},
	},

	'board-continuous': {
		clean: {
			...boardOf(
				task(DONE),
				task({
					history: [
						{
							at: '2026-10-01',
							by: 'harness',
							status: 'open',
						},
						{
							at: '2026-10-05',
							by: 'christopher',
							status: 'superseded',
						},
					],
					id: 'T-2',
					status: 'superseded',
					supersededBy: 'T-1',
				}),
			),
		},
		dirty: {
			...boardOf(
				task({
					...DOING,
					history: [
						{
							at: '2026-10-01',
							by: 'harness',
							status: 'open',
						},
					],
				}),
				task({
					id: 'T-2',
					status: 'superseded',
					supersededBy: 'T-9',
				}),
			),
		},
	},

	// A law cited in a docs table — `DOC-6`, `ARC-DAT-3` — is not a decision
	// of the project: a clean project stays clean with them present.
	'board-covers-spec': {
		clean: {
			...DOCS_SITE,
			...boardOf(
				task({
					covers: [
						'SALES-1',
						'SALES-AC-1',
					],
				}),
			),
			[`${DOCS}/overview/index.mdx`]:
				'---\ntitle: Overview\ndescription: x\n---\n\n| Lei | Onde |\n|---|---|\n| DOC-6 | turystack-blueprint |\n| ARC-DAT-3 | turystack-architecture-pattern |\n',
		},
		dirty: {
			...DOCS_SITE,
			...BOARD_DIRTY,
		},
	},

	'board-report-linked': {
		clean: {
			[`${BOARD}/reports/T-1/gate-report.json`]: GATE_REPORT([]),
			[`${BOARD}/reports/T-1/report.html`]: '<html></html>',
			...boardOf(task(DONE)),
		},
		dirty: {
			...boardOf(
				task({
					...DONE,
					deliveries: [],
				}),
			),
		},
	},

	// Docs filled and the board present; a page still unfilled and no board
	// is an input nobody wrote yet.
	'bootstrap-complete': {
		clean: {
			...HARNESS,
			...DOCS_SITE,
			...boardOf(),
		},
		dirty: {
			...HARNESS,
			[`${DOCS}/domains/sales/index.mdx`]:
				'---\ntitle: Sales\ndescription: x\n---\n\n{/* turystack:unfilled */}\n',
		},
	},

	'brand-single-source': {
		clean: {
			'apps/auth/index.html':
				'<html><head><meta name="theme-color" content="#ffffff" /><link href="/mark.svg" rel="icon" /></head></html>\n',
			'apps/auth/src/i18n/en/iam/index.ts':
				"export default { title: 'Sign in to {brand}' } as const\n",
			'apps/auth/src/layouts/auth-layout.tsx':
				"import { brand } from '@acme/brand'\nimport { TuryProvider } from '@turystack/react-ui'\nexport const name = brand.name\n",
			'apps/blueprint/public/logo.svg': '<svg />\n',
			'packages/brand/public/logo.png': '',
			'packages/brand/public/mark.svg': '<svg />\n',
			'packages/brand/src/brand.json':
				'{ "colors": { "card": "#FFFFFF", "primary": "#14161B" }, "name": "Tury" }\n',
		},
		dirty: {
			'apps/api/src/app.module.ts': "export const primary = '#14161b'\n",
			'apps/auth/public/favicon.svg': '<svg />\n',
			'apps/auth/src/i18n/pt-br/iam/index.ts':
				"export default { title: 'Entrar em Tury' } as const\n",
			'apps/auth/src/layouts/auth-layout.tsx': "export const name = 'Tury'\n",
			'packages/brand/src/brand.json':
				'{ "colors": { "card": "#FFFFFF", "primary": "#14161B" }, "name": "Tury" }\n',
		},
	},

	'bundle-budget': {
		clean: {
			'.size-limit.json': '[]',
			'apps/console/.size-limit.json':
				'[{ "path": "dist/assets/*.js", "limit": "250 kB" }]',
			'apps/console/vite.config.ts': 'export default {}',
			'vite.config.ts': 'export default {}',
		},
		dirty: {
			'vite.config.ts': 'export default {}',
		},
	},

	'business-file-tested': {
		clean: {
			'apps/api/src/controllers/console/iam/member/member.controller.ts':
				'export class MemberController {}',
			'apps/console/src/features/orders/components/order-list/order-list.test.tsx':
				'it("renders", () => {})',
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				'export const OrderList = () => null',
			'apps/console/src/routes/_app/orders.tsx': 'export const Route = {}',
			'domains/iam/src/entities/role/role.constants.ts':
				"export const FOUNDER_ROLE_KEY = 'founder'",
			'domains/iam/src/entities/role/role.entity.test.ts': 'it("r", () => {})',
			'domains/iam/src/entities/role/role.entity.ts': 'export class Role {}',
			'domains/iam/src/entities/role/role.schema.ts':
				'export const roleSchema = z.object({})',
			'domains/iam/src/use-cases/role/create-role/create-role.test.ts':
				'it("c", () => {})',
			'domains/iam/src/use-cases/role/create-role/create-role.ts':
				'export class CreateRoleUseCase {}',
			'domains/iam/src/use-cases/role/create-role/index.ts':
				"export * from './create-role.js'",
		},
		dirty: {
			'apps/console/package.json': '{}',
			// TST-18: a feature file of an SPA with no test of its own.
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				'export const OrderList = () => null',
			'apps/console/src/ui/money/money.tsx': 'export const Money = () => null',
			'apps/console/src/ui/money/money.utils.ts':
				'export const format = () => ""',
			'apps/console/vite.config.ts': 'export default {}',
			'domains/iam/package.json': '{}',
			'domains/iam/src/use-cases/role/create-role/create-role.ts':
				'export class CreateRoleUseCase {}',
		},
	},

	'button-icon': {
		clean: {
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				"import { Button } from '@turystack/react-ui'\nreturn <Button leftSection={<PlusIcon />}>{t('add')}</Button>",
			'package.json': '{"turystack":{"interface":{"buttonIcon":true}}}',
		},
		dirty: {
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				"import { Button } from '@turystack/react-ui'\nreturn <Button onClick={handleAdd}>{t('add')}</Button>",
			'package.json': '{"turystack":{"interface":{"buttonIcon":true}}}',
		},
	},
	'call-in-condition': {
		clean: {
			'apps/api/package.json': '{}',
			'apps/api/src/verify.ts':
				"const valid = await otpService.verifyCode(input.code)\nif (!valid) {\n  throw new Error('invalid')\n}\nconst label = valid ? 'ok' : 'no'",
			'apps/web/package.json': '{}',
			'apps/web/src/menu.tsx':
				"export const Menu = () => <div>{can('member:invite') && <Invite />}</div>",
		},
		dirty: {
			'apps/api/package.json': '{}',
			'apps/api/src/verify.ts':
				"if (!(await otp.verifyCode(input.code))) {\n  throw new Error('invalid')\n}",
			'apps/web/package.json': '{}',
			'apps/web/src/menu.tsx':
				'export async function open() {\n  const label = (await isOpen()) ? 1 : 2\n  return label\n}',
		},
	},

	'case-test-link': {
		clean: {
			...boardOf(task(DONE)),
			'gate-report.json':
				'{"task":{"id":"T-1"},"backend":{"specs":[{"spec":"TC-1 · SALES-AC-1 · a paid order becomes cancelled","test":"cancel.test.ts"}]}}',
		},
		dirty: {
			...boardOf(
				task({
					...DONE,
					cases: [
						CASE,
						{
							id: 'TC-9',
							level: 'database',
							proves: null,
							state: 'passed',
							text: 'two cancellations racing leave one refusal',
						},
					],
				}),
			),
			'gate-report.json':
				'{"task":{"id":"T-1"},"backend":{"specs":[{"spec":"TC-1 · SALES-AC-1 · a paid order becomes cancelled","test":"cancel.test.ts"}]}}',
		},
	},

	'cases-approved': {
		clean: {
			...boardOf(
				task({
					...DOING,
					cases: [
						SCREEN_CASE,
					],
					impact: SCREEN_IMPACT,
				}),
			),
			'.review/cases/orders.json': reviewCases('right'),
		},
		dirty: {
			// The screen's case was answered wrong, and another task builds the
			// backend of a screen nobody was asked about.
			...boardOf(
				task({
					...DOING,
					cases: [
						SCREEN_CASE,
					],
					impact: SCREEN_IMPACT,
				}),
				task({
					...DOING,
					id: 'T-2',
					impact: SCREEN_IMPACT,
				}),
			),
			'.review/cases/orders.json': reviewCases('wrong'),
		},
	},

	'child-entity': {
		clean: CAMPAIGN_EVALUATOR,
		dirty: {
			...CAMPAIGN_EVALUATOR,
			// ENT-12: named without its parent.
			'domains/campaign/src/entities/campaign-evaluator/campaign-evaluator.entity.ts':
				CAMPAIGN_EVALUATOR_ENTITY.replace(
					'class CampaignEvaluatorUsage',
					'class Usage',
				),
		},
	},

	'component-files': {
		clean: {
			'src/components/button/button.styles.ts':
				'export const buttonStyles = () => ""',
			'src/components/button/button.test.tsx': 'it("renders", () => {})',
			'src/components/button/button.tsx': 'export const Button = () => null',
			'src/components/button/button.types.ts': 'export type ButtonProps = {}',
			'src/components/button/index.ts': "export * from './button.js'",
		},
		dirty: {
			'src/components/button/button.tsx': 'export const Button = () => null',
			// CMP-3: an auxiliary module not named after the component.
			'src/components/button/helpers.ts': 'export const size = 1',
		},
	},

	'component-subject': {
		clean: {
			'apps/console/src/features/profile/components/user-name-setting/user-name-setting.tsx':
				'export {}',
			'apps/console/src/features/users/components/users-table/users-table.tsx':
				'export {}',
			'apps/console/src/ui/application-locale-switcher/application-locale-switcher.tsx':
				'export {}',
			'domains/iam/src/user.schema.ts':
				"export const userSchema = z.object({ user_id: PrefixedIdSchema('usr') })",
		},
		dirty: {
			'apps/console/src/features/profile/components/name-setting/name-setting.tsx':
				'export {}',
			'domains/iam/src/user.schema.ts':
				"export const userSchema = z.object({ user_id: PrefixedIdSchema('usr') })",
		},
	},

	'config-at-root': {
		clean: {
			'apps/api/package.json': '{}',
			'apps/api/src/main.ts': 'export {}',
			'apps/api/vitest.e2e.global.ts': 'export {}',
			'apps/console/package.json': '{}',
			'apps/console/src/main.tsx': 'export {}',
			'apps/console/src/support/test/render.tsx': 'export {}',
			'apps/console/vitest.config.ts': 'export default {}',
			'apps/console/vitest.setup.ts': 'export {}',
		},
		dirty: {
			'apps/api/package.json': '{}',
			'apps/api/src/e2e/e2e.setup.ts': 'export {}',
			'apps/console/package.json': '{}',
			'apps/console/src/main.tsx': 'export {}',
			'apps/console/src/test/vitest.setup.ts': 'export {}',
		},
	},

	'config-extends': {
		clean: {
			'biome.json': '{ "extends": ["@turystack/backend-config"] }',
			'package.json':
				'{ "devDependencies": { "@turystack/backend-config": "1.0.0" } }',
		},
		dirty: {
			// STR-L1: a frontend package restating its config.
			'apps/web/biome.json': '{ "linter": { "enabled": true } }',
			'apps/web/package.json':
				'{ "devDependencies": { "@turystack/frontend-config": "1.0.0" } }',
			'biome.json': '{ "linter": { "enabled": true } }',
			'package.json':
				'{ "devDependencies": { "@turystack/backend-config": "1.0.0" } }',
		},
	},

	'constants-file': {
		clean: {
			'apps/console/src/features/orders/orders.constants.ts':
				'export const PAGE_SIZE = 20',
			'domains/iam/src/entities/otp/otp.constants.ts':
				'export const MAX_OTP_ATTEMPTS = 5',
			'domains/iam/src/entities/otp/otp.entity.test.ts':
				'export const FIXED_NOW = 1',
			'domains/iam/src/entities/otp/otp.entity.ts':
				"export const otpTable = 'otp'\nconst LOCAL_LIMIT = 3",
			'packages/database/src/database.enums.ts':
				"export const OTP_PURPOSES = ['sign_in'] as const",
		},
		dirty: {
			// PRJ-12: a domain constant beside the code that uses it.
			'domains/iam/src/entities/otp/otp.entity.ts':
				'export const MAX_OTP_ATTEMPTS = 5\nexport class Otp {}',
		},
	},

	'context-recorded': {
		clean: {
			'gate-report.json': JSON.stringify({
				context: [
					{
						kind: 'Capability & rules',
						source: 'apps/blueprint/content/domains/sales/order.mdx',
					},
					{
						kind: 'Domain model',
						source: 'apps/blueprint/content/data-modelling/sales/order.mdx',
					},
					{
						kind: 'API contract',
						source: 'src/sdk/generated',
					},
				],
			}),
		},
		dirty: {
			'gate-report.json': JSON.stringify({
				context: [
					{
						kind: 'Capability & rules',
						source: 'apps/blueprint/content/domains/sales/order.mdx',
					},
				],
			}),
		},
	},

	'context-resolved': {
		clean: {
			// The law skill documents the marker; it is not a question.
			...HARNESS,
			...DOCS_SITE,
		},
		dirty: {
			...HARNESS,
			[`${DOCS}/domains/sales/order.mdx`]:
				'---\ntitle: Order\ndescription: x\n---\n\ntodo\n<!-- turystack:unfilled -->\n',
		},
	},

	'contract-client-boundary': {
		clean: {
			'apps/api/src/controllers/console/iam/member/member.controller.ts':
				"import { listMembersRoute } from './member.controller.contract.js'",
			'apps/console/src/main.tsx':
				"import { useProfile } from '@/api/generated'",
			'apps/console/vite.config.ts': 'export default {}',
		},
		dirty: {
			// ARC-CTR-9: a frontend importing a route contract of the API, and the
			// package a project no longer has.
			'apps/console/src/main.tsx':
				"import type { Profile } from '../../api/src/controllers/auth/iam/account/account.controller.contract'",
			'apps/console/src/profile.tsx':
				"import type { Profile } from '@acme/contract'",
			'apps/console/vite.config.ts': 'export default {}',
		},
	},

	'contract-delta': {
		clean: {
			[SCHEMA]: 'export const orderSchema = z.object({})',
			'src/sdk/generated/index.ts': 'export type Order = {}',
		},
		dirty: {
			// DLV-15: the report exists and its contractDelta is empty.
			'gate-report.json': '{ "contractDelta": [] }',
			[SCHEMA]: 'export const orderSchema = z.object({})',
		},
	},

	'contract-derived-mocks': {
		clean: {
			'apps/api/src/controllers/console/iam/role/role.controller.contract.ts':
				"export const deleteRole = defineRoute({ audience: 'console', can: 'guarded', exceptions: [iamExceptions.roleInUse], impact: 'none', kind: 'delete', method: 'DELETE', mocks: { in_use: iamExceptions.roleInUse }, path: 'roles/{role_id}', summary: 'Delete', tag: 'Role' })",
		},
		dirty: {
			// ARC-CTR-14: a declared exception spelled as failure(), a denied the
			// kind derives, and the default a route without a response answers.
			'apps/api/src/controllers/console/iam/role/role.controller.contract.ts':
				"export const deleteRole = defineRoute({ audience: 'console', can: 'guarded', exceptions: [iamExceptions.roleInUse], impact: 'none', kind: 'delete', method: 'DELETE', mocks: { default: undefined, denied: failure(403, 'access.forbidden', 'Não.'), in_use: failure(409, 'iam.role_in_use', 'Em uso.') }, path: 'roles/{role_id}', summary: 'Delete', tag: 'Role' })",
		},
	},

	'contract-drift': {
		clean: {
			'apps/api/src/contract.ts':
				"export const contract = defineContract({ routes: [], title: 'Acme' })",
			'apps/api/src/controllers/console/sales/order/order.controller.contract.ts':
				"export const cancelOrder = defineRoute({ audience: 'console', method: 'POST', mocks: { default: undefined }, path: 'orders/{order_id}:cancel', summary: 'Cancel', tag: 'Order' })",
			'apps/api/src/controllers/console/sales/order/order.controller.ts':
				"@Controller({ path: 'orders', prefix: 'console', tag: 'Order' })\nexport class OrderController {\n  @Route({ method: 'POST', path: ':order_id::cancel', summary: 'Cancel' })\n  cancel() {}\n}",
			'apps/api/vitest.e2e.config.ts':
				"export default e2eConfig({ contract: './src/contract.ts', target: 'local' })",
		},
		dirty: {
			'apps/api/src/controllers/console/sales/order/order.controller.contract.ts':
				"export const cancelOrder = defineRoute({ audience: 'console', method: 'POST', mocks: { default: undefined }, path: 'orders/{order_id}:cancel', summary: 'Cancel', tag: 'Order' })",
			'apps/api/src/controllers/console/sales/order/order.controller.ts':
				"@Controller({ path: 'orders', prefix: 'console', tag: 'Order' })\nexport class OrderController {\n  @Route({ method: 'DELETE', path: ':order_id', summary: 'Remove' })\n  remove() {}\n}",
		},
	},

	'contract-entity-fields': {
		clean: {
			'apps/api/src/controllers/console/iam/organization/organization.controller.contract.ts':
				"import { z } from 'zod'\nimport { CanSchema, ListSchema, RequiredStringSchema } from '@turystack/fields'\nimport { organizationSchema } from '@acme/iam'\n\nexport const updateOrganizationBody = organizationSchema\n  .pick({ name: true })\n  .extend({ note: RequiredStringSchema() })\n  .partial()\n\nexport const organizationItem = z\n  .object({\n    name: organizationSchema.shape.name.meta({ description: 'Display name' }),\n    can: CanSchema(['delete']),\n  })\n\nexport const organizationListQuery = z.object({ slug: ListSchema(['a']) })",
			'domains/iam/src/entities/organization/organization.schema.ts':
				"import { z } from 'zod'\n\nexport const organizationNoteSchema = z.object({ note: z.string() })\n\nexport const organizationSchema = z.object({\n  organization_id: PrefixedIdSchema('org'),\n  name: RequiredStringSchema({ max: 120 }),\n  slug: z.string(),\n})",
		},
		dirty: {
			'apps/api/src/controllers/console/iam/organization/organization.controller.contract.ts':
				"import { z } from 'zod'\nimport { RequiredStringSchema } from '@turystack/fields'\nimport { iamExceptions } from '@acme/iam'\n\nexport const createOrganizationBody = z\n  .object({\n    name: RequiredStringSchema({ max: 120 }),\n  })\n  .strict()",
			'domains/iam/src/entities/organization/organization.schema.ts':
				"import { z } from 'zod'\n\nexport const organizationSchema = z.object({\n  organization_id: PrefixedIdSchema('org'),\n  name: RequiredStringSchema({ max: 120 }),\n})",
		},
	},

	'contract-entity-name': {
		clean: {
			'apps/api/src/controllers/console/custody/custody-tag-sequence/custody-tag-sequence.controller.contract.ts':
				"export const custodyTagSequenceConsoleRoutes = [\n  defineRoute({ audience: 'console', method: 'GET', path: 'custody-tag-sequences' }),\n  defineRoute({ audience: 'console', method: 'PATCH', path: 'custody-tag-sequences/{tag_sequence_id}' }),\n]",
			'domains/custody/src/entities/custody-tag-sequence/custody-tag-sequence.entity.ts':
				'export class CustodyTagSequence {}',
		},
		dirty: {
			// CTL-10 and CTL-7: the weak entity served without its context, as a singleton.
			'apps/api/src/controllers/console/custody/tag-sequence/tag-sequence.controller.contract.ts':
				"export const tagSequenceConsoleRoutes = [\n  defineRoute({ audience: 'console', method: 'GET', path: 'tag-sequence' }),\n]",
			'domains/custody/src/entities/custody-tag-sequence/custody-tag-sequence.entity.ts':
				'export class CustodyTagSequence {}',
		},
	},

	'contract-frozen': {
		clean: {
			...boardOf(task(DOING)),
		},
		// In a repository, with a commit nobody can find to compare it with.
		dirty: {
			...boardOf(
				task({
					...DOING,
					designValidatedCommit: '0123456',
				}),
			),
		},
		workingDirectory: import.meta.dirname,
	},

	'contract-mocks': {
		clean: RUN_CONTRACT,
		// ARC-CTR-13: a mock its schema refuses.
		dirty: RUN_CONTRACT_BROKEN,
		workingDirectory: TSX_PROJECT,
	},

	'contract-no-design-state': {
		clean: {
			'apps/api/src/controllers/console/iam/member/member.controller.contract.ts': `export const memberRoutes = [\n  defineRoute({\n    audience: 'console',\n    method: 'GET',\n    mocks: { default: { data: MEMBERS }, many: page(MEMBERS) },\n    operationId: 'listMembers',\n    path: 'members',\n  }),\n]`,
		},
		dirty: {
			// ARC-CTR-15: per-resource Design state, kept by hand in a route contract.
			'apps/api/src/controllers/console/iam/member/member.controller.contract.ts': `function stored(store: ContractRows) {\n  store.members ??= acmeMembers()\n  return store.members\n}\nexport const memberRoutes = [\n  defineRoute({\n    mocks: { default: ({ store }: MockContext<unknown>) => page(stored(store)) },\n  }),\n]`,
		},
	},

	'contract-response-pick': {
		clean: {
			'apps/api/src/controllers/console/iam/user/user.controller.contract.ts':
				'export const userResponse = userSchema.pick({ email: true, user_id: true })',
			'domains/iam/src/entities/user/user.schema.ts':
				"export const userSchema = z.object({ email: z.email(), user_id: PrefixedIdSchema('usr') })",
		},
		dirty: {
			'apps/api/src/controllers/console/iam/user/user.controller.contract.ts':
				'export const userResponse = userSchema.omit({ password_hash: true })',
		},
	},

	'contract-route-exceptions': {
		clean: {
			'apps/api/src/controllers/console/iam/role/role.controller.contract.ts':
				"import { iamExceptions } from '@acme/iam'\n\nexport const deleteRole = defineRoute({ audience: 'console', exceptions: [iamExceptions.roleInUse], method: 'DELETE', mocks: { default: undefined, in_use: failure(409, 'iam.role_in_use') }, path: 'roles/{role_id}', summary: 'Delete', tag: 'Role' })",
			'domains/iam/package.json': '{ "name": "@acme/iam" }',
		},
		dirty: {
			// ARC-CTR-12: a failure mock on a route that declares no catalogue error.
			'apps/api/src/controllers/console/iam/role/role.controller.contract.ts':
				"export const deleteRole = defineRoute({ audience: 'console', method: 'DELETE', mocks: { default: undefined, in_use: failure(409, 'iam.role_in_use') }, path: 'roles/{role_id}', summary: 'Delete', tag: 'Role' })",
			'domains/iam/package.json': '{ "name": "@acme/iam" }',
		},
	},

	'contract-schema-placement': {
		clean: {
			'domains/iam/src/entities/user/user.schema.ts':
				"import { z } from 'zod'\n\nexport const userSchema = z.object({ user_id: PrefixedIdSchema('usr') })",
			'domains/order/src/order.schema.ts':
				"import { z } from 'zod'\n\nexport const orderSchema = z.object({ order_id: PrefixedIdSchema('ord') })",
			'domains/order/src/order.types.ts':
				"import type { z } from 'zod'\n\nexport type Order = z.infer<typeof orderSchema>",
		},
		dirty: {
			// PRJ-6: a schema in an operation, a domain importing the API, and a
			// packages/contract left behind.
			'domains/order/src/use-cases/cancel-order/cancel-order.schema.ts':
				'export const cancelOrderSchema = z.object({ reason: z.string() })',
			'domains/order/src/use-cases/cancel-order/cancel-order.ts':
				"import type { CancelOrderBody } from '../../../../../apps/api/src/controllers/console/sales/order/order.controller.contract.js'",
			'packages/contract/src/order/order.schema.ts':
				"export const orderSchema = z.object({ order_id: PrefixedIdSchema('ord') })",
		},
	},

	'contract-sync': {
		clean: {
			'src/x.tsx': "import type { ButtonProps } from '@turystack/react-ui'",
		},
		dirty: {
			'src/x.tsx':
				"import type { ButtonProps } from '@turystack/react-ui/src/components/button/button.types.js'",
		},
	},

	'contract-text': {
		clean: {
			// A terse route and a terse field.
			'apps/api/openapi/console.json':
				'{"paths":{"/invoices":{"get":{"summary":"List Invoices","description":"Lists invoices."}}},"components":{"schemas":{"Invoice":{"type":"object","properties":{"due_at":{"type":"string","description":"Due date"}}}}}}',
		},
		dirty: {
			// CTL-6: a sentence for a summary and a rule in the description; SCH-4: a rule in a field.
			'apps/api/openapi/console.json':
				'{"paths":{"/product-stocks":{"get":{"summary":"List the stock","description":"Units available of each active size of the store items in a location; a size never counted reads 0."}}},"components":{"schemas":{"Location":{"type":"object","properties":{"latitude":{"type":"number","description":"Map point latitude; null with no point marked, the map then using the spot"}}}}}}',
		},
	},

	'controlled-pair': {
		clean: {
			'src/components/switch/switch.types.ts':
				'export type SwitchProps = { checked?: boolean; onCheckedChange?: (next: boolean) => void }',
		},
		dirty: {
			'src/components/switch/switch.types.ts':
				'export type SwitchProps = { checked?: boolean }',
		},
	},

	'controller-contract-mirror': {
		clean: {
			'apps/api/src/controllers/console/iam/member/member.controller.contract.ts':
				'export const listMembersRoute = defineRoute({})',
			'apps/api/src/controllers/console/iam/member/member.controller.ts':
				"import { listMembersRoute } from './member.controller.contract.js'\nexport class MemberController {}",
			'domains/iam/src/membership.schema.ts':
				'export const membershipSchema = z.object({})',
		},
		dirty: {
			'apps/api/src/controllers/console/iam/member/member.controller.contract.ts':
				'export const listMembersRoute = defineRoute({})',
			// CTL-11: a schema in the controller. CTL-12: a route contract with no
			// controller beside it.
			'apps/api/src/controllers/console/iam/member/member.controller.ts':
				"import { z } from 'zod'\nconst body = z.object({})\nexport class MemberController {}",
			'apps/api/src/controllers/console/iam/role.controller.contract.ts':
				'export const listRolesRoute = defineRoute({})',
		},
	},

	'controller-e2e': {
		clean: {
			'apps/api/e2e/console/iam/member.e2e.test.ts': 'it("lists", () => {})',
			'apps/api/src/controllers/console/iam/member/member.controller.ts':
				'export class MemberController {}',
			[CONTROLLER]: 'export class OrdersController {}',
			'e2e/features/orders.e2e.test.ts': 'it("cancels", () => {})',
		},
		dirty: {
			// TST-7: the E2E beside the controller is not where the app's suite is.
			'apps/api/src/controllers/console/iam/member/member.controller.e2e.test.ts':
				'it("lists", () => {})',
			'apps/api/src/controllers/console/iam/member/member.controller.ts':
				'export class MemberController {}',
			[CONTROLLER]: 'export class OrdersController {}',
		},
	},

	'controller-folder': {
		clean: {
			'apps/api/src/controllers/console/iam/member/member.controller.contract.ts':
				'export const listMembersRoute = defineRoute({})',
			'apps/api/src/controllers/console/iam/member/member.controller.ts':
				'export class MemberController {}',
		},
		dirty: {
			'apps/api/src/controllers/console/iam/member.controller.test.ts':
				'it("x", () => {})',
			'apps/api/src/controllers/console/iam/member.controller.ts':
				'export class MemberController {}',
		},
	},

	'controller-reader': {
		clean: {
			'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts':
				"import { externalReaderSchema, readerFromContext } from '@turystack/nestjs-context'\nexport class InvoiceConsoleController {\n  read() {\n    return this.getInvoice.execute({ invoice_id }, { reader: readerFromContext(this.context.get(), 'team') })\n  }\n}",
			'apps/workers/src/domains/billing/schedulers/mark-overdue.handler.ts':
				"import { systemReader } from '@turystack/nestjs-context'\nexport class MarkOverdueHandler {\n  execute() {\n    return this.markOverdue.execute({}, { reader: systemReader() })\n  }\n}",
		},
		dirty: {
			// UC-14: a request reading as the system, and a reader parsed with
			// the schema that accepts system and operator.
			'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts':
				"import { readerSchema, systemReader } from '@turystack/nestjs-context'\nexport class InvoiceConsoleController {\n  read(body) {\n    return this.getInvoice.execute({ invoice_id }, { reader: systemReader() })\n  }\n  list(body) {\n    return this.listInvoices.execute({}, { reader: readerSchema.parse(body.reader) })\n  }\n}",
		},
	},

	'controller-tag': {
		clean: {
			'apps/api/src/controllers/auth/iam/session.controller.ts': `@Controller({\n  prefix: 'auth',\n  tag: 'Session',\n})\nexport class SessionController {}`,
			// The audience is the prefix and the folder; the tag is the resource.
			'apps/api/src/controllers/console/iam/profile.controller.ts': `@Controller({\n  prefix: 'console',\n  tag: 'Profile',\n})\nexport class ProfileConsoleController {}`,
			// A single-audience API keeps controllers/{domain}/.
			'apps/worker/src/controllers/order/order.controller.ts': `@Controller({ path: 'orders', tag: 'Order' })\nexport class OrderController {}`,
		},
		dirty: {
			// One controller per audience, tagged with the audience's name.
			'apps/api/src/controllers/console/console.controller.ts': `@Controller({\n  prefix: 'console',\n  tag: 'Console',\n})\nexport class ConsoleController {}`,
		},
	},

	correlation: {
		clean: {
			// The server factory registers the correlation middleware when the
			// context package is a dependency of this app.
			'apps/api/package.json':
				'{"name":"@acme/api","dependencies":{"@turystack/nestjs-context":"^1.2.0","@turystack/nestjs-server":"^1.0.0"}}',
			'apps/api/src/main.ts':
				"import { Server } from '@turystack/nestjs-server'\nimport { AppModule } from './app.module.js'\n\nawait Server.create(AppModule, () => ({ port: 3000 }))\n",
			'src/main.ts': 'app.use(correlationId())\napp.listen(3000)',
		},
		dirty: {
			'apps/api/package.json':
				'{"name":"@acme/api","dependencies":{"@turystack/nestjs-server":"^1.0.0"}}',
			'apps/api/src/main.ts':
				"import { Server } from '@turystack/nestjs-server'\nimport { AppModule } from './app.module.js'\n\nawait Server.create(AppModule, () => ({ port: 3000 }))\n",
			'src/main.ts': 'const app = create()\napp.listen(3000)',
		},
	},

	'data-outcome': {
		clean: {
			// The outcome's type spelled out is still the outcome derived once.
			'src/features/invoices/invoice-sheet.tsx':
				"import { useGetInvoice } from '@/~sdk'\nconst outcome = useDataOutcome<Invoice>({ query: useGetInvoice() })\n",
			'src/features/invoices/invoice-table.tsx':
				"import { useListInvoices } from '@/~sdk'\nconst outcome = useDataOutcome({ query: useListInvoices() })\n",
		},
		dirty: {
			'src/features/invoices/invoice-table.tsx':
				"import { useListInvoices } from '@/~sdk'\nconst { data } = useListInvoices()\n",
		},
	},

	'database-case-no-io': {
		clean: {
			'domains/billing/src/use-cases/pay-invoice/pay-invoice.test.ts':
				"import { withDatabase } from '@turystack/nestjs-testing/database'\nconst invoiceRepository = fakeRepository<'invoice'>()\nconst databaseTest = withDatabase({ providers: [PayInvoice, { provide: PAYMENT_PORT, useValue: paymentPort }], tables })",
			'src/orders.test.ts': "await fetch('https://provider.example')",
		},
		dirty: {
			'domains/billing/src/use-cases/charge/charge.test.ts':
				"import { withDatabase } from '@turystack/nestjs-testing/database'\nimport Stripe from 'stripe'\nconst databaseTest = withDatabase({ providers: [Charge], tables })",
			'domains/billing/src/use-cases/refund/refund.test.ts':
				"import { withDatabase } from '@turystack/nestjs-testing/database'\nconst databaseTest = withDatabase({ providers: [Refund, { provide: getRepositoryToken('invoice'), useValue: invoiceRepository }], tables })",
		},
	},

	'database-service-scope': {
		clean: {
			'apps/api/src/health/health.controller.ts':
				"import { DatabaseService } from '@turystack/nestjs-database'\n\nexport class HealthController {\n  constructor(private readonly database: DatabaseService) {}\n}",
			'apps/purge-sessions/src/purge-sessions.handler.ts':
				"import { DatabaseService } from '@turystack/nestjs-database'\n\nexport class PurgeSessionsHandler {\n  constructor(private readonly database: DatabaseService) {}\n}",
			'domains/order/src/use-cases/cancel-order/cancel-order.test.ts':
				"import { DatabaseService } from '@turystack/nestjs-database'\nconst database = app.get(DatabaseService)",
			'domains/order/src/use-cases/cancel-order/cancel-order.ts':
				"// not DatabaseService: its raw reaches every table\nexport class CancelOrderUseCase {\n  constructor(@InjectRepository('order') private readonly order: Repository<'order'>) {}\n}",
			'packages/database/src/database.migration.ts':
				"import { DatabaseService } from '@turystack/nestjs-database'\nexport const migrate = (database: DatabaseService) => database.raw(sql`select 1`)",
		},
		dirty: {
			'apps/api/src/controllers/order/order.controller.ts':
				"import { DatabaseService } from '@turystack/nestjs-database'\n\nexport class OrderController {\n  constructor(private readonly database: DatabaseService) {}\n}",
			'apps/process-payment/src/process-payment.handler.ts':
				"import { DatabaseService } from '@turystack/nestjs-database'\n\nexport class ProcessPaymentHandler {\n  constructor(private readonly database: DatabaseService) {}\n}",
			'domains/order/src/use-cases/cancel-order/cancel-order.ts':
				"import { DatabaseService } from '@turystack/nestjs-database'\n\nexport class CancelOrderUseCase {\n  constructor(private readonly database: DatabaseService) {}\n}",
		},
	},
	'day-from-units': {
		clean: {
			'domains/billing/src/support/a.ts': 'dayInZone(date, zone)',
		},
		dirty: {
			'domains/billing/src/support/a.ts':
				"new Intl.DateTimeFormat('en-CA', { timeZone })",
		},
	},

	'deep-link': {
		clean: {
			'src/routes/orders.tsx': 'const { orderId } = useParams()',
		},
		dirty: {
			'src/routes/orders.tsx': 'const { order } = useLocation().state',
		},
	},

	'defaults-declared': {
		clean: {
			'src/components/button/button.styles.ts':
				'export const s = cva("", { variants: { size: {} }, defaultVariants: { size: "md" } })',
		},
		dirty: {
			'src/components/button/button.styles.ts':
				'export const s = cva("", { variants: { size: {} } })',
		},
	},

	'delete-returns-record': {
		clean: {
			'domains/iam/src/use-cases/role/delete-role/delete-role.use-case.ts':
				"export class DeleteRoleUseCase {\n  constructor(@InjectRepository('iam_role') private readonly roleRepository: Repository<'iam_role'>) {}\n  async execute(input): Promise<Role> {\n    const roleDeleted = await this.roleRepository.softDeleteById(input.role_id)\n    return roleDeleted\n  }\n}",
		},
		dirty: {
			// UC-19: the caller announces and answers from what was deleted.
			'domains/iam/src/use-cases/role/delete-role/delete-role.use-case.ts':
				"export class DeleteRoleUseCase {\n  constructor(@InjectRepository('iam_role') private readonly roleRepository: Repository<'iam_role'>) {}\n  async execute(input): Promise<void> {\n    await this.roleRepository.softDeleteById(input.role_id)\n  }\n}",
		},
	},

	'delivery-parts': {
		clean: {
			...boardOf(
				task({
					impact: {
						...IMPACT,
						operations: [
							'cancelar',
						],
						screens: [],
					},
					mode: 'talk',
					size: 'small',
					status: 'open',
					subtasks: [
						{
							part: 'contract',
							status: 'open',
						},
						{
							id: 'T-1.2',
							part: 'backend',
							places: [
								'domains/sales',
							],
							status: 'open',
							title: 'Cancelar um pedido',
						},
						{
							id: 'T-1.3',
							part: 'backend',
							places: [
								'apps/workers',
							],
							status: 'open',
							title: 'Avisar quem comprou',
						},
						{
							part: 'e2e',
							status: 'open',
						},
					],
				}),
			),
		},
		dirty: {
			...boardOf(
				task({
					mode: 'talk',
					status: 'open',
					subtasks: [
						{
							part: 'e2e',
							status: 'open',
						},
					],
				}),
			),
		},
	},
	'delivery-reviewed': {
		clean: {
			[`${BOARD}/reports/T-1/review.json`]:
				'{"reviewed_commit":"4e1a9c2","complete":true,"verdict":"clean","findings":[]}',
			...boardOf(
				task({
					...DONE,
					deliveries: [
						{
							...DONE.deliveries[0],
							review: 'reports/T-1/review.json',
						},
					],
				}),
			),
		},
		dirty: {
			[`${BOARD}/reports/T-2/review.json`]:
				'{"reviewed_commit":"4e1a9c2","complete":true,"verdict":"changes_requested","findings":[{}]}',
			...boardOf(
				task(DONE),
				task({
					...DONE,
					deliveries: [
						{
							...DONE.deliveries[0],
							review: 'reports/T-2/review.json',
						},
					],
					id: 'T-2',
				}),
			),
		},
	},

	'derived-internal-type': {
		clean: {
			'apps/console/package.json': '{}',
			'apps/console/src/ui/role-card/role-card.tsx': 'export {}',
			'apps/console/src/ui/role-card/role-card.types.ts':
				'export type RoleCardProps = { role: Role }',
			'domains/iam/package.json': '{}',
			'domains/iam/src/role.schema.ts':
				"export const roleSchema = z.object({ role_id: PrefixedIdSchema('rol'), key: z.string(), name: z.string() })",
			'domains/iam/src/seed/seed.types.ts':
				"export type RoleSeed = Pick<Role, 'key' | 'name'> & { permissions: PermissionKey[] }",
		},
		dirty: {
			'apps/console/package.json': '{}',
			'apps/console/src/ui/role-card/role-card.tsx': 'export {}',
			'apps/console/src/ui/role-card/role-card.types.ts':
				'export type RoleFormValues = { name: string }',
			'domains/iam/package.json': '{}',
			'domains/iam/src/role.schema.ts':
				"export const roleSchema = z.object({ role_id: PrefixedIdSchema('rol'), key: z.string(), name: z.string() })",
			'domains/iam/src/seed/seed.types.ts':
				'export type RoleSeed = { key: string; name: string }',
		},
	},

	'direct-imports': {
		clean: {
			'apps/console/e2e/orders.e2e.test.ts':
				"import messages from '@/i18n/pt-br/index'",
			'apps/console/src/~sdk/types/index.ts': "export * from './member'",
			'apps/console/src/features/members/components/member-table/member-table.tsx':
				"import { MemberName } from './member-name'\nimport { useMemberText } from '@/features/members/hooks/use-member-text/use-member-text'\nimport { memberListQuery } from '@/features/members/support/members/members.query'",
			'apps/console/src/features/members/components/member-table/member-table.types.ts':
				'export type MemberTableProps = {}',
			'apps/console/src/features/members/hooks/use-member-text/use-member-text.ts':
				'export function useMemberText() {}',
			'apps/console/src/features/members/support/members/members.query.ts':
				'export const memberListQuery = {}',
			// Another feature takes the component, its types and the hook.
			'apps/console/src/features/orders/components/order-form/order-form.tsx':
				"import { MemberTable } from '@/features/members/components/member-table/member-table'\nimport type { MemberTableProps } from '@/features/members/components/member-table/member-table.types'\nimport { useMemberText } from '@/features/members/hooks/use-member-text/use-member-text'\nimport { UserAccount } from '@acme/web-ui'",
			// TXT-1: the catalogue declares in files named index, and is read by the file's name.
			'apps/console/src/i18n/index.ts':
				"export const locales = ['pt-br'] as const\nexport const load = () => import('./pt-br/index.js')",
			'apps/console/src/i18n/pt-br/index.ts': 'export default {} as const',
			// A page composes the feature, so it reads the list's shape too.
			'apps/console/src/routes/members/index.tsx':
				"import { memberListQuery } from '@/features/members/support/members/members.query'",
			'apps/console/vite.config.ts': 'export default {}',
			// A package has a consumer, so it keeps its entry.
			'packages/web-ui/src/index.ts': "export * from '@/features/account'",
		},
		dirty: {
			'apps/console/src/features/members/components/member-table/index.ts':
				"export * from './member-table'",
			'apps/console/src/features/members/components/member-table/member-table.tsx':
				'export {}',
			'apps/console/src/features/orders/components/order-form/order-form.tsx':
				"import { MemberTable } from '@/features/members/components/member-table'",
			'apps/console/vite.config.ts': 'export default {}',
		},
	},

	// A word under `Evitar:` appears nowhere in the docs: whole word,
	// case-insensitive; the Evitar lines, code and link targets are not prose.
	'docs-glossary': {
		clean: {
			...DOCS_SITE,
			[`${DOCS}/overview/index.mdx`]: [
				'---',
				'title: Overview',
				'description: O que a loja é',
				'---',
				'',
				'## Glossário',
				'',
				'### Acesso',
				'',
				'**Organização** — quem contrata a loja e reúne a equipe.',
				'',
				'Evitar: empresa, conta, pedido de compra.',
				'',
				'**Membro** — uma pessoa dentro de uma organização.',
				'',
				'Evitar: —',
				'',
				'## Fontes',
				'',
				'Contabilidade e [a regra](/empresa) seguem; `conta_id` é código.',
				'',
				'```text',
				'empresa é um exemplo do que evitar',
				'```',
				'',
			].join('\n'),
		},
		dirty: {
			...DOCS_SITE,
			[`${DOCS}/overview/index.mdx`]: [
				'---',
				'title: Overview',
				'description: O que a Empresa é',
				'---',
				'',
				'## Glossário',
				'',
				'**Organização** — quem contrata a loja.',
				'',
				'Evitar: empresa, pedido de compra.',
				'',
				'_Evitar_: cliente.',
				'',
			].join('\n'),
			[`${DOCS}/domains/sales/refund.mdx`]:
				'---\ntitle: Refund\ndescription: x\n---\n\nUm pedido\nde compra devolvido volta para a EMPRESA.\n',
		},
	},

	// Prefixes declared and unique, every id its own domain's and declared
	// once, retired ids kept in the registry — never reused, never cited,
	// never left struck through on a page — and none of the old grammar.
	'docs-ids': {
		clean: {
			...DOCS_SITE,
			[`${DOCS}/domains/payments/index.mdx`]:
				'---\ntitle: Payments\ndescription: x\n---\n\n**Prefixo:** `PAY`\n',
			[`${DOCS}/domains/payments/charge.mdx`]:
				'---\ntitle: Charge\ndescription: x\n---\n\n- `PAY-AC-1` — dado uma cobrança, quando estornada, então o dinheiro volta (segue `SALES-1`, `ARC-DAT-3`).\n',
			[`${DOCS}/overview/index.mdx`]:
				'---\ntitle: Overview\ndescription: x\n---\n\n| Lei | Onde |\n|---|---|\n| DOC-6 | turystack-blueprint |\n',
		},
		dirty: {
			...DOCS_SITE,
			[`${DOCS}/domains/payments/index.mdx`]:
				'---\ntitle: Payments\ndescription: x\n---\n\n**Prefixo:** `SALES`\n',
			[`${DOCS}/domains/sales/refund.mdx`]:
				'---\ntitle: Refund\ndescription: x\n---\n\n| Id | Regra |\n|---|---|\n| `PAY-1` | a payments rule declared in sales |\n| `SALES-1` | declared twice |\n| `SALES-2` | a retired id reused |\n\nSee SALES-R-9 and SALES-EVN-1.\n\nSegue `SALES-AC-2`, que saiu.\n\n- ~~`SALES-AC-9`~~ retired — still on the page.\n',
		},
	},

	// What `pnpm api:generate` writes into the blueprint, against what is there:
	// a spec edited by hand, an example audience, a page of a gone operation,
	// an event without its page and an Overview table missing it.
	'docs-reference-in-sync': {
		clean: {
			...REFERENCE_SYNCED,
		},
		dirty: {
			...REFERENCE_SYNCED,
			'apps/blueprint/public/openapi/console.json': REFERENCE_SPEC.replace(
				'listMembers',
				'listPeople',
			),
			'apps/blueprint/public/openapi/public.json': REFERENCE_SPEC,
			[`${DOCS}/api-reference/public/invitation/invitation-create.mdx`]:
				'---\ntitle: Convidar\ndescription: x\n---\n\n<ApiReference operation="invitation_create" spec="/api-reference.json" />\n',
			'apps/blueprint/public/asyncapi/events.json': JSON.stringify({
				asyncapi: '3.0.0',
				channels: {
					invitation_created: {
						title: 'iam.invitation_created',
					},
					invitation_revoked: {
						title: 'iam.invitation_revoked',
					},
				},
			}),
		},
	},

	// What `pnpm docs:check-unfilled` fails: the marker, a skeleton
	// placeholder, an empty body, a missing description and an H1.
	'docs-unfilled': {
		clean: {
			...HARNESS,
			...DOCS_SITE,
		},
		dirty: {
			...DOCS_SITE,
			[`${DOCS}/domains/sales/order.mdx`]:
				'---\ntitle: Order\ndescription: x\n---\n\n{/* turystack:unfilled */}\n\nDecided.\n',
			[`${DOCS}/domains/sales/refund.mdx`]:
				'---\ntitle: Refund\ndescription: preencher\n---\n\nx\n',
			[`${DOCS}/domains/sales/shipment.mdx`]:
				'---\ntitle: Shipment\n---\n\n# Shipment\n\n## Regras\n',
		},
	},

	'domain-anatomy': {
		clean: {
			'domains/iam/src/entities/organization/index.ts':
				"export * from './x.js'",
			'domains/iam/src/entities/organization/organization.entity.ts':
				'export class Organization {}',
			'domains/iam/src/entities/organization/organization.mock.ts':
				'export function mockOrganization() {}',
			'domains/iam/src/entities/organization/organization.schema.ts':
				'export const organizationSchema = z.object({})',
			'domains/iam/src/entities/organization/organization.types.ts':
				'export type OrganizationKind = string',
			'domains/iam/src/entities/user/index.ts': "export * from './x.js'",
			'domains/iam/src/entities/user/user.entity.ts': 'export class User {}',
			'domains/iam/src/entities/user/user.mock.ts':
				'export function mockUser() {}',
			'domains/iam/src/entities/user/user.schema.ts':
				'export const userSchema = z.object({})',
			'domains/iam/src/entities/user/user.types.ts':
				'export type SocialProvider = string',
			'domains/iam/src/orchestrators/onboard/index.ts':
				"export { OnboardOrchestrator } from './onboard.js'",
			'domains/iam/src/orchestrators/onboard/onboard.ts':
				'export class OnboardOrchestrator {}',
			'domains/iam/src/orchestrators/onboard/onboard.types.ts':
				'export type OnboardInput = string',
			'domains/iam/src/use-cases/sign-up/index.ts':
				"export { SignUp } from './sign-up.js'",
			'domains/iam/src/use-cases/sign-up/sign-up.ts': 'export class SignUp {}',
		},
		dirty: {
			// PRJ-4: an aggregate with one of its five files.
			'domains/iam/src/entities/organization/organization.types.ts':
				'export type OrganizationKind = string',
			'domains/iam/src/entities/user/user.types.ts':
				'export type SocialProvider = string',
			'domains/iam/src/iam.types.ts': 'export type Audience = string',
			// PRJ-5: an operation folder with neither its operation nor a barrel.
			'domains/iam/src/use-cases/sign-in/sign-in.types.ts':
				'export type SignInInput = string',
		},
	},

	'domain-codes': {
		clean: {
			'domains/billing/package.json': '{"name":"@acme/billing"}',
			'domains/iam/package.json': '{"name":"@acme/iam"}',
			'package.json':
				'{"name":"acme","turystack":{"domainCodes":{"billing":"bil","iam":"iam"}}}',
		},
		dirty: {
			'domains/billing-catalog/package.json':
				'{"name":"@acme/billing-catalog"}',
			// PRJ-17: a domain with no code, and two domains of one code.
			'domains/billing/package.json': '{"name":"@acme/billing"}',
			'domains/iam/package.json': '{"name":"@acme/iam"}',
			'package.json':
				'{"name":"acme","turystack":{"domainCodes":{"billing":"bil","billing-catalog":"bil"}}}',
		},
	},

	'domain-database-tests': {
		clean: {
			'domains/billing/src/use-cases/pay-invoice/pay-invoice.test.ts':
				"import { withDatabase } from '@turystack/nestjs-testing/database'\nconst databaseTest = withDatabase({ providers: [PayInvoice], tables })\ndatabaseTest('pays', async () => {})",
			'domains/billing/src/use-cases/pay-invoice/pay-invoice.ts':
				"@InjectRepository('invoice') private readonly invoiceRepository",
			'domains/billing/vitest.config.ts':
				"export default backend({ globalSetup: ['./vitest.global.ts'] })",
			'domains/billing/vitest.global.ts':
				'export const { setup, teardown } = testDatabase({ migrationsFolder })',
			'domains/catalog/src/entities/product/product.entity.ts':
				'export class Product {}',
		},
		dirty: {
			'domains/billing/src/use-cases/pay-invoice/pay-invoice.test.ts':
				'it("pays", async () => {})',
			'domains/billing/src/use-cases/pay-invoice/pay-invoice.ts':
				"@InjectRepository('invoice') private readonly invoiceRepository",
			'domains/billing/vitest.config.ts': 'export default backend({})',
		},
	},
	'domain-no-other-operation': {
		clean: {
			'domains/billing/src/use-cases/invoice/pay-invoice/pay-invoice.use-case.ts':
				"import { userSchema } from '@acme/iam'",
			'domains/iam/package.json': '{"name":"@acme/iam"}',
		},
		dirty: {
			'domains/billing/src/use-cases/invoice/pay-invoice/pay-invoice.use-case.ts':
				"import { GetUserUseCase } from '@acme/iam'",
			'domains/iam/package.json': '{"name":"@acme/iam"}',
		},
	},

	'domain-placement': {
		clean: {
			'src/domains/orders/cancel.ts':
				"import { Price } from '../billing/index.js'",
		},
		dirty: {
			'src/domains/orders/cancel.ts':
				"import { Price } from '../billing/price.js'",
		},
	},

	'e2e-no-direct-call': {
		clean: {
			'apps/api/e2e/~sdk/member/index.ts': 'export const createMember = 1',
			'apps/api/e2e/member/gear.e2e.test.ts':
				"import { e2eSdk } from '@turystack/nestjs-testing/e2e'\nimport { createMember } from '../~sdk/member/index.js'\nconst member = createMember(e2eSdk(session))\nconst read = await member.gear.get({ path: { gear_id } })",
		},
		dirty: {
			'apps/api/e2e/~sdk/member/index.ts': 'export const createMember = 1',
			// TST-20: a path in text, held to the contract by nothing.
			'apps/api/e2e/member/gear.e2e.test.ts':
				"import { apiClient } from '@turystack/nestjs-testing/e2e'\nconst read = await apiClient().get('/api/v1/member/gears/gear_1').expect(200)",
		},
	},

	'e2e-no-mocks': {
		clean: {
			'src/orders.e2e.test.ts': 'it("x", () => {})',
		},
		dirty: {
			'src/orders.e2e.test.ts': 'vi.mock("./repo")\nit("x", () => {})',
		},
	},

	'e2e-no-sleep': {
		clean: {
			'apps/api/src/controllers/console/iam/invitation/invitation.controller.e2e.test.ts':
				"it('sends the invitation to the address', async () => {\n  await eventually(() => run.lastMessage(email, 'invitation'), (sent) => sent !== undefined)\n})",
		},
		dirty: {
			// TST-16: a fixed wait instead of the effect.
			'apps/api/src/controllers/console/iam/invitation/invitation.controller.e2e.test.ts':
				"it('sends the invitation to the address', async () => {\n  await new Promise((resolve) => setTimeout(resolve, 2000))\n})",
			// TST-16: a page told to wait, in a helper the suite calls.
			'apps/console/e2e/e2e.sign-in.ts':
				'export async function signIn(page) {\n  await page.waitForTimeout(2000)\n}',
		},
	},

	'e2e-outside-src': {
		clean: {
			'apps/api/e2e/console/iam/member.e2e.test.ts': 'it("m", () => {})',
			'apps/api/e2e/support/harness.ts': 'export const harness = {}',
			'apps/console/e2e/settings/members.e2e.test.ts': 'it("m", () => {})',
			// A package's exported E2E helper is not a suite.
			'packages/oauth-clients/src/e2e/sign-in.ts':
				'export async function signIn() {}',
		},
		dirty: {
			'apps/api/package.json': '{}',
			// TST-18: the API's suite and its harness inside what ships.
			'apps/api/src/e2e/e2e.harness.ts': 'export const harness = {}',
			'apps/api/src/test-audience.e2e.test.ts': 'it("t", () => {})',
			'apps/console/package.json': '{}',
			// TST-17: an SPA's E2E under src/.
			'apps/console/src/features/members/members.e2e.test.ts':
				'it("m", () => {})',
			'apps/console/vite.config.ts': 'export default {}',
		},
	},

	'e2e-real-infra': {
		clean: {
			'docker-compose.e2e.yml': 'services: {}',
			'src/orders.e2e.test.ts': 'it("x", () => {})',
		},
		dirty: {
			'src/orders.e2e.test.ts': 'it("x", () => {})',
		},
	},

	'e2e-wiring-only': {
		clean: {
			'apps/api/e2e/console/access.e2e.test.ts':
				"it('refuses', () => expectFailure(answer, 403, 'access.forbidden'))",
			'apps/api/e2e/console/iam/member.e2e.test.ts': [
				"it('invites, lists and removes', () => {})",
				"smoke.runIf(outsideProduction())('signs in', () => {})",
				"it('one', () => {})",
				"it('two', () => {})",
				"it('three', () => {})",
				// Six cases: the `it (` inside the title is not a seventh.
				"it('the app no longer reaches it (IAM-AC-104)', () => {})",
			].join('\n'),
			'apps/api/src/controllers/console/iam/member/member.controller.ts':
				'export class MemberController {}',
		},
		dirty: {
			// TST-24: rules proved again through HTTP, one of them the guard's.
			'apps/api/e2e/console/iam/member.e2e.test.ts': [
				...Array.from(
					{
						length: 6,
					},
					(_, index) => `it('rule ${index}', () => {})`,
				),
				"it('denies', () => expectFailure(answer, 403, 'access.forbidden'))",
			].join('\n'),
			'apps/api/src/controllers/console/iam/member/member.controller.ts':
				'export class MemberController {}',
		},
	},

	'email-layout': {
		clean: {
			'apps/api/src/app.module.ts':
				"NotificationsModule.forRoot((config) => ({\n  email: {\n    layout: {\n      brand: emailBrand(config.get('AUTH_APP_URL')),\n      stage: config.get('STAGE'),\n    },\n  },\n  topics: iamTopics,\n}))\n",
			'domains/iam/src/notifications/emails/code.email.tsx':
				"export const codeEmail = defineEmail({ render: (t) => <><EmailHeading>{t('a')}</EmailHeading><EmailCode>1</EmailCode></> })\n",
		},
		dirty: {
			'apps/api/src/app.module.ts':
				'NotificationsModule.forRoot((config) => ({\n  topics: iamTopics,\n}))\n',
			'domains/iam/src/notifications/emails/code.email.tsx':
				"export const codeEmail = defineEmail({ render: (t) => <p>{t('a')}</p> })\n",
		},
	},

	'email-template-jsx': {
		clean: {
			'domains/iam/package.json': '{"name":"@acme/iam"}',
			'domains/iam/src/notifications/code-requested.topic.ts':
				"import { codeEmail } from './emails/code.email.js'\nimport { codeWhatsApp } from './whatsapp/code.whatsapp.js'\nexport const codeRequested = defineTopic({ id: 'iam.code_requested', channels: { email: { template: codeEmail }, whatsapp: { template: codeWhatsApp } } })",
			'domains/iam/src/notifications/emails/code.email.test.tsx':
				"import { createElement } from 'react'\ncreateElement('p')",
			'domains/iam/src/notifications/emails/code.email.tsx':
				"export type CodeEmailProperties = { code: string }\nexport const codeEmail = defineEmail({ id: 'iam.code', render: (t) => <p>{t('iam.emails.code.body')}</p> })",
			'domains/iam/src/notifications/iam.topics.ts':
				"import { codeRequested } from './code-requested.topic.js'\nexport const iamTopics = [codeRequested]",
			'domains/iam/src/notifications/whatsapp/code.whatsapp.test.ts':
				"it('renders', () => {})",
			'domains/iam/src/notifications/whatsapp/code.whatsapp.ts':
				"export const codeWhatsApp = defineWhatsAppAuthentication({ id: 'iam.code', name: 'sign_in_code', code: (p) => p.code })",
		},
		dirty: {
			// PRJ-15: a template built with createElement, a template with no
			// render test, a list in the channel folder, a domain reaching into
			// another domain's templates, and templates still in the old package.
			'domains/billing/package.json': '{"name":"@acme/billing"}',
			'domains/billing/src/notifications/invoice-paid.topic.ts':
				"import { codeEmail } from '@acme/iam/notifications/emails/code.email.js'\nexport const invoicePaid = 1",
			'domains/iam/package.json': '{"name":"@acme/iam"}',
			'domains/iam/src/notifications/emails/code.email.tsx':
				"import { createElement } from 'react'\nexport const codeEmail = defineEmail({ id: 'iam.code', render: () => createElement('p', null, 'x') })",
			'domains/iam/src/notifications/emails/iam.emails.ts':
				'export const iamEmails = [codeEmail]',
			'packages/messaging-templates/src/emails/iam/invite.email.tsx':
				"export const inviteEmail = defineEmail({ id: 'iam.invite', render: (t) => <p>{t('a')}</p> })",
		},
	},

	'email-through-publish': {
		clean: {
			'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
				"import { codeRequested } from '@/notifications/code-requested.topic.js'\nexport class CreateOtpUseCase { async execute() { this.notificationService.send(codeRequested, { identifier, payload: {}, recipients: { email: 'a@b.c', locale: 'en' } }) } }",
		},
		dirty: {
			'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
				"import { codeRequested } from '@/notifications/code-requested.topic.js'\nexport class CreateOtpUseCase { async execute() { this.publisherService.publish(CodeRequested, {}) } }",
		},
	},

	'entity-can': {
		clean: {
			[ACTION_CONTRACT]: ACTION_ROUTES(
				"can: 'guarded', impact: 'read',",
				'orderResponse',
			),
		},
		dirty: {
			// ARC-ERR-9: a guarded action whose item read publishes no verdict;
			// ENT-9: a delete nobody asked whether a rule blocks.
			[ACTION_CONTRACT]: `${ACTION_ROUTES("can: 'guarded', impact: 'read',", 'orderSchema')}export const removeOrder = defineRoute({ audience: 'console', impact: 'none', method: 'DELETE', mocks: { default: undefined }, path: 'orders/{order_id}', summary: 'Delete', tag: 'Order' })\n`,
		},
	},

	'entity-decorator': {
		clean: {
			'src/orders/order.entity.ts': '@Entity()\nexport class OrderEntity {}',
		},
		dirty: {
			'src/orders/order.entity.ts': 'export class OrderEntity {}',
		},
	},

	'entity-id-prefix': {
		clean: {
			'domains/iam/src/entities/membership/membership.schema.ts':
				"export const membershipSchema = z.object({\n  membership_id: PrefixedIdSchema('mbr'),\n  organization_id: organizationSchema.shape.organization_id,\n})",
			'domains/iam/src/entities/organization/organization.schema.ts':
				"export const organizationSchema = z.object({\n  organization_id: PrefixedIdSchema('org'),\n  name: z.string(),\n})",
			'packages/database/src/database.schema.ts':
				"export const databaseSchema = defineDatabaseSchema((schema) => ({\n  iam_organization: schema.table({\n    organization_id: schema.id('org'),\n  }),\n  iam_membership: schema.table({\n    membership_id: schema.id('mbr'),\n    organization_id: schema.idRef('org').notNull(),\n  }),\n}))",
		},
		dirty: {
			// The row's own id in place, the row's id with another prefix, and a foreign key with the wrong table's prefix.
			'domains/iam/src/entities/membership/membership.schema.ts':
				"export const membershipSchema = z.object({\n  membership_id: PrefixedIdSchema('mem'),\n  organization_id: PrefixedIdSchema('usr'),\n})",
			'domains/iam/src/entities/organization/organization.schema.ts':
				'export const organizationSchema = z.object({\n  organization_id: z.uuid(),\n  name: z.string(),\n})',
			'packages/database/src/database.schema.ts':
				"export const databaseSchema = defineDatabaseSchema((schema) => ({\n  iam_organization: schema.table({\n    organization_id: schema.id('org'),\n  }),\n  iam_membership: schema.table({\n    membership_id: schema.id('mbr'),\n    organization_id: schema.idRef('org').notNull(),\n  }),\n}))",
		},
	},

	'entity-schema-prefix': {
		clean: {
			'domains/iam/src/entities/user-social-identity/user-social-identity.schema.ts':
				"export const userSocialIdentityProviderSchema = z.enum(['google'])\nexport const userSocialIdentitySchema = z.object({})\nexport const userSocialIdentityEventDataSchema = userSocialIdentitySchema",
		},
		dirty: {
			// SCH-5: a closed set of permission named as if it were the product's.
			'domains/iam/src/entities/permission/permission.schema.ts':
				"export const audienceSchema = z.enum(['console'])\nexport const permissionSchema = z.object({})",
		},
	},

	'env-example-versioned': {
		clean: {
			'.env.example': '',
			'apps/api/src/config/config.schema.ts': '',
		},
		dirty: {
			'apps/api/src/config/config.schema.ts': '',
		},
	},

	'env-names': {
		clean: {
			'.env.example': 'PORT=3000\nBUCKET_NAME=media\nPARTNER_KEY=\n',
			[ENV_CONFIG]:
				"export const configSchema = defineConfigSchema({\n  ...envSchema('PORT', 'BUCKET_NAME'),\n  PARTNER_KEY: z.string(),\n})",
		},
		dirty: {
			'.env.example': 'PORT=3000\nSTORAGE_BUCKET=media\nPARTNER_KEY=\n',
			[ENV_CONFIG]:
				'export const configSchema = defineConfigSchema({\n  PORT: z.coerce.number(),\n})',
		},
		workingDirectory: ENV_PROJECT,
	},

	'error-boundary': {
		clean: {
			'src/routes/orders.tsx':
				'export const Route = createRoute({ errorComponent: Boom })',
		},
		dirty: {
			'src/routes/orders.tsx': 'export const Route = createRoute({})',
		},
	},

	'error-envelope': {
		clean: {
			[CONTROLLER]: "throw new NotFoundError('order.not-found')",
		},
		dirty: {
			[CONTROLLER]: "res.status(404).json({ error: 'nope' })",
		},
	},
	'event-actor-from-publisher': {
		clean: {
			'domains/billing/src/use-cases/invoice/pay-invoice/pay-invoice.use-case.ts':
				'this.publisherService.publish(InvoicePaid, { invoice_id })',
		},
		dirty: {
			'domains/billing/src/use-cases/invoice/pay-invoice/pay-invoice.use-case.ts':
				'this.publisherService.publish(InvoicePaid, { actor: eventActorOf(context) })',
		},
	},

	'event-identifier': {
		clean: {
			'domains/iam/src/entities/role/role.event.ts':
				"const roleEventSchema = roleSchema.extend({ identifier: z.uuid() })\nexport const RoleCreated = defineEvent('iam.role_created', roleEventSchema)",
			'src/orders/order-cancelled.event.ts':
				"export const e = { eventId: '', name: 'order.cancelled' }",
		},
		dirty: {
			'src/orders/order-cancelled.event.ts':
				"export const e = { name: 'order.cancelled' }",
		},
	},

	'event-identifier-from-fact': {
		clean: {
			'domains/billing/src/use-cases/invoice/receive-invoice-paid/receive-invoice-paid.use-case.ts':
				'export class ReceiveInvoicePaidUseCase {\n  async execute(event: ProviderEvent) {\n    this.publisherService.publish(InvoicePaid, { identifier: event.id, invoice_id })\n  }\n}',
			// The notification's identifier, from the fact the scenario answers (the OTP row).
			'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
				'export class CreateOtpUseCase {\n  async execute(input: CreateOtpInput) {\n    this.notificationService.send(codeRequested, { identifier: eventIdentifier(created.otp_id), payload: { code }, recipients: { email: input.target, locale: input.locale } })\n  }\n}',
			'domains/iam/src/use-cases/role/update-role/update-role.use-case.ts':
				'export class UpdateRoleUseCase {\n  async execute(input: UpdateRoleInput) {\n    this.publisherService.publish(RoleUpdated, {\n      ...roleEventDataSchema.parse(updated),\n      identifier: eventIdentifier(role.role_id, updated.updated_at),\n    })\n  }\n}',
		},
		dirty: {
			// A notification keyed by the clock: a retry notifies twice.
			'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
				'export class CreateOtpUseCase {\n  async execute(input: CreateOtpInput) {\n    this.notificationService.send(codeRequested, { identifier: eventIdentifier(input.target, new Date()), payload: { code }, recipients: { email: input.target, locale: input.locale } })\n  }\n}',
			'domains/iam/src/use-cases/role/update-role/update-role.use-case.ts':
				'export class UpdateRoleUseCase {\n  async execute(input: UpdateRoleInput) {\n    this.publisherService.publish(RoleUpdated, {\n      ...roleEventDataSchema.parse(updated),\n      identifier: uuidv7(),\n    })\n  }\n}',
		},
	},

	'event-name-shape': {
		clean: {
			'domains/iam/src/entities/role/role.event.ts':
				"export const RoleCreated = defineEvent('iam.role_created', schema)",
			'src/orders/order-cancelled.event.ts':
				"export const e = { name: 'order.cancelled' }",
		},
		dirty: {
			'src/orders/order-cancelled.event.ts':
				"export const e = { name: 'OrderCancelled' }",
		},
	},

	'fail-loud': {
		clean: {
			'vitest.config.ts': 'export default { test: { passWithNoTests: false } }',
		},
		dirty: {
			'vitest.config.ts': 'export default { test: { passWithNoTests: true } }',
		},
	},
	'failure-spy-used': {
		clean: {
			'domains/billing/src/entities/invoice/invoice.entity.test.ts':
				"it('pays', async () => { send.mockRejectedValue(down); await pay(); expect(send).toHaveBeenCalled() })",
		},
		dirty: {
			'domains/billing/src/entities/invoice/invoice.entity.test.ts':
				"it('pays', async () => { send.mockRejectedValue(down); await pay() })",
		},
	},

	'feature-root-shape': {
		clean: {
			'apps/console/src/features/members/components/membership-table/membership-table.tsx':
				'export {}',
			'apps/console/src/features/members/support/members/members.query.ts':
				'export const memberListQuery = {}',
			'apps/console/src/features/roles/.gitkeep': '',
			'packages/web-ui/src/features/account/index.ts': 'export {}',
		},
		dirty: {
			// STR-14: a list shape and constants loose beside the feature's folders.
			'apps/console/src/features/members/index.ts':
				"export * from '@/features/members/support/members/members.query'",
			'apps/console/src/features/members/members.constants.ts':
				"export const PENDING_TAB = 'pending'",
			'apps/console/src/features/members/members.query.ts':
				'export const memberListQuery = {}',
			'packages/web-ui/src/features/account/account.types.ts':
				'export type Account = {}',
		},
	},

	'field-placeholder': {
		clean: {
			'apps/auth/src/features/session/components/user-sign-in-form/user-sign-in-form.tsx':
				"export const Fields = () => (\n  <Form.Item label={t('email')}>\n    <Input {...field} placeholder={t('email_placeholder')} />\n    <Input {...rest} />\n  </Form.Item>\n)",
		},
		dirty: {
			'apps/auth/src/features/session/components/user-sign-in-form/user-sign-in-form.tsx':
				"export const Fields = () => (\n  <Form.Item label={t('password')}>\n    <PasswordInput {...field} />\n  </Form.Item>\n)",
		},
	},

	'file-roles': {
		clean: {
			[SCHEMA]: 'export const orderSchema = z.object({})',
		},
		dirty: {
			[SCHEMA]:
				'export const orderSchema = z.object({})\nexport const cancelRequest = z.object({})',
		},
	},

	'find-by-id-or-throw': {
		clean: {
			'domains/iam/src/use-cases/role/get-role/get-role.use-case.ts':
				"export class GetRoleUseCase {\n  constructor(@InjectRepository('iam_role') private readonly roleRepository: Repository<'iam_role'>) {}\n  async execute(input) {\n    return this.roleRepository.findByIdOrThrow(input.role_id, () => new iamExceptions.roleNotFound())\n  }\n}",
		},
		dirty: {
			// UC-18: the find and the throw are one call of the repository.
			'domains/iam/src/use-cases/role/get-role/get-role.use-case.ts':
				"export class GetRoleUseCase {\n  constructor(@InjectRepository('iam_role') private readonly roleRepository: Repository<'iam_role'>) {}\n  async execute(input) {\n    const role = await this.roleRepository.findById(input.role_id)\n    if (!role) {\n      throw new iamExceptions.roleNotFound()\n    }\n    return role\n  }\n}",
		},
	},

	'folder-shape': {
		clean: {
			'src/features/orders/orders.controller.ts': 'export class C {}',
		},
		dirty: {
			// ARC-LAY-6: a technical layer folder; ARC-LAY-7: a junk drawer.
			'src/features/orders/infrastructure/db.ts': 'export const x = 1',
			'src/features/orders/utils/format.ts': 'export const x = 1',
		},
	},

	'forbidden-copy': {
		clean: {
			'apps/console/src/i18n/pt-br/orders/index.ts':
				"export default { stripe: 'Em processamento' } as const",
			'package.json':
				'{"turystack":{"interface":{"forbiddenCopy":["Stripe"]}}}',
		},
		dirty: {
			'apps/console/src/i18n/pt-br/orders/index.ts':
				"export default { status: 'Em processamento na Stripe' } as const",
			'package.json':
				'{"turystack":{"interface":{"forbiddenCopy":["Stripe"]}}}',
		},
	},

	'full-names': {
		clean: {
			'apps/api/package.json': '{}',
			'apps/api/src/sign-in.ts':
				"export class SignIn {\n  constructor(\n    @InjectRepository('user') private readonly userRepository: Repository<'user'>,\n    private readonly clockService: ClockService,\n  ) {}\n}\ntry {\n  run()\n} catch (error) {\n  report(error)\n}",
			'apps/web/package.json': '{}',
			'apps/web/src/field.tsx':
				'export function Field() {\n  const handleChange = (event: Event) => event.preventDefault()\n  return null\n}',
		},
		dirty: {
			'apps/api/package.json': '{}',
			'apps/api/src/sign-in.ts':
				'export class SignIn {\n  constructor(private readonly clock: ClockService) {}\n}\ntry {\n  run()\n} catch (e) {\n  report(e)\n}',
			'apps/web/package.json': '{}',
			'apps/web/src/field.tsx':
				'export function Field() {\n  const handleChange = (evt: Event) => evt.preventDefault()\n  return null\n}',
		},
	},

	'generated-untouched': {
		changedClean: [
			'src/features/orders/orders.controller.ts',
		],
		changedDirty: [
			'drizzle/0001_snapshot.ts',
			'src/routeTree.gen.ts',
			'src/~sdk/client.ts',
		],
		clean: {
			'src/features/orders/orders.controller.ts': 'export class C {}',
		},
		dirty: {
			// ARC-CTR-4, RTE-2 and API-2: one generated file of each owner.
			'drizzle/0001_snapshot.ts': '// hand edited',
			'src/~sdk/client.ts': '// hand edited',
			'src/routeTree.gen.ts': '// hand edited',
		},
	},

	'handler-e2e': {
		clean: {
			'apps/workers/e2e/domains/order/confirm-payment.e2e.test.ts':
				'it("x", () => {})',
			'apps/workers/e2e/notifications/send-notification.e2e.test.ts':
				'it("x", () => {})',
			'apps/workers/src/domains/order/confirm-payment.handler.ts':
				'class ConfirmPaymentHandler {}',
			'apps/workers/src/notifications/send-notification.handler.ts':
				'class SendNotificationHandler extends NotificationHandler {}',
			'e2e/orders/cancel.e2e.test.ts': 'it("x", () => {})',
			'src/orders/cancel.handler.ts': 'export class CancelHandler {}',
		},
		dirty: {
			// TST-8: the E2E beside the handler is not where the app's suite is.
			'apps/workers/src/domains/order/confirm-payment.handler.e2e.test.ts':
				'it("x", () => {})',
			'apps/workers/src/domains/order/confirm-payment.handler.ts':
				'class ConfirmPaymentHandler {}',
		},
	},

	'handler-name-length': {
		clean: {
			'apps/workers/src/domains/billing/expire-checkout-sessions.handler.ts':
				'class ExpireCheckoutSessionsHandler {}',
			'apps/workers/src/notifications/send-notification.handler.ts':
				'class SendNotificationHandler extends NotificationHandler {}',
		},
		dirty: {
			// PRJ-17: a handler name over 25 characters is cut to a hash in
			// its AWS names.
			'apps/workers/src/domains/event/decline-undecided-participants.handler.ts':
				'class DeclineUndecidedParticipantsHandler {}',
		},
	},

	'handler-placement': {
		clean: {
			'apps/workers/src/domains/order/consumers/confirm-payment.handler.ts':
				"@Handler('eventbridge-sqs', { event: PaymentSucceeded })\nclass ConfirmPaymentHandler {}",
			'apps/workers/src/domains/order/schedulers/expire-orders.handler.ts':
				"@Handler('schedule')\nclass ExpireOrdersHandler {}",
			'apps/workers/src/notifications/send-notification.handler.ts':
				'class SendNotificationHandler extends NotificationHandler {}',
			'domains/order/package.json': '{"name":"@acme/order"}',
		},
		dirty: {
			// PRJ-16: a handlers/ tree, a folder per handler, a domain folder no
			// package answers to, a handler straight in its domain, a scheduler
			// under consumers/, and a unit test beside a handler.
			'apps/workers/src/domains/billing/confirm-payment.handler.test.ts':
				'it("x", () => {})',
			'apps/workers/src/domains/billing/confirm-payment.handler.ts':
				'class ConfirmPaymentHandler {}',
			'apps/workers/src/domains/order/confirm-payment.handler.ts':
				"@Handler('eventbridge-sqs', { event: PaymentSucceeded })\nclass ConfirmPaymentHandler {}",
			'apps/workers/src/domains/order/consumers/expire-orders.handler.ts':
				"@Handler('schedule')\nclass ExpireOrdersHandler {}",
			'apps/workers/src/handlers/order/order-paid/order-paid.handler.ts':
				'class OrderPaidHandler {}',
			'domains/order/package.json': '{"name":"@acme/order"}',
		},
	},

	'handler-schema': {
		clean: {
			// the library's body parses on the event's schema
			'src/notifications/send-notification.handler.ts':
				"@Handler('eventbridge-sqs', { event: NotificationRequested })\nclass SendNotificationHandler extends NotificationHandler {}",
			'src/orders/cancel.handler.ts':
				'export class H { run(m) { return schema.parse(m) } }',
			// the lib checks a TableChange against the table: no parse owed
			'src/orders/index-order.handler.ts':
				"@Handler('dynamodb-stream', { table: tables.order })\nexport class H { execute = async (change) => useCase.execute(change) }",
			// the lib parses each record by the declared event's schema
			'src/orders/refund-order.handler.ts':
				"@Handler('eventbridge-sqs', { event: OrderRefunded })\nexport class H { execute = async (event) => useCase.execute(event) }",
		},
		dirty: {
			// `{ allEvents }` names no schema: the payload reaches it unchecked
			'src/orders/cancel.handler.ts':
				"@Handler('eventbridge', { allEvents: true })\nexport class H { run(m) { return m } }",
		},
	},

	'harness-from-react-testing': {
		clean: {
			'apps/console/package.json': '{}',
			'apps/console/src/features/a/a.test.tsx':
				"import { screen } from '@testing-library/react'\nimport { renderWithProviders } from '@turystack/react-testing'",
			'apps/console/vitest.setup.ts':
				"import { configureTestHarness } from '@turystack/react-testing'",
			'packages/web-ui/package.json': '{}',
			'packages/web-ui/src/features/account/components/a/a.test.tsx':
				"import { screen } from '@testing-library/react'\nimport { renderWithProviders } from '@turystack/react-testing'",
			'packages/web-ui/vitest.setup.ts':
				"import { configureTestHarness } from '@turystack/react-testing'",
		},
		dirty: {
			'apps/console/package.json': '{}',
			'apps/console/src/features/a/a.test.tsx':
				"import { render, screen } from '@testing-library/react'",
			'apps/console/vitest.setup.ts':
				"import { configureTestHarness } from '@turystack/react-testing'",
			'packages/web-ui/package.json': '{}',
			'packages/web-ui/src/features/account/components/a/a.test.tsx':
				"import { screen } from '@testing-library/react'",
			'packages/web-ui/vitest.setup.ts': "import '@testing-library/jest-dom'",
		},
	},

	'id-schema-owner': {
		clean: {
			'domains/iam/src/membership.schema.ts':
				"export const membershipSchema = z.object({\n  membership_id: PrefixedIdSchema('mbr'),\n  organization_id: organizationSchema.shape.organization_id,\n})",
			'domains/iam/src/organization.schema.ts':
				"export const organizationSchema = z.object({\n  organization_id: PrefixedIdSchema('org'),\n  name: z.string(),\n})",
		},
		dirty: {
			'domains/iam/src/membership.schema.ts':
				"export const membershipSchema = z.object({\n  membership_id: PrefixedIdSchema('mbr'),\n  organization_id: z.string(),\n})",
			'domains/iam/src/organization.schema.ts':
				"export const organizationSchema = z.object({\n  organization_id: PrefixedIdSchema('org'),\n  name: z.string(),\n})",
		},
	},

	'idempotency-fingerprint': {
		clean: {
			'src/orders/cancel.use-case.ts':
				'const idempotencyKey = hash(orderId, reason)',
		},
		dirty: {
			'src/orders/cancel.use-case.ts': 'const idempotencyKey = randomUUID()',
		},
	},

	'impact-kind-named': {
		clean: {
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				'return <ActionImpact action="delete" impact={impact} kindLabel={kindLabel} />',
		},
		dirty: {
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				'return <ActionImpact action="delete" impact={impact} />',
		},
	},

	'infra-email-pipeline': {
		clean: {
			'apps/api/package.json':
				'{ "dependencies": { "@turystack/nestjs-notifications": "x" } }',
			'apps/workers/src/notifications/send-notification.handler.ts':
				"@Handler('eventbridge-sqs', { event: NotificationRequested })\nclass SendNotificationHandler extends NotificationHandler {}",
			'infra/infra.ts':
				"export default defineInfra({ workers: workers({ app: 'workers' }) })",
		},
		dirty: {
			'apps/api/package.json':
				'{ "dependencies": { "@turystack/nestjs-notifications": "x" } }',
			'infra/infra.ts': 'export default defineInfra({})',
		},
	},

	'infrastructure-approved': {
		clean: {
			'apps/api/src/config.schema.ts':
				"export const configSchema = defineConfigSchema({ ...envSchema('REDIS_URL') })",
			'blueprint/content/overview/decisions.mdx':
				'## D-2 — Redis para o placar ao vivo\n\nO placar muda dez vezes por segundo.\n\n**Infraestrutura:** Redis.\n',
		},
		dirty: {
			'apps/api/src/config.schema.ts':
				"export const configSchema = defineConfigSchema({ ...envSchema('REDIS_URL') })",
			'blueprint/content/overview/decisions.mdx':
				'## D-2 — Redis para o placar ao vivo\n\n**Status:** proposta.\n\n**Infraestrutura:** Redis.\n',
		},
	},
	'inline-resource': {
		clean: {
			'apps/api/src/controllers/console/partner/partner/partner.controller.contract.ts':
				"export const partnerResponse = partnerItem.extend({ location: partnerLocationSchema.pick({ partner_location_id: true }) }).meta({ id: 'Partner' })\nexport const partnerListResponse = z.object({ data: z.array(partnerItem), meta: listMetaSchema })\nexport const profileResponse = z.object({ user: userSchema, organization: organizationSchema })\nexport const routes = [\n  defineRoute({ method: 'POST', path: 'partners', response: partnerResponse }),\n  defineRoute({ method: 'GET', path: 'partners', response: partnerListResponse }),\n  defineRoute({ method: 'GET', path: 'profile', response: profileResponse }),\n]",
		},
		dirty: {
			'apps/api/src/controllers/console/partner/partner/partner.controller.contract.ts':
				"const partnerSetupResult = z.object({ partner: partnerItem.meta({ description: 'x' }), location: partnerLocationSchema.pick({ partner_location_id: true }) })\nexport const completedSetupResponse = partnerSetupResult.extend({ required_actions: organizationRequiredActionsSchema.optional() })\nexport const routes = [\n  defineRoute({ method: 'POST', path: 'partners:complete-setup', response: completedSetupResponse }),\n]",
		},
	},

	'kebab-case': {
		clean: {
			// TanStack's file-route grammar: each `.` token is one it defines.
			'apps/web/src/routes/__root.tsx': 'export const Route = {}',
			'apps/web/src/routes/_app.tsx': 'export const Route = {}',
			'apps/web/src/routes/_app/files.$.tsx': 'export const Route = {}',
			'apps/web/src/routes/_app/orders.$orderId.tsx': 'export const Route = {}',
			'apps/web/src/routes/_app/settings.index.tsx': 'export const Route = {}',
			'apps/web/src/routes/(marketing)/about-us.route.tsx':
				'export const Route = {}',
			'apps/web/src/routes/index.tsx': 'export const Route = {}',
			'src/components/button.tsx': 'export const Button = () => null',
		},
		dirty: {
			'apps/web/src/routes/_app/orders.$OrderId.tsx': 'export const Route = {}',
			'apps/web/src/routes/UserList.tsx': 'export const Route = {}',
			'src/components/Button.tsx': 'export const Button = () => null',
		},
	},

	'library-card': {
		clean: {
			'package.json': JSON.stringify({
				name: '@turystack/acme-clock',
				turystack: {
					catalog: {
						area: 'API and data',
						instead: 'Showing a time that is already there',
						level: 'when-needed',
						purpose: 'Reads the time in one place',
						requires: 'Nothing',
						useWhen: 'A rule of the product depends on the time',
					},
				},
			}),
		},
		dirty: {
			'package.json': JSON.stringify({
				name: '@turystack/acme-clock',
			}),
		},
	},
	'list-paginated': {
		clean: {
			// A page, and an item whose lines are embedded.
			'apps/api/openapi/console.json':
				'{"paths":{"/invoices":{"get":{"operationId":"listInvoices","responses":{"200":{"content":{"application/json":{"schema":{"type":"object","properties":{"data":{"type":"array","items":{"type":"object"}},"meta":{"$ref":"#/components/schemas/PaginationMeta"}}}}}}}}},"/invoices/{invoice_id}":{"get":{"operationId":"getInvoice","responses":{"200":{"content":{"application/json":{"schema":{"type":"object","properties":{"lines":{"type":"array","items":{"type":"object"}}}}}}}}}}},"components":{"schemas":{"PaginationMeta":{"type":"object","properties":{"limit":{"type":"number"},"mode":{"type":"string"}}}}}}',
		},
		dirty: {
			// REP-L1: a bare array at the top of the body.
			'apps/api/openapi/console.json':
				'{"paths":{"/invoices":{"get":{"operationId":"listInvoices","responses":{"200":{"content":{"application/json":{"schema":{"type":"array","items":{"type":"object"}}}}}}}}}}',
		},
	},

	'list-search-codec': {
		clean: {
			'src/api/http-client.ts':
				'const url = base + new URLSearchParams(query).toString()',
			'src/features/orders/components/orders-toolbar/orders-toolbar.tsx':
				"onSearchChange({ ...value, status: listToQuery({ operator: 'in', values: next }), page: undefined })",
			'src/features/orders/orders.query.ts':
				"export const ordersQuery = { status: ListSchema(['paid']), pagination: PaginationSchema() }",
			// A closed set, and after it in the same file a constant with a list's key.
			'src/features/products/products.constants.ts':
				"export const PRODUCT_KINDS = [\n  'plan',\n] as const\n\nexport const TABLE_ORDER = {\n  sort: 'sort_order',\n}\n",
			'src/routes/_app/new.tsx':
				"import { PRODUCT_KINDS } from '../../features/products/products.constants'\nconst Route = createFileRoute('/new')({\n  validateSearch: (raw) => z.object({ kind: z.enum(PRODUCT_KINDS) }).parse(raw),\n})",
			'src/routes/_app/orders.tsx':
				'validateSearch: (raw: Record<string, string>) =>\n  Object.fromEntries(toSearchParameters(ordersQuery, fromSearchParameters(ordersQuery, raw))),\nconst search = Route.useSearch()\nuseListOrders(search)',
			'src/routes/_app/settings.tsx':
				'validateSearch: (raw) => settingsSearchSchema.parse(raw)\nconst { tab } = Route.useSearch()',
		},
		dirty: {
			'src/features/orders/components/orders-toolbar/orders-toolbar.tsx':
				"const params = new URLSearchParams({ status: next.join(',') })",
			'src/routes/_app/orders.tsx':
				'validateSearch: (raw) => listOrdersQueryParamsSchema.parse(raw)\nconst search = Route.useSearch()',
		},
	},

	'manual-signed': {
		clean: {
			'gate-report.json': JSON.stringify({
				law: {
					bindings: [
						{
							detector: 'manual',
							id: 'ARC-CON-11',
							note: 'I opened the impact read and compared it against the order’s shipments.',
							reviewer: 'christopher',
						},
					],
				},
			}),
		},
		dirty: {
			'gate-report.json': JSON.stringify({
				law: {
					bindings: [
						{
							detector: 'manual',
							id: 'ARC-CON-11',
							state: 'reviewed',
						},
					],
				},
			}),
		},
	},

	'messages-match-base': {
		clean: RUN_CATALOGUE,
		// TST-14: a locale whose placeholder the base does not have.
		dirty: RUN_CATALOGUE_BROKEN,
		workingDirectory: TSX_PROJECT,
	},

	'migration-shape': {
		clean: {
			'migrations/001-add-cancelled-at.ts':
				'export const up = () => {}\nexport const down = () => {}',
		},
		dirty: {
			'migrations/001-add-cancelled-at.ts': 'export const up = () => {}',
		},
	},

	'mobile-ui-no-request': {
		clean: MOBILE_UI_CLEAN,
		dirty: {
			...MOBILE_UI_CLEAN,
			[MOBILE_UI_SWIFT_COMPONENT]:
				'import MoldaQuery\nimport NativeUI\nstruct UserNameSetting: View { var body: some View { TuryCard {} } }',
		},
	},

	'mock-boundary': {
		clean: {
			'src/orders.test.tsx': "vi.mock('@/sdk')",
		},
		dirty: {
			'src/orders.test.tsx': "vi.spyOn(global, 'fetch')",
		},
	},

	'model-enum-case': {
		clean: {
			'apps/api/src/config.schema.ts':
				"export const configSchema = defineConfigSchema({\n  NODE_ENV: z.enum(['DEVELOPMENT']),\n  DATABASE_URL: z.string(),\n})",
			[SCHEMA]: "export const orderStatusSchema = z.enum(['open', 'paid'])",
		},
		dirty: {
			[SCHEMA]: "export const orderStatusSchema = z.enum(['OPEN', 'PAID'])",
		},
	},

	'model-field-case': {
		clean: {
			'apps/api/src/config.schema.ts':
				"export const configSchema = defineConfigSchema({\n  NODE_ENV: z.enum(['DEVELOPMENT']),\n  DATABASE_URL: z.string(),\n})",
			'src/features/orders/orders.entity.ts':
				'export class OrderEntity {\n  readonly order_id: string\n  isOpen(): boolean {\n    return true\n  }\n}',
			[SCHEMA]:
				'export const orderSchema = z.object({\n  order_id: z.string(),\n  created_at: z.date(),\n})',
		},
		dirty: {
			'src/features/orders/orders.entity.ts':
				'export class OrderEntity {\n  readonly orderId: string\n}',
			[SCHEMA]:
				'export const orderSchema = z.object({\n  orderId: z.string(),\n  createdAt: z.date(),\n})',
		},
	},

	'model-field-order': {
		clean: {
			'apps/api/src/config.schema.ts':
				'export const configSchema = defineConfigSchema({\n  PORT: z.number(),\n  DATABASE_URL: z.string(),\n})',
			'packages/database/src/database.schema.ts':
				"export const databaseSchema = defineDatabaseSchema((schema) => ({\n  order: schema.table({\n    order_id: schema.id('ord'),\n    buyer_user_id: schema.idRef('usr').notNull(),\n    provider: schema.text().notNull(),\n    provider_payment_id: schema.text().notNull(),\n    total: schema.integer().notNull(),\n    is_gift: schema.boolean().notNull(),\n    status: schema.text().notNull(),\n    paid_at: schema.timestamp(),\n    created_at: schema.timestamp().notNull(),\n    updated_at: schema.timestamp().notNull(),\n    created_by: schema.text(),\n    updated_by: schema.text(),\n  }),\n}))",
			'src/features/orders/orders.entity.ts':
				"export class OrderEntity {\n  static MAX_OPEN = 5\n  order_id!: Order['order_id']\n  buyer_user_id!: Order['buyer_user_id']\n  buyer_user!: Order['buyer_user']\n  total!: Order['total']\n  status!: Order['status']\n  isOpen(): boolean {\n    const shape = { created_at: 1 }\n    return this.status === 'open'\n  }\n}",
			[SCHEMA]:
				"export const orderSchema = z.object({\n  order_id: PrefixedIdSchema('ord'),\n  buyer_user_id: PrefixedIdSchema('usr'),\n  total: z.number(),\n  is_gift: z.boolean(),\n  status: orderStatusSchema,\n  created_at: z.date(),\n})",
		},
		dirty: {
			'packages/database/src/database.schema.ts':
				"export const databaseSchema = defineDatabaseSchema((schema) => ({\n  order: schema.table({\n    total: schema.integer().notNull(),\n    order_id: schema.id('ord'),\n    created_at: schema.timestamp().notNull(),\n    status: schema.text().notNull(),\n  }),\n}))",
			'src/features/orders/orders.entity.ts':
				"export class OrderEntity {\n  order_id!: Order['order_id']\n  status!: Order['status']\n  is_gift!: Order['is_gift']\n}",
			[SCHEMA]:
				"export const orderSchema = z.object({\n  order_id: PrefixedIdSchema('ord'),\n  created_at: z.date(),\n  updated_by: z.string(),\n  updated_at: z.date(),\n})",
		},
	},

	'model-key-naming': {
		clean: {
			// Written in the Design before its table: judged once `invoice` exists.
			'domains/invoice/src/invoice.schema.ts':
				"export const invoiceSchema = z.object({\n  invoice_id: PrefixedIdSchema('inv'),\n  customer_id: PrefixedIdSchema('cus'),\n})",
			'packages/database/src/database.schema.ts':
				"export const databaseSchema = defineDatabaseSchema((schema) => ({\n  user: schema.table({\n    user_id: schema.id('usr'),\n  }),\n  order: schema.table({\n    order_id: schema.id('ord'),\n    buyer_user_id: schema.idRef('usr').notNull(),\n    provider: schema.text().notNull(),\n    provider_payment_id: schema.text().notNull(),\n    webhook_secret_name: schema.text(),\n  }),\n}))",
		},
		dirty: {
			// STG-1: the key of a file whose storage context is public.
			'apps/api/src/storage/storage.contexts.ts':
				"export const storageContexts = defineStorageContexts({\n  order_receipt: { visibility: 'public' },\n})",
			// Its table exists, so the schema is judged: `client_id` names no table.
			'domains/order/src/order.schema.ts':
				'export const orderSchema = z.object({\n  order_id: z.uuid(),\n  client_id: z.uuid(),\n})',
			'packages/database/src/database.schema.ts':
				'export const databaseSchema = defineDatabaseSchema((schema) => ({\n  order: schema.table({\n    id: schema.uuid().primaryKey(),\n    external_id: schema.text(),\n    stripe_customer_id: schema.text(),\n    webhook_secret: schema.text(),\n    tax_id: schema.text(),\n    buyer_account_id: schema.uuid(),\n    receipt_storage_key: schema.text(),\n  }),\n}))',
		},
	},

	'model-key-prefix': {
		clean: {
			'packages/database/src/database.schema.ts':
				"export const databaseSchema = defineDatabaseSchema((schema) => ({\n  iam_user: schema.table({\n    user_id: schema.id('usr'),\n  }),\n  iam_organization: schema.table({\n    organization_id: schema.id('org'),\n  }),\n  billing_invoice: schema.table(\n    {\n      invoice_id: schema.id('inv'),\n      organization_id: schema.idRef('org').notNull(),\n      buyer_user_id: schema.idRef('usr'),\n      provider: schema.text().notNull(),\n      provider_invoice_id: schema.text().notNull(),\n    },\n    (table, tables) => [\n      schema.foreignKey({ columns: [table.organization_id], foreignColumns: [tables.iam_organization.organization_id], name: 'billing_invoice_organization_fk' }),\n    ],\n  ),\n  outbox_mirror: schema.table({\n    outbox_mirror_id: schema.id('obm'),\n    outbox_event_id: schema.idRef('obx'),\n  }),\n}))",
		},
		dirty: {
			// A uuid key, a text key, a foreign key by hand, a wrong reference, a shared prefix, a malformed prefix, a reserved prefix, a prefix no table owns.
			'packages/database/src/database.schema.ts':
				"export const databaseSchema = defineDatabaseSchema((schema) => ({\n  iam_user: schema.table({\n    user_id: schema.uuid().primaryKey(),\n  }),\n  iam_organization: schema.table({\n    organization_id: schema.id('org'),\n  }),\n  iam_membership: schema.table({\n    membership_id: schema.id('org'),\n    organization_id: schema.uuid().notNull(),\n  }),\n  billing_invoice: schema.table({\n    invoice_id: schema.id('Invoice'),\n    organization_id: schema.idRef('usr').notNull(),\n    wallet_id: schema.idRef('wal'),\n  }),\n  audit_event: schema.table({\n    audit_event_id: schema.text().primaryKey(),\n  }),\n  iam_session: schema.table({\n    session_id: schema.id('obx'),\n  }),\n}))",
		},
	},

	'mutation-invalidates': {
		clean: {
			'src/orders/use-cancel.ts':
				'useMutation({\n  mutationFn: cancel,\n  onSuccess: () => client.invalidateQueries(),\n})',
		},
		dirty: {
			'src/orders/use-cancel.ts': 'useMutation({\n  mutationFn: cancel,\n})',
		},
	},

	'name-channel': {
		clean: {
			'src/orders/toolbar.tsx':
				'<button aria-label="Delete" onClick={x}><TrashIcon /></button>',
		},
		dirty: {
			'src/orders/toolbar.tsx': '<button onClick={x}><TrashIcon /></button>',
		},
	},

	'next-action-variants': {
		clean: {
			'apps/api/src/controllers/console/sea/sea-session/sea-session.controller.contract.ts':
				"export const seaSessionNextAction = NextActionSchema([RedirectNextActionSchema(), seaSessionInspectionRequiredNextActionSchema], { id: 'SeaSessionNextAction' })",
			'domains/iam/src/entities/organization/organization.schema.ts':
				"export const organizationSetupRequiredActionSchema = RequiredActionSchema('organization_setup', { id: 'OrganizationSetupRequiredAction' })\nexport const organizationRequiredActionsSchema = RequiredActionsSchema([organizationSetupRequiredActionSchema], { id: 'OrganizationRequiredActions' })",
		},
		dirty: {
			'apps/api/src/controllers/console/sea/sea-session/sea-session.controller.contract.ts':
				"export const legacyNextAction = NextActionSchema({ origins: ['console'] })\nexport const everyNextAction = NextActionSchema([RedirectNextActionSchema(), ExternalLinkNextActionSchema(), ChallengeNextActionSchema()], { id: 'EveryNextAction' })",
			'domains/iam/src/entities/organization/organization.schema.ts':
				"export const organizationSetupRequiredActionSchema = RequiredActionSchema('organization_setup')\nexport const organizationRequiredActionsSchema = RequiredActionsSchema([z.object({ kind: z.literal('organization_setup') })], { id: 'OrganizationRequiredActions' })",
		},
	},

	'no-api-folder': {
		clean: {
			'apps/console/src/main.tsx': 'export {}',
			'apps/console/src/support/browser-time-zone.ts': 'export {}',
		},
		dirty: {
			'apps/console/src/api/http-client.ts': 'export {}',
			'apps/console/src/main.tsx': 'export {}',
		},
	},

	'no-business-verb-in-repository': {
		clean: {
			'domains/order/src/use-cases/cancel-order/cancel-order.ts':
				"class CancelOrderUseCase {\n  constructor(@InjectRepository('order') private readonly order: Repository<'order'>) {}\n}",
			'packages/audit/src/audit.repository.ts':
				'class R {\n  findById(id) { return id }\n  purgeMany(where) { return where }\n}',
		},
		dirty: {
			'domains/order/src/order.repository.ts':
				'class OrderRepository {\n  findById(id) { return id }\n}',
			'packages/audit/src/audit.repository.ts':
				'class R {\n  cancelOrder(id) { return id }\n}',
		},
	},

	'no-bypass': {
		clean: {
			// The router generator's own pragmas: generated, never hand-written.
			'apps/web/src/routeTree.gen.ts':
				'/* eslint-disable */\n\n// @ts-nocheck\n\n// noinspection JSUnusedGlobalSymbols\n\n// This file was automatically generated by TanStack Router.\n// You should NOT make any changes in this file as it will be overwritten.\n\nexport const routeTree = rootRoute._addFileChildren({})\n',
			'src/orders/cancel.ts': 'const x: unknown = 1',
		},
		dirty: {
			// A `.gen.ts` name without its generator's header is a hand file.
			'apps/web/src/money.gen.ts':
				'// biome-ignore lint/suspicious/noExplicitAny: quick\nexport const money: any = 1\n',
			'src/orders/cancel.ts':
				'// biome-ignore lint/suspicious/noExplicitAny: unblocking\nconst x: any = 1',
		},
	},

	'no-cross-app-import': {
		clean: {
			'apps/auth/package.json': '{"name":"@acme/auth"}',
			'apps/auth/vite.config.ts': 'export default {}',
			// What two apps read has one owner: a package of the project.
			'apps/console/e2e/profile.e2e.test.ts':
				"import { signIn } from '@acme/oauth-clients/e2e'\nimport messages from '@/i18n/en/index'\nimport { signInOperator } from './e2e.operator'",
			'apps/console/package.json': '{"name":"@acme/console"}',
			'apps/console/src/a.ts':
				"import { b } from '../src/b'\n// import x from '../../auth/src/i18n/en/iam/index'",
			'apps/console/vite.config.ts': 'export default {}',
			'packages/oauth-clients/src/e2e/sign-in.ts':
				"import { signInMessages } from '@/i18n/index.js'",
		},
		dirty: {
			'apps/auth/package.json': '{"name":"@acme/auth"}',
			'apps/auth/vite.config.ts': 'export default {}',
			// The sign-in app's catalogue, read by another app's E2E suite.
			'apps/console/e2e/e2e.sign-in.ts':
				"import signInMessages from '../../auth/src/i18n/en/iam/index'",
			'apps/console/package.json': '{"name":"@acme/console"}',
			'apps/console/src/a.ts': "const load = () => import('@acme/auth/e2e')",
			'apps/console/vite.config.ts': 'export default {}',
		},
	},

	'no-default-export-route': {
		clean: {
			'src/routes/orders.tsx': 'export const Route = createRoute({})',
		},
		dirty: {
			'src/routes/orders.tsx': 'export default createRoute({})',
		},
	},

	'no-dummy-write-lock': {
		clean: {
			'domains/iam/src/use-cases/membership/delete-membership/delete-membership.use-case.ts':
				"export class DeleteMembershipUseCase {\n  @Transactional()\n  async execute(input: DeleteMembershipInput) {\n    await this.membershipRepository.findMany({ columns: { membership_id: true }, lock: 'update', where: (fields, { eq }) => eq(fields.organization_id, input.organization_id) })\n    const deleted = await this.membershipRepository.softDeleteById(input.membership_id)\n    this.publisherService.publish(MembershipDeleted, { ...deleted, identifier: uuidv7() })\n  }\n}",
			'domains/iam/src/use-cases/user/update-user/update-user.use-case.ts':
				'export class UpdateUserUseCase {\n  async execute(input: UpdateUserInput) {\n    const updated = await this.userRepository.updateById(input.user_id, { name: input.name, updated_at: this.clockService.now() })\n    this.publisherService.publish(UserUpdated, { ...updated, identifier: uuidv7() })\n  }\n}',
		},
		dirty: {
			'domains/iam/src/use-cases/organization/lock-organization/lock-organization.use-case.ts':
				'export class LockOrganizationUseCase {\n  async execute(input: LockOrganizationInput) {\n    const locked = await this.organizationRepository.updateMany({\n      data: {\n        updated_at: this.clockService.now(),\n      },\n      where: (fields, { eq }) => eq(fields.organization_id, input.organization_id),\n    })\n    for (const organization of locked) {\n      this.publisherService.publish(OrganizationLocked, { ...organization, identifier: uuidv7() })\n    }\n  }\n}',
		},
	},

	'no-duplicate-across-apps': {
		clean: {
			// A barrel of re-exports alone points at the feature; it decides nothing.
			'apps/console/src/features/account/index.ts':
				"export * from './a'\nexport * from './b'\nexport type * from './c'",
			// `add domain` writes one namespace into every app: each app's own catalogue.
			'apps/console/src/i18n/en/order/index.ts':
				"export default {\n  errors: {\n    not_found: 'This item no longer exists.',\n  },\n} as const",
			'apps/console/src/index.ts': "export * from './a'",
			'apps/console/src/support/a.ts':
				'const a = 1\nconst b = 2\nexport { a, b }',
			'apps/customer/src/features/account/index.ts':
				"export * from './a'\nexport * from './b'\nexport type * from './c'",
			'apps/customer/src/i18n/en/order/index.ts':
				"export default {\n  errors: {\n    not_found: 'This item no longer exists.',\n  },\n} as const",
			'apps/customer/src/index.ts': "export * from './a'",
			'apps/customer/src/support/a.ts':
				'const a = 1\nconst c = 3\nexport { a, c }',
		},
		dirty: {
			'apps/console/src/support/a.ts':
				'const a = 1\nconst b = 2\nexport { a, b }',
			'apps/customer/src/support/a.ts':
				'const a = 1\nconst b = 2\nexport { a, b }',
		},
	},

	'no-duplicate-primitive': {
		clean: {
			'node_modules/@turystack/react-ui/dist/index.d.ts': REACT_UI_INDEX,
			'package.json': ROOT_PACKAGE,
			'src/components/order-card/order-card.tsx':
				'export const OrderCard = () => null',
			// USO-3: a screen composing react-ui is the law, not a duplicate.
			'src/features/sign-in/components/sign-in-screen/sign-in-screen.tsx':
				"import { Button, Card } from '@turystack/react-ui'\nexport function SignInScreen() {\n  return <Card><Button>Sign in</Button></Card>\n}",
		},
		dirty: {
			'node_modules/@turystack/react-ui/dist/index.d.ts': REACT_UI_INDEX,
			'package.json': ROOT_PACKAGE,
			'src/ui/button/button.tsx':
				"export function Button() {\n  return <button type='button' />\n}",
		},
	},

	'no-feature-screen': {
		clean: {
			'apps/console/src/features/profile/components/user-name-setting/user-name-setting.tsx':
				'export {}',
		},
		dirty: {
			'apps/console/src/features/profile/components/profile-screen/profile-screen.tsx':
				'export {}',
		},
	},

	'no-fetch-outside-client': {
		clean: {
			'src/orders/use-orders.ts': 'await sdk.orders.list()',
		},
		dirty: {
			'src/orders/use-orders.ts': "await fetch('/orders')",
		},
	},

	'no-hand-made-id': {
		clean: {
			'apps/api/src/main.ts':
				"import { randomUUID } from 'node:crypto'\n\nconst requestId = randomUUID()\nlogger.info({ requestId }, 'boot')",
			'domains/billing/src/entities/invoice/invoice.mock.ts':
				"export const mockInvoice = (overrides = {}) => ({\n  invoice_id: generateId('inv'),\n  organization_id: generateId('org'),\n  ...overrides,\n})",
			'domains/billing/src/use-cases/create-invoice/create-invoice.use-case.test.ts':
				"const invoice_id = generateId('inv')\nconst order_id = randomUUID()",
			'domains/billing/src/use-cases/create-invoice/create-invoice.use-case.ts':
				'export class CreateInvoiceUseCase {\n  async execute(input: CreateInvoiceInput) {\n    // the repository generates invoice_id: generateId(…) is never written here\n    return this.invoiceRepository.insert({ organization_id: input.organization_id, total_cents: input.total_cents })\n  }\n}',
		},
		dirty: {
			'domains/billing/src/use-cases/create-invoice/create-invoice.use-case.ts':
				"export class CreateInvoiceUseCase {\n  async execute(input: CreateInvoiceInput) {\n    return this.invoiceRepository.insert({ invoice_id: generateId('inv'), organization_id: input.organization_id })\n  }\n}",
			'domains/sales/src/use-cases/place-order/place-order.use-case.ts':
				'export class PlaceOrderUseCase {\n  async execute(input: PlaceOrderInput) {\n    const order_id = randomUUID()\n    await this.orderRepository.insert({ order_id, buyer_user_id: input.user_id })\n    await this.itemRepository.insert({ id: uuidv7(), order_id })\n  }\n}',
		},
	},

	'no-hand-written-form-schema': {
		clean: {
			'apps/auth/src/features/sign-up/components/user-sign-up-form/user-sign-up-form.tsx':
				"import { postAuthSignUpSchema } from '~sdk/schemas'\nconst schema = postAuthSignUpSchema.omit({ tx: true }).extend({ password_confirmation: PasswordSchema() })",
		},
		dirty: {
			'apps/auth/src/features/sign-up/components/user-sign-up-form/user-sign-up-form.tsx':
				'const schema = z.object({ email: z.string() })',
		},
	},

	'no-infra-defense': {
		clean: {
			'domains/billing/src/use-cases/invoice/create-invoice/create-invoice.use-case.ts':
				'try {\n  return await this.invoiceRepository.insert(invoice)\n} catch (error) {\n  if (error instanceof RecordNotCreatedError) {\n    return undefined\n  }\n\n  throw error\n}',
		},
		dirty: {
			'domains/billing/src/use-cases/invoice/get-invoice/get-invoice.use-case.ts':
				'return this.cacheService.get(key).catch(() => null)',
		},
	},

	'no-inline-email-send': {
		clean: {
			'apps/workers/src/notifications/send.handler.ts':
				"import { createNotificationsTestingModule } from '@turystack/nestjs-notifications/testing'",
			'domains/iam/src/use-cases/otp/create-otp/create-otp.test.ts':
				'await notificationService.send(t, {})',
			'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
				'this.notificationService.send(codeRequested, {})',
		},
		dirty: {
			'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
				"import { createNotificationsTestingModule } from '@turystack/nestjs-notifications/testing'",
		},
	},

	'no-integration-test-file': {
		clean: {
			'domains/billing/src/use-cases/pay-invoice/pay-invoice.test.ts':
				'it("pays", async () => {})',
			'domains/billing/vitest.config.ts': 'export default backend({})',
		},
		dirty: {
			'domains/billing/src/use-cases/pay-invoice/pay-invoice.integration.test.ts':
				'it("pays", async () => {})',
			'domains/billing/vitest.integration.config.ts':
				'export default backend({})',
		},
	},

	'no-law-id-in-code': {
		clean: {
			'apps/blueprint/content/domains/sales/index.mdx': '**Prefixo:** `SALES`',
			'apps/console/src/features/orders/order-total.ts':
				"// rounding is the provider's, not ours\nexport const total = (value: number) => value\n",
			'domains/sales/src/entities/order/order.entity.test.ts':
				"// SALES-4 and SALES-AC-1 are the product's own ids\nit('SALES-AC-1 cancels', () => {})",
			'domains/sales/src/support/sales.crypto.ts':
				'/**\n * Hashes with SHA-256 over UTF-8 bytes.\n */\nexport function hash() {}',
			'packages/web-ui/src/ui/avatar/avatar.tsx':
				'/** The person behind an account, by initials when there is no photo. */\nexport const Avatar = () => null',
		},
		dirty: {
			'apps/console/package.json': '{}',
			// STR-12: a law id in a feature, and a doc comment there.
			'apps/console/src/features/orders/order-total.ts':
				'/** Totals an order. */\n// see FRM-4\nexport const total = (value: number) => value\n',
			'apps/console/vite.config.ts': 'export default {}',
			// PRJ-13: a law id and a comment of two lines in a use-case.
			'domains/iam/src/use-cases/role/create-role/create-role.ts':
				'// creates the role\n// per ARC-LAY-9\nexport class CreateRoleUseCase {}',
			// CMP-7: a primitive's doc comment citing its law.
			'packages/web-ui/src/ui/avatar/avatar.tsx':
				'/** The avatar (COM-11). */\nexport const Avatar = () => null',
		},
	},

	'no-literal-fixture': {
		clean: {
			'src/orders/cancel.test.ts': 'const order = orderFactory.build()',
		},
		dirty: {
			'src/orders/cancel.test.ts': 'const orderFixture = {\n  id: "1",\n}',
		},
	},

	'no-local-test-helper': {
		clean: {
			'domains/iam/src/sign-in.test.ts':
				"import { fakeRepository } from '@turystack/nestjs-database/testing'\nimport { fixedClock } from '@turystack/nestjs-context/testing'\nconst userRepository = fakeRepository<'user'>()\nconst clockService = fixedClock(new Date())",
			'package.json': '{"name":"acme"}',
		},
		dirty: {
			'domains/iam/src/sign-in.test.ts':
				'const clockService = { now: () => new Date() } as ClockService',
			'domains/iam/src/support/iam.test-utils.ts':
				'export function fake<T>() {\n  return {} as T\n}',
			'package.json': '{"name":"acme"}',
		},
	},

	'no-memory-page': {
		clean: {
			'domains/billing/src/use-cases/invoice/list-invoices/list-invoices.use-case.ts':
				'const [data, total] = await Promise.all([read(limit), this.invoiceRepository.count({ where })])\nreturn { data, meta: { limit, page, total_items: total, total_pages: Math.ceil(total / limit) } }',
		},
		dirty: {
			'domains/billing/src/use-cases/invoice/list-invoices/list-invoices.use-case.ts':
				'return { data: rows.slice(start, start + limit), meta: { limit, page, total_items: rows.length, total_pages: Math.ceil(rows.length / limit) } }',
		},
	},

	'no-nested-retry': {
		clean: {
			'src/adapters/payment.adapter.ts': 'retry(() => call())',
		},
		dirty: {
			'src/adapters/payment.adapter.ts': 'retry(() => withRetry(() => call()))',
		},
	},

	'no-parallel-contract': {
		clean: {
			...REACT_UI_TYPES,
			// 03 Scenario 6: the contract derived from the primitive.
			'src/features/products/components/product-name-input/product-name-input.tsx':
				"import { Input, Typography } from '@turystack/react-ui'\n\ntype ProductNameInputProps = Omit<InputProps, 'rightSection'> & {\n  excludeProductId?: string\n  onAvailabilityChange?: (availability: string) => void\n}",
			// A screen's own contract beside the primitives it composes retypes none of theirs.
			'src/features/sign-in/components/sign-in-screen/sign-in-screen.tsx':
				"import { Alert, Button, Card, Form } from '@turystack/react-ui'\n\ntype SignInScreenProps = {\n  onSignedIn: () => void\n  tx: string\n}\n\nexport function SignInScreen({ onSignedIn, tx }: SignInScreenProps) {\n  return <Card><Form onSubmit={onSignedIn}><Alert /><Button>{tx}</Button></Form></Card>\n}",
			'src/layouts/root-layout/root-layout.tsx':
				"import { Alert } from '@turystack/react-ui'\n\ntype RootLayoutProps = { children: ReactNode }",
		},
		dirty: {
			...REACT_UI_TYPES,
			// 03 Scenario 6's wrapper shape, its contract retyped by hand.
			'src/features/products/components/product-name-input/product-name-input.tsx':
				"import { Input, Typography } from '@turystack/react-ui'\n\ntype ProductNameInputProps = { value: string; onChange: (value: string) => void }\n\nexport function ProductNameInput({ value, onChange }: ProductNameInputProps) {\n  return <><Input value={value} onChange={onChange} /><Typography /></>\n}",
			'src/ui/unavailable/unavailable.tsx':
				"import { EmptyState } from '@turystack/react-ui'\n\ntype UnavailableProps = { title: string; reason: string }\n\nexport function Unavailable({ title, reason }: UnavailableProps) {\n  return <EmptyState title={title} description={reason} />\n}",
		},
	},
	'no-private-in-test': {
		clean: {
			'domains/billing/src/entities/invoice/invoice.entity.test.ts':
				"it('pays', () => { invoice.pay() })",
		},
		dirty: {
			'domains/billing/src/entities/invoice/invoice.entity.test.ts':
				"it('pays', () => { invoice._status })",
		},
	},

	'no-raw-sql-filter': {
		clean: {
			'domains/billing/src/use-cases/invoice/list-invoices/list-invoices.use-case.ts':
				"where: (fields, { and, never, related }) =>\n  and(related.lines.some((line, { eq }) => eq(line.status, 'paid')), user_id === null ? never() : undefined)",
			'packages/database/src/database.schema.ts':
				"export const invoice = pgTable('invoice', { invoice_id: id('inv'), due_at: timestamp() })\nexport const invoice_line = pgTable('invoice_line', { invoice_id: idRef('inv'), status: text() })",
		},
		dirty: {
			'domains/billing/src/use-cases/invoice/list-invoices/list-invoices.use-case.ts':
				// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
				'where: (fields, { sql }) =>\n  sql`exists (select 1 from "invoice_line" where "invoice_line"."invoice_id" = ${fields.invoice_id})`',
			'packages/database/src/database.schema.ts':
				"export const invoice = pgTable('invoice', { invoice_id: id('inv') })\nexport const invoice_line = pgTable('invoice_line', { invoice_id: idRef('inv') })",
		},
	},

	'no-read-in-loop': {
		clean: {
			'domains/billing/src/use-cases/invoice/list-invoices/list-invoices.use-case.ts':
				'const orders = await this.orderRepository.findMany({ where: (fields, { inArray }) => inArray(fields.order_id, ids) })',
		},
		dirty: {
			'domains/billing/src/use-cases/invoice/list-invoices/list-invoices.use-case.ts':
				'for (const id of ids) {\n  orders.push(await this.orderRepository.findById(id))\n}',
		},
	},

	'no-read-per-item': {
		clean: {
			'apps/console/src/features/orders/components/order-card/order-card.tsx':
				"import { useGetOrder } from '@/~sdk/hooks'\nconst { data } = useGetOrder(id)",
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				'return <OrderCard order={order} />',
		},
		dirty: {
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				'const lines = useQueries({ queries: orders.map(({ order_id }) => optionsOf(order_id)) })',
		},
	},

	'no-reassembled-confirm': {
		clean: {
			'src/orders/cancel.tsx':
				'import { Confirm } from \'@turystack/react-ui\'\n<Dialog><Confirm tone="destructive">cancel</Confirm></Dialog>',
		},
		dirty: {
			'src/orders/cancel.tsx':
				'<Dialog>\n  <h2>Cancel order</h2>\n  <button>delete</button>\n</Dialog>',
		},
	},

	'no-rows-to-count': {
		clean: {
			'domains/billing/src/use-cases/invoice/get-invoice-count/get-invoice-count.use-case.ts':
				'return this.invoiceRepository.count({ where })',
			'domains/billing/src/use-cases/invoice/list-invoices/list-invoices.use-case.ts':
				'const rows = await this.invoiceRepository.findMany({ where })\nreturn { rows, total: rows.length }',
		},
		dirty: {
			'domains/billing/src/use-cases/invoice/get-invoice-count/get-invoice-count.use-case.ts':
				'const rows = await this.invoiceRepository.findMany({ where })\nreturn rows.length',
		},
	},

	'no-rule-in-boundary': {
		clean: {
			[CONTROLLER]: 'return this.cancelOrder.execute(input)',
		},
		dirty: {
			[CONTROLLER]: 'if (order.status !== "paid") { throw new Error("x") }',
		},
	},

	'no-rule-in-use-case': {
		clean: {
			'domains/sales/src/use-cases/order/cancel-order/cancel-order.ts':
				'order.checkIfCanCancel()',
			'src/orders/cancel.use-case.ts': 'order.cancel(clock.now())',
		},
		dirty: {
			'domains/sales/src/use-cases/order/cancel-order/cancel-order.ts':
				'if (order.status === "shipped") { throw new Error("x") }',
			'src/orders/cancel.use-case.ts':
				'if (order.status === "shipped") { throw new Error("x") }',
		},
	},

	'no-self-refetch': {
		clean: {
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				'const options = { refetchInterval: ({ state }) => (isRunning(state.data) ? 2000 : false) }',
		},
		dirty: {
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				'const options = { refetchInterval: 30_000 }',
		},
	},
	'no-silent-skip': {
		clean: {
			'domains/billing/src/entities/invoice/invoice.entity.test.ts':
				"it('pays', () => {})",
		},
		dirty: {
			'domains/billing/src/entities/invoice/invoice.entity.test.ts':
				"it.skipIf(!process.env.URL)('pays', () => {})",
		},
	},

	'no-storage-credential': {
		clean: {
			'src/upload.ts': 'const { url } = await sdk.uploads.sign({ name })',
		},
		dirty: {
			'src/upload.ts': 'const accessKeyId = import.meta.env.VITE_S3_KEY',
		},
	},

	'no-structure-test': {
		clean: {
			'apps/api/src/app.module.ts': 'export class AppModule {}',
			'apps/api/src/controllers/console/iam/role/role.controller.e2e.test.ts':
				"it('a member without role.update cannot rename a role', async () => {})",
			// Constants that hold JSX render: their test is a render test.
			'apps/console/src/features/notification/notification-icons.constants.test.tsx':
				"it('draws the icon of each subject', () => {})",
			'apps/console/src/features/users/user-list/user-list.test.tsx':
				"it('shows the people of the organization', () => {})",
			'domains/iam/src/use-cases/create-role/create-role.test.ts':
				"it('refuses a name the organization already uses', async () => {})",
		},
		dirty: {
			// TST-14: the config schema, the contract and the catalogue tested in the project.
			'apps/api/src/app.module.ts': 'export class AppModule {}',
			'apps/api/src/config.schema.test.ts':
				"it('accepts an environment', () => {})",
			'apps/api/src/contract.test.ts':
				"it('holds no mock its schema refuses', () => {})",
			'apps/api/src/i18n/messages.test.ts':
				"it.each(locales)('%s matches the base locale', () => {})",
			// Constants with no JSX: a copy of the list, not a behaviour.
			'apps/console/src/features/plan/plan.constants.test.ts':
				"it('lists the plans', () => {})",
			// A web app's catalogue test: tsc and gate:messages-match-base hold it.
			'apps/console/src/i18n/messages.test.ts':
				"it.each(locales)('%s matches the base locale', async () => {})",
			// A package's catalogue of constants, as a spec.
			'packages/oauth-clients/src/support/oauth-clients.permissions.spec.ts':
				"it('lists the permissions', () => {})",
		},
	},

	'no-undefined-spread': {
		clean: {
			'apps/api/src/controllers/console/iam/profile/profile.controller.ts':
				"// not ...(body.name === undefined ? {} : { name })\nreturn this.updateProfile.execute({ name: body.name, user_id: profile.user_id, label: '...(x === undefined ? {} : { x })' })",
			'apps/console/src/features/profile/profile-form.tsx':
				'const values = { ...(name === undefined ? {} : { name }) }',
			'domains/iam/src/use-cases/user/update-profile/update-profile.ts':
				'return this.userRepository.updateById(input.user_id, { locale: input.locale, ...(organization ? { role: organization.role } : {}) })',
		},
		dirty: {
			'apps/api/src/controllers/console/iam/profile/profile.controller.ts':
				'return this.updateProfile.execute({\n  ...(body.name === undefined\n    ? {}\n    : {\n        name: body.name,\n      }),\n  user_id: profile.user_id,\n})',
			'domains/iam/src/use-cases/user/update-profile/update-profile.ts':
				'return this.userRepository.updateById(input.user_id, { ...(input.locale !== undefined ? { locale: input.locale } : {}) })',
		},
	},

	'no-whole-list': {
		clean: {
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				'return <PagedList onEndReached={fetchNextPage} />',
		},
		dirty: {
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				'useEffect(() => {\n  if (hasNextPage) {\n    fetchNextPage()\n  }\n}, [hasNextPage])',
		},
	},

	'none-is-a-switch': {
		clean: {
			'apps/console/src/i18n/pt-br/orders/index.ts':
				"export default { limitless: 'Sem limite' } as const",
		},
		dirty: {
			'apps/console/src/i18n/pt-br/orders/index.ts':
				"export default { hint: 'Deixe em branco para não ter limite' } as const",
		},
	},
	'notification-group-over-list': {
		clean: {
			'domains/billing/src/use-cases/invoice/pay-invoice/pay-invoice.use-case.ts':
				'this.notificationService.send(topic, { recipients_input: { event_id } })',
		},
		dirty: {
			'domains/billing/src/use-cases/invoice/pay-invoice/pay-invoice.use-case.ts':
				'this.notificationService.send(topic, { recipient_user_ids: members.map((member) => member.user_id) })',
		},
	},

	'one-catalogue': {
		clean: {
			'domains/order/src/support/order.exceptions.ts':
				"export const orderExceptions = createExceptions((e) => e.module('order', { conflict: ['already_paid'] }))",
		},
		dirty: {
			// The prefix is the domain's name, and this one publishes another
			// domain's — which is exactly how two codes come to mean two things.
			'domains/order/src/support/order.exceptions.ts':
				"export const orderExceptions = createExceptions((e) => e.module('billing', { conflict: ['already_paid'] }))",
		},
	},

	'one-native-package': {
		clean: MOBILE_UI_CLEAN,
		dirty: {
			...MOBILE_UI_CLEAN,
			'android/settings.gradle.kts': '',
			'packages/mobile-maps/ios/StoreMap/Package.swift': '',
		},
	},
	'operation-called': {
		clean: {
			'apps/api/src/controllers/console/invoice.controller.ts':
				'constructor(private readonly pay: PayInvoiceUseCase) {}',
			'domains/billing/src/use-cases/invoice/pay-invoice/pay-invoice.use-case.ts':
				'@Injectable()\nexport class PayInvoiceUseCase {\n  constructor(\n  ) {}\n}',
		},
		dirty: {
			'domains/billing/src/use-cases/invoice/pay-invoice/pay-invoice.use-case.ts':
				'@Injectable()\nexport class PayInvoiceUseCase {\n  constructor(\n  ) {}\n}',
		},
	},

	'operation-composition': {
		clean: {
			'domains/order/src/orchestrators/checkout/checkout.ts':
				'class CheckoutOrchestrator {\n  constructor(\n    private readonly createOrderUseCase: CreateOrderUseCase,\n    private readonly chargeOrderUseCase: ChargeOrderUseCase,\n  ) {}\n}',
			'domains/order/src/use-cases/create-order/create-order.ts':
				"import type { CreateOrderInput } from '@/use-cases/create-order/create-order.types.js'\nimport type { Customer } from '@/use-cases/get-customer/get-customer.types.js'\n\nclass CreateOrderUseCase {\n  constructor(\n    @InjectRepository('order') private readonly order: Repository<'order'>,\n    private readonly publisher: PublisherService,\n  ) {}\n}",
		},
		dirty: {
			'domains/order/src/orchestrators/checkout/checkout.ts':
				"class CheckoutOrchestrator {\n  constructor(\n    private readonly createOrderUseCase: CreateOrderUseCase,\n    @InjectRepository('order') private readonly order: Repository<'order'>,\n  ) {}\n}",
			'domains/order/src/orchestrators/refund/refund.ts':
				'class RefundOrchestrator {\n  constructor(\n    private readonly checkoutOrchestrator: CheckoutOrchestrator,\n  ) {}\n}',
			'domains/order/src/use-cases/create-order/create-order.ts':
				"import { GetCustomerUseCase } from '@acme/customer'\n\nclass CreateOrderUseCase {\n  constructor(\n    private readonly getCustomerUseCase: GetCustomerUseCase,\n  ) {}\n}",
			'domains/order/src/use-cases/pay-order/pay-order.ts':
				"import { notify } from '../notify-customer/notify-customer.js'\n\nclass PayOrderUseCase {}",
		},
	},

	'operation-naming': {
		clean: {
			'domains/iam/src/orchestrators/invitation/invite-member/index.ts':
				"export { InviteMemberOrchestrator } from '@/orchestrators/invitation/invite-member/invite-member.orchestrator.js'",
			'domains/iam/src/orchestrators/invitation/invite-member/invite-member.orchestrator.ts':
				'export class InviteMemberOrchestrator {}',
			'domains/iam/src/use-cases/permission/list-permissions-by-keys/list-permissions-by-keys.use-case.ts':
				'export class ListPermissionsByKeysUseCase {\n  execute() {\n    return this.permissionRepository.findMany({})\n  }\n}',
			'domains/iam/src/use-cases/role/add-permission-to-role/add-permission-to-role.use-case.ts':
				'export class AddPermissionToRoleUseCase {}',
			'domains/iam/src/use-cases/role/create-role/create-role.types.ts':
				'export type CreateRoleInput = { name: string }',
			'domains/iam/src/use-cases/role/create-role/create-role.use-case.test.ts':
				"it('creates', () => {})",
			'domains/iam/src/use-cases/role/create-role/create-role.use-case.ts':
				'export class CreateRoleUseCase {}',
			'domains/iam/src/use-cases/social-identity/create-social-identity/create-social-identity.use-case.ts':
				'export class CreateSocialIdentityUseCase {\n  async execute() {\n    await this.userSocialIdentityRepository.insert(link)\n    this.publisherService.publish(SocialIdentityCreated, data)\n  }\n}',
			'domains/iam/src/use-cases/user/find-social-user/find-social-user.use-case.ts':
				'export class FindSocialUserUseCase {\n  execute() {\n    return this.userRepository.findFirst({})\n  }\n}',
			'domains/iam/src/use-cases/user/reset-user-password/reset-user-password.use-case.ts':
				'export class ResetUserPasswordUseCase {}',
		},
		dirty: {
			// UC-13: the class is not the folder's.
			'domains/iam/src/orchestrators/role/create-role/create-role.orchestrator.ts':
				'export class CreateRole {}',
			// UC-13: a Find that reads many.
			'domains/iam/src/use-cases/permission/find-permissions/find-permissions.use-case.ts':
				'export class FindPermissionsUseCase {\n  execute() {\n    return this.permissionRepository.findMany({})\n  }\n}',
			// UC-13: a synonym of Create, no suffix, the file not the layer's.
			'domains/iam/src/use-cases/role/add-role/add-role.ts':
				'export class AddRole {}',
			// UC-13: a verb the person names, in a use-case.
			'domains/iam/src/use-cases/role/invite-role/invite-role.use-case.ts':
				'export class InviteRoleUseCase {}',
			// UC-13: a read that writes and publishes.
			'domains/iam/src/use-cases/user/find-social-user/find-social-user.use-case.ts':
				'export class FindSocialUserUseCase {\n  async execute() {\n    await this.userSocialIdentityRepository.insert(link)\n    this.publisherService.publish(SocialIdentityCreated, data)\n  }\n}',
		},
	},
	'orchestration-only-composes': {
		clean: {
			'domains/~orchestration/src/flows/rental/create-rental/create-rental.flow.ts':
				'@Injectable()\nexport class CreateRentalFlow {\n  constructor(\n    @Inject(CreateRentalUseCase)\n    private readonly dependency: CreateRentalUseCase,\n  ) {}\n}',
		},
		dirty: {
			'domains/~orchestration/src/entities/rental/rental.entity.ts':
				'export class Rental {}',
		},
	},

	'package-tree-shaking': {
		clean: {
			'apps/console/package.json':
				'{ "dependencies": { "@acme/theme": "workspace:*", "@acme/web-ui": "workspace:*" }, "name": "@acme/console" }',
			'apps/console/vite.config.ts': 'export default {}',
			'packages/database/package.json': '{ "name": "@acme/database" }',
			'packages/database/src/index.ts': 'export {}',
			'packages/theme/package.json': '{ "name": "@acme/theme" }',
			'packages/theme/theme.css': ':root {}',
			'packages/web-ui/package.json':
				'{ "name": "@acme/web-ui", "sideEffects": false }',
			'packages/web-ui/src/index.ts': 'export {}',
		},
		dirty: {
			'apps/console/package.json':
				'{ "dependencies": { "@acme/web-ui": "workspace:*" }, "name": "@acme/console" }',
			'apps/console/vite.config.ts': 'export default {}',
			'packages/web-ui/package.json': '{ "name": "@acme/web-ui" }',
			'packages/web-ui/src/index.ts': 'export {}',
		},
	},

	'page-permissions-complete': {
		clean: {
			...PAGE_PERMISSION_API,
			'apps/console/src/routes/_app/orders.tsx':
				"import { useVoidInvoice } from '@/~sdk/invoice/void-invoice'\n\nexport const Route = useVoidInvoice",
			'apps/console/src/support/page-permissions/page-permissions.constants.ts':
				"export const PAGE_PERMISSIONS = {\n  '/orders': ['console:invoice.void'],\n} as const",
		},
		dirty: {
			...PAGE_PERMISSION_API,
			'apps/console/src/routes/_app/orders.tsx':
				"import { useVoidInvoice } from '@/~sdk/invoice/void-invoice'\n\nexport const Route = useVoidInvoice",
			'apps/console/src/support/page-permissions/page-permissions.constants.ts':
				"export const PAGE_PERMISSIONS = {\n  '/orders': ['console:invoice.read'],\n} as const",
		},
	},

	'phase-evidence': {
		clean: {
			'migrations/0007_cancel.sql': 'alter table "order" add cancelled_at',
			[`${BOARD}/reports/T-1/gate-report.json`]: GATE_REPORT(
				[
					{
						evidence: [
							{
								file: 'migrations/0007_cancel.sql',
							},
						],
						phase: 'data',
						state: 'done',
					},
					{
						evidence: [
							{
								test: 'cancel-order.use-case.test.ts',
							},
						],
						phase: 'domain',
						state: 'done',
					},
					{
						evidence: [
							{
								gate: 'acl-coverage',
							},
						],
						phase: 'routes',
						state: 'done',
					},
					{
						evidence: [],
						phase: 'contract',
						reason: 'the operation reuses the published order contract',
						state: 'n/a',
					},
				],
				{
					backend: {
						specs: [
							{
								spec: 'TC-1 · SALES-AC-1',
								test: 'src/orders/cancel-order.use-case.test.ts',
							},
						],
					},
					structure: [
						{
							id: 'acl-coverage',
							state: 'pass',
						},
					],
				},
			),
			[`${BOARD}/reports/T-1/report.html`]: '<html></html>',
			...boardOf(task(DONE)),
			'src/orders/cancel-order.use-case.test.ts': "it('cancels', () => {})",
		},
		dirty: {
			// The page embeds the payload; the routes phase is missing and the
			// contract phase opts out without saying why.
			[`${BOARD}/reports/T-1/report.html`]: `<script type="application/json" id="gate-report">${GATE_REPORT(
				[
					{
						evidence: [
							{
								file: 'migrations/0007_cancel.sql',
							},
						],
						phase: 'data',
						state: 'done',
					},
					{
						evidence: [],
						phase: 'domain',
						state: 'done',
					},
					{
						evidence: [],
						phase: 'contract',
						state: 'n/a',
					},
				],
			)}</script>`,
			...boardOf(task(DONE)),
		},
	},

	'pipeline-in-sync': {
		clean: {
			'apps/api/package.json': '{}',
			'pipeline/pipeline.ts':
				"export default definePipeline({ project: 'acme' })",
		},
		dirty: {
			// Apps, and nothing that says how they are built and checked.
			'apps/api/package.json': '{}',
		},
		workingDirectory: PIPELINE_PROJECT,
	},

	'plan-approved': {
		clean: {
			...boardOf(
				task(),
				task({
					...DOING,
					id: 'T-2',
				}),
			),
		},
		dirty: {
			...boardOf(
				task({
					...DOING,
					approvedBy: null,
					designValidatedAt: null,
					designValidatedBy: null,
				}),
				task({
					...DOING,
					approvedAt: '2026-10-09',
					id: 'T-2',
					impact: {
						...IMPACT,
						methods: [
							'OrdersService.cancel',
						],
					},
				}),
			),
		},
	},

	'port-external': {
		clean: {
			'domains/billing/src/adapters/payment/stripe/stripe.adapter.ts':
				'export class StripeAdapter {}',
			'domains/billing/src/ports/payment/payment.port.ts':
				"export const PAYMENT_PORT = Symbol('PAYMENT_PORT')",
		},
		dirty: {
			'domains/billing/src/billing.module.ts':
				'@Module({ providers: [{ provide: SEAT_LIMIT_PORT, useExisting: GetSeatLimitUseCase }] })',
		},
	},
	'project-name-case': {
		clean: {
			'apps/api/package.json': '{}',
			'apps/api/src/main.ts':
				"export const health = { message: 'Acme is healthy', database: 'postgres://acme:acme@localhost/acme', email: 'ana@acme.test' }",
			'apps/web/index.html': '<title>Acme · Console</title>',
			'apps/web/src/title.tsx': "export const title = 'Acme · Console'",
			'package.json': '{"name":"acme"}',
		},
		dirty: {
			'apps/api/package.json': '{}',
			'apps/api/src/main.ts':
				"export const health = { message: 'acme is healthy' }",
			'apps/web/index.html': '<title>acme · console</title>',
			'apps/web/src/title.tsx': "export const title = 'acme · console'",
			'package.json': '{"name":"acme"}',
		},
	},

	'proof-not-versioned': {
		clean: {
			'.board/evidence/T-1/list.webp': '',
			'.board/reports/T-1/gate-report.json': '{}',
			'package.json': '{}',
		},
		dirty: {
			'evidence/home.png': '',
			'packages/mobile-ui/e2e/FORA.md': '',
		},
	},

	'props-in-types-file': {
		clean: {
			'apps/console/src/ui/user-card/user-card.tsx':
				"import type { UserCardProps } from './user-card.types'\nexport function UserCard(properties: UserCardProps) {\n  return null\n}",
			'apps/console/src/ui/user-card/user-card.types.ts':
				'export type UserCardProps = { user: User }',
		},
		dirty: {
			'apps/console/src/ui/unavailable/unavailable.tsx':
				"export type UnavailableProps = Omit<EmptyStateProps, 'bordered'>\nexport function Unavailable() {\n  return null\n}",
		},
	},

	'publish-in-transaction': {
		clean: {
			'domains/iam/src/use-cases/role/create-role/create-role.use-case.ts':
				"export class CreateRoleUseCase {\n  constructor(@InjectRepository('role') private readonly roleRepository: Repository<'role'>, private readonly publisherService: PublisherService) {}\n\n  @Transactional()\n  async execute(input) {\n    const roleCreated = await this.roleRepository.insert(input)\n    this.publisherService.publish(RoleCreated, roleCreated)\n    return roleCreated\n  }\n}",
		},
		dirty: {
			// UC-11: a crash between the insert and the publish loses the event.
			'domains/iam/src/use-cases/role/create-role/create-role.use-case.ts':
				"export class CreateRoleUseCase {\n  constructor(@InjectRepository('role') private readonly roleRepository: Repository<'role'>, private readonly publisherService: PublisherService) {}\n\n  async execute(input) {\n    const roleCreated = await this.roleRepository.insert(input)\n    this.publisherService.publish(RoleCreated, roleCreated)\n    return roleCreated\n  }\n}",
		},
	},

	'realtime-owner': {
		clean: {
			'src/a.ts': "socket.subscribe('orders')",
		},
		dirty: {
			'src/a.ts': "socket.subscribe('orders')",
			'src/b.ts': "socket.subscribe('orders')",
		},
	},
	'record-predicate-names': {
		clean: {
			'domains/iam/src/use-cases/role/update-role/update-role.use-case.ts':
				'const roleDirty = role.isDirty()',
		},
		dirty: {
			// PRJ-21: dirty what?
			'domains/iam/src/use-cases/role/update-role/update-role.use-case.ts':
				'const dirty = role.isDirty()',
		},
	},

	'reduced-motion': {
		clean: {
			'src/orders/panel.tsx':
				'<div className="motion-safe:transition-all duration-300" />',
		},
		dirty: {
			'src/orders/panel.tsx': '<div className="transition-all duration-300" />',
		},
	},

	'relations-typed': {
		clean: {
			'domains/iam/src/entities/membership/membership.constants.ts':
				"export const MEMBER_RELATIONS = {\n  role: {\n    columns: {\n      key: true,\n    },\n  },\n} as const satisfies RepositoryWith<'membership'>",
		},
		dirty: {
			// REP-L3: a relations constant the schema never checks.
			'domains/iam/src/entities/membership/membership.constants.ts':
				'export const MEMBER_RELATIONS = {\n  role: {\n    columns: {\n      key: true,\n    },\n  },\n} as const',
		},
	},

	'render-smoke': {
		clean: {
			'apps/console/src/features/orders/components/order-list/order-list.test.tsx':
				'it("renders", () => {})',
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				'export const OrderList = () => null',
			// A page is its route's, proved by its E2E: no render test asked.
			'apps/console/src/routes/_app/orders.tsx':
				'export const Route = createFileRoute("/_app/orders")({})',
			'packages/web-ui/src/ui/avatar/avatar.test.tsx':
				'it("renders", () => {})',
			'packages/web-ui/src/ui/avatar/avatar.tsx':
				'export const Avatar = () => null',
		},
		dirty: {
			'apps/console/src/layouts/app-layout/app-layout.tsx':
				'export const AppLayout = () => null',
		},
	},

	'report-emitted': {
		clean: {
			'gate-report.json':
				'{ "schema": "turystack.gate-report/1", "ladder": [] }',
		},
		dirty: {
			'gate-report.json': '{ "verdict": "pass" }',
		},
	},

	'required-captures': {
		clean: {
			'gate-report.json': JSON.stringify({
				frontend: {
					screens: [
						{
							captures: [
								{
									image: 'a.png',
									state: 'success',
								},
								{
									image: 'b.png',
									state: 'denied',
								},
							],
							name: 'Cancel',
							required: [
								'success',
								'denied',
							],
						},
					],
				},
			}),
		},
		dirty: {
			'gate-report.json': JSON.stringify({
				frontend: {
					screens: [
						{
							captures: [
								{
									image: 'a.png',
									state: 'success',
								},
							],
							name: 'Cancel',
							required: [
								'success',
								'denied',
							],
						},
					],
				},
			}),
		},
	},

	'required-port': {
		clean: {
			// The port is injected required; the operation calls it, never asking whether it is bound.
			'domains/iam/src/use-cases/invitation/verify-team-seat/verify-team-seat.use-case.ts':
				'@Injectable()\nexport class VerifyTeamSeatUseCase {\n  constructor(\n    @Inject(SEAT_LIMIT_PORT)\n    private readonly seatLimitPort: SeatLimitPort,\n  ) {}\n}',
		},
		dirty: {
			// ADP-9: the port is optional, so a missing binding boots and the limit disappears in silence.
			'domains/iam/src/use-cases/invitation/verify-team-seat/verify-team-seat.use-case.ts':
				'@Injectable()\nexport class VerifyTeamSeatUseCase {\n  constructor(\n    @Optional()\n    @Inject(SEAT_LIMIT_PORT)\n    private readonly seatLimitPort?: SeatLimitPort,\n  ) {}\n}',
		},
	},

	'resilience-at-port': {
		clean: {
			'src/orders/cancel.use-case.ts': 'await port.charge()',
		},
		dirty: {
			'src/orders/cancel.use-case.ts': 'await retry(() => port.charge())',
		},
	},

	'retry-after': {
		clean: {
			'domains/iam/src/entities/user/user.entity.ts':
				"throw new iamExceptions.signInLocked({ ...retryAfter(this.locked_until) })\nthrow new TooManyRequestsError('Slow down', retryAfter(30))",
			'domains/iam/src/support/iam.exceptions.ts':
				"export const iamExceptions = createExceptions((builder) => builder.module('iam', { tooManyRequests: ['sign_in_locked'] }))",
		},
		dirty: {
			'domains/iam/src/entities/user/user.entity.ts':
				"throw new iamExceptions.signInLocked()\nthrow new TooManyRequestsError('Slow down')",
			'domains/iam/src/support/iam.exceptions.ts':
				"export const iamExceptions = createExceptions((builder) => builder.module('iam', { tooManyRequests: ['sign_in_locked'] }))",
		},
	},

	'route-access': {
		clean: {
			'apps/api/src/app.module.ts':
				'@Module({ imports: [AccessModule.register((config) => ({ audiences: AUDIENCE_ACCESS }))] })\nexport class AppModule {}',
			'apps/api/src/contract/contract.ts':
				'export const contract = defineContract({\n  access: AUDIENCE_ACCESS,\n  routes: [...sessionRoutes],\n})',
			'apps/api/src/controllers/console/iam/session/session.controller.contract.ts':
				"export const sessionRoutes = [\n  defineRoute({ audience: 'console', method: 'GET', path: 'sessions' }),\n  defineRoute({ access: 'public', audience: 'console', method: 'POST', path: 'session:sign-out' }),\n]",
			'apps/api/src/controllers/console/iam/session/session.controller.ts':
				"@Controller({ path: '', prefix: 'console', tag: 'Session' })\nexport class SessionConsoleController {\n  @ACL(PERMISSION.console.profile.read)\n  @Route({ method: 'GET', path: 'sessions' })\n  async list() {}\n\n  @Public()\n  @Route({ method: 'POST', path: 'session::sign-out' })\n  async signOut() {}\n}",
			'domains/iam/src/entities/permission/permission.constants.ts':
				"export const AUDIENCE_ACCESS = { auth: { public: true }, console: { permissions: 'console' } } as const",
		},
		dirty: {
			// Sign-out is `@Public()` and its contract does not say so.
			'apps/api/src/app.module.ts':
				'@Module({ imports: [AccessModule.register({ audiences: AUDIENCE_ACCESS })] })\nexport class AppModule {}',
			'apps/api/src/contract/contract.ts':
				'export const contract = defineContract({ access: AUDIENCE_ACCESS, routes: [...sessionRoutes] })',
			'apps/api/src/controllers/console/iam/session/session.controller.contract.ts':
				"export const sessionRoutes = [defineRoute({ audience: 'console', method: 'POST', path: 'session:sign-out' })]",
			'apps/api/src/controllers/console/iam/session/session.controller.ts':
				"@Controller({ path: '', prefix: 'console', tag: 'Session' })\nexport class SessionConsoleController {\n  @Public()\n  @Route({ method: 'POST', path: 'session::sign-out' })\n  async signOut() {}\n}",
			'domains/iam/src/entities/permission/permission.constants.ts':
				"export const AUDIENCE_ACCESS = { auth: { public: true }, console: { permissions: 'console' } } as const",
		},
	},

	'route-e2e': {
		clean: {
			'apps/console/e2e/index.e2e.test.ts': 'it("home", () => {})',
			'apps/console/e2e/journeys/first-sale.e2e.test.ts': 'it("s", () => {})',
			'apps/console/e2e/settings/members.e2e.test.ts': 'it("m", () => {})',
			'apps/console/e2e/shell/language.e2e.test.ts': 'it("l", () => {})',
			'apps/console/e2e/support/sign-in.ts': 'export const signIn = 1',
			'apps/console/src/routes/__root.tsx': 'export const Route = {}',
			'apps/console/src/routes/_app.tsx': 'export const Route = {}',
			'apps/console/src/routes/_app/index.tsx': 'export const Route = {}',
			'apps/console/src/routes/_app/settings/-components/row.tsx':
				'export const Row = () => null',
			'apps/console/src/routes/_app/settings/members.tsx':
				'export const Route = {}',
			'apps/console/src/routes/callback.tsx': 'export const Route = {}',
		},
		dirty: {
			// TST-9: a page with no E2E, and a flow file that mirrors no page.
			'apps/console/e2e/members.e2e.test.ts': 'it("m", () => {})',
			'apps/console/src/routes/_app/settings/members.tsx':
				'export const Route = {}',
		},
	},

	'route-no-unit-test': {
		clean: {
			'apps/console/src/features/members/member-list.test.tsx':
				'it("m", () => {})',
			'apps/console/src/routes/_app/settings/members.tsx':
				'export const Route = {}',
		},
		dirty: {
			'apps/console/src/routes/_app/settings/-members.test.tsx':
				'it("m", () => {})',
			'apps/console/src/routes/_app/settings/members.tsx':
				'export const Route = {}',
		},
	},

	'route-operation-id': {
		clean: {
			'apps/api/src/controllers/console/iam/invitation/invitation.controller.contract.ts': `export const invitationRoutes = [\n  defineRoute({\n    audience: 'console',\n    method: 'POST',\n    operationId: 'revokeInvitation',\n    path: 'invitations/{invitation_id}:revoke',\n  }),\n  defineRoute({\n    audience: 'backoffice',\n    method: 'GET',\n    operationId: 'listOrganizations',\n    path: 'organizations',\n  }),\n  defineRoute({\n    audience: 'console',\n    method: 'GET',\n    operationId: 'listOrganizations',\n    path: 'organizations',\n  }),\n]`,
			'apps/console/src/features/members/components/invitation-actions/invitation-actions.tsx':
				"import { useRevokeInvitation } from '@/~sdk/hooks'",
		},
		dirty: {
			// CTL-15: a route with no name, one named by its HTTP method, and a repeated one.
			'apps/api/src/controllers/console/iam/invitation/invitation.controller.contract.ts': `export const invitationRoutes = [\n  defineRoute({\n    audience: 'console',\n    method: 'POST',\n    path: 'invitations/{invitation_id}:revoke',\n  }),\n  defineRoute({\n    audience: 'console',\n    method: 'POST',\n    operationId: 'postInvitations',\n    path: 'invitations',\n  }),\n  defineRoute({\n    audience: 'console',\n    method: 'GET',\n    operationId: 'listInvitations',\n    path: 'invitations',\n  }),\n  defineRoute({\n    audience: 'console',\n    method: 'GET',\n    operationId: 'listInvitations',\n    path: 'invitations/{invitation_id}',\n  }),\n]`,
			// API-10: a hook read off the path.
			'apps/console/src/features/members/components/invitation-actions/invitation-actions.tsx':
				"import { usePostConsoleInvitationsInvitationIdRevoke } from '@/~sdk/hooks'",
		},
	},

	'route-order': {
		clean: {
			[CONTROLLER]: `@Route({ method: 'GET', path: ':id' })\nx()\n@Route({ method: 'DELETE', path: ':id' })\ny()`,
		},
		dirty: {
			[CONTROLLER]: `@Route({ method: 'DELETE', path: ':id' })\nx()\n@Route({ method: 'GET', path: ':id' })\ny()`,
		},
	},

	'route-schemas': {
		clean: {
			[CONTROLLER]: `@Route({ method: 'POST', path: 'orders', body: createOrderRequest })\nasync create() {}`,
		},
		dirty: {
			[CONTROLLER]: `@Route({ method: 'POST', path: 'orders' })\nasync create(@Body() body: unknown) {}`,
		},
	},

	'route-shape': {
		clean: {
			[CONTROLLER]: `class OrderController {\n  @Route({ method: 'GET', path: ':order_id/impact' })\n  async impact() {}\n  @Route({ method: 'POST', parameters: { body: cancelBody }, path: ':orderId::cancel' })\n  async cancel() {}\n}`,
			// The auth surface: a public POST of the controller holding the OAuth
			// authorization, the stated exception to CTL-7.
			'apps/api/src/controllers/auth/auth.controller.ts': `import { Public } from '@turystack/nestjs-access'\nimport { OAuthService } from '@turystack/nestjs-oauth'\nclass AuthController {\n  constructor(@Inject(OAuthService) private readonly oauth: OAuthService) {}\n  @Public()\n  @Route({ method: 'POST', parameters: { body: signInBody }, path: 'sign-in' })\n  async signIn() {\n    return this.oauth.readTransaction(tx)\n  }\n}`,
		},
		dirty: {
			// `parameters` before `path`: the shape the old regex never read.
			[CONTROLLER]: `class OrderController {\n  @Route({ method: 'POST', parameters: { body: cancelBody }, path: ':orderId/cancel' })\n  async cancel() {}\n}`,
			// CTL-9: the impact read is a GET; posting to it is doing, not reading.
			'apps/api/src/controllers/order/order-impact.controller.ts': `class OrderImpactController {\n  @Route({ method: 'POST', path: ':order_id/impact' })\n  async impact() {}\n}`,
		},
	},

	'route-splitting': {
		clean: {
			'apps/console/src/routes/__root.tsx': 'export const Route = {}',
			'apps/console/src/routes/callback.tsx': 'export const Route = {}',
			'apps/console/src/routes/index.tsx': 'export const Route = {}',
			// The router plugin splits every route file of this app.
			'apps/console/vite.config.ts':
				'export default defineConfig({\n  plugins: [tanstackRouter({ target: "react", autoCodeSplitting: true }), react()],\n})',
			'src/routes/a.tsx':
				'export const Route = { component: lazy(() => import("./a-page.js")) }',
			'src/routes/b.tsx': 'export const Route = {}',
			'src/routes/c.tsx': 'export const Route = {}',
		},
		dirty: {
			'apps/console/src/routes/__root.tsx': 'export const Route = {}',
			'apps/console/src/routes/callback.tsx': 'export const Route = {}',
			'apps/console/src/routes/index.tsx': 'export const Route = {}',
			'apps/console/vite.config.ts':
				'export default defineConfig({\n  plugins: [tanstackRouter({ target: "react" }), react()],\n})',
		},
	},

	'route-tag-entity': {
		clean: {
			// The tag is an entity billing registers.
			'apps/api/src/controllers/console/billing/invoice/invoice.controller.contract.ts':
				"defineRoute({ audience: 'console', method: 'GET', operationId: 'listInvoices', path: 'invoices', tag: 'Invoice' })",
			'domains/billing/src/database.tables.ts':
				"import { Invoice } from '@/entities/invoice/invoice.entity.js'\nexport const billingTables = defineDatabaseTables(databaseSchema, { billing_invoice: { entity: Invoice } })",
		},
		dirty: {
			// CTL-2: a provider's name as the tag of billing's webhook route.
			'apps/api/src/controllers/webhooks/billing/stripe/stripe.controller.contract.ts':
				"defineRoute({ audience: 'webhooks', method: 'POST', operationId: 'receiveStripeEvent', path: 'stripe', tag: 'Stripe' })",
			'domains/billing/src/database.tables.ts':
				"import { Invoice } from '@/entities/invoice/invoice.entity.js'\nexport const billingTables = defineDatabaseTables(databaseSchema, { billing_invoice: { entity: Invoice } })",
		},
	},

	'row-action-in-menu': {
		clean: {
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				"const columns: TableColumns<Order> = [{ key: 'name', selector: (row) => <OrderIdentity order={row} /> }]",
		},
		dirty: {
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				"const columns: TableColumns<Order> = [{ key: 'pay', selector: (row) => <Button onClick={handlePay}>{t('pay')}</Button> }]",
		},
	},

	'row-opens-details': {
		clean: {
			'apps/console/src/features/roles/components/role-actions/role-actions.tsx':
				"return <ActionMenu actions={[\n  { id: 'view', label: tApp('viewDetails'), onSelect: () => onView(role) },\n  { id: 'edit', label: t('edit'), onSelect: () => onEdit(role) },\n]} />",
			'apps/console/src/features/roles/components/role-table/role-table.tsx':
				'// <Table without a click is only a word here\nconst actionsColumn = useRowActionsColumn<Role>((row) => <RoleActions onEdit={handleEdit} onView={handleView} role={row} />)\nreturn <Table columns={[...columns, actionsColumn]} onRowClick={handleView} outcome={outcome} />',
		},
		dirty: {
			'apps/console/src/features/roles/components/role-actions/role-actions.tsx':
				"return <ActionMenu actions={[\n  { id: 'edit', label: t('edit'), onSelect: () => onEdit(role) },\n]} />",
			// TBL-13: the details carry their own Edit.
			'apps/console/src/features/roles/components/role-details/role-details.tsx':
				'return <Identity action={<Button onClick={handleEdit}>Edit</Button>} />',
			// TBL-11: the row opens the edit, and the menu has no View details.
			'apps/console/src/features/roles/components/role-table/role-table.tsx':
				'return <Table columns={columns} onRowClick={handleEdit} outcome={outcome} />',
		},
	},

	'rule-id-coverage': {
		clean: {
			'gate-report.json':
				'{"task":{"covers":["SALES-AC-1","SALES-1"]},"backend":{"specs":[{"spec":"SALES-AC-1 · a paid order is cancelled","test":"cancel.test.ts"},{"spec":"SALES-1 · a shipped order is refused","test":"refuse.test.ts"}]}}',
		},
		dirty: {
			// A spec that cites no id gives an audit nothing to match.
			'gate-report.json':
				'{"task":{"covers":["SALES-AC-1"]},"backend":{"specs":[{"spec":"a paid order is cancelled","test":"cancel.test.ts"}]}}',
		},
	},

	'run-consistent': {
		clean: {
			...boardOf(task(DONE)),
			[RUN_FILE]: runOf((run) => {
				for (const agent of run.agents) {
					agent.status = 'n/a'
					agent.reason = 'the impact names no screen or route'
				}

				const last = run.agents[run.agents.length - 1]

				last.status = 'passed'
				last.started_at = '2026-10-04T10:20:00.000Z'
				delete last.reason
				last.rungs.push({
					at: '2026-10-04T10:30:00.000Z',
					command: 'turystack-proof structure',
					exit: 0,
					name: 'structure',
				})
				last.evidence.push({
					at: '2026-10-04T10:31:00.000Z',
					kind: 'report',
					ref: '.board/reports/T-1/report.html',
				})
				run.pr = 'https://github.com/acme/acme/pull/1'
				run.status = 'done'
				run.ended_at = '2026-10-04T11:00:00.000Z'
			}),
		},
		dirty: {
			// The board says done; the run says done on a fourth cycle, with a
			// Mason "passed" by word, a contract slice and a file nobody decided
			// on.
			...boardOf(task(DONE)),
			[RUN_FILE]: runOf((run) => {
				run.agents[4].files = [
					'apps/api/src/controllers/**/*.controller.contract.ts',
				]
				run.agents[2].status = 'passed'
				run.cycle = 4
				run.out_of_scope.push({
					agent: 'plumber',
					at: '2026-10-04T10:20:00.000Z',
					decision: null,
					file: 'packages/exceptions/src/catalog.ts',
				})
				run.status = 'done'
			}),
		},
	},

	'scenario-coverage': {
		clean: RUN_CONTRACT,
		// HRN-44: an operation of the contract no E2E title carries.
		dirty: RUN_CONTRACT_BROKEN,
		workingDirectory: TSX_PROJECT,
	},

	'schema-metadata': {
		clean: {
			// 02-schemas Scenario 1: `.meta()` per field; a named schema carries its own.
			[SCHEMA]:
				"export const productStatusSchema = z\n  .enum(['active', 'inactive', 'draft'])\n  .meta({ description: 'Product status', example: 'active' })\n\nexport const productSchema = z.object({\n  product_id: z.uuid().meta({ description: 'Product id' }),\n  category_id: categoryIdentitySchema.shape.category_id, // SCH-11: the owner's field, with its metadata\n  category: categoryIdentitySchema, // ARC-CTR-2: FK join = imported Identity\n  name: z.string().meta({ description: 'Product name', example: 'Headphones' }),\n  prices: z.array(productPriceSchema),\n  description: z.string().nullish().meta({ description: 'Product description' }),\n  is_gift: z.boolean().meta({ description: 'Sold as gift', example: false }),\n  status: productStatusSchema,\n  replaced_by: productIdentitySchema.nullish(),\n  created_at: z.date().meta({ description: 'Creation timestamp' }),\n})",
		},
		dirty: {
			// One described field does not describe its neighbour; SCH-L4: the
			// wrong mechanism.
			[SCHEMA]:
				"export const orderSchema = z.object({\n  order_id: PrefixedIdSchema('ord').meta({ description: 'Order id', example: 'ord_…' }),\n  total: z.number(),\n  note: z.string().describe('A note'),\n})",
		},
	},

	'schema-strict': {
		clean: {
			[SCHEMA]:
				'export const cancelRequestSchema = z.object({\n  reason: z.string(),\n}).strict()',
		},
		dirty: {
			[SCHEMA]:
				'export const cancelRequestSchema = z.object({\n  reason: z.string(),\n})',
		},
	},

	'screen-model-no-request': {
		clean: SCREEN_MODEL_CLEAN,
		dirty: {
			...SCREEN_MODEL_CLEAN,
			[KOTLIN_SCREEN_MODEL]:
				'package com.acme.customer.features.profile.models\n\nimport com.turystack.molda.query.QueryClient\n\nclass ProfileScreenModel(private val queryClient: QueryClient)',
		},
	},

	'sdk-shadow': {
		clean: {
			'src/orders/cancel.ts': 'await sdk.orders.list()',
		},
		dirty: {
			'src/orders/cancel.ts': "await fetch('/api/v1/app/orders')",
		},
	},

	'search-client-boundary': {
		clean: {
			'domains/catalog/src/use-cases/search-products.use-case.ts':
				"import { SearchService } from '@turystack/nestjs-search'\n\nexport class SearchProductsUseCase {\n  constructor(private readonly search: SearchService) {}\n\n  execute = (input: SearchProductsInput) =>\n    this.search.query(productIndex, { tenant: input.organization_id, search: input.query.search })\n}",
		},
		dirty: {
			'domains/catalog/src/use-cases/search-products.use-case.ts':
				// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
				"import { Client } from '@opensearch-project/opensearch'\n\nexport class SearchProductsUseCase {\n  constructor(private readonly db: Database) {}\n\n  execute = (input: SearchProductsInput) =>\n    this.db.execute(sql`SELECT * FROM product WHERE search_document @@ websearch_to_tsquery('portuguese', ${input.term})`)\n}",
		},
	},

	'search-schema': {
		clean: {
			'src/routes/orders.tsx':
				'validateSearch: ordersSearchSchema\nconst { page } = useSearch()',
		},
		dirty: {
			'src/routes/orders.tsx': 'const { page } = useSearch()',
		},
	},

	'search-tenant': {
		clean: {
			'apps/api/src/controllers/client/products.controller.ts':
				'export class ProductsController {\n  constructor(private readonly search: SearchService) {}\n\n  list(@AuthenticatedProfile() profile: AccessProfile, @Query() query: ProductsQuery) {\n    return this.search.query(productIndex, { tenant: profile.organization_id, search: query.search })\n  }\n}',
			'domains/catalog/src/search/product.index.ts':
				"export const productIndex = defineIndex('product', {\n  schema: productDocument,\n  tenant: 'organization_id',\n  fields: { name: { type: 'text', boost: 3 } },\n  language: 'pt-br',\n})",
		},
		dirty: {
			'apps/api/src/controllers/client/products.controller.ts':
				'export class ProductsController {\n  constructor(private readonly search: SearchService) {}\n\n  list(@Body() body: SearchBody) {\n    return this.search.query(productIndex, { tenant: body.organization_id, search: body.search })\n  }\n}',
			'domains/catalog/src/search/product.index.ts':
				"export const productIndex = defineIndex('product', {\n  schema: productDocument,\n  fields: { name: { type: 'text', boost: 3 } },\n  language: 'pt-br',\n})",
		},
	},

	'search-write-in-worker': {
		clean: {
			'apps/api/src/controllers/client/products.controller.ts':
				'export class ProductsController {\n  constructor(private readonly createProductUseCase: CreateProductUseCase) {}\n\n  create(@Body() body: CreateProductBody) {\n    return this.createProductUseCase.execute(body)\n  }\n}',
			'apps/workers/src/handlers/index-product.handler.ts':
				"@Handler('eventbridge-sqs', { event: ProductChanged })\nexport class IndexProductHandler {\n  constructor(private readonly indexProductUseCase: IndexProductUseCase) {}\n\n  execute = (event: ProductChanged) => this.indexProductUseCase.execute(event.detail)\n}",
			'domains/catalog/src/use-cases/create-product.use-case.ts':
				'export class CreateProductUseCase {\n  constructor(private readonly product: TableRepository<Product>) {}\n\n  execute = (input: CreateProductInput) => this.product.insert(input)\n}',
			'domains/catalog/src/use-cases/index-product.use-case.ts':
				'export class IndexProductUseCase {\n  constructor(private readonly search: SearchService) {}\n\n  execute = (product: ProductDocument) => this.search.index(productIndex, product)\n}',
		},
		dirty: {
			'apps/api/src/controllers/client/products.controller.ts':
				'export class ProductsController {\n  constructor(private readonly createProductUseCase: CreateProductUseCase) {}\n\n  create(@Body() body: CreateProductBody) {\n    return this.createProductUseCase.execute(body)\n  }\n}',
			'domains/catalog/src/use-cases/create-product.use-case.ts':
				'export class CreateProductUseCase {\n  constructor(\n    private readonly product: TableRepository<Product>,\n    private readonly search: SearchService,\n  ) {}\n\n  execute = async (input: CreateProductInput) => {\n    const product = await this.product.insert(input)\n    await this.search.index(productIndex, product)\n    return product\n  }\n}',
		},
	},

	'secret-scan': {
		clean: {
			'src/config.ts': 'export const key = process.env.STRIPE_KEY',
		},
		dirty: {
			'src/config.ts': "export const key = 'sk_live_abcdefghijklmnop0123'",
		},
	},

	'section-spacing': {
		clean: {
			'apps/console/src/features/orders/order-store.ts':
				"import { readFile } from 'node:fs'\n\nimport { z } from 'zod'\nimport { Logger } from '@turystack/nestjs-logger'\n\nimport { total } from './total.js'\n\nexport class OrderStore {\n  private readonly a = 1\n  private readonly b = 2\n\n  constructor(private readonly logger: Logger) {}\n\n  // the store keeps one read\n  @Get()\n  read() {}\n\n  write(value: string): void\n  write(value: number): void\n  write(value: unknown) {}\n}\n",
		},
		dirty: {
			'apps/console/package.json': '{}',
			// STR-13: two import groups glued, and the code glued to them.
			'apps/console/src/features/orders/order-store.ts':
				"import { readFile } from 'node:fs'\nimport { z } from 'zod'\nexport const store = 1\n",
			'apps/console/vite.config.ts': 'export default {}',
			// PRJ-14: the constructor's `) {}` glued to the next decorator.
			'domains/iam/src/use-cases/session/list-sessions/list-sessions.ts':
				"export class ListSessionsUseCase {\n  constructor(private readonly sessionRepository: Repository<'session'>) {}\n  @Transactional()\n  execute() {}\n}\n",
		},
	},

	'seed-data-placement': {
		clean: {
			'domains/event/src/entities/event-kind/event-kind.constants.ts':
				'export const EVENT_KIND_KEY_SHAPE = /^[a-z]+$/u\n\nexport const EVENT_KIND_RELATIONS = {\n  organization: { columns: { name: true } },\n} as const',
			'domains/event/src/support/event.seed.data.ts':
				"export const EVENT_KIND_SEEDS: readonly EventKindSeed[] = [\n  { key: 'downwind', name: { 'pt-br': 'Downwind', en: 'Downwind', es: 'Downwind', fr: 'Downwind', de: 'Downwinder' }, sort_order: 1 },\n]",
			'domains/event/src/support/event.seed.types.ts':
				"export type EventKindSeed = Pick<EventKindRow, 'key' | 'sort_order'> & { name: EventSeedText }",
			'domains/iam/src/entities/permission/permission.constants.ts':
				"export const PERMISSIONS = [\n  { key: 'console:member.read', title: 'Ver membros', description: 'Ver a equipe.' },\n]",
			'domains/iam/src/support/iam.seed.ts':
				'for (const permission of PERMISSIONS) {}',
			'domains/iam/src/use-cases/permission/list-permissions/list-permissions.use-case.ts':
				'return PERMISSIONS.filter((permission) => permission.audience === audience)',
		},
		dirty: {
			'domains/event/src/entities/event-cancellation-policy/event-cancellation-policy.constants.ts':
				"export const EVENT_CANCELLATION_POLICY_ENVIRONMENT_SEEDS: readonly EventCancellationPolicySeed[] = [\n  { is_default: true, name: 'Flexível', rules: [] },\n]",
			'domains/event/src/entities/event-cancellation-policy/event-cancellation-policy.types.ts':
				"export type EventCancellationPolicySeed = Pick<EventCancellationPolicyRow, 'is_default' | 'name' | 'rules'>",
			'domains/event/src/entities/event-kind/event-kind.constants.ts':
				"export const PLATFORM_EVENT_KINDS = [\n  { key: 'downwind', name: 'Downwind', sort_order: 1 },\n] as const",
			'domains/event/src/support/event.seed.ts':
				'const missing = PLATFORM_EVENT_KINDS.filter((kind) => !stored.has(kind.key))',
		},
	},

	'seed-i18n-curated': {
		clean: {
			'domains/event/src/support/event.seed.ts':
				"export class SeedEvent {\n  constructor(\n    @InjectRepository('event_kind')\n    private readonly eventKindRepository: Repository<'event_kind'>,\n  ) {}\n\n  async execute() {\n    const kind = await this.eventKindRepository.insert({ key: seed.key, name: seed.name['pt-br'] })\n    await this.i18nService.writeCuratedTexts('event_kind', kind.event_kind_id, {\n      name: { sourceLocale: 'pt-br', texts: seed.name },\n    })\n  }\n}",
			'packages/database/src/database.schema.ts':
				'export const databaseSchema = defineDatabaseSchema((schema) => ({\n  event_kind: schema.table({\n    name: schema.i18nText(CONTENT_LOCALES).notNull(),\n  }),\n}))',
		},
		dirty: {
			'domains/event/src/support/event.seed.ts':
				"export class SeedEvent {\n  constructor(\n    @InjectRepository('event_kind')\n    private readonly eventKindRepository: Repository<'event_kind'>,\n  ) {}\n\n  async execute() {\n    await this.eventKindRepository.insert({ key: 'downwind', name: 'Downwind' })\n  }\n}",
			'packages/database/src/database.schema.ts':
				'export const databaseSchema = defineDatabaseSchema((schema) => ({\n  event_kind: schema.table({\n    name: schema.i18nText(CONTENT_LOCALES).notNull(),\n  }),\n}))',
		},
	},

	'shared-artifact-placement': {
		clean: {
			// STR-2: in a web app a feature composes another one's components.
			'apps/console/src/features/orders/order-form.tsx':
				"import { UserName } from '@/features/users/components/user-name/user-name'",
			'apps/console/vite.config.ts': 'export default {}',
			'src/features/orders/cancel.ts':
				"import { Price } from '../../shared/price.js'",
		},
		dirty: {
			'src/features/orders/cancel.ts':
				"import { Price } from '../billing/price.js'",
		},
	},

	'shared-harness': {
		clean: {
			// 13-testing TST-8: the harness lives in the app's `src/support/test/`.
			'apps/web/package.json': '{"name":"@acme/web"}',
			'apps/web/src/features/users/user-card/user-card.test.tsx':
				"import { renderWithProviders } from '@/support/test/render'\nit('y', () => { renderWithProviders(<UserCard />) })\nbeforeEach(() => vi.mock('@/~sdk/users'))",
			'apps/web/src/features/users/user-list/user-list.test.tsx':
				"import { renderWithProviders } from '@/support/test/render'\nit('x', () => { renderWithProviders(<UserList />) })\nbeforeEach(() => vi.mock('@/~sdk/users'))",
			'apps/web/src/support/test/render.tsx':
				'export function renderWithProviders() { return null }',
			'src/a.test.tsx': 'beforeEach(() => reset())\nit("x", () => {})',
			'src/b.test.tsx': 'beforeEach(() => reset())\nit("y", () => {})',
			'src/test-setup.tsx': 'export const reset = () => null',
		},
		dirty: {
			'src/a.test.tsx': 'beforeEach(() => seedA())\nit("x", () => {})',
			'src/b.test.tsx': 'beforeEach(() => seedB())\nit("y", () => {})',
		},
	},

	'shared-setup': {
		clean: {
			// 12-testing TST-3: the backend's global setup is `vitest.setup.ts`.
			'apps/api/package.json': '{"name":"@acme/api"}',
			'apps/api/src/orders/cancel.test.ts':
				'beforeEach(() => vi.clearAllMocks())\nit("x", () => {})',
			'apps/api/src/orders/create.test.ts':
				'beforeEach(() => vi.clearAllMocks())\nit("y", () => {})',
			'apps/api/vitest.setup.ts': "import 'reflect-metadata'",
			'src/a.test.ts': 'beforeEach(() => seed())\nit("x", () => {})',
			'src/b.test.ts': 'beforeEach(() => seed())\nit("y", () => {})',
			'src/test-setup.ts': 'export const seed = () => null',
		},
		dirty: {
			'src/a.test.ts': 'beforeEach(() => seedA())\nit("x", () => {})',
			'src/b.test.ts': 'beforeEach(() => seedB())\nit("y", () => {})',
		},
	},

	'single-registration': {
		clean: {
			'src/a.module.ts': 'register(OrderRepository)',
		},
		dirty: {
			'src/a.module.ts': 'register(OrderRepository)',
			'src/b.module.ts': 'register(OrderRepository)',
		},
	},

	'slots-named': {
		clean: {
			'src/components/card/card.tsx': `const card = tv({
  slots: {
    root: 'card-root flex flex-col',
    cellContent: 'card-cell-content min-w-0',
  },
})
export const Card = () => <div className="card-badge absolute" />`,
		},
		dirty: {
			'src/components/card/card.tsx': `const card = tv({
  slots: {
    root: 'flex flex-col',
    cellContent: 'min-w-0',
  },
})
export const Card = () => <div className="absolute top-0" />`,
		},
	},

	'soft-delete-filter': {
		clean: {
			'domains/order/src/database.tables.ts':
				"export const orderTables = defineDatabaseTables(databaseSchema, {\n  order_item: { entity: OrderItemEntity },\n  order: { entity: OrderEntity, softDelete: 'deleted_at' },\n})",
			'domains/order/src/order.schema.ts':
				"export const orderSchema = z.object({ order_id: PrefixedIdSchema('ord'), deleted_at: z.date().nullish() })",
		},
		dirty: {
			'domains/order/src/database.tables.ts':
				'export const orderTables = defineDatabaseTables(databaseSchema, {\n  order: { entity: OrderEntity },\n})',
			'domains/order/src/order.schema.ts':
				"export const orderSchema = z.object({ order_id: PrefixedIdSchema('ord'), deleted_at: z.date().nullish() })",
		},
	},

	'spec-test-link': {
		clean: {
			'gate-report.json': JSON.stringify({
				backend: {
					specs: [
						{
							spec: 'A cancelled order cannot be cancelled again',
							state: 'pass',
							test: 'cancel-order.test.ts › rejects a cancelled order',
						},
					],
				},
				frontend: {
					specs: [
						{
							spec: 'The table renders all five outcomes',
							state: 'pass',
							test: 'order-table.test.tsx › renders the five states',
						},
					],
				},
			}),
		},
		dirty: {
			'gate-report.json': JSON.stringify({
				backend: {
					specs: [
						{
							spec: 'A cancelled order cannot be cancelled again',
						},
						{
							spec: 'The confirm lists the blast radius',
							state: 'fail',
							test: 'cancel-confirm.test.tsx › lists it',
						},
					],
				},
			}),
		},
	},

	'stage-config-at-boot': {
		clean: {
			'apps/auth/src/features/social-sign-in/components/social-sign-in-buttons/social-sign-in-buttons.tsx':
				'const providers = siteConfig().socialProviders ?? []',
			'apps/auth/src/main.test.tsx':
				"vi.stubEnv('VITE_GOOGLE_CLIENT_ID', 'x')\nconst id = import.meta.env.VITE_GOOGLE_CLIENT_ID",
			'apps/auth/src/router.tsx':
				'const framedInDevelopment = import.meta.env.DEV && window.parent !== window',
		},
		dirty: {
			'apps/auth/src/features/social-sign-in/components/social-sign-in-buttons/social-sign-in-buttons.tsx':
				'const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID',
		},
	},
	'step-reused': {
		clean: {
			'domains/~orchestration/src/flows/rental/create-rental/create-rental.flow.ts':
				'@Injectable()\nexport class CreateRentalFlow {\n  constructor(\n    @Inject(ChargeRentalStep)\n    private readonly dependency: ChargeRentalStep,\n  ) {}\n}',
			'domains/~orchestration/src/flows/rental/extend-rental/extend-rental.flow.ts':
				'@Injectable()\nexport class ExtendRentalFlow {\n  constructor(\n    @Inject(ChargeRentalStep)\n    private readonly dependency: ChargeRentalStep,\n  ) {}\n}',
			'domains/~orchestration/src/steps/rental/charge-rental/charge-rental.step.ts':
				'@Injectable()\nexport class ChargeRentalStep {\n  constructor(\n  ) {}\n}',
		},
		dirty: {
			'domains/~orchestration/src/flows/rental/create-rental/create-rental.flow.ts':
				'@Injectable()\nexport class CreateRentalFlow {\n  constructor(\n    @Inject(ChargeRentalStep)\n    private readonly dependency: ChargeRentalStep,\n  ) {}\n}',
			'domains/~orchestration/src/steps/rental/charge-rental/charge-rental.step.ts':
				'@Injectable()\nexport class ChargeRentalStep {\n  constructor(\n  ) {}\n}',
		},
	},

	'stream-handler-idempotent': {
		clean: {
			'apps/workers/src/handlers/notify-order.handler.ts':
				"import { IdempotencyService } from '@turystack/nestjs-idempotency'\n\n@Handler('dynamodb-stream', { table: tables.order })\nexport class NotifyOrderHandler {\n  constructor(\n    private readonly idempotency: IdempotencyService,\n    private readonly notifications: NotificationService,\n    private readonly indexOrderUseCase: IndexOrderUseCase,\n  ) {}\n\n  execute = async (change: TableChange<Order>) => {\n    await this.indexOrderUseCase.execute(change)\n    await this.idempotency.run(change.sequence, async () =>\n      this.notifications.send(orderPlaced, { identifier: change.sequence, payload: { order_id: change.key.order_id }, recipients: { user_id: change.after.user_id } }),\n    )\n  }\n}",
		},
		dirty: {
			'apps/workers/src/handlers/notify-order.handler.ts':
				"@Handler('dynamodb-stream', { table: tables.order })\nexport class NotifyOrderHandler {\n  constructor(private readonly notifications: NotificationService) {}\n\n  execute = async (change: TableChange<Order>) => {\n    this.notifications.send(orderPlaced, { identifier: change.sequence, payload: { order_id: change.key.order_id }, recipients: { user_id: change.after.user_id } })\n  }\n}",
		},
	},

	'styles-export': {
		clean: {
			'src/components/button/button.styles.ts': 'export const s = cva("px-2")',
			'src/components/button/button.tsx': 'export const Button = () => null',
		},
		dirty: {
			'src/components/button/button.tsx':
				'const s = cva("px-2")\nexport const Button = () => null',
		},
	},
	'support-no-operation': {
		clean: {
			'domains/billing/src/support/billing.exceptions.ts':
				'export const billingExceptions = {}',
		},
		dirty: {
			'domains/billing/src/support/invoice.pay.ts':
				'export const pay = (useCase) => useCase.execute({})',
		},
	},

	'support-no-repository': {
		clean: {
			'domains/iam/src/support/crypto/hash.ts':
				'// a Repository<x> named in a comment is not one\nexport function hash() {}',
			'domains/iam/src/support/iam.exceptions.ts':
				'export class IamException {}',
			'domains/iam/src/support/iam.seed.ts':
				"export class IamSeed {\n  constructor(@InjectRepository('role') private readonly roleRepository: Repository<'role'>) {}\n}",
		},
		dirty: {
			// PRJ-11: a use-case without the name, in support/.
			'domains/iam/src/support/iam.sessions.ts':
				"export async function revokeSessions(sessionRepository: Repository<'session'>) {}",
		},
	},

	'table-readers': {
		clean: {
			'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts':
				"import { GetInvoiceUseCase } from '@acme/billing'\nexport class InvoiceConsoleController {\n  constructor(private readonly getInvoiceUseCase: GetInvoiceUseCase) {}\n}",
			'apps/api/src/controllers/member/billing/invoice/invoice.controller.ts':
				"import { GetInvoiceUseCase } from '@acme/billing'\nexport class InvoiceMemberController {\n  constructor(private readonly getInvoiceUseCase: GetInvoiceUseCase) {}\n}",
			'domains/billing/package.json': '{ "name": "@acme/billing" }',
			'domains/billing/src/database.tables.ts':
				"import { Invoice } from '@/entities/invoice/invoice.entity.js'\nexport const billingTables = defineDatabaseTables(databaseSchema, {\n  billing_invoice: { entity: Invoice, readers: invoiceReaders },\n})",
			'domains/billing/src/entities/invoice/invoice.entity.ts':
				'export class Invoice {\n  checkIfPayable() {}\n}',
			'domains/billing/src/use-cases/invoice/get-invoice/get-invoice.use-case.ts':
				"export class GetInvoiceUseCase {\n  constructor(@InjectRepository('billing_invoice') private readonly invoiceRepository: Repository<'billing_invoice'>) {}\n}",
		},
		dirty: {
			// REP-13: two audiences reach billing_invoice and it declares no
			// readers; ENT-11: the entity still answers who may see it.
			'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts':
				"import { GetInvoiceUseCase } from '@acme/billing'\nexport class InvoiceConsoleController {\n  constructor(private readonly getInvoiceUseCase: GetInvoiceUseCase) {}\n}",
			'apps/api/src/controllers/member/billing/invoice/invoice.controller.ts':
				"import { GetInvoiceUseCase } from '@acme/billing'\nexport class InvoiceMemberController {\n  constructor(private readonly getInvoiceUseCase: GetInvoiceUseCase) {}\n}",
			'domains/billing/package.json': '{ "name": "@acme/billing" }',
			'domains/billing/src/database.tables.ts':
				"import { Invoice } from '@/entities/invoice/invoice.entity.js'\nexport const billingTables = defineDatabaseTables(databaseSchema, {\n  billing_invoice: { entity: Invoice },\n})",
			'domains/billing/src/entities/invoice/invoice.entity.ts':
				'export class Invoice {\n  checkIfReadableBy(reader: InvoiceReader) {}\n}',
			'domains/billing/src/use-cases/invoice/get-invoice/get-invoice.use-case.ts':
				"export class GetInvoiceUseCase {\n  constructor(@InjectRepository('billing_invoice') private readonly invoiceRepository: Repository<'billing_invoice'>) {}\n}",
		},
	},

	'table-sort': {
		clean: {
			'apps/api/src/controllers/console/iam/role/role.controller.contract.ts':
				"export const roleListQuery = QuerySchema({\n  sort: SortSchema(['name', 'created_at']),\n})\nexport const roleConsoleRoutes = [\n  defineRoute({\n    kind: 'list',\n    operationId: 'listRoles',\n    query: roleListQuery,\n  }),\n]",
			'apps/console/src/features/roles/components/role-table/role-table.tsx':
				"const query = useQuery(listRolesQueryOptions(list))\nconst sorting = tableSortOf(roleListQuery, list, handleListChange)\nconst columns = [{ key: 'name', sorter: true }]\nreturn <Table columns={columns} onSortChange={sorting.onSortChange} pagination={pager} sort={sorting.sort} />",
			'apps/console/src/features/roles/support/roles/roles.query.ts':
				"export const roleListQuery = {\n  sort: SortSchema(['name', 'created_at']),\n}",
		},
		dirty: {
			// TBL-12: a paged table whose header cannot order the list, and a list route with no sort.
			'apps/api/src/controllers/console/iam/role/role.controller.contract.ts':
				"export const roleListQuery = QuerySchema({\n  pagination: PaginationSchema(),\n})\nexport const roleConsoleRoutes = [\n  defineRoute({\n    kind: 'list',\n    operationId: 'listRoles',\n    query: roleListQuery,\n  }),\n]",
			'apps/console/src/features/roles/components/role-table/role-table.tsx':
				'return <Table columns={columns} pagination={pager} />',
		},
	},

	'task-cases': {
		clean: {
			...boardOf(
				task(),
				// Superseded tasks are history; they are not asked for cases.
				task({
					cases: [],
					history: [
						{
							at: '2026-10-01',
							by: 'harness',
							status: 'superseded',
						},
					],
					id: 'T-2',
					status: 'superseded',
					supersededBy: 'T-1',
				}),
			),
		},
		dirty: {
			...boardOf(
				task({
					cases: [],
				}),
			),
		},
	},

	// Every field cross-checked: ids against the docs, cases against the
	// task's covers, dependencies against the board.
	'task-shape': {
		clean: {
			...boardOf(
				task(DONE),
				task({
					blockedBy: 'waiting for the refund gateway sandbox',
					cases: [
						{
							...CASE,
							id: 'TC-2',
							level: 'e2e',
							proves: null,
							state: 'passed',
						},
					],
					dependsOn: [
						'T-1',
					],
					evidence: [],
					history: [
						{
							at: '2026-10-01',
							by: 'harness',
							status: 'open',
						},
						{
							at: '2026-10-02',
							by: 'christopher',
							status: 'blocked',
						},
					],
					id: 'T-2',
					owner: 'Ana Lopes',
					status: 'blocked',
					touches: {
						apis: [],
						apps: [],
						consumers: [],
						domains: [
							'sales',
						],
						events: [],
						schedules: [],
					},
				}),
			),
			...DOCS_SITE,
		},
		dirty: {
			...boardFiles(BOARD, {
				project: 'other',
				schema: 'turystack.board/3',
				tasks: [
					task({
						...DOING,
						cases: [
							{
								...CASE,
								level: 'banana',
								proves: 'SALES-1',
								state: 'maybe',
							},
						],
						covers: [
							'SALES-AC-1',
							'SALES-AC-99',
						],
						dependsOn: [
							'T-2',
							'T-9',
						],
						impact: {
							...IMPACT,
							rules: [
								'SALES-R-1',
								'SALES-AC-1',
								'make it fast',
							],
						},
						intent: ' ',
						touches: {
							apis: [],
							apps: [],
							consumers: [],
							domains: [
								'payments',
							],
							events: [],
							schedules: [],
						},
					}),
					task({
						cases: [
							{
								...CASE,
								id: 'TC-1',
							},
						],
						id: 'T-2',
						status: 'blocked',
						title: '',
					}),
					task({
						...DOING,
						dependsOn: [
							'T-2',
						],
						id: 'T-3',
						mode: 'talk',
						subtasks: [
							{
								part: 'contract',
								status: 'done',
							},
							{
								part: 'backend',
								status: 'doing',
							},
						],
					}),
				],
			}),
			...DOCS_SITE,
		},
	},

	'test-bindings': {
		clean: {
			'src/orders/cancel.test.tsx': [
				"it('has no axe violations @axe-clean', () => {})",
				"it('keeps the parts in sync @compound-state', () => {})",
				"it('states the denial @denial-visible', () => {})",
				"it('renders all five @five-outcomes', () => {})",
				"it('exposes its state @state-exposed', () => {})",
			].join('\n'),
			'src/orders/cancel.tsx': 'export const Cancel = () => null',
		},
		dirty: {
			'src/orders/cancel.test.tsx': "it('renders', () => {})",
			'src/orders/cancel.tsx': 'export const Cancel = () => null',
		},
	},

	'test-config-split': {
		clean: {
			'src/orders.e2e.test.ts': 'it("x", () => {})',
			'vitest.config.ts': 'export default {}',
			'vitest.e2e.config.ts': 'export default {}',
		},
		dirty: {
			'src/orders.e2e.test.ts': 'it("x", () => {})',
			'vitest.config.ts': 'export default {}',
		},
	},

	'test-file-placement': {
		clean: {
			'apps/console/e2e/settings/members.e2e.test.ts': 'it("e", () => {})',
			'src/orders/orders.test.ts': 'it("x", () => {})',
			'src/support/test/render.test.tsx': 'it("z", () => {})',
		},
		dirty: {
			'apps/console/src/__tests__/orders.test.ts': 'it("x", () => {})',
			'src/__tests__/orders.test.ts': 'it("x", () => {})',
		},
	},

	'test-levels': {
		clean: {
			[CONTROLLER]: 'export class OrdersController {}',
			'src/features/orders/orders.repository.test.ts':
				"import { withDatabase } from '@turystack/nestjs-testing/database'\nconst databaseTest = withDatabase({ providers, tables })",
			'src/features/orders/orders.repository.ts': 'export class R {}',
			'src/orders.e2e.test.ts': 'it("z", () => {})',
			'src/orders.test.ts': 'it("x", () => {})',
		},
		dirty: {
			[CONTROLLER]: 'export class OrdersController {}',
			'src/features/orders/orders.repository.ts': 'export class R {}',
			'src/orders.test.ts': 'it("x", () => {})',
		},
	},

	'test-name-behaviour': {
		clean: {
			'domains/iam/src/use-cases/rename-role/rename-role.test.ts':
				"it('a member without role.update cannot rename a role', async () => {})",
		},
		dirty: {
			// TST-15: titles that name the code, not the product.
			'domains/iam/src/use-cases/rename-role/rename-role.test.ts':
				"it('should return 403', async () => {})\nit('calls repository.save', async () => {})\nsmoke.runIf(outsideProduction())('should create a role', async () => {})",
		},
	},

	'test-names-english': {
		clean: {
			'apps/console/e2e/sign-in.spec.ts':
				'test(\'opens "Esqueceu sua senha?" from the sign-in page\', async () => {})',
		},
		dirty: {
			// ARC-TST-10: a name written in the language of the product.
			'apps/console/e2e/sign-in.spec.ts':
				"test('abre a tela quando a senha expira', async () => {})",
		},
	},

	'theme-behaviour': {
		clean: {
			'apps/console/src/layouts/root-layout/root-layout.tsx':
				'return <TuryProvider defaults={themeDefaults} format={format}>{children}</TuryProvider>',
			'packages/theme/themes/web/theme.css':
				'.button:has(> svg) { padding-inline: 1rem; }\n.form-floating-label[data-resting] { top: 50%; }\n.card { width: calc(1px + 2px); }',
		},
		dirty: {
			// A floating label faked from how a label and an input sit, and an
			// app that drops the theme's defaults on the floor.
			'apps/console/src/layouts/root-layout/root-layout.tsx':
				'return <TuryProvider format={format}>{children}</TuryProvider>',
			'packages/theme/themes/jade/theme.css':
				'.form-field:has(> .label-root + .input-root) > .label-root { position: absolute; }',
		},
	},

	'theme-package': {
		clean: {
			'packages/theme/theme.css': ':root {}',
		},
		dirty: {
			'packages/web-ui/theme.css': ':root {}',
		},
	},

	'thin-route': {
		clean: {
			'src/routes/__root.tsx':
				"import { createRootRoute, Outlet } from '@tanstack/react-router'\nimport { RootError, RootLayout } from '@/layouts/root-layout'\n\nexport const Route = createRootRoute({ component: RootRoute, errorComponent: RootError })\n\nfunction RootRoute() {\n  return (\n    <RootLayout>\n      <Outlet />\n    </RootLayout>\n  )\n}",
			'src/routes/_app/users.tsx':
				"// no useState here: the toolbar owns its draft\nexport const Route = createFileRoute('/_app/users')({ component: UsersPage })\n\nfunction UsersPage() {\n  const search = Route.useSearch()\n  const navigate = Route.useNavigate()\n  const loading = useRouterState({ select: (state) => state.isLoading })\n\n  function handleSelect(user: User) {\n    navigate({ to: '/users/$userId', params: { userId: user.user_id } })\n  }\n\n  return (\n    <Page>\n      <Page.Header title=\"<div> is just text\" />\n      <Page.Content>\n        <UserList loading={loading} onSelect={handleSelect} params={search} />\n      </Page.Content>\n    </Page>\n  )\n}",
		},
		dirty: {
			'src/routes/index.tsx':
				"export const Route = createFileRoute('/')({ component: SignInPage })\n\nfunction SignInPage() {\n  const form = useForm<Values>()\n\n  async function onSubmit(values: Values) {\n    try {\n      await signIn(values)\n    } catch {\n      form.setError('root', { message: 'x' })\n    }\n  }\n\n  return <div><Form onSubmit={form.handleSubmit(onSubmit)} /></div>\n}",
		},
	},

	'timeout-declared': {
		clean: {
			'src/adapters/payment.adapter.ts':
				"await fetch('https://p.example', { signal })",
		},
		dirty: {
			'src/adapters/payment.adapter.ts': "await fetch('https://p.example')",
		},
	},

	'ui-content-mirror': {
		clean: {
			'apps/console/src/i18n/pt-br/iam/index.ts':
				"export const iam = {\n  roles: { builtIn: 'Padrão', custom: 'Personalizado' },\n  statuses: { active: 'Ativo', pending: 'Pendente' },\n}",
			'domains/iam/src/support/iam.seed.data.ts':
				"export const SHIPPED_ROLE_SEEDS = [\n  { key: 'owner', name: { 'pt-br': 'Proprietário', en: 'Owner' } },\n  { key: 'attendant', name: { 'pt-br': 'Atendente', en: 'Attendant' } },\n]",
		},
		dirty: {
			'apps/console/src/i18n/pt-br/iam/index.ts':
				"export const iam = {\n  shippedRoles: {\n    attendant: { name: 'Atendente' },\n    owner: { name: 'Proprietário' },\n  },\n}",
			'domains/iam/src/support/iam.seed.data.ts':
				"export const SHIPPED_ROLE_SEEDS = [\n  { key: 'owner', name: { 'pt-br': 'Proprietário', en: 'Owner' } },\n  { key: 'attendant', name: { 'pt-br': 'Atendente', en: 'Attendant' } },\n]",
		},
	},

	'unit-no-infra': {
		clean: {
			'src/orders.test.ts': 'const repository = fakeRepository()',
		},
		dirty: {
			'src/orders.test.ts': 'const db = new PrismaClient()',
		},
	},

	'updated-event-from-entity-changes': {
		clean: {
			'domains/iam/src/entities/membership/membership.event.ts':
				"export const MembershipRoleChanged = defineEvent('iam.membership_role_changed', membershipRoleChangedEventDataSchema)",
			'domains/iam/src/entities/membership/membership.schema.ts':
				'export const membershipRoleChangedEventDataSchema = membershipEventDataSchema.extend({ changes: membershipChangesSchema })',
			'domains/iam/src/entities/role/role.event.ts':
				"export const RoleUpdated = defineEvent(\n  'iam.role_updated',\n  roleUpdatedEventSchema,\n)",
			'domains/iam/src/use-cases/membership/change-membership-role/change-membership-role.use-case.ts':
				'export class ChangeMembershipRoleUseCase {\n  async execute() {\n    const dirty = held.isDirty()\n\n    if (!dirty) {\n      return held\n    }\n\n    const changes = held.changes()\n    const saved = await this.membershipRepository.update(held)\n\n    this.publisherService.publish(MembershipRoleChanged, {\n      ...data,\n      changes,\n      identifier: eventIdentifier(saved.membership_id, saved.updated_at),\n    })\n  }\n}',
			'domains/iam/src/use-cases/role/update-role/update-role.use-case.ts':
				'export class UpdateRoleUseCase {\n  async execute(input: UpdateRoleInput) {\n    role.rename(input.name)\n\n    if (!role.isDirty()) {\n      return role\n    }\n\n    const changes = role.changes()\n    const saved = await this.roleRepository.update(role)\n\n    this.publisherService.publish(RoleUpdated, {\n      ...roleEventDataSchema.parse(saved),\n      changes,\n      identifier: eventIdentifier(saved.role_id, saved.updated_at),\n    })\n  }\n}',
		},
		dirty: {
			'domains/iam/src/entities/membership/membership.event.ts':
				"export const MembershipRoleChanged = defineEvent('iam.membership_role_changed', membershipRoleChangedEventDataSchema)",
			'domains/iam/src/entities/membership/membership.schema.ts':
				'export const membershipRoleChangedEventDataSchema = membershipEventDataSchema.extend({ changes: membershipChangesSchema })',
			'domains/iam/src/entities/role/role.event.ts':
				"export const RoleUpdated = defineEvent(\n  'iam.role_updated',\n  roleUpdatedEventSchema,\n)",
			// EVT-13: a non-negated early return guards nothing.
			'domains/iam/src/use-cases/membership/change-membership-role/change-membership-role.use-case.ts':
				'export class ChangeMembershipRoleUseCase {\n  async execute() {\n    const dirty = held.isDirty()\n\n    if (dirty) {\n      return held\n    }\n\n    this.publisherService.publish(MembershipRoleChanged, { ...data, changes: held.changes(), identifier })\n  }\n}',
			'domains/iam/src/use-cases/role/update-role/update-role.use-case.ts':
				'export class UpdateRoleUseCase {\n  async execute(input: UpdateRoleInput) {\n    await this.roleRepository.updateById(role.role_id, { name: input.name })\n\n    this.publisherService.publish(RoleUpdated, {\n      ...roleEventDataSchema.parse(updated),\n      changes: changesOf(fields, role, updated),\n      identifier: eventIdentifier(updated.role_id, updated.updated_at),\n    })\n  }\n}',
		},
	},

	'use-case-folder-context': {
		clean: {
			'domains/iam/src/use-cases/index.ts': "export * from './role/index.js'",
			'domains/iam/src/use-cases/role/create-role/create-role.ts':
				'export class CreateRoleUseCase {}',
			'domains/iam/src/use-cases/role/create-role/index.ts':
				"export * from './create-role.js'",
			'domains/iam/src/use-cases/role/index.ts':
				"export * from './create-role/index.js'",
		},
		dirty: {
			// PRJ-5: an operation with no context.
			'domains/iam/src/use-cases/create-role/create-role.ts':
				'export class CreateRoleUseCase {}',
		},
	},

	'use-case-options': {
		clean: {
			'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts':
				'export class InvoiceConsoleController {\n  read() {\n    return this.getInvoiceUseCase.execute({ invoice_id }, { reader })\n  }\n}',
			'domains/billing/src/use-cases/invoice/get-invoice/get-invoice.types.ts':
				"export type GetInvoiceInput = { invoice_id: string }\nexport type GetInvoiceOptions = { lock?: 'update'; reader: Reader }",
			'domains/billing/src/use-cases/invoice/get-invoice/get-invoice.use-case.ts':
				"import type { GetInvoiceInput, GetInvoiceOptions } from './get-invoice.types.js'\nexport class GetInvoiceUseCase {\n  async execute(input: GetInvoiceInput, options: GetInvoiceOptions) {}\n}",
		},
		dirty: {
			// UC-14: the reader and the lock inside the input, at the operation
			// and at the call.
			'apps/api/src/controllers/console/billing/invoice/invoice.controller.ts':
				'export class InvoiceConsoleController {\n  read() {\n    return this.getInvoiceUseCase.execute({ invoice_id, reader })\n  }\n}',
			'domains/billing/src/use-cases/invoice/get-invoice/get-invoice.types.ts':
				"export type GetInvoiceInput = { invoice_id: string; lock?: 'update'; reader: Reader }",
			'domains/billing/src/use-cases/invoice/get-invoice/get-invoice.use-case.ts':
				"import type { GetInvoiceInput } from './get-invoice.types.js'\nexport class GetInvoiceUseCase {\n  async execute(input: GetInvoiceInput) {}\n}",
		},
	},

	'use-case-own-context': {
		clean: {
			'domains/iam/src/use-cases/role/create-role/create-role.ts':
				"export class CreateRoleUseCase {\n  constructor(\n    @InjectRepository('role') private readonly roleRepository: Repository<'role'>,\n    @InjectRepository('role_permission') private readonly rolePermissionRepository: Repository<'role_permission'>,\n  ) {}\n}",
			'domains/iam/src/use-cases/social-identity/link-identity/link-identity.ts':
				"export class LinkIdentityUseCase {\n  constructor(@InjectRepository('user_social_identity') private readonly userSocialIdentityRepository: Repository<'user_social_identity'>) {}\n}",
		},
		dirty: {
			// UC-8: the organization context writing the membership table.
			'domains/iam/src/use-cases/organization/create-organization/create-organization.ts':
				"export class CreateOrganizationUseCase {\n  constructor(\n    @InjectRepository('organization') private readonly organizationRepository: Repository<'organization'>,\n    @InjectRepository('membership') private readonly membershipRepository: Repository<'membership'>,\n  ) {}\n}",
		},
	},

	'use-case-publishes': {
		clean: {
			'domains/iam/src/use-cases/role/create-role/create-role.use-case.ts':
				'const role = await this.roleRepository.insert(input)\nthis.publisherService.publish(RoleCreated, { ...role, identifier })',
			'domains/iam/src/use-cases/role/get-role/get-role.use-case.ts':
				'return this.roleRepository.findFirstOrThrow({})',
		},
		dirty: {
			'domains/iam/src/use-cases/role/create-role/create-role.use-case.ts':
				'return this.roleRepository.insert(input)',
		},
	},

	'use-case-shape': {
		clean: {
			'domains/order/src/orchestrators/checkout/checkout.ts':
				'class CheckoutOrchestrator {\n  execute(input) { return input }\n}',
			'domains/order/src/use-cases/cancel-order/cancel-order.ts':
				'class CancelOrderUseCase {\n  execute(input) { return input }\n  private load(id) { return id }\n}',
			'domains/order/src/use-cases/cancel-order/cancel-order.types.ts':
				'export type CancelOrderInput = {\n  order_id: string\n}',
		},
		dirty: {
			'domains/order/src/use-cases/cancel-order/cancel-order.ts':
				'class CancelOrderUseCase {\n  execute(input) { return input }\n  preview(input) { return input }\n}',
		},
	},

	'utils-hand-made': {
		clean: {
			'domains/order/package.json':
				'{"dependencies":{"@turystack/utils":"^0.1.0"}}',
			'domains/order/src/order.ts':
				"import { sumBy, unique } from '@turystack/utils'\nconst ids = unique(lines.map((line) => line.product_id))\nconst total = sumBy(lines, (line) => line.amount)",
		},
		dirty: {
			'domains/order/package.json': '{}',
			'domains/order/src/order.ts':
				'const ids = [...new Set(lines.map((line) => line.product_id))]\nconst total = lines.reduce((sum, line) => sum + line.amount, 0)',
		},
	},

	'variables-camel-case': {
		clean: {
			'domains/order/package.json': '{}',
			'domains/order/src/order.ts':
				'const context = contextService.get()\nconst orderLimit = await read(context.store_id)\nrun({ order_limit: orderLimit })',
		},
		dirty: {
			'domains/order/package.json': '{}',
			// PRJ-20: a const and a key taken out of its record.
			'domains/order/src/order.ts':
				'const { store_id } = context\nconst order_limit = await read(store_id)\nrun({ order_limit })',
		},
	},

	'variant-union-parity': {
		clean: {
			'src/components/button/button.styles.ts':
				'export const s = cva("", {\n  variants: {\n    variant: {\n      solid: "",\n      ghost: "",\n    },\n  },\n})',
			'src/components/button/button.types.ts':
				"export type ButtonVariant = 'solid' | 'ghost'",
		},
		dirty: {
			'src/components/button/button.styles.ts':
				'export const s = cva("", {\n  variants: {\n    variant: {\n      solid: "",\n      ghost: "",\n    },\n  },\n})',
			'src/components/button/button.types.ts':
				"export type ButtonVariant = 'solid'",
		},
	},

	'web-ui-no-request': {
		clean: WEB_UI_CLEAN,
		dirty: {
			...WEB_UI_CLEAN,
			[WEB_UI_COMPONENT]:
				"import axios from 'axios'\nimport { Card } from '@turystack/react-ui'",
		},
	},

	'webhook-signature': {
		clean: {
			'src/webhooks/stripe.controller.ts':
				'export class W { handle(body, sig) { return verifySignature(body, sig) } }',
		},
		dirty: {
			'src/webhooks/stripe.controller.ts':
				'export class W { handle(body) { return body } }',
		},
	},
	'webhook-through-queue': {
		clean: {
			'apps/api/src/controllers/webhooks/order/provider/provider.controller.ts':
				'@Controller()\nexport class ProviderController {\n  constructor(@Inject(RecordOrderWebhookUseCase) private readonly recordOrderWebhookUseCase: RecordOrderWebhookUseCase) {}\n}',
			'apps/workers/src/domains/order/consumers/process-order-webhook.handler.ts':
				"@Handler('eventbridge-sqs', { event: OrderWebhookProcessingRequested })\nexport class ProcessOrderWebhookHandler {\n  constructor(@Inject(SettleOrderWebhookUseCase) private readonly settleOrderWebhookUseCase: SettleOrderWebhookUseCase) {}\n}",
			'domains/order/src/use-cases/order-webhook/record-order-webhook/record-order-webhook.use-case.ts':
				"export class RecordOrderWebhookUseCase {\n  constructor(@InjectRepository('order_webhook') private readonly orderWebhookRepository: Repository<'order_webhook'>) {}\n  @Transactional()\n  async execute(input) {\n    await this.orderWebhookRepository.insert(input)\n    this.publisherService.publish(OrderWebhookProcessingRequested, input)\n  }\n}",
			'domains/order/src/use-cases/order-webhook/settle-order-webhook/settle-order-webhook.use-case.ts':
				"export class SettleOrderWebhookUseCase {\n  constructor(@InjectRepository('order_webhook') private readonly orderWebhookRepository: Repository<'order_webhook'>) {}\n  async execute(input) {\n    await this.orderWebhookRepository.update(input)\n  }\n}",
		},
		dirty: {
			'apps/api/src/controllers/webhooks/order/provider/provider.controller.ts':
				'@Controller()\nexport class ProviderController {\n  constructor(@Inject(RecordOrderWebhookUseCase) private readonly recordOrderWebhookUseCase: RecordOrderWebhookUseCase) {}\n}',
			'apps/workers/src/domains/order/consumers/process-order-webhook.handler.ts':
				"@Handler('eventbridge-sqs', { event: OrderWebhookProcessingRequested })\nexport class ProcessOrderWebhookHandler {\n  constructor(@Inject(SettleOrderWebhookUseCase) private readonly settleOrderWebhookUseCase: SettleOrderWebhookUseCase) {}\n}",
			'domains/order/src/use-cases/order-webhook/record-order-webhook/record-order-webhook.use-case.ts':
				"export class RecordOrderWebhookUseCase {\n  constructor(@InjectRepository('order_webhook') private readonly orderWebhookRepository: Repository<'order_webhook'>) {}\n  @Transactional()\n  async execute(input) {\n    await this.orderWebhookRepository.insert(input)\n  }\n}",
			'domains/order/src/use-cases/order-webhook/settle-order-webhook/settle-order-webhook.use-case.ts':
				"export class SettleOrderWebhookUseCase {\n  constructor(@InjectRepository('order_webhook') private readonly orderWebhookRepository: Repository<'order_webhook'>) {}\n  async execute(input) {\n    await this.orderWebhookRepository.update(input)\n  }\n}",
		},
	},
	'workers-one-module': {
		clean: {
			'apps/workers/src/domains/billing/consumers/pay.handler.ts':
				'@Module({ imports: [AppWorkersModule] })',
		},
		dirty: {
			'apps/workers/src/domains/billing/consumers/pay.handler.ts':
				'@Module({ imports: [ConfigModule.register({})] })',
		},
	},

	'wrapped-primitive': {
		clean: {
			'apps/console/src/ui/action-confirm/action-confirm.tsx':
				"import { ActionImpact } from '@turystack/react-ui'",
			'package.json':
				'{"turystack":{"interface":{"wrappedPrimitives":[{"name":"ActionImpact","owner":"apps/console/src/ui/action-confirm","use":"ActionConfirm"}]}}}',
		},
		dirty: {
			'apps/console/src/features/orders/components/order-list/order-list.tsx':
				"import { ActionImpact } from '@turystack/react-ui'",
			'package.json':
				'{"turystack":{"interface":{"wrappedPrimitives":[{"name":"ActionImpact","owner":"apps/console/src/ui/action-confirm","use":"ActionConfirm"}]}}}',
		},
	},

	// Every write operation of the OpenAPI has its row in a coverage table —
	// its audit action of the catalogue and its event of the AsyncAPI — or in
	// the out table with its reason: here one write has no row, one row names
	// an action the catalogue lacks, and an out row has no reason.
	'write-operation-effects': {
		clean: {
			'apps/api/openapi/member.json': WRITE_SPEC,
			'apps/blueprint/content/domains/audit/coverage.mdx': WRITE_COVERAGE,
			'apps/blueprint/public/asyncapi/events.json': WRITE_EVENTS,
			'packages/database/src/database.enums.ts': WRITE_ACTIONS,
		},
		dirty: {
			'apps/api/openapi/member.json': WRITE_SPEC.replace(
				'"signIn"}}',
				'"signIn"}},"/orders":{"post":{"operationId":"createOrder"}}',
			),
			'apps/blueprint/content/domains/audit/coverage.mdx':
				WRITE_COVERAGE.replace('`user_deleted`', '`account_deleted`').replace(
					'| Autenticação. |',
					'| — |',
				),
			'apps/blueprint/public/asyncapi/events.json': WRITE_EVENTS,
			'packages/database/src/database.enums.ts': WRITE_ACTIONS,
		},
	},
	'write-result-names': {
		clean: {
			'domains/iam/src/use-cases/role/create-role/create-role.use-case.ts':
				'export class CreateRoleUseCase {\n  async execute(input) {\n    const roleCreated = await this.roleRepository.insert(input)\n    this.publisherService.publish(RoleCreated, roleCreated)\n    return roleCreated\n  }\n}',
		},
		dirty: {
			// PRJ-21: the name says neither what was written nor what happened.
			'domains/iam/src/use-cases/role/create-role/create-role.use-case.ts':
				'export class CreateRoleUseCase {\n  async execute(input) {\n    const created = await this.roleRepository.insert(input)\n    this.publisherService.publish(RoleCreated, created)\n    return created\n  }\n}',
		},
	},
}

/**
 * More than one pair for a check, where one pair cannot hold every way the
 * check was once wrong. Each entry is a review finding: the dirty side is the
 * case the check used to miss, the clean side is the case it used to flag.
 * Same assertions as the pairs above — fired on dirty, silent on clean.
 */
const ROUTE = 'src/routes/_app/orders.tsx'
const FEATURE_TOOLBAR =
	'src/features/orders/components/orders-toolbar/orders-toolbar.tsx'
const USE_CASE = 'domains/order/src/use-cases/create-order/create-order.ts'
const ORCHESTRATOR = 'domains/order/src/orchestrators/checkout/checkout.ts'
const DATABASE_SCHEMA = 'packages/database/src/database.schema.ts'
const TABLES = 'domains/order/src/database.tables.ts'
const SCHEMA_WITH_SOFT_DELETE =
	"export const databaseSchema = defineDatabaseSchema((schema) => ({\n  order: schema.table(\n    {\n      order_id: schema.id('ord'),\n      deleted_at: schema.timestamp({ withTimezone: true }),\n    },\n    (table) => [schema.index('order_deleted').on(table.deleted_at)],\n  ),\n  order_item: schema.table({\n    order_item_id: schema.id('itm'),\n  }),\n}))"

const SCENARIOS: Array<{
	id: string
	name: string
	pair: Pair
}> = [
	{
		id: 'web-ui-no-request',
		name: 'STR-10: a static import of the HTTP client in packages/web-ui outside src/client',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]: "import axios from 'axios'",
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: 'STR-10: a bare import in packages/web-ui outside src/client',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]: "import '@tanstack/react-query'",
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: 'STR-10: a type-only import of the query cache core in packages/web-ui outside src/client',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]:
					"import type { QueryKey } from '@tanstack/query-core'",
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: 'STR-10: an export … from a router in packages/web-ui outside src/client',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]: "export { Link } from '@tanstack/react-router'",
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: 'STR-10: an export * from the router core in packages/web-ui outside src/client',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]: "export * from '@tanstack/router-core'",
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: 'STR-10: a dynamic import() of react-router in packages/web-ui outside src/client',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]: "const router = await import('react-router')",
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: 'STR-10: a require() of react-router-dom in packages/web-ui outside src/client',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]: "const dom = require('react-router-dom')",
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: 'STR-10: a subpath under the query cache in packages/web-ui outside src/client',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]:
					"import { ReactQueryDevtools } from '@tanstack/react-query/devtools'",
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: 'STR-10: the SDK, by any specifier that holds ~sdk in packages/web-ui outside src/client',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]:
					"import { useGetConsoleProfile } from '@/~sdk/hooks'",
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: 'STR-10: a call to the global fetch in packages/web-ui outside src/client',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]:
					"export async function load() { return fetch('/api/v1/console/profile') }",
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: 'STR-10: the global fetch through globalThis in packages/web-ui outside src/client',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]: 'export const load = () => globalThis.fetch(url)',
			},
		},
	},
	{
		id: 'harness-from-react-testing',
		name: 'TST-8: packages/web-ui mounts through the harness like an app',
		pair: {
			clean: {
				'packages/web-ui/package.json': '{}',
				'packages/web-ui/src/features/account/components/a/a.test.tsx':
					"import { screen } from '@testing-library/react'\nimport { renderWithProviders } from '@turystack/react-testing'",
				'packages/web-ui/vitest.setup.ts':
					"import { configureTestHarness } from '@turystack/react-testing'",
			},
			dirty: {
				'packages/web-ui/package.json': '{}',
				'packages/web-ui/src/features/account/components/a/a.test.tsx':
					"import { render, screen } from '@testing-library/react'",
				'packages/web-ui/vitest.setup.ts':
					"import { configureTestHarness } from '@turystack/react-testing'",
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: 'STR-10: a test and the package configuration are read too, only src/client is exempt',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				'packages/web-ui/src/features/account/components/user-name-setting/user-name-setting.test.tsx':
					"import { QueryClient } from '@tanstack/react-query'",
				'packages/web-ui/vitest.setup.ts': "import axios from 'axios'",
			},
		},
	},
	{
		id: 'route-no-unit-test',
		name: 'TST-9: a route test is refused even with the prefix the generator ignores',
		pair: {
			clean: {
				'apps/console/src/routes/_app/-components/profile-card.tsx':
					'export const ProfileCard = () => null',
				'apps/console/src/routes/_app/profile.tsx': 'export const Route = {}',
			},
			dirty: {
				'apps/console/src/routes/_app/-profile.test.tsx': 'it("y", () => {})',
				'apps/console/src/routes/_app/profile.tsx': 'export const Route = {}',
			},
		},
	},
	{
		id: 'list-search-codec',
		name: 'P1-5: copy text and comments are not list keys; a `page` key is',
		pair: {
			clean: {
				'src/routes/index.tsx':
					"export const Route = createFileRoute('/')({\n  component: SignInPage,\n  // a list would sort and page here\n  validateSearch: (search: Record<string, unknown>) => ({\n    tx: typeof search.tx === 'string' ? search.tx : '',\n  }),\n})\n\nfunction SignInPage() {\n  return <Typography>\n    Open this page from the application you want to sign in to. Set the limit.\n  </Typography>\n}",
			},
			dirty: {
				'src/routes/index.tsx':
					"export const Route = createFileRoute('/')({\n  validateSearch: (search: Record<string, unknown>) => ({\n    page: Number(search.page ?? 1),\n    tx: typeof search.tx === 'string' ? search.tx : '',\n  }),\n})",
			},
		},
	},
	{
		id: 'list-search-codec',
		name: 'P2-3: a search schema imported through a barrel is followed',
		pair: {
			clean: {
				'src/features/orders/index.ts':
					"export { ordersQuery } from './orders.query'",
				'src/features/orders/orders.query.ts':
					"export const ordersQuery = { sort: SortSchema(['created_at']), pagination: PaginationSchema() }",
				[ROUTE]:
					"import { fromSearchParameters, toSearchParameters } from '@turystack/query-dsl'\nimport { ordersQuery } from '@/features/orders'\n\nexport const Route = createFileRoute('/_app/orders')({\n  validateSearch: (raw: Record<string, string>) =>\n    Object.fromEntries(toSearchParameters(ordersQuery, fromSearchParameters(ordersQuery, raw))),\n})",
			},
			dirty: {
				'src/features/orders/index.ts':
					"export { ordersSearch } from './orders.search'",
				'src/features/orders/orders.search.ts':
					'export const ordersSearch = z.object({\n  status: z.string().optional(),\n  sort: z.string().optional(),\n})',
				[ROUTE]:
					"import { ordersSearch } from '@/features/orders'\n\nexport const Route = createFileRoute('/_app/orders')({\n  validateSearch: ordersSearch,\n})",
			},
		},
	},
	{
		id: 'list-search-codec',
		name: 'P2-3: a list query re-exported by `export *` from a feature barrel is followed',
		pair: {
			clean: {
				'src/features/orders/index.ts':
					"export * from '@/features/orders/components/order-table'\nexport * from '@/features/orders/orders.query'",
				'src/features/orders/orders.query.ts':
					"export const orderListQuery = { sort: SortSchema(['created_at']), pagination: PaginationSchema() }",
				[ROUTE]:
					"import { fromSearchParameters, toSearchParameters } from '@turystack/query-dsl'\nimport { orderListQuery } from '@/features/orders'\n\nexport const Route = createFileRoute('/_app/orders')({\n  validateSearch: (raw: Record<string, unknown>) =>\n    Object.fromEntries(toSearchParameters(orderListQuery, fromSearchParameters(orderListQuery, raw as Record<string, string>))),\n})",
			},
			dirty: {
				'src/features/orders/index.ts':
					"export * from '@/features/orders/components/order-table'\nexport * from '@/features/orders/orders.query'",
				'src/features/orders/orders.query.ts':
					"export const orderListQuery = { sort: SortSchema(['created_at']), pagination: PaginationSchema() }",
				[ROUTE]:
					"import { orderListQuery } from '@/features/orders'\n\nexport const Route = createFileRoute('/_app/orders')({\n  validateSearch: (raw: Record<string, unknown>) => ({ ...raw, query: orderListQuery }),\n})",
			},
		},
	},
	{
		id: 'list-search-codec',
		name: 'STR-14: a list query behind the feature barrel and its support concern barrel is followed',
		pair: {
			clean: {
				'src/features/orders/index.ts':
					"export * from '@/features/orders/components/order-table'\nexport * from '@/features/orders/support/orders'",
				'src/features/orders/support/orders/index.ts':
					"export * from '@/features/orders/support/orders/orders.constants'\nexport * from '@/features/orders/support/orders/orders.query'",
				'src/features/orders/support/orders/orders.constants.ts':
					"export const NEW_ORDER = 'new'",
				'src/features/orders/support/orders/orders.query.ts':
					"export const orderListQuery = { sort: SortSchema(['created_at']), pagination: PaginationSchema() }",
				[ROUTE]:
					"import { fromSearchParameters, toSearchParameters } from '@turystack/query-dsl'\nimport { orderListQuery } from '@/features/orders'\n\nexport const Route = createFileRoute('/_app/orders')({\n  validateSearch: (raw: Record<string, unknown>) =>\n    Object.fromEntries(toSearchParameters(orderListQuery, fromSearchParameters(orderListQuery, raw as Record<string, string>))),\n})",
			},
			dirty: {
				'src/features/orders/index.ts':
					"export * from '@/features/orders/components/order-table'\nexport * from '@/features/orders/support/orders'",
				'src/features/orders/support/orders/index.ts':
					"export * from '@/features/orders/support/orders/orders.constants'\nexport * from '@/features/orders/support/orders/orders.query'",
				'src/features/orders/support/orders/orders.constants.ts':
					"export const NEW_ORDER = 'new'",
				'src/features/orders/support/orders/orders.query.ts':
					"export const orderListQuery = { sort: SortSchema(['created_at']), pagination: PaginationSchema() }",
				[ROUTE]:
					"import { orderListQuery } from '@/features/orders'\n\nexport const Route = createFileRoute('/_app/orders')({\n  validateSearch: (raw: Record<string, unknown>) => ({ ...raw, query: orderListQuery }),\n})",
			},
		},
	},
	{
		id: 'list-search-codec',
		name: 'P2-3: a schema from a list-query module is a list route; the codec in a comment is not the codec',
		pair: {
			clean: {
				[ROUTE]:
					"import { fromSearchParameters } from '@turystack/query-dsl'\nimport { ordersQuery } from '@acme/orders/orders.query'\n\nexport const Route = createFileRoute('/_app/orders')({\n  validateSearch: (raw) => parseOrders(raw),\n})\n\nfunction parseOrders(raw: Record<string, string>) {\n  return fromSearchParameters(ordersQuery, raw)\n}",
			},
			dirty: {
				[ROUTE]:
					"import { ordersQuery } from '@acme/orders/orders.query'\n\nexport const Route = createFileRoute('/_app/orders')({\n  // fromSearchParameters(ordersQuery, raw) — later\n  validateSearch: (raw) => z.object(ordersQuery).parse(raw),\n})",
			},
		},
	},
	{
		id: 'list-search-codec',
		name: 'P2-3: a filter written as grammar text in navigate({ search }) fires; a serializer and a UI tab do not',
		pair: {
			clean: {
				[FEATURE_TOOLBAR]:
					"navigate({ search: (prev) => ({ ...prev, page: undefined, status: listToQuery({ operator: 'in', values: next }), tab: 'details' }) })",
			},
			dirty: {
				[FEATURE_TOOLBAR]:
					"navigate({ search: (prev) => ({ ...prev, status: '!cancelled' }) })",
			},
		},
	},
	{
		id: 'list-search-codec',
		name: 'P2-3: a template-literal filter URL fires; a path with params does not',
		pair: {
			clean: {
				[FEATURE_TOOLBAR]:
					// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
					"navigate({ params: { orderId }, to: '/orders/$orderId' })\nconst help = `Use ${name} to filter`",
			},
			dirty: {
				[FEATURE_TOOLBAR]:
					// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
					'navigate({ to: `/orders?status=${status.join(",")}` })',
			},
		},
	},
	{
		id: 'list-search-codec',
		name: 'P2-3: reading a param off the address is not building one',
		pair: {
			clean: {
				[FEATURE_TOOLBAR]:
					"const tab = new URLSearchParams(location.search).get('tab')\nconst params = new URLSearchParams(window.location.search)\nconst code = params.get('code')",
			},
			dirty: {
				[FEATURE_TOOLBAR]:
					"const params = new URLSearchParams(location.search)\nparams.set('status', 'in:paid')\nnavigate({ href: params.toString() })",
			},
		},
	},
	{
		id: 'use-case-shape',
		name: 'P1-6: statements in a top-level helper are not members; a tab-indented class is read',
		pair: {
			clean: {
				[USE_CASE]:
					"function total(items) {\n  if (items.length === 0) {\n    return 0\n  }\n  for (const item of items) {\n    sum(item)\n  }\n}\n\nexport class CreateOrderUseCase {\n\tconstructor(\n\t\t@InjectRepository('order') private readonly order: Repository<'order'>,\n\t) {}\n\n\tasync execute(input: CreateOrderInput): Promise<Order> {\n\t\tif (!input) {\n\t\t\tthrow new Error('x')\n\t\t}\n\t\treturn this.load(input)\n\t}\n\n\tprivate load(input) {\n\t\treturn input\n\t}\n}",
			},
			dirty: {
				[USE_CASE]:
					'export class CreateOrderUseCase {\n\tasync execute(input: CreateOrderInput): Promise<Order> {\n\t\treturn input\n\t}\n\n\tpreview(input: CreateOrderInput) {\n\t\treturn input\n\t}\n}',
			},
		},
	},
	{
		id: 'operation-composition',
		name: 'P2-2: an aliased use-case import is still a use-case',
		pair: {
			clean: {
				[USE_CASE]:
					"import { WalletEntity as Wallet } from '@acme/wallet'\n\nexport class CreateOrderUseCase {\n  constructor(@InjectRepository('order') private readonly order: Repository<'order'>) {}\n}",
			},
			dirty: {
				[USE_CASE]:
					"import { CreateWalletUseCase as CreateWallet } from '@acme/wallet'\n\nexport class CreateOrderUseCase {\n  constructor(private readonly createWallet: CreateWallet) {}\n}",
			},
		},
	},
	{
		id: 'operation-composition',
		name: "P2-2: @Inject('…USE_CASE') in a use-case",
		pair: {
			clean: {
				[USE_CASE]:
					'export class CreateOrderUseCase {\n  constructor(@Inject(PAYMENT_ADAPTER) private readonly payments: PaymentPort) {}\n}',
			},
			dirty: {
				[USE_CASE]:
					"export class CreateOrderUseCase {\n  constructor(@Inject('CREATE_WALLET_USE_CASE') private readonly createWallet: unknown) {}\n}",
			},
		},
	},
	{
		id: 'operation-composition',
		name: 'P2-2: ModuleRef.get/resolve in a use-case',
		pair: {
			clean: {
				[USE_CASE]:
					"// this.moduleRef.get(CreateWalletUseCase) is the bypass this law closes\nexport class CreateOrderUseCase {\n  constructor(@InjectRepository('order') private readonly order: Repository<'order'>) {}\n}",
			},
			dirty: {
				[USE_CASE]:
					"import { ModuleRef } from '@nestjs/core'\n\nexport class CreateOrderUseCase {\n  constructor(private readonly moduleRef: ModuleRef) {}\n\n  async execute(input) {\n    const wallet = await this.moduleRef.resolve(CreateWalletUseCase)\n    return wallet.execute(input)\n  }\n}",
			},
		},
	},
	{
		id: 'operation-composition',
		name: 'P2-2: property injection of a use-case',
		pair: {
			clean: {
				[USE_CASE]:
					"export class CreateOrderUseCase {\n  @InjectRepository('order') private readonly order!: Repository<'order'>\n}",
			},
			dirty: {
				[USE_CASE]:
					'export class CreateOrderUseCase {\n  @Inject(CreateWalletUseCase)\n  private readonly createWallet!: CreateWalletUseCase\n}',
			},
		},
	},
	{
		id: 'operation-composition',
		name: 'P2-2: an orchestrator receives only use-cases and @turystack/saga (allow-list)',
		pair: {
			clean: {
				[ORCHESTRATOR]:
					"import { Saga } from '@turystack/saga'\nimport { CreateOrderUseCase as CreateOrder } from '@/use-cases/create-order/index.js'\nimport { ChargeUseCase } from '@acme/billing'\n\nexport class CheckoutOrchestrator {\n  constructor(\n    private readonly createOrder: CreateOrder,\n    private readonly charge: ChargeUseCase,\n    private readonly saga: Saga,\n  ) {}\n}",
			},
			dirty: {
				[ORCHESTRATOR]:
					'export class CheckoutOrchestrator {\n  constructor(\n    private readonly createOrderUseCase: CreateOrderUseCase,\n    private readonly storage: StorageService,\n  ) {}\n}',
			},
		},
	},
	{
		id: 'operation-composition',
		name: "P2-2: an orchestrator with @Inject('TOKEN') or a ModuleRef",
		pair: {
			clean: {
				[ORCHESTRATOR]:
					'export class CheckoutOrchestrator {\n  constructor(@Inject(CreateOrderUseCase) private readonly createOrder: CreateOrderUseCase) {}\n}',
			},
			dirty: {
				[ORCHESTRATOR]:
					"export class CheckoutOrchestrator {\n  constructor(\n    @Inject('PAYMENTS') private readonly payments: Payments,\n    private readonly moduleRef: ModuleRef,\n  ) {}\n}",
			},
		},
	},
	{
		id: 'operation-composition',
		name: 'P2-2: CLI-named use-cases (`SignUp`, no suffix) are use-cases on both sides',
		pair: {
			clean: {
				'domains/iam/src/orchestrators/onboard/onboard.ts':
					"import { GetProfile, SignUp } from '@acme/iam'\n\nexport class Onboard {\n  constructor(\n    private readonly signUp: SignUp,\n    private readonly getProfile: GetProfile,\n  ) {}\n}",
				'domains/iam/src/use-cases/get-profile/get-profile.ts':
					"export class GetProfile {\n  constructor(@InjectRepository('user') private readonly user: Repository<'user'>) {}\n}",
				'domains/iam/src/use-cases/sign-up/sign-up.ts':
					"export class SignUp {\n  constructor(@InjectRepository('user') private readonly user: Repository<'user'>) {}\n}",
			},
			dirty: {
				'domains/iam/src/use-cases/get-profile/get-profile.ts':
					"export class GetProfile {\n  constructor(@InjectRepository('user') private readonly user: Repository<'user'>) {}\n}",
				'domains/iam/src/use-cases/sign-up/sign-up.ts':
					"import { GetProfile as Profile } from '@acme/iam'\n\nexport class SignUp {\n  constructor(private readonly profile: Profile) {}\n}",
			},
		},
	},
	{
		id: 'database-service-scope',
		name: 'P1-2: DatabaseService under an alias, in an orchestrator',
		pair: {
			clean: {
				[ORCHESTRATOR]:
					"import type { DatabaseServiceRegistry } from '@turystack/nestjs-database'\n\nexport class CheckoutOrchestrator {\n  constructor(private readonly createOrder: CreateOrderUseCase) {}\n}",
			},
			dirty: {
				[ORCHESTRATOR]:
					"import { DatabaseService as Db } from '@turystack/nestjs-database'\n\nexport class CheckoutOrchestrator {\n  constructor(private readonly db: Db) {}\n}",
			},
		},
	},
	{
		id: 'database-service-scope',
		name: 'P2: DatabaseService through a namespace import, in a use-case',
		pair: {
			clean: {
				'domains/order/src/use-cases/cancel-order/cancel-order.ts':
					"import * as ndb from '@turystack/nestjs-database'\n\nexport class CancelOrderUseCase {\n  constructor(@ndb.InjectRepository('order') private readonly order: ndb.Repository<'order'>) {}\n}",
			},
			dirty: {
				'domains/order/src/use-cases/cancel-order/cancel-order.ts':
					"import * as ndb from '@turystack/nestjs-database'\n\nexport class CancelOrderUseCase {\n  constructor(private readonly database: ndb.DatabaseService) {}\n}",
			},
		},
	},
	{
		id: 'database-service-scope',
		name: 'P2: DatabaseService re-exported under an alias from a support file',
		pair: {
			clean: {
				'domains/order/src/support/order.database.ts':
					"export { InjectRepository as InjectTable } from '@turystack/nestjs-database'\nexport type { Repository } from '@turystack/nestjs-database'",
				'domains/order/src/use-cases/cancel-order/cancel-order.ts':
					"import { InjectTable } from '@/support/order.database.js'\n\nexport class CancelOrderUseCase {\n  constructor(@InjectTable('order') private readonly order: Repository<'order'>) {}\n}",
			},
			dirty: {
				'domains/order/src/support/order.database.ts':
					"export { DatabaseService as Db } from '@turystack/nestjs-database'",
				'domains/order/src/use-cases/cancel-order/cancel-order.ts':
					"import { Db } from '@/support/order.database.js'\n\nexport class CancelOrderUseCase {\n  constructor(private readonly db: Db) {}\n}",
			},
		},
	},
	{
		id: 'database-service-scope',
		name: 'P2: a local alias of DatabaseService, exported',
		pair: {
			clean: {
				'apps/api/src/health/database.probe.ts':
					"import { DatabaseService } from '@turystack/nestjs-database'\n\nconst Db = DatabaseService\nexport const probe = (database: InstanceType<typeof Db>) => database.raw(sql`select 1`)",
			},
			dirty: {
				'packages/shared/src/database.ts':
					"import { DatabaseService as Service } from '@turystack/nestjs-database'\n\ntype Db = Service\nexport type { Db }",
			},
		},
	},
	{
		id: 'database-service-scope',
		name: 'P2: the whole database package re-exported, or its namespace',
		pair: {
			clean: {
				'domains/order/src/support/index.ts':
					"export * from './order.database.js'\nexport * as events from '@turystack/nestjs-events'",
			},
			dirty: {
				'domains/billing/src/support/index.ts':
					"export * as ndb from '@turystack/nestjs-database'",
				'domains/order/src/support/index.ts':
					"export * from '@turystack/nestjs-database'",
			},
		},
	},
	{
		id: 'database-service-scope',
		name: 'P2: a namespace binding handed on, a subclass exported, a member in an operation',
		pair: {
			clean: {
				'domains/order/src/use-cases/cancel-order/cancel-order.ts':
					'// ndb.DatabaseService is the door this law closes\nexport class CancelOrderUseCase {}',
				'packages/shared/src/health.ts':
					"import * as ndb from '@turystack/nestjs-database'\n\nexport const ping = (database: ndb.DatabaseService) => database.raw(sql`select 1`)",
			},
			dirty: {
				'domains/order/src/use-cases/cancel-order/cancel-order.ts':
					"export class CancelOrderUseCase {\n  async execute() {\n    const service = this.moduleRef.get((await import('@turystack/nestjs-database')).DatabaseService)\n  }\n}",
				'packages/shared/src/database.ts':
					"import * as ndb from '@turystack/nestjs-database'\n\nconst db = ndb\nexport { db }",
				'packages/shared/src/scoped.ts':
					"import ndb = require('@turystack/nestjs-database')\n\nexport class ScopedDatabase extends ndb.DatabaseService {}",
			},
		},
	},
	{
		id: 'soft-delete-filter',
		name: 'P2-5: deleted_at in the database package, registered without softDelete',
		pair: {
			clean: {
				[DATABASE_SCHEMA]: SCHEMA_WITH_SOFT_DELETE,
				[TABLES]:
					"export const orderTables = defineDatabaseTables(databaseSchema, {\n  order_item: {},\n  order: {\n    entity: Order,\n    softDelete: 'deleted_at',\n  },\n})",
			},
			dirty: {
				[DATABASE_SCHEMA]: SCHEMA_WITH_SOFT_DELETE,
				[TABLES]:
					'export const orderTables = defineDatabaseTables(databaseSchema, {\n  order_item: {},\n  order: {\n    entity: Order,\n  },\n})',
			},
		},
	},
	{
		id: 'test-file-placement',
		name: 'a rule across several contracts sits in contract/tests, a parallel tree still does not',
		pair: {
			clean: {
				'apps/api/src/contract/tests/order/refusals-by-shape.test.ts': '',
				'apps/api/src/contract/tests/reader-scopes.test.ts': '',
			},
			dirty: {
				'apps/api/src/notifications/tests/topics.test.ts': '',
			},
		},
	},
	{
		id: 'webhook-signature',
		name: 'the module of the webhooks audience lists the receivers, a controller in it is one',
		pair: {
			clean: {
				'apps/api/src/modules/audiences/webhooks.module.ts':
					'@Module({ controllers: [StripeController] })\nexport class WebhooksAudienceModule {}',
			},
			dirty: {
				'apps/api/src/modules/audiences/webhooks.module.ts':
					"@Controller('webhooks')\nclass StripeController { @Post() handle(body) { return body } }\n@Module({ controllers: [StripeController] })\nexport class WebhooksAudienceModule {}",
			},
		},
	},
	{
		id: 'webhook-signature',
		name: 'a record of webhooks is no receiver: an entity or a generated SDK named for them',
		pair: {
			clean: {
				'apps/api/src/controllers/backoffice/billing/billing-webhook/billing-webhook.controller.ts':
					'export class C { list() { return [] } }',
				'apps/backoffice/src/~sdk/hooks/useListBillingWebhooks.ts':
					'export function useListBillingWebhooks() { return null }',
				'domains/billing/src/entities/billing-webhook/billing-webhook.entity.ts':
					'export class BillingWebhook { retry() { return this } }',
			},
			dirty: {
				'apps/api/src/controllers/webhooks/billing/stripe/stripe.controller.ts':
					'export class W { handle(body) { return body } }',
				'domains/billing/src/entities/billing-webhook/billing-webhook.entity.ts':
					'export class BillingWebhook { retry() { return this } }',
			},
		},
	},
	{
		id: 'webhook-signature',
		name: 'the blueprint is not the product: a page about webhooks is no webhook',
		pair: {
			clean: {
				'apps/blueprint/content/webhooks/_meta.ts':
					"export default { billing: 'Billing' }",
				'apps/blueprint/content/webhooks/billing/_meta.ts':
					"export default { 'invoice-paid': 'Invoice paid' }",
			},
			dirty: {
				'apps/api/src/controllers/webhooks/stripe.controller.ts':
					'export class W { handle(body) { return body } }',
				'apps/blueprint/content/webhooks/_meta.ts':
					"export default { billing: 'Billing' }",
			},
		},
	},
	{
		id: 'kebab-case',
		name: "the blueprint is not the product: Nextra's _meta.tsx is its own name",
		pair: {
			clean: {
				'apps/blueprint/content/api-reference/console/invitation/_meta.tsx':
					'export default {}',
			},
			dirty: {
				'apps/blueprint/content/api-reference/console/invitation/_meta.tsx':
					'export default {}',
				'apps/web/src/components/order-card/OrderCard.tsx':
					'export const OrderCard = () => null',
			},
		},
	},
	{
		id: 'no-fetch-outside-client',
		name: "an operation of the generated SDK is called by its own .fetch, the browser's by window's",
		pair: {
			clean: {
				'apps/console/src/features/orders/use-order-cancel.ts':
					'await cancelOrder.fetch({ order_id: orderId })',
			},
			dirty: {
				'apps/console/src/features/orders/use-order-cancel.ts':
					"await window.fetch('/orders/ord_1:cancel')",
			},
		},
	},
	{
		id: 'bundle-budget',
		name: 'once one app builds with webBuild, a neighbour with its own size-limit file is measured another way',
		pair: {
			clean: {
				'apps/backoffice/vite.config.ts':
					'export default { plugins: [webBuild({ budget: { firstLoad: 310, page: 540 } })] }',
				'apps/console/vite.config.ts':
					'export default { plugins: [webBuild({ budget: { firstLoad: 330, page: 900 } })] }',
			},
			dirty: {
				'apps/backoffice/.size-limit.json':
					'[{ "path": "dist/assets/*.js", "limit": "250 kB" }]',
				'apps/backoffice/vite.config.ts': 'export default {}',
				'apps/console/vite.config.ts':
					'export default { plugins: [webBuild({ budget: { firstLoad: 330, page: 900 } })] }',
			},
		},
	},
	{
		id: 'model-enum-case',
		name: 'a value of the generated SDK repeats the contract, where it is read',
		pair: {
			clean: {
				'apps/console/src/~sdk/order/list-orders.schema.ts':
					"export const orderStatusSchema = z.enum(['inProgress'])",
				'domains/order/src/entities/order/order.schema.ts':
					"export const orderStatusSchema = z.enum(['in_progress'])",
			},
			dirty: {
				'domains/order/src/entities/order/order.schema.ts':
					"export const orderStatusSchema = z.enum(['inProgress'])",
			},
		},
	},
	{
		id: 'no-fetch-outside-client',
		name: 'the client Kubb bundles into ~sdk is the transport, not a call site',
		pair: {
			clean: {
				'apps/console/src/~sdk/.kubb/fetch.ts':
					'export const axiosInstance = axios.create(getConfig())',
			},
			dirty: {
				'apps/console/src/~sdk/.kubb/fetch.ts':
					'export const axiosInstance = axios.create(getConfig())',
				'apps/console/src/features/roles/use-roles.ts':
					"await axios.get('/roles')",
			},
		},
	},
	{
		id: 'no-fetch-outside-client',
		name: "a call through Kubb's axiosInstance skips the generated clients",
		pair: {
			clean: {
				'apps/console/src/~sdk/.kubb/fetch.ts':
					'return axiosInstance.request(mergeConfig(getConfig(), config))',
			},
			dirty: {
				'apps/console/src/~sdk/.kubb/fetch.ts':
					'return axiosInstance.request(mergeConfig(getConfig(), config))',
				'apps/console/src/features/roles/use-role.ts':
					"await axiosInstance.get('/roles/1')",
			},
		},
	},
	{
		id: 'no-fetch-outside-client',
		name: "the blueprint is not the product: its sign-in posts to the blueprint's own route",
		pair: {
			clean: {
				'apps/blueprint/src/app/sign-in/code-input.tsx':
					"await fetch('/api/sign-in', { method: 'POST' })",
			},
			dirty: {
				'apps/blueprint/src/app/sign-in/code-input.tsx':
					"await fetch('/api/sign-in', { method: 'POST' })",
				'apps/web/src/features/orders/use-orders.ts': "await fetch('/orders')",
			},
		},
	},
	{
		id: 'sdk-shadow',
		name: "the blueprint is not the product: /api there is the blueprint's route handler",
		pair: {
			clean: {
				'apps/blueprint/src/app/sign-in/code-input.tsx':
					"await fetch('/api/sign-in', { method: 'POST' })",
			},
			dirty: {
				'apps/blueprint/src/app/sign-in/code-input.tsx':
					"await fetch('/api/sign-in', { method: 'POST' })",
				'apps/web/src/features/orders/cancel.ts':
					"await fetch('/api/v1/app/orders')",
			},
		},
	},
	{
		id: 'soft-delete-filter',
		name: 'P2-5: deleted_at in the database package, registered without softDelete',
		pair: {
			clean: {
				[DATABASE_SCHEMA]: SCHEMA_WITH_SOFT_DELETE,
				[TABLES]:
					"export const orderTables = defineDatabaseTables(databaseSchema, {\n  order_item: {},\n  order: {\n    entity: Order,\n    softDelete: 'deleted_at',\n  },\n})",
			},
			dirty: {
				[DATABASE_SCHEMA]: SCHEMA_WITH_SOFT_DELETE,
				[TABLES]:
					'export const orderTables = defineDatabaseTables(databaseSchema, {\n  order_item: {},\n  order: {\n    entity: Order,\n  },\n})',
			},
		},
	},
	{
		id: 'webhook-signature',
		name: 'the blueprint is not the product: a page about webhooks is no webhook',
		pair: {
			clean: {
				'apps/blueprint/content/webhooks/_meta.ts':
					"export default { billing: 'Billing' }",
				'apps/blueprint/content/webhooks/billing/_meta.ts':
					"export default { 'invoice-paid': 'Invoice paid' }",
			},
			dirty: {
				'apps/api/src/controllers/webhooks/stripe.controller.ts':
					'export class W { handle(body) { return body } }',
				'apps/blueprint/content/webhooks/_meta.ts':
					"export default { billing: 'Billing' }",
			},
		},
	},
	{
		id: 'kebab-case',
		name: "the blueprint is not the product: Nextra's _meta.tsx is its own name",
		pair: {
			clean: {
				'apps/blueprint/content/api-reference/console/invitation/_meta.tsx':
					'export default {}',
			},
			dirty: {
				'apps/blueprint/content/api-reference/console/invitation/_meta.tsx':
					'export default {}',
				'apps/web/src/components/order-card/OrderCard.tsx':
					'export const OrderCard = () => null',
			},
		},
	},
	{
		id: 'no-fetch-outside-client',
		name: 'the client Kubb bundles into ~sdk is the transport, not a call site',
		pair: {
			clean: {
				'apps/console/src/~sdk/.kubb/fetch.ts':
					'export const axiosInstance = axios.create(getConfig())',
			},
			dirty: {
				'apps/console/src/~sdk/.kubb/fetch.ts':
					'export const axiosInstance = axios.create(getConfig())',
				'apps/console/src/features/roles/use-roles.ts':
					"await axios.get('/roles')",
			},
		},
	},
	{
		id: 'no-fetch-outside-client',
		name: "a call through Kubb's axiosInstance skips the generated clients",
		pair: {
			clean: {
				'apps/console/src/~sdk/.kubb/fetch.ts':
					'return axiosInstance.request(mergeConfig(getConfig(), config))',
			},
			dirty: {
				'apps/console/src/~sdk/.kubb/fetch.ts':
					'return axiosInstance.request(mergeConfig(getConfig(), config))',
				'apps/console/src/features/roles/use-role.ts':
					"await axiosInstance.get('/roles/1')",
			},
		},
	},
	{
		id: 'no-fetch-outside-client',
		name: "the blueprint is not the product: its sign-in posts to the blueprint's own route",
		pair: {
			clean: {
				'apps/blueprint/src/app/sign-in/code-input.tsx':
					"await fetch('/api/sign-in', { method: 'POST' })",
			},
			dirty: {
				'apps/blueprint/src/app/sign-in/code-input.tsx':
					"await fetch('/api/sign-in', { method: 'POST' })",
				'apps/web/src/features/orders/use-orders.ts': "await fetch('/orders')",
			},
		},
	},
	{
		id: 'sdk-shadow',
		name: "the blueprint is not the product: /api there is the blueprint's route handler",
		pair: {
			clean: {
				'apps/blueprint/src/app/sign-in/code-input.tsx':
					"await fetch('/api/sign-in', { method: 'POST' })",
			},
			dirty: {
				'apps/blueprint/src/app/sign-in/code-input.tsx':
					"await fetch('/api/sign-in', { method: 'POST' })",
				'apps/web/src/features/orders/cancel.ts':
					"await fetch('/api/v1/app/orders')",
			},
		},
	},
	{
		id: 'soft-delete-filter',
		name: 'P2-5: deleted_at in the database package, registered by no domain',
		pair: {
			clean: {
				[DATABASE_SCHEMA]: SCHEMA_WITH_SOFT_DELETE,
				'domains/sales/src/database.tables.ts':
					"export const salesTables = defineDatabaseTables(databaseSchema, {\n  // order: { softDelete: 'deleted_at' } moved to the order domain\n  order: { softDelete: 'deleted_at' },\n})",
			},
			dirty: {
				[DATABASE_SCHEMA]: SCHEMA_WITH_SOFT_DELETE,
				[TABLES]:
					"export const orderTables = defineDatabaseTables(databaseSchema, {\n  order_item: {},\n  // order: { softDelete: 'deleted_at' },\n})",
			},
		},
	},
	{
		id: 'variant-union-parity',
		name: 'STY-3: defaultVariants before variants is not the size axis',
		pair: {
			clean: {
				'src/components/card/card.styles.ts':
					"export const styles = tv({\n  slots: { root: 'card' },\n  defaultVariants: {\n    size: 'md',\n    variant: 'outlined',\n  },\n  variants: {\n    size: {\n      lg: { root: 'p-8' },\n      md: {},\n      sm: {},\n    },\n    variant: {\n      outlined: {},\n      plain: {},\n    },\n  },\n})",
				'src/components/card/card.types.ts':
					"export type CardSize = 'sm' | 'md' | 'lg'\nexport type CardVariant = 'outlined' | 'plain'",
			},
			dirty: {
				'src/components/card/card.styles.ts':
					"export const styles = tv({\n  slots: { root: 'card' },\n  defaultVariants: {\n    size: 'md',\n    variant: 'outlined',\n  },\n  variants: {\n    size: {\n      lg: {},\n      md: {},\n      sm: {},\n    },\n    variant: {\n      outlined: {},\n      plain: {},\n    },\n  },\n})",
				'src/components/card/card.types.ts':
					"export type CardSize = 'sm' | 'md'\nexport type CardVariant = 'outlined' | 'plain'",
			},
		},
	},
	{
		id: 'screen-model-no-request',
		name: 'COM-12: a Swift facade constructed with `=` and then called',
		pair: {
			clean: SCREEN_MODEL_CLEAN,
			dirty: {
				...SCREEN_MODEL_CLEAN,
				[SWIFT_SCREEN_MODEL]:
					'import CustomerApi\n@Observable final class ProfileScreenModel {\n  func load(url: URL) async throws {\n    let api = CustomerApi(configuration: .init(baseURL: url))\n    _ = try await api.profile.read()\n  }\n}',
			},
		},
	},
	{
		id: 'screen-model-no-request',
		name: "COM-12: native-molda's HTTPClient held in Swift",
		pair: {
			clean: SCREEN_MODEL_CLEAN,
			dirty: {
				...SCREEN_MODEL_CLEAN,
				[SWIFT_SCREEN_MODEL]:
					'import MoldaRuntime\n@Observable final class ProfileScreenModel { let client: HTTPClient }',
			},
		},
	},
	{
		id: 'screen-model-no-request',
		name: 'COM-12: a URLSessionTransport in Swift',
		pair: {
			clean: SCREEN_MODEL_CLEAN,
			dirty: {
				...SCREEN_MODEL_CLEAN,
				[SWIFT_SCREEN_MODEL]:
					'import MoldaRuntime\nfinal class ProfileScreenModel { let transport = URLSessionTransport() }',
			},
		},
	},
	{
		id: 'screen-model-no-request',
		name: "COM-12: native-molda's HttpClient and KtorHttpTransport in Kotlin",
		pair: {
			clean: SCREEN_MODEL_CLEAN,
			dirty: {
				...SCREEN_MODEL_CLEAN,
				[KOTLIN_SCREEN_MODEL]:
					'package com.acme.customer.features.profile.models\n\nclass ProfileScreenModel(private val client: HttpClient) { val transport = KtorHttpTransport() }',
			},
		},
	},
	{
		id: 'screen-model-no-request',
		name: 'COM-12: a Ktor package whose path holds an api segment is Ktor, not the SDK',
		pair: {
			clean: SCREEN_MODEL_CLEAN,
			dirty: {
				...SCREEN_MODEL_CLEAN,
				[KOTLIN_SCREEN_MODEL]:
					'package com.acme.customer.features.profile.models\n\nimport io.ktor.client.plugins.api.createClientPlugin\n\nclass ProfileScreenModel',
			},
		},
	},
	{
		id: 'mobile-ui-no-request',
		name: 'STR-10: Play services is not the SDK; Ktor under an api segment still is a door',
		pair: {
			clean: {
				...MOBILE_UI_CLEAN,
				[MOBILE_UI_KOTLIN_COMPONENT]:
					'package com.acme.mobileui.features.account.components\n\nimport com.google.android.gms.common.api.ApiException\nimport com.turystack.nativeui.TuryCard\n\nfun UserNameSetting(name: String, onSubmit: suspend (String) -> Unit) {}',
			},
			dirty: {
				...MOBILE_UI_CLEAN,
				[MOBILE_UI_KOTLIN_COMPONENT]:
					'package com.acme.mobileui.features.account.components\n\nimport io.ktor.client.plugins.api.createClientPlugin\n\nfun UserNameSetting(name: String, onSubmit: suspend (String) -> Unit) {}',
			},
		},
	},
	{
		id: 'mobile-ui-no-request',
		name: 'STR-10: OkHttp written by its full name in Kotlin, no import',
		pair: {
			clean: MOBILE_UI_CLEAN,
			dirty: {
				...MOBILE_UI_CLEAN,
				[MOBILE_UI_KOTLIN_COMPONENT]:
					'package com.acme.mobileui.features.account.components\n\nfun load() = okhttp3.OkHttpClient().newCall(request).execute()',
			},
		},
	},
	{
		id: 'mobile-ui-no-request',
		name: 'STR-10: java.net.URL(…).readText() by its full name in Kotlin',
		pair: {
			clean: MOBILE_UI_CLEAN,
			dirty: {
				...MOBILE_UI_CLEAN,
				[MOBILE_UI_KOTLIN_COMPONENT]:
					'package com.acme.mobileui.features.account.components\n\nfun load() = java.net.URL("https://example.com/profile").readText()',
			},
		},
	},
	{
		id: 'mobile-ui-no-request',
		name: 'STR-10: Data(contentsOf:) of a URL in Swift',
		pair: {
			clean: MOBILE_UI_CLEAN,
			dirty: {
				...MOBILE_UI_CLEAN,
				[MOBILE_UI_SWIFT_COMPONENT]:
					'import Foundation\nlet data = try Data(contentsOf: URL(string: "https://example.com/profile")!)',
			},
		},
	},
	{
		id: 'data-outcome',
		name: 'UST-10: a read through useQuery over the generated query options',
		pair: {
			clean: {
				'src/features/roles/components/role-form/role-form.tsx':
					"import { useQuery } from '@tanstack/react-query'\nimport { getConsolePermissionsQueryOptions } from '@/~sdk/hooks'\nconst permissions = useDataOutcome({\n  query: useQuery(getConsolePermissionsQueryOptions()),\n  select: (page) => page.data,\n})\n",
			},
			dirty: {
				'src/features/roles/components/role-form/role-form.tsx':
					"import { useQuery } from '@tanstack/react-query'\nimport { getConsolePermissionsQueryOptions } from '@/~sdk/hooks'\nconst { data, isPending } = useQuery(getConsolePermissionsQueryOptions())\n",
			},
		},
	},
	{
		id: 'data-outcome',
		name: 'UST-10: the options spread into useSuspenseQuery, the SDK in double quotes',
		pair: {
			clean: {
				'src/features/roles/components/role-sheet/role-sheet.tsx':
					'import { useSuspenseQuery } from "@tanstack/react-query"\nimport { getConsoleRolesRoleIdQueryOptions } from "@/~sdk/hooks"\nconst role = useDataOutcome({ query: useSuspenseQuery({ ...getConsoleRolesRoleIdQueryOptions(roleId), select: (role) => role }) })\n',
			},
			dirty: {
				'src/features/roles/components/role-sheet/role-sheet.tsx':
					'import { useSuspenseQuery } from "@tanstack/react-query"\nimport { getConsoleRolesRoleIdQueryOptions } from "@/~sdk/hooks"\n// useDataOutcome later\nconst { data } = useSuspenseQuery({ ...getConsoleRolesRoleIdQueryOptions(roleId), select: (role) => role })\n',
			},
		},
	},
	{
		id: 'data-outcome',
		name: 'UST-10: options built by hand around an SDK function',
		pair: {
			clean: {
				'src/features/invitation/components/invitation-acceptance/invitation-acceptance.tsx':
					"import { queryOptions, useQuery } from '@tanstack/react-query'\nimport { getAuthInvitations } from '@/~sdk/clients'\nimport type { InvitationPreview } from '@/~sdk/types'\nconst outcome = useDataOutcome<InvitationPreview>({ query: useQuery(queryOptions({ queryFn: () => getAuthInvitations(token), queryKey: ['invitation', token] })) })\n",
				'src/features/sign-up/components/user-sign-up-form/user-sign-up-form.tsx':
					"import { useQuery } from '@tanstack/react-query'\nimport { transactionQuery } from '@acme/oauth-clients/react'\nimport type { SignUp } from '@/~sdk/types'\nconst transaction = useQuery(transactionQuery(transactionId) as SignUp)\n",
			},
			dirty: {
				'src/features/invitation/components/invitation-acceptance/invitation-acceptance.tsx':
					"import { queryOptions, useQuery } from '@tanstack/react-query'\nimport { getAuthInvitations } from '@/~sdk/clients'\nconst { data, isPending } = useQuery(queryOptions({ queryFn: () => getAuthInvitations(token), queryKey: ['invitation', token] }))\n",
			},
		},
	},
	{
		id: 'data-outcome',
		name: 'UST-10: a list read page after page derives its outcome with useInfiniteDataOutcome',
		pair: {
			clean: {
				'src/features/account/hooks/use-user-security/use-user-security.ts':
					"import { useInfiniteQuery } from '@tanstack/react-query'\nimport { listSessions } from '@/~sdk/clients'\nconst sessions = useInfiniteDataOutcome({ query: useInfiniteQuery({ queryFn: () => listSessions({}), queryKey: ['sessions'] }), select: (pages) => pages })\n",
			},
			dirty: {
				'src/features/account/hooks/use-user-security/use-user-security.ts':
					"import { useInfiniteQuery } from '@tanstack/react-query'\nimport { listSessions } from '@/~sdk/clients'\nconst { data } = useInfiniteQuery({ queryFn: () => listSessions({}), queryKey: ['sessions'] })\n",
			},
		},
	},
	{
		id: 'docs-glossary',
		name: 'DOC-13: an Evitar list joined by a semicolon, ou, or a sentence after it',
		pair: {
			clean: {
				...DOCS_SITE,
				[`${DOCS}/overview/index.mdx`]:
					'---\ntitle: Overview\ndescription: O que a loja é\n---\n\n## Glossário\n\n**Organização** — quem contrata a loja.\n\nEvitar: empresa, tenant.\n',
			},
			dirty: {
				...DOCS_SITE,
				[`${DOCS}/overview/index.mdx`]:
					'---\ntitle: Overview\ndescription: O que a loja é\n---\n\n## Glossário\n\n**Organização** — quem contrata a loja.\n\nEvitar: empresa; tenant.\n\n**Membro** — uma pessoa.\n\nEvitar: usuário ou colaborador.\n\n**Pedido** — o que se compra.\n\nEvitar: compra. Ver também: membro.\n',
			},
		},
	},
	{
		id: 'docs-glossary',
		name: 'DOC-13: a glossary heading with an anchor, without the accent or one level down',
		pair: {
			clean: {
				...DOCS_SITE,
				[`${DOCS}/overview/index.mdx`]:
					'---\ntitle: Overview\ndescription: O que a loja é\n---\n\n## Glossário\n\n**Organização** — quem contrata a loja.\n\nEvitar: empresa.\n',
			},
			dirty: {
				...DOCS_SITE,
				[`${DOCS}/overview/index.mdx`]:
					'---\ntitle: Overview\ndescription: O que a loja é\n---\n\n## Glossário {#glossario}\n\n**Organização** — quem contrata a loja.\n\nEvitar: empresa.\n\n## Glossario\n\n### Glossário\n',
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: 'STR-10: a component importing src/client, exempt only inside it',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]:
					"import { createQueryClient } from '@/client/query-client.js'",
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: "STR-10: the browser's XMLHttpRequest, sendBeacon and WebSocket",
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]:
					"export const a = () => new XMLHttpRequest()\nexport const b = () => navigator.sendBeacon('/api/v1/x', body)\nexport const c = () => new WebSocket(url)",
			},
		},
	},
	{
		id: 'web-ui-no-request',
		name: 'STR-10: swr and ky',
		pair: {
			clean: WEB_UI_CLEAN,
			dirty: {
				...WEB_UI_CLEAN,
				[WEB_UI_COMPONENT]: "import useSWR from 'swr'\nimport ky from 'ky'",
			},
		},
	},
	{
		id: 'harness-from-react-testing',
		name: 'TST-8: a namespace import of Testing Library and its /pure subpath',
		pair: {
			clean: {
				'apps/console/package.json': '{}',
				'apps/console/src/features/a/a.test.tsx':
					"import { screen } from '@testing-library/react/pure'\nimport { renderWithProviders } from '@turystack/react-testing'",
				'apps/console/vitest.setup.ts':
					"import { configureTestHarness } from '@turystack/react-testing'",
			},
			dirty: {
				'apps/console/package.json': '{}',
				'apps/console/src/features/a/a.test.tsx':
					"import * as rtl from '@testing-library/react'\nrtl.render(<A />)",
				'apps/console/src/features/b/b.test.tsx':
					"import { render } from '@testing-library/react/pure'",
				'apps/console/vitest.setup.ts':
					"import { configureTestHarness } from '@turystack/react-testing'",
			},
		},
	},
	{
		id: 'no-duplicate-across-apps',
		name: 'STR-8: a multi-line export … from barrel is a barrel',
		pair: {
			clean: {
				'apps/console/src/features/account/index.ts':
					"export {\n  UserNameSetting,\n  UserSessionList,\n} from './components'\nexport type { UserNameSettingProps } from './types'",
				'apps/customer/src/features/account/index.ts':
					"export {\n  UserNameSetting,\n  UserSessionList,\n} from './components'\nexport type { UserNameSettingProps } from './types'",
			},
			dirty: {
				'apps/console/src/features/account/index.ts':
					"export {\n  UserNameSetting,\n} from './components'\nexport const accountRoute = '/account'\nexport const accountTitle = 'Account'",
				'apps/customer/src/features/account/index.ts':
					"export {\n  UserNameSetting,\n} from './components'\nexport const accountRoute = '/account'\nexport const accountTitle = 'Account'",
			},
		},
	},
	{
		id: 'event-identifier-from-fact',
		name: 'nestjs-notifications: notificationService.send takes its identifier from the fact',
		pair: {
			clean: {
				'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
					'export class CreateOtpUseCase {\n  async execute(input: CreateOtpInput) {\n    this.notificationService.send(codeRequested, { identifier: eventIdentifier(created.otp_id), payload: { code }, recipients: { locale: input.locale, phone: input.phone } })\n  }\n}',
			},
			dirty: {
				'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
					'export class CreateOtpUseCase {\n  async execute(input: CreateOtpInput) {\n    this.notificationService.send(codeRequested, { identifier: randomUUID(), payload: { code }, recipients: { locale: input.locale, phone: input.phone } })\n  }\n}',
			},
		},
	},
	{
		id: 'email-through-publish',
		name: 'nestjs-notifications: an operation sends its topic with notificationService.send, never a template',
		pair: {
			clean: {
				'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
					"import { codeRequested } from '@/notifications/code-requested.topic.js'\nexport class CreateOtpUseCase { async execute() { this.notificationService.send(codeRequested, { identifier, payload: {}, recipients: { locale: 'en', phone: '5511987654321' } }) } }",
			},
			dirty: {
				'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
					"import { codeWhatsApp } from '@/notifications/whatsapp/code.whatsapp.js'\nexport class CreateOtpUseCase { async execute() { this.notificationService.send(codeRequested, { identifier, payload: {}, recipients: { locale: 'en', phone: '5511987654321' } }) } }",
			},
		},
	},
	{
		id: 'no-inline-email-send',
		name: 'nestjs-notifications: notificationService.send awaited in a use-case',
		pair: {
			clean: {
				'apps/workers/src/notifications/send.handler.ts':
					'await this.channels.send(t, {})',
				'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
					'this.notificationService.send(codeRequested, {})',
			},
			dirty: {
				'domains/iam/src/use-cases/otp/create-otp/create-otp.use-case.ts':
					'await this.notificationService.send(codeRequested, {})',
			},
		},
	},
	{
		id: 'infra-email-pipeline',
		name: 'nestjs-notifications: NotificationRequested has its worker, the NotificationHandler',
		pair: {
			clean: {
				'apps/api/package.json':
					'{ "dependencies": { "@turystack/nestjs-notifications": "x" } }',
				'apps/workers/src/notifications/send-notification.handler.ts':
					"@Handler('eventbridge-sqs', { event: NotificationRequested })\nclass SendNotificationHandler extends NotificationHandler {}",
				'infra/infra.ts':
					"export default defineInfra({ workers: workers({ app: 'workers' }) })",
			},
			dirty: {
				'apps/api/package.json':
					'{ "dependencies": { "@turystack/nestjs-notifications": "x" } }',
				'apps/workers/src/notifications/send-notification.handler.ts':
					"@Handler('eventbridge-sqs', { event: OrderCancelled })\nclass SendNotificationHandler extends NotificationHandler {}",
				'infra/infra.ts':
					"export default defineInfra({ workers: workers({ app: 'workers' }) })",
			},
		},
	},
	{
		id: 'email-layout',
		name: "nestjs-notifications: NotificationsModule.forRoot's email.layout carries the brand and the stage",
		pair: {
			clean: {
				'apps/api/src/app.module.ts':
					"NotificationsModule.forRoot((config) => ({\n  email: {\n    layout: {\n      brand: emailBrand(config.get('AUTH_APP_URL')),\n      stage: config.get('STAGE'),\n    },\n  },\n  topics: iamTopics,\n}))\n",
			},
			dirty: {
				'apps/api/src/app.module.ts':
					'NotificationsModule.forRoot((config) => ({\n  topics: iamTopics,\n}))\n',
			},
		},
	},
	{
		id: 'email-template-jsx',
		name: "an e-mail folder left in a domain at src/emails/, outside the domain's notifications",
		pair: {
			clean: {
				'domains/iam/src/notifications/emails/code.email.test.tsx':
					"it('renders', () => {})",
				'domains/iam/src/notifications/emails/code.email.tsx':
					"export const codeEmail = defineEmail({ id: 'iam.code', render: (t) => <p>{t('a')}</p> })",
			},
			dirty: {
				'domains/iam/src/emails/code.email.tsx':
					"export const codeEmail = defineEmail({ id: 'iam.code', render: (t) => <p>{t('a')}</p> })",
			},
		},
	},
	{
		id: 'email-template-jsx',
		name: 'a template left in the shared templates package',
		pair: {
			clean: {
				'domains/iam/src/notifications/whatsapp/code.whatsapp.test.ts':
					"it('renders', () => {})",
				'domains/iam/src/notifications/whatsapp/code.whatsapp.ts':
					"export const codeWhatsApp = defineWhatsAppAuthentication({ id: 'iam.code', name: 'sign_in_code', code: (p) => p.code })",
			},
			dirty: {
				'packages/messaging-templates/src/whatsapp/iam/code.whatsapp.ts':
					"export const codeWhatsApp = defineWhatsAppAuthentication({ id: 'iam.code', name: 'sign_in_code', code: (p) => p.code })",
			},
		},
	},
	{
		id: 'email-template-jsx',
		name: 'a file in notifications/whatsapp/ that is no WhatsApp template',
		pair: {
			clean: {
				'domains/iam/src/notifications/whatsapp/code.whatsapp.test.ts':
					"it('renders', () => {})",
			},
			dirty: {
				'domains/iam/src/notifications/whatsapp/code.helpers.ts':
					'export const pad = (code: string) => code',
			},
		},
	},
	{
		id: 'email-template-jsx',
		name: "a domain importing another domain's topic",
		pair: {
			clean: {
				'domains/billing/package.json': '{"name":"@acme/billing"}',
				'domains/billing/src/use-cases/invoice/pay-invoice/pay-invoice.use-case.ts':
					"import { invoicePaid } from '@/notifications/invoice-paid.topic.js'\nexport class PayInvoiceUseCase {}",
				'domains/iam/package.json': '{"name":"@acme/iam"}',
			},
			dirty: {
				'domains/billing/package.json': '{"name":"@acme/billing"}',
				'domains/billing/src/use-cases/invoice/pay-invoice/pay-invoice.use-case.ts':
					"import { codeRequested } from '@acme/iam/notifications/code-requested.topic.js'\nexport class PayInvoiceUseCase {}",
				'domains/iam/package.json': '{"name":"@acme/iam"}',
			},
		},
	},
	{
		id: 'correlation',
		name: 'an entry point is a file named main/server/app/bootstrap, never whatsapp.ts',
		pair: {
			clean: {
				// `whatsapp.ts` ends in `app.ts` but is no entry point.
				'apps/workers/src/whatsapp/whatsapp.ts':
					'export const whatsapp = { channel: 1 }\n',
				'src/main.ts': 'app.use(correlationId())\napp.listen(3000)',
			},
			dirty: {
				'apps/workers/src/whatsapp/whatsapp.ts':
					'export const whatsapp = { channel: 1 }\n',
				'src/app.ts': 'const app = create()\napp.listen(3000)',
			},
		},
	},
	{
		id: 'handler-placement',
		name: 'the worker of nestjs-notifications sits in src/notifications/',
		pair: {
			clean: {
				'apps/workers/src/notifications/send-notification.handler.ts':
					'class SendNotificationHandler extends NotificationHandler {}',
			},
			dirty: {
				'apps/workers/src/notifications/send-notification.handler.ts':
					'class SendNotificationHandler extends NotificationHandler {}',
				// a folder no library and no domain answers to
				'apps/workers/src/sms/send-sms.handler.ts': 'class SendSmsHandler {}',
			},
		},
	},
	{
		id: 'handler-placement',
		name: 'a consumer under schedulers/ — its trigger is not the clock',
		pair: {
			clean: {
				'apps/workers/src/domains/order/schedulers/expire-orders.handler.ts':
					"// @Handler('eventbridge') was the old trigger\n@Handler(`schedule`)\nclass ExpireOrdersHandler {}",
				'domains/order/package.json': '{"name":"@acme/order"}',
			},
			dirty: {
				'apps/workers/src/domains/order/schedulers/confirm-payment.handler.ts':
					"@Handler('eventbridge', { event: PaymentSucceeded })\nclass ConfirmPaymentHandler {}",
				'domains/order/package.json': '{"name":"@acme/order"}',
			},
		},
	},
	{
		id: 'handler-schema',
		name: 'the nestjs-notifications worker parses in the library; a plain handler still owes its parse',
		pair: {
			clean: {
				'src/notifications/send-notification.handler.ts':
					"@Handler('eventbridge-sqs', { event: NotificationRequested })\nclass S extends NotificationHandler {}",
			},
			dirty: {
				// a look-alike base the library does not ship parses nothing
				'src/notifications/notify.handler.ts':
					"@Handler('eventbridge-sqs', { allEvents: true })\nclass N extends NotificationNotifier { run(m) { return m } }",
				'src/notifications/send-notification.handler.ts':
					"@Handler('eventbridge-sqs', { event: NotificationRequested })\nclass S extends NotificationHandler {}",
			},
		},
	},
	{
		id: 'email-layout',
		name: 'a NotificationsModule whose topics send no e-mail owes no layout; one with an e-mail topic does',
		pair: {
			clean: {
				'apps/api/src/app.module.ts':
					"NotificationsModule.forRoot((config) => ({\n  topics: iamTopics,\n  whatsapp: { delivery: config.get('WHATSAPP_DELIVERY') },\n}))\n",
				'domains/iam/src/notifications/code-requested.topic.ts':
					"export const codeRequested = defineTopic({ id: 'iam.code_requested', category: 'iam', mandatory: true, payload, channels: { whatsapp: { template: codeWhatsApp } } })\n",
				'domains/iam/src/notifications/iam.topics.ts':
					'export const iamTopics = [codeRequested]\n',
			},
			dirty: {
				'apps/api/src/app.module.ts':
					"NotificationsModule.forRoot((config) => ({\n  topics: iamTopics,\n  whatsapp: { delivery: config.get('WHATSAPP_DELIVERY') },\n}))\n",
				'domains/iam/src/notifications/code-requested.topic.ts':
					"export const codeRequested = defineTopic({ id: 'iam.code_requested', category: 'iam', mandatory: true, payload, channels: { whatsapp: { template: codeWhatsApp } } })\n",
				'domains/iam/src/notifications/iam.topics.ts':
					'export const iamTopics = [codeRequested, invitationCreated]\n',
				'domains/iam/src/notifications/invitation-created.topic.ts':
					"export const invitationCreated = defineTopic({ id: 'iam.invitation_created', category: 'iam', mandatory: true, payload, channels: { email: { template: inviteEmail } } })\n",
			},
		},
	},
	{
		id: 'operation-composition',
		name: 'ARC-LAY-9: an orchestrator injecting a port, a repository or a publisher',
		pair: {
			clean: {
				[ORCHESTRATOR]:
					'export class CheckoutOrchestrator {\n  constructor(\n    private readonly createOrderUseCase: CreateOrderUseCase,\n    private readonly chargeOrderUseCase: ChargeOrderUseCase,\n  ) {}\n}',
			},
			dirty: {
				[ORCHESTRATOR]:
					"import { PublisherService } from '@turystack/nestjs-events'\nexport class CheckoutOrchestrator {\n  constructor(\n    @Inject(PAYMENT_GATEWAY_PORT) private readonly paymentGateway: PaymentGatewayPort,\n    @InjectRepository('order') private readonly orderRepository: Repository<'order'>,\n    private readonly publisherService: PublisherService,\n    private readonly stripeAdapter: StripePaymentGatewayAdapter,\n  ) {}\n}",
			},
		},
	},
	{
		id: 'route-tag-entity',
		name: "the owner's named tags pass; Gear only beside MemberGear",
		pair: {
			clean: {
				'apps/api/src/controllers/member/member/gear/gear.controller.contract.ts':
					"export const routes = [defineRoute({ audience: 'member', method: 'GET', operationId: 'listGears', path: 'gears', tag: 'Gear' }), defineRoute({ audience: 'member', method: 'POST', operationId: 'signUpload', path: 'storage:sign-upload', tag: 'Storage' })]",
				'domains/member/src/entities/member-gear/member-gear.entity.ts':
					'export class MemberGear {}',
			},
			dirty: {
				'apps/api/src/controllers/console/rental/gear/gear.controller.contract.ts':
					"export const routes = [defineRoute({ audience: 'console', method: 'GET', operationId: 'listGears', path: 'gears', tag: 'Gear' })]",
				'domains/rental/src/entities/rental/rental.entity.ts':
					'export class Rental {}',
			},
		},
	},
]

describe('review findings, one pair each', () => {
	for (const { id, name, pair } of SCENARIOS) {
		const check = CHECKS.find((candidate) => candidate.id === id)

		it(`gate:${id} — ${name} — fires on dirty`, async () => {
			expect(check, `${id} is not registered`).toBeDefined()

			const result = await check?.run(contextOf(pair.dirty))

			expect(result?.state, result?.summary).toMatch(/^(?:fail|warn)$/)
			expect(result?.violations.length).toBeGreaterThan(0)
		})

		it(`gate:${id} — ${name} — silent on clean`, async () => {
			const result = await check?.run(contextOf(pair.clean))

			expect(result?.violations.map((violation) => violation.message)).toEqual(
				[],
			)
			expect(result?.state).not.toBe('fail')
		})
	}
})

/**
 * Laws a gate declares and no finding of it ever names — each with the reason.
 * The list is the debt, written down where the converse check above reads it;
 * an entry is removed by making the gate emit the law or by unbinding the law
 * in its skill, never by growing this list to hide a new one.
 */
const DECLARED_NOT_EMITTED: Record<string, Record<string, string>> = {
	'acl-coverage': {
		'ARC-SEC-3':
			'the constitution law CTL-4 expresses; every finding is filed under CTL-4',
	},
	'business-file-tested': {
		'ARC-TST-8':
			'the constitution law TST-19, TST-18, TST-9 and TST-5 express; every finding is filed under the layer law',
	},
	'component-files': {
		'CMP-5': 'no detector for a contract declared inline in the implementation',
	},
	'direct-imports': {
		'ARC-LAY-5': 'the constitution law STR-2 expresses; filed under STR-2',
		'COM-1': 'the same border seen from the component; filed under STR-2',
	},
	'folder-shape': {
		'ARC-TOP-4': 'no detector for an empty zone standing in for a layer',
	},
	'list-search-codec': {
		'ARC-CTR-8': 'the constitution law LST-1/LST-2 express; filed under those',
		'RTE-3': "search-schema's law; filed there",
	},
	'no-fetch-outside-client': {
		'FRM-6': 'a form fetching is filed under API-1, the general law',
	},
	'no-parallel-contract': {
		'USO-2': "a primitive wrapper's parallel contract is filed under COM-5",
	},
	'rule-id-coverage': {
		'BRD-4': 'the board law DLV-16 restates; filed under DLV-16',
	},
	'test-bindings': Object.fromEntries(
		[
			'ACC-1',
			'ACC-7',
			'ACC-8',
			'ARC-IDM-1',
			'ARC-IDM-3',
			'ARC-TST-5',
			'AXS-2',
			'AXS-5',
			'COM-9',
			'PRM-2',
			'PROP-4',
			'TST-2',
			'TST-3',
			'TST-4',
			'UPL-4',
			'UST-8',
			'UST-9',
		].map((rule) => [
			rule,
			'one finding per missing tag, filed under its first law; the message names every law the tag proves',
		]),
	),
	'test-levels': {
		'TST-1': 'the layer law ARC-TST-1 is expressed by; filed under ARC-TST-1',
	},
}

describe('every structural check fires on its own negative fixture', () => {
	for (const check of CHECKS) {
		const pair = PAIRS[check.id]

		if (!pair) {
			continue
		}

		it(`gate:${check.id} fires on the dirty project`, async () => {
			const result = await check.run(
				contextOf(pair.dirty, pair.changedDirty, pair.workingDirectory),
			)

			// `warn` counts as fired: a few checks deliberately warn rather than fail
			// because whether the finding blocks *this* task is the harness's call.
			// What never counts is `pass` or `skipped` — those are the states that
			// would let a broken detector look like a healthy project.
			expect(
				result.state,
				`${check.id} reported ${result.state}: ${result.summary}`,
			).toMatch(/^(?:fail|warn)$/)
			expect(result.violations.length).toBeGreaterThan(0)

			// A finding names a law the gate declares. The skills bind laws to a
			// gate by those declared ids, so a finding under any other id is filed
			// under a law that does not answer for it.
			for (const violation of result.violations) {
				expect(check.rules, `${check.id} reported ${violation.rule}`).toContain(
					violation.rule,
				)
			}

			// And the converse: every law a gate declares is one its dirty project
			// makes it report. A declared id the gate never emits lets a skill bind
			// that law to the gate while no finding can ever name it.
			const emitted = new Set(
				result.violations.map((violation) => violation.rule),
			)
			const owed = check.rules.filter((rule) => {
				const isEmitted = emitted.has(rule)

				if (isEmitted) {
					return false
				}

				return !DECLARED_NOT_EMITTED[check.id]?.[rule]
			})

			expect(owed, `${check.id} never reports`).toEqual([])
		})

		it(`gate:${check.id} passes the clean project`, async () => {
			const result = await check.run(
				contextOf(pair.clean, pair.changedClean, pair.workingDirectory),
			)

			expect(
				result.violations.map((violation) => violation.message),
				`${check.id} should be clean here`,
			).toEqual([])
			expect(result.state).not.toBe('fail')
		})
	}
})

/**
 * A child entity shares its parent's file, schema file and folder. No other
 * gate may read it as a second aggregate: whatever is found with it in the file
 * is found without it too.
 */
describe('a child entity is refused by no gate', () => {
	const [folder] = Object.keys(CAMPAIGN_EVALUATOR)
		.filter((file) => file.endsWith('.entity.ts'))
		.map((file) => file.slice(0, file.lastIndexOf('/')))
	const alone: Project = {
		...CAMPAIGN_EVALUATOR,
		[`${folder}/campaign-evaluator.entity.ts`]:
			CAMPAIGN_EVALUATOR_ENTITY.replace(
				/@Entity\('campaign\.campaign_evaluator_usage'\)[\s\S]*?\n}\n\n/,
				'',
			).replace('  campaignEvaluatorUsageSchema,\n', ''),
		[`${folder}/campaign-evaluator.schema.ts`]: (
			CAMPAIGN_EVALUATOR[`${folder}/campaign-evaluator.schema.ts`] ?? ''
		).replace(/\nexport const campaignEvaluatorUsageSchema[\s\S]*$/, ''),
	}

	it.each(CHECKS.map((check) => check.id))('gate:%s', async (id) => {
		const check = CHECKS.find((one) => one.id === id)
		const messagesOf = async (project: Project) =>
			(await check?.run(contextOf(project)))?.violations.map(
				(violation) => violation.message,
			) ?? []

		const withoutChild = await messagesOf(alone)
		const withChild = await messagesOf(CAMPAIGN_EVALUATOR)

		expect(alone).not.toEqual(CAMPAIGN_EVALUATOR)
		expect(
			withChild.filter((message) => !withoutChild.includes(message)),
		).toEqual([])
	})
})

/**
 * The check on the checks.
 *
 * Every earlier defect in this system was a verifier that passed when it should
 * have failed. A gate added to the registry with no fixture pair is the same
 * shape of hole — it would report `pass` on every project forever and nobody
 * would notice, because passing is what it looks like when it works.
 */
describe('the registry and this file agree', () => {
	it('every registered check has a fixture pair', () => {
		const missing = CHECKS.filter((check) => !PAIRS[check.id]).map(
			(check) => check.id,
		)

		expect(
			missing,
			'add a dirty/clean pair for these before shipping them',
		).toEqual([])
	})

	it('every fixture pair names a registered check', () => {
		const ids = new Set(CHECKS.map((check) => check.id))
		const orphans = Object.keys(PAIRS).filter((id) => !ids.has(id))

		expect(orphans, 'these pairs test nothing').toEqual([])
	})
})
