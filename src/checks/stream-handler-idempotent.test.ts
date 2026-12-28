import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { streamHandlerIdempotent } from '@/checks/stream-handler-idempotent.js'

const FILE = 'apps/workers/src/handlers/order.handler.ts'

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

async function findings(source: string) {
	const result = await streamHandlerIdempotent.run(
		contextOf({
			[FILE]: source,
		}),
	)

	return result.violations.map(({ line, message }) => ({
		line,
		message,
	}))
}

const HEAD = "@Handler('dynamodb-stream', { table: tables.order })\n"

describe('stream-handler-idempotent', () => {
	it('names each unguarded effect on its own line', async () => {
		const found = await findings(
			`${HEAD}export class H {\n  constructor(\n    private readonly notifications: NotificationService,\n    private readonly publisher: PublisherService,\n    private readonly storage: StorageService,\n    @InjectHttpClient('crm') private readonly crm: HttpClient,\n  ) {}\n\n  execute = async (change) => {\n    this.notifications.send(t, i)\n    this.publisher.publish(OrderChanged, change.after)\n    await this.storage.putObject({ key })\n    await this.crm.post('/orders', { body: change.after })\n  }\n}`,
		)

		expect(found).toEqual([
			{
				line: 11,
				message: expect.stringContaining('calls NotificationService.send'),
			},
			{
				line: 12,
				message: expect.stringContaining('calls PublisherService.publish'),
			},
			{
				line: 13,
				message: expect.stringContaining('calls StorageService.putObject'),
			},
			{
				line: 14,
				message: expect.stringContaining('calls HttpClient.post'),
			},
		])
	})

	it('passes an effect inside IdempotencyService.run, and flags the one outside it', async () => {
		const found = await findings(
			`${HEAD}export class H {\n  constructor(private readonly idempotency: IdempotencyService, private readonly notifications: NotificationService) {}\n\n  execute = async (change) => {\n    await this.idempotency.run(change.sequence, async () => this.notifications.send(t, i))\n    this.notifications.send(t, i)\n  }\n}`,
		)

		expect(found).toEqual([
			{
				line: 7,
				message: expect.stringContaining('calls NotificationService.send'),
			},
		])
	})

	it('passes a handler decorated with @Idempotent from the lib', async () => {
		expect(
			await findings(
				`import { Idempotent } from '@turystack/nestjs-idempotency'\n${HEAD}export class H {\n  constructor(private readonly notifications: NotificationService) {}\n\n  @Idempotent(([change]) => change.sequence, { mode: 'skip' })\n  async execute(change) {\n    this.notifications.send(t, i)\n  }\n}`,
			),
		).toEqual([])
	})

	it('does not take a local @Idempotent for the lib', async () => {
		expect(
			await findings(
				`import { Idempotent } from '@/support/idempotent'\n${HEAD}export class H {\n  constructor(private readonly notifications: NotificationService) {}\n\n  @Idempotent()\n  async execute(change) {\n    this.notifications.send(t, i)\n  }\n}`,
			),
		).toHaveLength(1)
	})

	it('leaves own-table writes, reads and words in comments alone', async () => {
		expect(
			await findings(
				`${HEAD}export class H {\n  constructor(\n    private readonly indexOrderUseCase: IndexOrderUseCase,\n    private readonly notifications: NotificationService,\n    @InjectHttpClient('crm') private readonly crm: HttpClient,\n  ) {}\n\n  execute = async (change) => {\n    // this.notifications.send(...) moved to the relay\n    await this.crm.get('/orders/' + change.key.order_id)\n    return this.indexOrderUseCase.execute(change)\n  }\n}`,
			),
		).toEqual([])
	})

	it('reads only dynamodb-stream handlers, and skips when there is none', async () => {
		const result = await streamHandlerIdempotent.run(
			contextOf({
				'apps/workers/src/handlers/cancel.handler.ts':
					"@Handler('eventbridge-sqs', { event: OrderCancelled })\nexport class H { constructor(private readonly notifications: NotificationService) {} execute = async () => this.notifications.send(t, i) }",
				'apps/workers/src/handlers/order.handler.test.ts': `${HEAD}this.notifications.send()`,
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('stream-handler-idempotent — per decorator, wider effects, the key', () => {
	const STREAM = "@Handler('dynamodb-stream', { table: tables.order })"

	async function lines(files: Record<string, string>) {
		const result = await streamHandlerIdempotent.run(contextOf(files))

		return result.violations.map(({ line, message }) => ({
			line,
			message,
		}))
	}

	it('judges a stream handler written in the deprecated uppercase as one', async () => {
		const found = await lines({
			[FILE]: [
				"@Handler('DYNAMODB-STREAM', { table: tables.order })",
				'export class StreamHandler {',
				'  constructor(private readonly notifications: NotificationService) {}',
				'  execute = async (change: TableChange<Order>) => this.notifications.send(t, i)',
				'}',
			].join('\n'),
		})

		expect(found.map(({ line }) => line)).toEqual([
			4,
		])
		expect(found[0]?.message).toContain(
			'a dynamodb-stream handler (StreamHandler) calls NotificationService.send',
		)
	})

	it('judges each @Handler class on its own, read from its literal in any quotes', async () => {
		const found = await lines({
			[FILE]: [
				"// @Handler('dynamodb-stream', { table: tables.order }) — moved below",
				"@Handler('eventbridge-sqs', { event: OrderCancelled })",
				'export class CancelHandler {',
				'  constructor(private readonly notifications: NotificationService) {}',
				'  execute = async (event) => this.notifications.send(t, i)',
				'}',
				'@Handler(`dynamodb-stream`, { table: tables.order })',
				'export class StreamHandler {',
				'  constructor(private readonly notifications: NotificationService) {}',
				'  execute = async (change: TableChange<Order>) => this.notifications.send(t, i)',
				'}',
				'@Handler("dynamodb-stream", { table: tables.order })',
				'export class OtherStreamHandler {',
				'  constructor(private readonly notifications: NotificationService) {}',
				'  execute = async (change: TableChange<Order>) => this.notifications.send(t, i)',
				'}',
			].join('\n'),
		})

		expect(found.map(({ line }) => line)).toEqual([
			10,
			15,
		])
		expect(found[0]?.message).toContain(
			'(StreamHandler) calls NotificationService.send',
		)
	})

	it('reads .mts files', async () => {
		const result = await streamHandlerIdempotent.run(
			contextOf({
				'apps/workers/src/handlers/order.handler.mts': `${HEAD}export class H {\n  constructor(private readonly notifications: NotificationService) {}\n  execute = async (change) => this.notifications.send(t, i)\n}`,
			}),
		)

		expect(result.violations).toHaveLength(1)
	})

	it('counts a write fetch, an AWS SDK send and destructured or bracket calls as effects', async () => {
		const found = await lines({
			[FILE]: [
				STREAM,
				'export class H {',
				'  constructor(',
				'    private readonly ses: SESClient,',
				'    private readonly sns: SNSClient,',
				'    private readonly client: SomeClient,',
				'    private readonly notifications: NotificationService,',
				'    @Inject(PublisherService) private readonly publisher,',
				'  ) {}',
				'  execute = async (change: TableChange<Order>) => {',
				"    await fetch(url, { method: 'POST', body })",
				"    await fetch(url, { method: 'GET' })",
				'    await this.ses.send(new SendEmailCommand(input))',
				'    await this.sns.send(new GetTopicAttributesCommand(input))',
				'    await this.client.send(new PublishCommand(input))',
				'    const { send } = this.notifications',
				'    send(t, i)',
				"    this.publisher['publish'](OrderChanged, change.after)",
				'  }',
				'}',
			].join('\n'),
		})

		expect(
			found.map(({ line, message }) => [
				line,
				/calls (\S+)/.exec(message)?.[1],
			]),
		).toEqual([
			[
				11,
				'fetch',
			],
			[
				13,
				'SendEmailCommand.send',
			],
			[
				15,
				'PublishCommand.send',
			],
			[
				17,
				'NotificationService.send',
			],
			[
				18,
				'PublisherService.publish',
			],
		])
	})

	it.each([
		[
			'randomUUID()',
			'a value generated per attempt',
		],
		[
			"generateId('idk')",
			'a value generated per attempt',
		],
		[
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
			'`order:${Date.now()}`',
			'a value generated per attempt',
		],
		[
			"'order-email'",
			'does not derive from the change',
		],
	])('refuses a run key of %s', async (key, reason) => {
		const found = await lines({
			[FILE]: `${HEAD}export class H {\n  constructor(private readonly idempotency: IdempotencyService, private readonly notifications: NotificationService) {}\n  execute = async (change: TableChange<Order>) =>\n    this.idempotency.run(${key}, async () => this.notifications.send(t, i))\n}`,
		})

		expect(found).toEqual([
			{
				line: 5,
				message: expect.stringContaining(reason),
			},
		])
	})

	it('accepts a key from the change, directly or through a local computed from it', async () => {
		const found = await lines({
			[FILE]: `${HEAD}export class H {\n  constructor(private readonly idempotency: IdempotencyService, private readonly notifications: NotificationService) {}\n  execute = async (change: TableChange<Order>) => {\n    const key = \`order-email:\${change.key.order_id}:\${change.sequence}\`\n    await this.idempotency.run(key, async () => this.notifications.send(t, i))\n    await this.idempotency.run(change.sequence, async () => this.notifications.send(t, i))\n  }\n}`,
		})

		expect(found).toEqual([])
	})

	it('lets @Idempotent cover only the method it decorates', async () => {
		const found = await lines({
			[FILE]: `import { Idempotent } from '@turystack/nestjs-idempotency'\n${HEAD}export class H {\n  constructor(private readonly notifications: NotificationService) {}\n\n  @Idempotent(([change]) => change.sequence, { mode: 'skip' })\n  async execute(change) {\n    this.notifications.send(t, i)\n    return this.notify(change)\n  }\n\n  async notify(change) {\n    this.notifications.send(t, i)\n  }\n}`,
		})

		expect(found).toEqual([
			{
				line: 13,
				message: expect.stringContaining('calls NotificationService.send'),
			},
		])
	})

	const handled = (body: string) =>
		findings(
			`${HEAD}export class H {\n  constructor(\n    private readonly idempotency: IdempotencyService,\n    private readonly notifications: NotificationService,\n    private readonly queue: SQSClient,\n    private readonly bus,\n  ) {}\n  execute = async ({ key, after: order }: TableChange<Order>) => {\n    ${body}\n  }\n}`,
		)

	it.each([
		[
			"await fetch(url, { method: 'POST' })",
			'calls fetch POST',
		],
		[
			'await globalThis.fetch(url, { method: `put` })',
			'calls fetch PUT',
		],
		[
			'await this.queue.send(new SendMessageCommand({}))',
			'calls SendMessageCommand.send',
		],
		[
			'await this.queue.send(command)',
			'calls an AWS client.send',
		],
		[
			'await this.bus.send(new PutEventsCommand({}))',
			'calls PutEventsCommand.send',
		],
	])(
		'counts an effect with no library around it: %s',
		async (body, message) => {
			const found = await handled(body)

			expect(found).toEqual([
				expect.objectContaining({
					message: expect.stringContaining(message),
				}),
			])
		},
	)

	it.each([
		'await fetch(url)',
		"await fetch(url, { method: 'GET' })",
		'await this.queue.send(new ReceiveMessageCommand({}))',
		'await this.bus.send(new GetItemCommand({}))',
		'await this.bus.send(message)',
	])('reads no effect in: %s', async (body) => {
		expect(await handled(body)).toEqual([])
	})

	it('leaves a write outside the handler to its own file', async () => {
		const found = await findings(
			`await fetch(url, { method: 'POST' })\nclient.send(new PutEventsCommand({}))\n${HEAD}export class H {\n  execute = async (change) => {}\n}`,
		)

		expect(found).toEqual([])
	})

	it.each([
		[
			'const { order_id: id } = order\n    await this.idempotency.run(id, () => this.notifications.send(t, i))',
			undefined,
		],
		[
			'await this.idempotency.run(key.order_id, () => this.notifications.send(t, i))',
			undefined,
		],
		[
			'const { id } = settings\n    await this.idempotency.run(id, () => this.notifications.send(t, i))',
			'does not derive from the change',
		],
		[
			'const at = Date.now()\n    const id = `${key.order_id}:${at}`\n    await this.idempotency.run(id, () => this.notifications.send(t, i))',
			'generated per attempt',
		],
		[
			'await this.idempotency.run()',
			'does not derive from the change',
		],
	])(
		'follows the key through what it is built from: %s',
		async (body, reason) => {
			expect(await handled(body)).toEqual(
				reason
					? [
							expect.objectContaining({
								message: expect.stringContaining(reason),
							}),
						]
					: [],
			)
		},
	)
})

describe('stream-handler-idempotent · what it reads as an effect', () => {
	const handler = (body: string, rest = '') =>
		`${HEAD}export class OrderHandler {\n  constructor(\n    private readonly idempotency: IdempotencyService,\n    private readonly mail: SESClient,\n    private readonly notifications: NotificationService,\n  ) {}\n\n  execute = async (change: TableChange) => {\n    ${body}\n  }\n}\n${rest}`
	const messagesOf = async (source: string) =>
		(await findings(source)).map(({ message }) => message)

	it.each([
		[
			'a fetch that writes',
			"await fetch('https://crm.test/orders', { method: 'POST' })",
			'calls fetch POST',
		],
		[
			'a command of the AWS SDK',
			'await this.mail.send(new SendEmailCommand(message))',
			'calls SendEmailCommand.send',
		],
		[
			'a command that only a variable holds',
			'await this.mail.send(command)',
			'calls an AWS client.send',
		],
		[
			'a write command sent by a client it cannot type',
			'await client.send(new PutEventsCommand(entries))',
			'calls PutEventsCommand.send',
		],
	])('names %s', async (_, body, text) => {
		expect(await messagesOf(handler(body))).toEqual([
			expect.stringContaining(text),
		])
	})

	it.each([
		[
			'a fetch that reads, with a method or without one',
			"await fetch(url)\n    await fetch(url, { method: 'GET' })",
		],
		[
			'a command that reads',
			'await this.mail.send(new GetSendQuotaCommand({}))\n    await client.send(new GetObjectCommand(input))',
		],
	])('leaves alone %s', async (_, body) => {
		expect(await messagesOf(handler(body))).toEqual([])
	})

	it('reads only what the handler itself does, never the rest of its file', async () => {
		expect(
			await messagesOf(
				handler(
					'return change',
					"const later = () => fetch(url, { method: 'POST' })\nconst sent = () => client.send(new PutEventsCommand(entries))\nconst kept = () => idempotency.run('fixed', work)",
				),
			),
		).toEqual([])
	})

	it.each([
		[
			'the change it receives',
			'await this.idempotency.run(change.sequence, () => this.notifications.send(t, i))',
		],
		[
			'a part renamed out of the change',
			'const { sequence: key, ...rest } = change\n    await this.idempotency.run(key, () => this.notifications.send(t, i))',
		],
		[
			'a value two steps from the change',
			"const base = change.sequence\n    const key = ['order', base].join(base)\n    await this.idempotency.run(key, () => this.notifications.send(t, i))",
		],
	])('accepts a key from %s', async (_, body) => {
		expect(await messagesOf(handler(body))).toEqual([])
	})

	it('accepts a key from what execute takes out of the change', async () => {
		expect(
			await messagesOf(
				`${HEAD}export class OrderHandler {\n  constructor(private readonly idempotency: IdempotencyService, private readonly notifications: NotificationService) {}\n\n  async execute({ sequence, key: orderKey, }) {\n    await this.idempotency.run(sequence, () => this.notifications.send(t, i))\n    await this.idempotency.run(orderKey, () => this.notifications.send(t, i))\n  }\n}`,
			),
		).toEqual([])
	})

	it.each([
		[
			'fresh at each attempt',
			'const key = randomUUID()\n    await this.idempotency.run(key, work)',
			'a value generated per attempt',
		],
		[
			'that does not come from the change',
			"await this.idempotency.run('order', work)",
			'does not derive from the change',
		],
		[
			'that is not given',
			'await this.idempotency.run()',
			'does not derive from the change',
		],
	])('refuses a key %s', async (_, body, text) => {
		expect(await messagesOf(handler(body))).toEqual([
			expect.stringContaining(text),
		])
	})

	it('names a handler class that has no name as anonymous', async () => {
		expect(
			await messagesOf(
				`${HEAD}export default class {\n  constructor(private readonly notifications: NotificationService) {}\n  execute = async () => this.notifications.send(t, i)\n}`,
			),
		).toEqual([
			expect.stringContaining('a dynamodb-stream handler (anonymous)'),
		])
	})
})
