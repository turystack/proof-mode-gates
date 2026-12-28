import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	type Call,
	callsOn,
	classAliases,
	type HandlerClass,
	handlerClasses,
	receiversOf,
} from '@/checks/receivers.js'
import {
	classesOf,
	closeOf,
	importsOf,
	type Scanned,
	scan,
	splitTopLevel,
} from '@/checks/source.js'

/**
 * `DST-2` — a DynamoDB stream handler is idempotent.
 *
 * The stream delivers at least once. With `ReportBatchItemFailures` a retry
 * resumes *from* the failed record — the records before it are not replayed
 * — but an invocation that errors or times out as a whole runs its batch
 * again, and a bisected retry runs part of it twice. A write to the domain's
 * own table keyed by the item converges on that; an external effect does not
 * — the second run sends the second email.
 *
 * The heuristic, per class decorated `@Handler('dynamodb-stream', …)` — the
 * source is read from each decorator's own literal (any quotes), so a
 * comment decides nothing and a file holding a stream handler and an
 * `eventbridge-sqs` one judges only the stream class; `.ts`, `.mts` and
 * `.cts` files:
 * - an **effect** is a call, inside the class, on whatever holds one of the
 *   effect libs (`receivers.ts`: typed field, alias, untyped `@Inject`,
 *   `inject()`, destructured or bracket call): `HttpClient` writes (`post`,
 *   `put`, `patch`, `delete`, `request`), `NotificationService.send` and
 *   `RealtimeService.publish` (`@turystack/nestjs-notifications`),
 *   `PublisherService.publish`, the `StorageService` writes; a
 *   global `fetch(…, { method: 'POST' | 'PUT' | 'PATCH' | 'DELETE' })`; and
 *   an AWS SDK `send(…)` on an SES, SESv2, SNS, SQS or EventBridge client (or
 *   a `send(new <write>Command(…))` on any receiver) — a `Get`, `List`,
 *   `Describe`, `Receive` or `Head` command reads;
 * - it is **guarded** inside the callback of `IdempotencyService.run(key, …)`
 *   — and the key must derive from the change: it references the handler's
 *   change parameter (`change.sequence`, `change.key`) or a local computed
 *   from it, and never `randomUUID()`, `uuid()`, `nanoid()`, `generateId()`, `Date.now()`,
 *   `new Date()` or `Math.random()`. A key that fails is its own finding;
 * - or inside a method decorated with `@Idempotent` imported from
 *   `@turystack/nestjs-idempotency` — only that method, not the class.
 *
 * What it does not see: an effect in the use-case the handler calls. The
 * check reads the handler's own class, which is where the law is most often
 * broken (a "quick" email straight from the stream); the use-case's effect is
 * the `manual` half of `DST-2`'s binding, and `ARC-IDM-1`'s, proved by
 * `test:duplicate-delivery`.
 */

const SOURCE_FILE = /\.[cm]?ts$/
const NOT_SOURCE = /\.(?:test|spec)\.[cm]?ts$|\.d\.[cm]?ts$/
const IDEMPOTENCY = /^@turystack\/nestjs-idempotency(?:\/|$)/

const EFFECTS: Record<string, string[]> = {
	HttpClient: [
		'delete',
		'patch',
		'post',
		'put',
		'request',
	],
	NotificationService: [
		'send',
	],
	PublisherService: [
		'publish',
	],
	RealtimeService: [
		'publish',
	],
	StorageService: [
		'abortMultipartUpload',
		'commitUpload',
		'completeMultipartUpload',
		'copyObject',
		'createMultipartUpload',
		'deleteByKey',
		'deleteObject',
		'putObject',
		'writeObject',
	],
}

const AWS_CLIENTS = [
	'EventBridgeClient',
	'SESClient',
	'SESv2Client',
	'SNSClient',
	'SQSClient',
]

const AWS_WRITE_COMMANDS =
	/^(?:SendEmail|SendRawEmail|SendTemplatedEmail|SendBulkTemplatedEmail|SendBulkEmail|Publish|PublishBatch|SendMessage|SendMessageBatch|PutEvents)Command$/

const AWS_READ_COMMAND = /^(?:Get|List|Describe|Receive|Head)\w*Command$/

const FRESH_PER_ATTEMPT =
	/\b(?:randomUUID|uuid|uuidv4|uuidv7|v4|v7|nanoid|cuid|ulid|generateId)\s*\(|\bDate\s*\.\s*now\s*\(|\bnew\s+Date\s*\(|\bMath\s*\.\s*random\s*\(|\bperformance\s*\.\s*now\s*\(/

/** `@InjectHttpClient(…) private readonly name` — typed or not. */
function injectedHttpClients(code: string): string[] {
	return [
		...code.matchAll(
			/@InjectHttpClient\([^)]*\)\s*(?:(?:private|protected|public|readonly)\s+)*(\w+)/g,
		),
	].map((match) => match[1])
}

type Effect = {
	call: string
	index: number
}

const inside = (index: number, open: number, close: number) =>
	index > open && index < close

/** The effects a handler class makes, in order. */
function effectsIn(
	source: string,
	scanned: Scanned,
	handler: HandlerClass,
): Effect[] {
	const { code, literals } = scanned
	const effects: Effect[] = []
	const within = (call: Call) => inside(call.index, handler.open, handler.close)

	for (const [type, methods] of Object.entries(EFFECTS)) {
		const receivers = receiversOf(code, classAliases(source, scanned, type))

		if (type === 'HttpClient') {
			for (const name of injectedHttpClients(code)) {
				receivers.add(name)
			}
		}

		for (const call of callsOn(scanned, receivers, methods).filter(within)) {
			effects.push({
				call: `${type}.${call.method}`,
				index: call.index,
			})
		}
	}

	// A global fetch with a write method.
	for (const match of code.matchAll(
		/(?<![\w$.])(?:globalThis\s*\.\s*)?fetch\s*\(/g,
	)) {
		const open = match.index + match[0].length - 1
		const close = closeOf(code, open)

		const inHandler = inside(match.index, handler.open, handler.close)

		if (!inHandler) {
			continue
		}

		const options = /\bmethod\s*:\s*(?=['"`])/.exec(
			code.slice(open, close === -1 ? code.length : close),
		)
		let literal: (typeof literals)[number] | undefined

		if (options) {
			literal = literals.find(
				(item) => item.start === open + options.index + options[0].length,
			)
		}

		const method = literal?.text.slice(1, -1).toUpperCase() ?? ''
		const writes = /^(?:POST|PUT|PATCH|DELETE)$/.test(method)

		if (writes) {
			effects.push({
				call: `fetch ${method}`,
				index: match.index,
			})
		}
	}

	// The AWS SDK: `client.send(new XCommand(…))`.
	const awsReceivers = new Set<string>()

	for (const client of AWS_CLIENTS) {
		for (const name of receiversOf(
			code,
			classAliases(source, scanned, client),
		)) {
			awsReceivers.add(name)
		}
	}

	const commandOf = (call: Call) =>
		/^\s*new\s+([\w$]+)\s*\(/.exec(code.slice(call.open + 1, call.close))?.[1]

	for (const call of callsOn(scanned, awsReceivers, [
		'send',
	]).filter(within)) {
		const command = commandOf(call) ?? ''
		const readsOnly = AWS_READ_COMMAND.test(command)

		if (!readsOnly) {
			effects.push({
				call: `${command || 'an AWS client'}.send`,
				index: call.index,
			})
		}
	}

	for (const match of code.matchAll(/\.\s*send\s*\(\s*new\s+([\w$]+)\s*\(/g)) {
		const index = match.index + match[0].indexOf('send')

		const inHandler = inside(index, handler.open, handler.close)

		if (!inHandler) {
			continue
		}

		const writeCommand = AWS_WRITE_COMMANDS.test(match[1])

		if (!writeCommand) {
			continue
		}

		const alreadyFound = effects.some((effect) => effect.index === index)

		if (!alreadyFound) {
			effects.push({
				call: `${match[1]}.send`,
				index,
			})
		}
	}

	return effects.sort((left, right) => left.index - right.index)
}

/** The handler's change parameter, and the parts of it a pattern binds. */
function changeRoots(code: string, handler: HandlerClass): Set<string> {
	const body = code.slice(handler.open, handler.close)
	const roots = new Set<string>()

	for (const match of body.matchAll(/([\w$]+)\s*\??\s*:\s*TableChange\b/g)) {
		roots.add(match[1])
	}

	for (const match of body.matchAll(
		/\b(?:execute|handle)\s*(?:=\s*(?:async\s*)?)?\(\s*(\{[^}]*\}|[\w$]+)/g,
	)) {
		const binding = match[1]
		const destructures = binding.startsWith('{')

		if (!destructures) {
			roots.add(binding)
			continue
		}

		for (const entry of binding.slice(1, -1).split(',')) {
			const name = /^\s*([\w$]+)\s*(?::\s*([\w$]+))?/.exec(entry)

			if (name) {
				roots.add(name[2] ?? name[1])
			}
		}
	}

	return roots
}

/**
 * Does `key` derive from the change, and nothing fresh per attempt? Locals
 * the key reads are expanded to their initializers, transitively.
 */
function judgeKey(
	code: string,
	handler: HandlerClass,
	key: string,
): 'derived' | 'fresh' | 'unrelated' {
	const body = code.slice(handler.open, handler.close)
	const initializers = new Map<string, string>()

	for (const match of body.matchAll(
		/\b(?:const|let|var)\s+(\{[^}]*\}|[\w$]+)\s*(?::[^=;\n]+)?=(?!=)\s*([^\n;]+)/g,
	)) {
		const binding = match[1]
		const destructures = binding.startsWith('{')
		const names = destructures
			? binding
					.slice(1, -1)
					.split(',')
					.map(
						(entry) =>
							/^\s*([\w$]+)\s*(?::\s*([\w$]+))?/.exec(entry)?.slice(1, 3) ?? [],
					)
					.map(([key, local]) => local ?? key ?? '')
			: [
					binding,
				]

		for (const name of names) {
			if (name) {
				initializers.set(name, match[2])
			}
		}
	}

	let text = key
	const seen = new Set<string>()
	const queue = [
		key,
	]

	while (queue.length > 0) {
		const expression = queue.shift() as string

		for (const [token] of expression.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)) {
			const initializer = initializers.get(token)

			if (initializer === undefined) {
				continue
			}

			const expanded = seen.has(token)

			if (!expanded) {
				seen.add(token)
				text += ` ${initializer}`
				queue.push(initializer)
			}
		}
	}

	const freshPerAttempt = FRESH_PER_ATTEMPT.test(text)

	if (freshPerAttempt) {
		return 'fresh'
	}

	const roots = changeRoots(code, handler)
	const derived = [
		...roots,
	].some((root) =>
		new RegExp(`(?<![\\w$.])${root.replace(/\$/g, '\\$')}\\b`).test(text),
	)

	return derived ? 'derived' : 'unrelated'
}

type Finding = {
	index: number
	message: string
}

export function streamFindings(
	source: string,
	scanned: Scanned,
	handler: HandlerClass,
): Finding[] {
	const { code } = scanned
	const findings: Finding[] = []
	const where = `a dynamodb-stream handler (${handler.name || 'anonymous'})`

	// Guards: `IdempotencyService.run(key, …)` spans, and @Idempotent methods.
	const spans: Array<
		[
			number,
			number,
		]
	> = []
	const idempotency = receiversOf(
		code,
		classAliases(source, scanned, 'IdempotencyService', IDEMPOTENCY),
	)

	for (const call of callsOn(scanned, idempotency, [
		'run',
	])) {
		const inHandler = inside(call.index, handler.open, handler.close)

		if (!inHandler) {
			continue
		}

		spans.push([
			call.open,
			call.close,
		])

		const key = splitTopLevel(code, call.open + 1, call.close)[0]
		const keyText = key ? code.slice(key[0], key[1]).trim() : ''
		const verdict = keyText ? judgeKey(code, handler, keyText) : 'unrelated'

		if (verdict !== 'derived') {
			findings.push({
				index: call.index,
				message: `${where} keys IdempotencyService.run with \`${source
					.slice(key?.[0] ?? call.open, key?.[1] ?? call.open)
					.trim()}\`, ${
					verdict === 'fresh'
						? 'a value generated per attempt — a retried record gets a new key and repeats the effect'
						: 'which does not derive from the change — two changes can share it, and a retried one is not recognized'
				}; key it by change.sequence, or a value computed from the change`,
			})
		}
	}

	const idempotent = [
		...importsOf(source, scanned),
	]
		.filter((binding) => {
			if (binding.imported !== 'Idempotent') {
				return false
			}

			return IDEMPOTENCY.test(binding.module)
		})
		.map((binding) => binding.local)
	const info = classesOf(source, scanned).find(
		(candidate) => candidate.offset === handler.offset,
	)
	const members = [
		...(info?.members ?? []),
	].sort((left, right) => left.offset - right.offset)

	members.forEach((member, index) => {
		const decorated = member.decorators.some((decorator) =>
			idempotent.some((name) =>
				new RegExp(`^@${name.replace(/\$/g, '\\$')}\\s*\\(`).test(decorator),
			),
		)

		if (decorated) {
			spans.push([
				member.offset,
				members[index + 1]?.offset ?? handler.close,
			])
		}
	})

	for (const effect of effectsIn(source, scanned, handler)) {
		const guarded = spans.some(([open, close]) =>
			inside(effect.index, open, close),
		)

		if (guarded) {
			continue
		}

		findings.push({
			index: effect.index,
			message: `${where} calls ${effect.call} outside @turystack/nestjs-idempotency — the stream delivers at least once: an invocation that errors or times out as a whole runs its batch again, and a bisected retry runs part of it twice (ReportBatchItemFailures resumes from the failed record, so only that is spared), so this effect repeats; run it inside IdempotencyService.run keyed by change.sequence, or put @Idempotent on the method that makes it`,
		})
	}

	return findings.sort((left, right) => left.index - right.index)
}

export const streamHandlerIdempotent: Check = {
	id: 'stream-handler-idempotent',
	rules: [
		'DST-2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let handlers = 0

		for (const file of context.files) {
			const sourceFile = SOURCE_FILE.test(file)

			if (!sourceFile) {
				continue
			}

			const testOrDeclaration = NOT_SOURCE.test(file)

			if (testOrDeclaration) {
				continue
			}

			const source = await context.read(file)
			const declaresHandler = /@Handler\s*\(/.test(source)

			if (!declaresHandler) {
				continue
			}

			const scanned = scan(source)

			for (const handler of handlerClasses(source, scanned)) {
				if (handler.kind !== 'dynamodb-stream') {
					continue
				}

				handlers += 1

				for (const finding of streamFindings(source, scanned, handler)) {
					violations.push({
						file,
						line: lineOf(source, finding.index),
						message: finding.message,
						rule: 'DST-2',
					})
				}
			}
		}

		return conclude(
			'stream-handler-idempotent',
			violations,
			handlers,
			'stream handler(s)',
		)
	},
}
