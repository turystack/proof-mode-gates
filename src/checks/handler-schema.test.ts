import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { handlerSchema } from '@/checks/backend-events.js'

const FILE = 'apps/workers/src/handlers/order.handler.ts'

async function run(source: string, file = FILE) {
	const context: CheckContext = {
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
	}

	return handlerSchema.run(context)
}

// No options: the lib hands the payload unchecked
const SQS =
	"@Handler('sqs')\nexport class CancelHandler {\n  execute = async (event) => this.useCase.execute(event)\n}"
const SQS_PARSED =
	"@Handler('sqs')\nexport class CancelHandler {\n  execute = async (event) => this.useCase.execute(schema.parse(event))\n}"
const STREAM = (quote: string) =>
	`@Handler(${quote}dynamodb-stream${quote}, { table: tables.order })\nexport class IndexHandler {\n  execute = async (change) => this.useCase.execute(change)\n}`

describe('handler-schema — the stream exemption is per decorator', () => {
	it.each([
		"'",
		'"',
		'`',
	])('exempts a stream handler declared with %s quotes', async (quote) => {
		expect((await run(STREAM(quote))).violations).toEqual([])
	})

	it('exempts a stream handler written in the deprecated uppercase', async () => {
		const legacy = STREAM("'").replace('dynamodb-stream', 'DYNAMODB-STREAM')

		expect((await run(legacy)).violations).toEqual([])
		expect((await run(`${legacy}\n${SQS}`)).violations).toHaveLength(1)
	})

	it('does not let a comment naming the stream exempt the file', async () => {
		const result = await run(
			`// @Handler('dynamodb-stream', { table: tables.order }) — moved to its own file\n${SQS}`,
		)

		expect(result.violations).toEqual([
			{
				file: FILE,
				line: 3,
				message:
					'CancelHandler never parses its message — a queue is not a trusted caller; the producer may be a version behind. Declare { schema } / { event } / { events } on its @Handler (the lib parses each record) or parse it',
				rule: 'BGH-2',
			},
		])
	})

	it('exempts only the stream class when a file holds a stream and an SQS handler', async () => {
		expect((await run(`${STREAM("'")}\n${SQS}`)).violations).toHaveLength(1)
		expect((await run(`${STREAM("'")}\n${SQS_PARSED}`)).violations).toEqual([])
	})

	it('does not take a parse inside the stream class for the SQS class', async () => {
		const stream =
			"@Handler('dynamodb-stream', { table: tables.order })\nexport class IndexHandler {\n  execute = async (change) => this.useCase.execute(schema.parse(change))\n}"

		expect((await run(`${stream}\n${SQS}`)).violations).toHaveLength(1)
	})

	it('does not take a parse written in a comment', async () => {
		expect(
			(await run(`${SQS}\n// schema.parse(event) is done upstream`)).violations,
		).toHaveLength(1)
	})

	it('reads .mts handlers', async () => {
		expect(
			(await run(SQS, 'apps/workers/src/handlers/order.handler.mts'))
				.violations,
		).toHaveLength(1)
	})
})

describe('handler-schema — the audit trail’s handler parses in its library', () => {
	const AUDIT =
		"@Handler('eventbridge-sqs', AUDIT_TRAIL_HANDLER_OPTIONS, { queue: { maxReceive: 5 } })\nexport class RecordAuditEventHandler extends AuditTrailHandler {}"

	it('exempts a class whose body is AuditTrailHandler', async () => {
		expect(
			(
				await run(
					AUDIT,
					'apps/workers/src/domains/audit/record-audit-event.handler.ts',
				)
			).violations,
		).toEqual([])
	})

	it('still owes the parse of another class in the same file', async () => {
		expect((await run(`${AUDIT}\n${SQS}`)).violations).toHaveLength(1)
	})
})

describe('handler-schema — a declared schema is the validation', () => {
	const declared = (options: string, source = 'eventbridge-sqs') =>
		`@Handler('${source}', ${options})\nexport class ReactHandler {\n  execute = async (event) => this.useCase.execute(event)\n}`

	it.each([
		[
			'{ event }',
			'{ event: OrderCancelled }',
		],
		[
			'{ events } listed',
			'{\n  events: [\n    OrderCancelled,\n    OrderPaid,\n  ],\n}',
		],
		[
			'{ events } shorthand',
			'{ events }',
		],
		[
			'{ event } beside deduplication',
			"{ deduplication: { disabled: 'absolute totals' }, event: OrderPaid }",
		],
	])('exempts a handler declaring %s', async (_case, options) => {
		expect((await run(declared(options))).violations).toEqual([])
	})

	it('exempts a schedule handler declaring { schema }', async () => {
		expect(
			(
				await run(
					declared(
						"{ schema: sweepSchema }, { trigger: { schedule: 'rate(1 hour)' } }",
						'schedule',
					),
				)
			).violations,
		).toEqual([])
	})

	it.each([
		[
			'no options',
			"undefined, { trigger: { schedule: 'rate(1 hour)' } }",
		],
		[
			'options held in a variable',
			'HANDLER_OPTIONS',
		],
		[
			'a schema nested below the options',
			'{ deduplication: { schema: sweepSchema } }',
		],
		[
			'a schema only in the third argument',
			"{}, { trigger: { schema: 'rate(1 hour)' } }",
		],
		[
			'a schema only in a comment',
			'{ /* schema: sweepSchema */ }',
		],
	])('still owes the parse with %s', async (_case, options) => {
		expect((await run(declared(options, 'schedule'))).violations).toHaveLength(
			1,
		)
	})

	it('exempts only the declared class when a file holds an undeclared one too', async () => {
		const file = `${declared('{ event: OrderPaid }')}\n${SQS}`

		expect((await run(file)).violations).toEqual([
			expect.objectContaining({
				line: 6,
				rule: 'BGH-2',
			}),
		])
		expect(
			(await run(`${declared('{ event: OrderPaid }')}\n${SQS_PARSED}`))
				.violations,
		).toEqual([])
	})

	it('does not take a parse inside the declared class for the undeclared one', async () => {
		const parsing =
			"@Handler('eventbridge-sqs', { event: OrderPaid })\nexport class PaidHandler {\n  execute = async (event) => this.useCase.execute(schema.parse(event))\n}"

		expect((await run(`${parsing}\n${SQS}`)).violations).toHaveLength(1)
	})
})

describe('handler-schema — a consumer of every event parses where it resolves the contract', () => {
	const ALL = (body: string) =>
		`@Handler('eventbridge-sqs', { allEvents: true })\nexport class RecordHandler {\n  execute = async (delivered) => ${body}\n}`

	it('exempts an allEvents handler that hands the delivered event whole to its operation', async () => {
		expect(
			(await run(ALL('this.recordUseCase.execute(delivered)'))).violations,
		).toEqual([])
	})

	it('still owes the parse of an allEvents handler that reads the payload itself', async () => {
		expect(
			(await run(ALL('this.recordUseCase.execute(delivered.data)'))).violations,
		).toHaveLength(1)
	})

	it('owes the parse of an allEvents handler that destructures or indexes the payload, or hands nothing on', async () => {
		const destructured =
			"@Handler('eventbridge-sqs', { allEvents: true })\nexport class RecordHandler {\n  execute = async ({ data }) => this.recordUseCase.execute(data)\n}"

		expect((await run(destructured)).violations).toHaveLength(1)
		expect(
			(await run(ALL("this.recordUseCase.execute(delivered['data'])")))
				.violations,
		).toHaveLength(1)
		expect((await run(ALL('delivered'))).violations).toHaveLength(1)
	})

	it('does not take allEvents written in a comment or set to false', async () => {
		const commented =
			"@Handler('eventbridge-sqs', { /* allEvents: true */ })\nexport class RecordHandler {\n  execute = async (delivered) => this.useCase.execute(delivered)\n}"
		const off =
			"@Handler('eventbridge-sqs', { allEvents: false })\nexport class RecordHandler {\n  execute = async (delivered) => this.useCase.execute(delivered)\n}"

		expect((await run(commented)).violations).toHaveLength(1)
		expect((await run(off)).violations).toHaveLength(1)
	})
})
