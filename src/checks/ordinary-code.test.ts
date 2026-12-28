import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import { handlerSchema } from '@/checks/backend-events.js'
import {
	operationComposition,
	routeSchemas,
	schemaMetadata,
} from '@/checks/backend-structure.js'
import { contractClientBoundary } from '@/checks/contract-first.js'
import { realtimeOwner } from '@/checks/contracts.js'
import { controllerReader } from '@/checks/controller-reader.js'
import {
	fieldPlaceholder,
	noHandWrittenFormSchema,
} from '@/checks/derivation.js'
import { noInlineEmailSend } from '@/checks/email-events.js'
import { eventIdentifierFromFact } from '@/checks/event-identifier-from-fact.js'
import { dataOutcome, listSearchCodec } from '@/checks/frontend-structure.js'
import { modelKeyNaming, modelKeyPrefix } from '@/checks/model-naming.js'
import { componentSubject } from '@/checks/naming.js'
import { noLocalTestHelper } from '@/checks/placement.js'
import { controlledPair } from '@/checks/primitives.js'
import { resilienceAtPort, timeoutDeclared } from '@/checks/resilience.js'
import { rowOpensDetails } from '@/checks/row-opens-details.js'
import {
	noFetchOutsideClient,
	noParallelContract,
	noReassembledConfirm,
} from '@/checks/scoped.js'
import { noStorageCredential, webhookSignature } from '@/checks/security.js'
import { tableSort } from '@/checks/table-sort.js'

/**
 * Ordinary code that once read as a violation, beside the violation it looks
 * like: each gate keeps seeing the second and stays quiet about the first.
 */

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

async function filesOf(check: Check, files: Record<string, string>) {
	const { violations } = await check.run(contextOf(files))

	return violations.map(({ file }) => file)
}

const ADAPTER = 'domains/billing/src/adapters/payment/store/store.adapter.ts'
const CONTROLLER = 'apps/api/src/controllers/member/account.controller.ts'
const USE_CASE =
	'domains/billing/src/use-cases/refund/retry-refund/retry-refund.use-case.ts'
const HANDLER = 'apps/workers/src/domains/audit/consumers/record.handler.ts'

describe('timeout-declared', () => {
	const call = "run() { return this.http.request('/x') }"

	it('reads the client configured in the module of the port', async () => {
		expect(
			await filesOf(timeoutDeclared, {
				[ADAPTER]: call,
				'domains/billing/src/adapters/payment/payment.module.ts':
					'HttpModule.register({ timeout: LIMIT })',
			}),
		).toEqual([])
	})

	it('refuses the adapter whose module declares none, whatever another port does', async () => {
		expect(
			await filesOf(timeoutDeclared, {
				[ADAPTER]: call,
				'domains/billing/src/adapters/mail/mail.module.ts':
					'HttpModule.register({ timeout: LIMIT })',
				'domains/billing/src/adapters/payment/payment.module.ts':
					'HttpModule.register({})',
			}),
		).toEqual([
			ADAPTER,
		])
	})
})

describe('resilience-at-port', () => {
	it('leaves a record and a route named retry alone', async () => {
		expect(
			await filesOf(resilienceAtPort, {
				[CONTROLLER]: 'class A { async retry(input: Input) {} }',
				[USE_CASE]: 'class A { run() { request.retry(kind, now) } }',
			}),
		).toEqual([])
	})

	it('refuses the call wrapped in a retry', async () => {
		expect(
			await filesOf(resilienceAtPort, {
				[USE_CASE]: 'class A { run() { return retry(() => this.port.go()) } }',
			}),
		).toEqual([
			USE_CASE,
		])
	})
})

describe('route-schemas', () => {
	const route = (parameters: string) =>
		`class A {\n@Route({\n method: 'POST',\n path: 'x',\n})\nasync remove(${parameters}) {}\n}`

	it('asks no schema of a handler that takes nothing from the request', async () => {
		expect(
			await filesOf(routeSchemas, {
				[CONTROLLER]: route('@AuthenticatedProfile() profile: Profile'),
			}),
		).toEqual([])
	})

	it.each([
		'@Body() body: Body',
		'@AuthenticatedProfile() profile: Profile, @Request(x) request: Input',
	])('asks it of %s', async (parameters) => {
		expect(
			await filesOf(routeSchemas, {
				[CONTROLLER]: route(parameters),
			}),
		).toEqual([
			CONTROLLER,
		])
	})
})

describe('handler-schema', () => {
	const handler = (options: string, call: string) =>
		`@Handler('eventbridge-sqs', ${options}, {})\nclass Record {\n async execute(event: Event) { ${call} }\n}`

	it('reads the options of the audit trail as every event of the bus', async () => {
		expect(
			await filesOf(handlerSchema, {
				[HANDLER]: handler(
					'AUDIT_TRAIL_HANDLER_OPTIONS',
					'await this.record.execute({ event }, options)',
				),
			}),
		).toEqual([])
	})

	it.each([
		handler('AUDIT_TRAIL_HANDLER_OPTIONS', 'save(event.data)'),
		handler('OPTIONS', 'await this.record.execute({ event }, options)'),
	])('still asks the parse of %s', async (source) => {
		expect(
			await filesOf(handlerSchema, {
				[HANDLER]: source,
			}),
		).toEqual([
			HANDLER,
		])
	})
})

describe('what only the tests run', () => {
	const support = 'domains/billing/src/support/test/webhook.fixtures.ts'

	it('is no receiver, no bundle, no subscriber and no sender', async () => {
		const files = {
			'apps/api/src/storage/storage.test.ts': "accessKeyId: 'test'",
			[support]:
				"import { x } from '@turystack/nestjs-notifications/testing'\nplan.subscribe('a')\nplan.subscribe('a')",
		}

		expect(await filesOf(webhookSignature, files)).toEqual([])
		expect(await filesOf(noStorageCredential, files)).toEqual([])
		expect(await filesOf(realtimeOwner, files)).toEqual([])
		expect(await filesOf(noInlineEmailSend, files)).toEqual([])
	})

	it('is still read as itself in production code', async () => {
		const receiver = 'apps/api/src/controllers/webhooks/store.controller.ts'

		expect(
			await filesOf(webhookSignature, {
				[receiver]: 'save(body)',
			}),
		).toEqual([
			receiver,
		])
		expect(
			await filesOf(noStorageCredential, {
				'apps/console/src/upload.ts': "accessKeyId: 'x'",
			}),
		).toEqual([
			'apps/console/src/upload.ts',
		])
	})
})

describe('no-local-test-helper', () => {
	const spec = 'domains/iam/src/a.test.ts'

	it('leaves the double of what no library fakes', async () => {
		expect(
			await filesOf(noLocalTestHelper, {
				'package.json': '{"name":"acme"}',
				[spec]: 'function fakeStorage() {}\nconst fakeStripe = () => ({})',
			}),
		).toEqual([])
	})

	it.each([
		'function fakeUserRepository() {}',
		'function fake() {}',
		'const fakeRepository = () => ({})',
	])('refuses %s', async (source) => {
		expect(
			await filesOf(noLocalTestHelper, {
				'package.json': '{"name":"acme"}',
				[spec]: source,
			}),
		).toEqual([
			spec,
		])
	})
})

describe('event-identifier-from-fact', () => {
	const publishing = (chosen: string) =>
		`class A { run() {\n const at = ${chosen}\n this.publisherService.publish(Refunded, { identifier: eventIdentifier(saved.id, at) })\n} }`

	it('judges each side of a choice between two facts', async () => {
		expect(
			await filesOf(eventIdentifierFromFact, {
				[USE_CASE]: publishing(
					"input.kind === 'refund' ? input.refunded_at : input.reversed_at",
				),
			}),
		).toEqual([])
	})

	it('refuses the choice whose side is the clock', async () => {
		expect(
			await filesOf(eventIdentifierFromFact, {
				[USE_CASE]: publishing('late ? input.refunded_at : Date.now()'),
			}),
		).toEqual([
			USE_CASE,
		])
	})
})

describe('operation-composition', () => {
	const flow =
		'domains/~orchestration/src/flows/order/close-order/close-order.flow.ts'
	const injecting = (name: string) =>
		`class CloseOrderFlow { constructor(private readonly ${name[0].toLowerCase()}${name.slice(1)}: ${name}) {} }`

	it.each([
		'ClockService',
		'ContextService',
	])('lets a composition read %s', async (service) => {
		expect(
			await filesOf(operationComposition, {
				[flow]: injecting(service),
			}),
		).toEqual([])
	})

	it('refuses the library that acts', async () => {
		expect(
			await filesOf(operationComposition, {
				[flow]: injecting('PublisherService'),
			}),
		).toEqual([
			flow,
		])
	})
})

describe('component-subject', () => {
	const project = {
		'apps/console/src/features/account/hooks/use-a/use-a.ts': '',
		'apps/console/src/features/counter-sale/hooks/use-a/use-a.ts': '',
		'domains/event/src/entities/event-cancellation-policy/event-cancellation-policy.schema.ts':
			'export const eventCancellationPolicySchema = z.object({})',
		'domains/event/src/entities/event/event.schema.ts':
			'export const eventSchema = z.object({})',
	}

	it.each([
		'cancellation-policy-table',
		'online-event-table',
		'counter-sale-form',
	])('reads the product’s own word as a subject: %s', async (name) => {
		expect(
			await filesOf(componentSubject, {
				...project,
				[`apps/console/src/features/event/components/${name}/${name}.tsx`]: '',
			}),
		).toEqual([])
	})

	it.each([
		'account-menu',
		'summary-card',
	])('still refuses the place and the bare noun: %s', async (name) => {
		const file = `apps/console/src/ui/${name}/${name}.tsx`

		expect(
			await filesOf(componentSubject, {
				...project,
				[file]: '',
			}),
		).toEqual([
			file,
		])
	})
})

describe('no-parallel-contract', () => {
	const file = 'src/ui/refund-dialog/refund-dialog.tsx'
	const types = {
		'node_modules/@turystack/react-ui/dist/components/checkbox/checkbox.types.d.ts':
			'export type CheckboxProps = {\n    description?: string;\n    label?: string;\n};',
	}
	const drawing = (tag: string) =>
		`import { Checkbox } from '@turystack/react-ui'\ntype RefundDialogProps = { description: string }\nexport function RefundDialog({ description }: RefundDialogProps) { return (\n<>\n{description}\n${tag}\n</>\n) }`

	it('leaves the name the primitive is never given', async () => {
		expect(
			await filesOf(noParallelContract, {
				...types,
				[file]: drawing('<Checkbox label="ok" />'),
			}),
		).toEqual([])
	})

	it.each([
		'<Checkbox description={description} />',
		'<Checkbox {...rest} />',
	])('refuses it handed through: %s', async (tag) => {
		expect(
			await filesOf(noParallelContract, {
				...types,
				[file]: drawing(tag),
			}),
		).toEqual([
			file,
		])
	})
})

describe('field-placeholder', () => {
	const file = 'apps/console/src/features/role/components/role-name-input.tsx'

	it.each([
		'<DateInput {...field} />',
		'<DocumentInput {...field} />',
	])('leaves the field that shows its own pattern: %s', async (tag) => {
		expect(
			await filesOf(fieldPlaceholder, {
				[file]: `export const Fields = () => (${tag})`,
			}),
		).toEqual([])
	})

	it("leaves the component that hands on its caller's props", async () => {
		expect(
			await filesOf(fieldPlaceholder, {
				[file]:
					'export function RoleNameInput({ value, ...field }: Props) { return (<Input {...field} value={value} />) }',
			}),
		).toEqual([])
	})

	it('refuses the binding of the form on its own', async () => {
		expect(
			await filesOf(fieldPlaceholder, {
				[file]:
					'export function RoleForm({ role }: Props) { return (<Controller render={({ field }) => (<Input {...field} />)} />) }',
			}),
		).toEqual([
			file,
		])
	})
})

describe('controlled-pair', () => {
	const file = 'apps/console/src/ui/leave-confirm/leave-confirm.types.ts'

	it.each([
		'export type LeaveConfirmProps = { onStay: () => void; open: boolean }',
		'export type SpotRowProps = { onPick: (spot: Spot) => void; selected: boolean }',
		'// kept while the form is open: a second send would be refused\nexport type CodeProps = { code: string }',
		'export type InvoiceMonthSummary = { open: number }',
		'export type RecordProps = { onBookingChange: (open: boolean) => void }',
	])('leaves the state somebody answers for: %s', async (source) => {
		expect(
			await filesOf(controlledPair, {
				[file]: source,
			}),
		).toEqual([])
	})

	it('refuses the state nothing changes', async () => {
		expect(
			await filesOf(controlledPair, {
				[file]:
					'export type LeaveConfirmProps = { onLeave: () => void; open: boolean }',
			}),
		).toEqual([
			file,
		])
	})
})

describe('no-hand-written-form-schema', () => {
	const file = 'apps/console/src/features/location/support/location-values.ts'

	it('leaves the object that is a field of the form alone', async () => {
		expect(
			await filesOf(noHandWrittenFormSchema, {
				[file]:
					'export const values = createWorkspaceSchema.pick({ city: true }).extend({ point: z.object({ latitude: z.number() }).nullable() })',
			}),
		).toEqual([])
	})

	it('refuses the schema that starts by hand and is extended later', async () => {
		expect(
			await filesOf(noHandWrittenFormSchema, {
				[file]:
					'const values = z.object({ name: z.string() })\nexport const named = values.extend({ city: z.string() })',
			}),
		).toEqual([
			file,
		])
	})
})

describe('row-opens-details', () => {
	const file =
		'apps/console/src/features/product/components/product-actions.tsx'
	const menu = (id: string) =>
		`export const ProductActions = () => (<ActionMenu actions={offeredActions([ ...(onOpen ? [ { id: '${id}', onSelect: handleOpen } ] : []), { id: 'edit' } ])} />)`

	it('reads the first action when it is offered under a condition', async () => {
		expect(
			await filesOf(rowOpensDetails, {
				[file]: menu('view'),
			}),
		).toEqual([])
		expect(
			await filesOf(rowOpensDetails, {
				[file]: menu('archive'),
			}),
		).toEqual([
			file,
		])
	})
})

describe('no-reassembled-confirm', () => {
	const file = 'apps/console/src/features/location/location-dialog.tsx'

	it('stopping a read in flight names no destructive action', async () => {
		expect(
			await filesOf(noReassembledConfirm, {
				[file]:
					'await queryClient.cancelQueries({ queryKey })\nexport const LocationDialog = () => <Modal open />',
			}),
		).toEqual([])
	})

	it('refuses the cancellation of a record in a dialog of its own', async () => {
		expect(
			await filesOf(noReassembledConfirm, {
				[file]:
					'await cancelOrder(id)\nexport const LocationDialog = () => <Modal open />',
			}),
		).toEqual([
			file,
		])
	})
})

describe('table-sort', () => {
	const query = `function shapeOf(direction: SortDirection) {
  return { pagination: PaginationSchema({ maxLimit: 50 }), sort: SortSchema(['starts_at'], { default: [ { direction, field: 'starts_at' } ] }) }
}
const SOONEST_FIRST = shapeOf('asc')
const LATEST_FIRST = shapeOf('desc')
export function eventListQueryOf(situation?: string) {
  return situation === undefined ? SOONEST_FIRST : LATEST_FIRST
}`
	const table = (key: string) =>
		`export function EventTable() {
  const listQuery = eventListQueryOf(situation)
  const sorting = tableSortOf(listQuery, list, onListChange)
  const columns = [ { key: '${key}', sorter: true } ]
  return <Table columns={columns} onSortChange={sorting.onSortChange} pagination={pager} sort={sorting.sort} />
}`
	const file =
		'apps/console/src/features/event/components/event-table/event-table.tsx'
	const project = {
		'apps/console/src/features/event/support/event/event.query.ts': query,
	}

	it('reads the shape a function chooses', async () => {
		expect(
			await filesOf(tableSort, {
				...project,
				[file]: table('starts_at'),
			}),
		).toEqual([])
		expect(
			await filesOf(tableSort, {
				...project,
				[file]: table('name'),
			}),
		).toEqual([
			file,
		])
	})
})

describe('list-search-codec', () => {
	const route = 'apps/backoffice/src/routes/_app/people/index.tsx'
	const project = (body: string, more = '') => ({
		'packages/web-ui/package.json': '{"name":"@acme/web-ui"}',
		'packages/web-ui/src/index.ts':
			"export * from '@/support/list-search/index.js'",
		'packages/web-ui/src/support/list-search/index.ts': `export function readListSearch(shape, raw) { return ${body} }`,
		[route]: `import { readListSearch } from '@acme/web-ui'
import { userListQuery } from '@/features/people/support/users/users.query'
export const Route = createFileRoute('/_app/people/')({ validateSearch: (raw) => ${more === '' ? 'readListSearch(userListQuery, raw)' : `({ ...readListSearch(userListQuery, raw), ${more} })`} })`,
	})

	it('follows the reader into the package of the workspace', async () => {
		expect(
			await filesOf(
				listSearchCodec,
				project('fromSearchParameters(shape, raw)'),
			),
		).toEqual([])
		expect(
			await filesOf(
				listSearchCodec,
				project('fromSearchParameters(shape, raw)', 'tab: tabOf(raw.tab)'),
			),
		).toEqual([])
		expect(await filesOf(listSearchCodec, project('raw'))).toEqual([
			route,
		])
	})

	it("leaves the address of somebody else's site, and refuses the product's own", async () => {
		const file = 'apps/console/src/features/event/event-route-map.tsx'

		expect(
			await filesOf(listSearchCodec, {
				[file]:
					'export const mapOf = (point) => `https://www.google.com/maps?q=$'.concat(
						'{point}`',
					),
			}),
		).toEqual([])
		expect(
			await filesOf(listSearchCodec, {
				[file]: 'export const mapOf = (point) => `/map?q=$'.concat('{point}`'),
			}),
		).toEqual([
			file,
		])
	})
})

describe('no-fetch-outside-client', () => {
	it('leaves the runner of the E2E suite, and refuses the screen', async () => {
		const call = 'await fetch(`/v1/orders`)'

		expect(
			await filesOf(noFetchOutsideClient, {
				'apps/console/e2e/support/api.ts': call,
				'apps/console/src/features/order/order.ts': call,
			}),
		).toEqual([
			'apps/console/src/features/order/order.ts',
		])
	})
})

describe('data-outcome', () => {
	const read = "import { getOrder } from '@/~sdk/order'\n"

	it('leaves a side read, and refuses who reads the state by hand or is the surface', async () => {
		const folder = 'apps/console/src/features/order/'

		expect(
			await filesOf(dataOutcome, {
				[`${folder}order-page-header.tsx`]: `${read}const { data } = useQuery(getOrder.query())`,
				[`${folder}order-table.tsx`]: `${read}const { data } = useQuery(getOrder.query())`,
				[`${folder}order-total.tsx`]: `${read}const query = useQuery(getOrder.query())\nif (query.error) {}`,
				[`${folder}use-order.ts`]: `${read}const { data, isPending } = useQuery(getOrder.query())`,
			}),
		).toEqual([
			`${folder}order-table.tsx`,
			`${folder}order-total.tsx`,
			`${folder}use-order.ts`,
		])
	})
})

describe('what is not a request of the product', () => {
	const call = 'await fetch(`/api/v1/test/runs`)'
	const vite = {
		'apps/console/vite.config.ts': '',
	}

	it('contract-client-boundary leaves the runner of the E2E suite', async () => {
		expect(
			await filesOf(contractClientBoundary, {
				...vite,
				'apps/console/e2e/support/api.ts': call,
				'apps/console/src/support/api.ts': call,
			}),
		).toEqual([
			'apps/console/src/support/api.ts',
		])
	})

	it('controller-reader leaves the system to a webhook, which has no session', async () => {
		const reader = 'const reader = systemReader()'

		expect(
			await filesOf(controllerReader, {
				'apps/api/src/controllers/console/billing/a.controller.ts': reader,
				'apps/api/src/controllers/webhooks/billing/a.controller.ts': reader,
			}),
		).toEqual([
			'apps/api/src/controllers/console/billing/a.controller.ts',
		])
	})

	it('schema-metadata leaves the search of a page', async () => {
		const schema = 'export const draftSchema = z.object({ draft: z.string() })'

		expect(
			await filesOf(schemaMetadata, {
				...vite,
				'apps/console/package.json': '{}',
				'apps/console/src/support/draft/draft.schema.ts': schema,
				'domains/order/package.json': '{}',
				'domains/order/src/entities/draft/draft.schema.ts': schema,
			}),
		).toEqual([
			'domains/order/src/entities/draft/draft.schema.ts',
		])
	})
})

describe('the model of what is not a row of the product', () => {
	const schema = (columns: string, name = 'invoice') => ({
		'packages/database/src/database.schema.ts': `export const databaseSchema = defineDatabaseSchema((schema) => ({\n  ${name}: schema.table({\n    ${columns}\n  }),\n}))`,
	})

	it('model-key-naming reads the document the provider serves', async () => {
		const key = "invoice_id: schema.id('inv'),"

		expect(
			await filesOf(
				modelKeyNaming,
				schema(
					`${key} provider: schema.text(), provider_invoice_id: schema.text(), invoice_pdf_url: schema.text()`,
				),
			),
		).toEqual([])
		expect(
			await filesOf(
				modelKeyNaming,
				schema(`${key} invoice_pdf_url: schema.text()`),
			),
		).toHaveLength(1)
	})

	it('model-key-prefix leaves the ledger of the test runs', async () => {
		expect(
			await filesOf(
				modelKeyPrefix,
				schema('test_run_id: schema.text().primaryKey()', 'test_run'),
			),
		).toEqual([])
		expect(
			await filesOf(
				modelKeyPrefix,
				schema('invoice_id: schema.text().primaryKey()'),
			),
		).toHaveLength(1)
	})
})
