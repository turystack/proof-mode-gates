import type { Check, CheckContext, Violation } from '@/types.js'

import { dependenciesOf } from '@/checks/backend-structure.js'
import { conclude, lineOf } from '@/checks/conclude.js'
import {
	type OperationNode,
	operationGraph,
	operationsReachedFrom,
} from '@/checks/operation-graph.js'
import { handlerClasses } from '@/checks/receivers.js'
import { classesOf, closeOf, decoratorsBefore, scan } from '@/checks/source.js'

/**
 * `ARC-DEL-10` — a provider's webhook runs on the queue, and a schedule is only
 * the fallback.
 *
 * Read from three places:
 *
 * - **the route** — a controller under `controllers/webhooks/`. Among the
 *   operations it reaches, one inserts the row of a `<domain>_webhook` table and
 *   publishes its event, both inside one `@Transactional()` method. A write in
 *   any other table, and a call to a port that is not the check of the
 *   signature (`verify…`, `parse…`, `construct…`, `decode…`), is the work done
 *   on arrival;
 * - **the consumer** — a handler of a queue (`eventbridge-sqs`, `sqs`) names
 *   that event, and what it reaches writes on the row how it ended. A catch that
 *   writes the failure and does not throw it ends the delivery as a success;
 * - **the schedule** — one that reaches the same table only publishes the same
 *   event. A write, but for the removal of old rows, or a call to a port is the
 *   schedule processing.
 *
 * What stays `manual`: whether the rows a schedule picks really stood still,
 * and whether the row keeps everything the consumer needs.
 */

const RULE = 'ARC-DEL-10'
const ROUTE = /\/controllers\/webhooks?\/.+\.controller\.ts$/
const HANDLER = /^apps\/[^/]+\/src\/.+\.handler\.ts$/
const WEBHOOK_TABLE = /(?:^|_)webhook$/
const QUEUES = new Set([
	'eventbridge-sqs',
	'sqs',
])

const INJECTED_REPOSITORY =
	/@InjectRepository\(\s*(['"])(\w+)\1\s*\)\s*(?:(?:private|protected|public|readonly)\s+)*([A-Za-z_$][\w$]*)/g
const REPOSITORY_CALL =
	/\bthis\s*\.\s*([A-Za-z_$][\w$]*)\s*\.\s*((?:insert|update|upsert|delete|softDelete|purge|restore)\w*)\s*\(/g
const PORT_CALL = /\bthis\s*\.\s*(\w+Port)\s*\.\s*(\w+)\s*\(/g
const SIGNATURE_CHECK = /^(?:verify|parse|construct|decode)/
const PUBLISH = /\.\s*publish\s*\(\s*([A-Z]\w*)\b/g
const OPERATION_CALL = /\bthis\s*\.\s*(\w+)\s*\.\s*execute\s*\(/g
const CATCH = /\bcatch\s*(?:\(\s*\w+[^)]*\)\s*)?\{|\.\s*catch\s*\(/g

type Write = {
	index: number
	method: string
	table: string
}

/** The writes of a stretch of an operation, on the tables its class injects. */
export function writesOf(source: string, code: string): Write[] {
	const tables = new Map(
		[
			...source.matchAll(INJECTED_REPOSITORY),
		].map(([, , table = '', property = '']) => [
			property,
			table,
		]),
	)

	return [
		...code.matchAll(REPOSITORY_CALL),
	].flatMap((match) => {
		const table = tables.get(match[1] ?? '')

		return table
			? [
					{
						index: match.index,
						method: match[2] ?? '',
						table,
					},
				]
			: []
	})
}

const isWebhookWrite = ({ table }: Write) => WEBHOOK_TABLE.test(table)

const publishedIn = (code: string) =>
	[
		...code.matchAll(PUBLISH),
	].map(([, event = '']) => event)

const touchesWebhook = ({ source }: OperationNode) =>
	[
		...source.matchAll(INJECTED_REPOSITORY),
	].some(([, , table = '']) => WEBHOOK_TABLE.test(table))

/** The bodies of an operation's `@Transactional()` methods. */
function transactionalBodies(source: string): string[] {
	const scanned = scan(source)
	const { code } = scanned

	return classesOf(source, scanned)
		.flatMap(({ members }) => members)
		.flatMap(({ decorators, parameters }, index, members) => {
			const isTransactional = decorators.some((decorator) =>
				/^@Transactional\b/.test(decorator),
			)

			return isTransactional && parameters
				? [
						code.slice(
							parameters[1],
							members[index + 1]?.offset ?? code.length,
						),
					]
				: []
		})
}

/** The operations a stretch of code calls, and what those reach. */
function calledFrom(
	graph: ReadonlyMap<string, OperationNode>,
	source: string,
	code: string,
): OperationNode[] {
	const names = [
		...code.matchAll(OPERATION_CALL),
	].flatMap(
		([, property]) =>
			new RegExp(`\\b${property}\\s*[!?]?\\s*:\\s*(\\w+)`).exec(source)?.[1] ??
			[],
	)

	return operationsReachedFrom(graph, names)
}

type Recorded = {
	events: string[]
	isInserted: boolean
}

/** What a transaction of these operations stores and publishes together. */
function recordedBy(
	graph: ReadonlyMap<string, OperationNode>,
	reached: OperationNode[],
): Recorded {
	const events = new Set<string>()

	for (const node of reached) {
		for (const body of transactionalBodies(node.source)) {
			const parts = [
				{
					code: body,
					source: node.source,
				},
				...calledFrom(graph, node.source, body).map(({ source }) => ({
					code: scan(source).code,
					source,
				})),
			]
			const isStored = parts.some(({ code, source }) =>
				writesOf(source, code).some(
					(write) =>
						isWebhookWrite(write) && /^(?:in|up)sert/.test(write.method),
				),
			)

			if (isStored) {
				for (const event of parts.flatMap(({ code }) => publishedIn(code))) {
					events.add(event)
				}
			}
		}
	}

	return {
		events: [
			...events,
		],
		isInserted: reached.some(({ source }) =>
			writesOf(source, scan(source).code).some(
				(write) => isWebhookWrite(write) && /^(?:in|up)sert/.test(write.method),
			),
		),
	}
}

/** Where an operation does the work: a write or a provider's call the caller may not make. */
function workOf(
	{ source }: OperationNode,
	isAllowed: (write: Write) => boolean,
): string | undefined {
	const { code } = scan(source)
	const write = writesOf(source, code).find((found) => !isAllowed(found))

	if (write) {
		return `writes \`${write.table}\``
	}

	const call = [
		...code.matchAll(PORT_CALL),
	].find(([, , method = '']) => !SIGNATURE_CHECK.test(method))

	return call ? `calls the provider (\`${call[1]}.${call[2]}\`)` : undefined
}

/** The events a handler's `@Handler(…)` names. */
function eventsOf(source: string, code: string, offset: number): string {
	return (
		decoratorsBefore(
			source,
			code,
			offset,
			/^\s*(?:export\s+)?(?:default\s+)?$/,
		).find((decorator) => /^@Handler\s*\(/.test(decorator)) ?? ''
	)
}

type HandlerNode = {
	decorator: string
	file: string
	kind: string
	line: number
	reached: OperationNode[]
}

async function handlersOf(
	context: CheckContext,
	graph: ReadonlyMap<string, OperationNode>,
): Promise<HandlerNode[]> {
	const handlers: HandlerNode[] = []

	for (const file of context.files.filter((path) => HANDLER.test(path))) {
		const source = await context.read(file)
		const scanned = scan(source)
		const names = dependenciesOf(source).flatMap(({ name }) => name ?? [])

		for (const { kind = '', offset } of handlerClasses(source, scanned)) {
			handlers.push({
				decorator: eventsOf(source, scanned.code, offset),
				file,
				kind,
				line: lineOf(source, offset),
				reached: operationsReachedFrom(graph, names),
			})
		}
	}

	return handlers
}

/** The catches that write the end of a notification and do not throw. */
function swallowedFailures(
	graph: ReadonlyMap<string, OperationNode>,
	{ file, source }: OperationNode,
): Violation[] {
	const { code } = scan(source)

	return [
		...code.matchAll(CATCH),
	].flatMap((match) => {
		const open = match.index + match[0].length - 1
		const handler = code.slice(open, closeOf(code, open) + 1)
		const isRecorded =
			writesOf(source, handler).some(isWebhookWrite) ||
			calledFrom(graph, source, handler).some((node) =>
				writesOf(node.source, scan(node.source).code).some(isWebhookWrite),
			)

		return isRecorded && !/\bthrow\b/.test(handler)
			? [
					{
						file,
						line: lineOf(source, match.index),
						message:
							'the failure is written on the notification and not thrown again — the queue takes the delivery as done and never repeats it; write it and rethrow',
						rule: RULE,
					},
				]
			: []
	})
}

export const webhookThroughQueue: Check = {
	id: 'webhook-through-queue',
	rules: [
		RULE,
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const routes = context.files.filter((file) => ROUTE.test(file))

		if (routes.length === 0) {
			return conclude(
				'webhook-through-queue',
				violations,
				0,
				'webhook route(s)',
			)
		}

		const graph = await operationGraph(context)
		const events = new Set<string>()

		for (const file of routes) {
			const source = await context.read(file)
			const { code } = scan(source)
			const reached = operationsReachedFrom(
				graph,
				dependenciesOf(source).flatMap(({ name }) => name ?? []),
			)
			const recorded = recordedBy(graph, reached)
			const line = lineOf(source, Math.max(code.search(/\bclass\b/), 0))

			if (recorded.events.length === 0) {
				violations.push({
					file,
					line,
					message: recorded.isInserted
						? 'the notification is stored and its event is not published in the same transaction — a failure between the two leaves a row nobody processes; insert the row and publish inside one @Transactional() method'
						: 'the route never stores the notification — insert it in the `<domain>_webhook` table and publish its event inside one @Transactional() method, then answer; the queue does the work',
					rule: RULE,
				})
			}

			for (const event of recorded.events) {
				events.add(event)
			}

			const working = reached.filter((node) => workOf(node, isWebhookWrite))
			const [first] = working

			if (first) {
				const others =
					working.length > 1 ? ` (and ${working.length - 1} more)` : ''

				violations.push({
					file,
					line,
					message: `the route processes on arrival: ${first.name} ${workOf(first, isWebhookWrite)}${others} — the provider waits for it, and a failure depends on the provider to come back; store, publish, answer, and leave the work to the consumer`,
					rule: RULE,
				})
			}
		}

		const handlers = await handlersOf(context, graph)
		const told = new Set<string>()

		for (const event of events) {
			const consumers = handlers.filter(
				({ decorator, kind }) =>
					kind !== 'schedule' && new RegExp(`\\b${event}\\b`).test(decorator),
			)
			const queued = consumers.filter(({ kind }) => QUEUES.has(kind))

			if (queued.length === 0) {
				violations.push({
					file: routes[0] ?? '',
					message:
						consumers.length === 0
							? `${event} is published and no handler consumes it — add the consumer that processes the notification`
							: `${event} is consumed without a queue (${consumers[0]?.kind}) — a failure has no redelivery nor dead letter; use 'eventbridge-sqs'`,
					rule: RULE,
				})
			}

			for (const { file, line, reached } of queued) {
				const isSettled = reached.some((node) =>
					writesOf(node.source, scan(node.source).code).some(isWebhookWrite),
				)

				if (!isSettled) {
					violations.push({
						file,
						line,
						message:
							'the consumer never writes on the notification how it ended — a failure leaves no trace, and the fallback cannot tell what stood still',
						rule: RULE,
					})
				}

				for (const node of reached) {
					if (!told.has(node.name)) {
						told.add(node.name)
						violations.push(...swallowedFailures(graph, node))
					}
				}
			}
		}

		const isCleanup = (write: Write) =>
			isWebhookWrite(write) && /^(?:delete|softDelete)/.test(write.method)

		for (const { file, kind, line, reached } of handlers) {
			if (kind !== 'schedule' || !reached.some(touchesWebhook)) {
				continue
			}

			const working = reached.find((node) => workOf(node, isCleanup))

			if (working) {
				violations.push({
					file,
					line,
					message: `the schedule processes the notification: ${working.name} ${workOf(working, isCleanup)} — a schedule is the fallback and only publishes the notification's event again; the consumer does the work`,
					rule: RULE,
				})
				continue
			}

			const published = reached.flatMap(({ source }) =>
				publishedIn(scan(source).code),
			)
			const isAskedAgain = published.some((event) => events.has(event))

			if (published.length > 0 && events.size > 0 && !isAskedAgain) {
				violations.push({
					file,
					line,
					message: `the schedule publishes ${published[0]}, and the route publishes ${[
						...events,
					].join(
						', ',
					)} — the fallback asks with the same event, so one consumer does the work`,
					rule: RULE,
				})
			}
		}

		return conclude(
			'webhook-through-queue',
			violations,
			routes.length,
			'webhook route(s)',
		)
	},
}
