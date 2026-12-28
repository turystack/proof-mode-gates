import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { composes, isUnderOperations } from '@/checks/operation-files.js'
import { isTestSupport } from '@/checks/project-source.js'
import { closeOf, scan } from '@/checks/source.js'

/**
 * Every write announces itself, and every notification rides the bus.
 *
 * A use-case that changes state publishes the fact after its transaction
 * commits (`EVT-9`); a notification — in-app, e-mail, WhatsApp, push — is
 * never delivered inside the request: `notificationService.send(topic, …)`
 * (`@turystack/nestjs-notifications`, never awaited) publishes
 * `NotificationRequested`, the workers' `NotificationHandler` renders and
 * delivers it (`EVT-10`, `EVT-11`), and the deploy has the rule, the queue
 * and the DLQ that path needs (`EVT-12`).
 */

const TEST_FILE = /\.(?:test|spec|e2e\.test)\.[cm]?tsx?$/

/** A use-case or an orchestrator: its operation file, never its test or barrel. */
function isOperation(file: string): boolean {
	const underOperations = /\.tsx?$/.test(file) && isUnderOperations(file)

	if (!underOperations) {
		return false
	}

	const isTest = TEST_FILE.test(file)

	if (isTest) {
		return false
	}

	return !/(?:^|\/)index\.tsx?$|\.(?:types|schema|constants|mock)\.ts$/.test(
		file,
	)
}

/** A repository write: what makes a fact somebody may react to. */
const REPOSITORY_WRITE =
	/\b\w*Repository\s*\.\s*(?:insert|insertMany|update\w*|upsert\w*|softDelete\w*|delete\w*|restore\w*)\s*\(/

const PUBLISH = /\bpublisherService\s*\.\s*publish\s*\(/

/** A publish of a fact that closes the parent: `…Canceled`, `…Removed`, `…Deleted`, `…Archived`, `…Ended`. */
const PARENT_FACT =
	/\bpublisherService\s*\.\s*publish\s*\(\s*\w*(?:Canceled|Removed|Deleted|Archived|Ended)\b/

/** A batch write: one statement over every row a `where` matches. */
const BATCH_WRITE =
	/\b\w*Repository\s*\.\s*(?:updateMany|softDeleteMany|deleteMany)\s*\(/

const REPOSITORY_WRITE_GLOBAL = new RegExp(REPOSITORY_WRITE.source, 'g')

/** Every repository write in the code is a batch write — no single-row write. */
function writesOnlyInBatch(code: string): boolean {
	const writes = code.match(REPOSITORY_WRITE_GLOBAL) ?? []

	return writes.every((write) => BATCH_WRITE.test(write))
}

/**
 * One class of a file: its name, its `@Handler(…)` options when it has one,
 * and its body, from the `class` keyword to the next class of the file.
 */
type ClassUnit = {
	file: string
	name: string
	/** Offset of the `class` keyword. */
	start: number
	/** Offset where the next class starts, or the end of the file. */
	end: number
	/** The `@Handler(…)` written right before this class, up to its `class` keyword. */
	handler: string | undefined
	body: string
}

const CLASS = /\bclass\s+(\w+)/g

/** Every class a file declares, each with its own decorator and body. */
function classesOf(file: string, code: string): ClassUnit[] {
	const matches = [
		...code.matchAll(CLASS),
	]

	return matches.map((match, index) => {
		const start = match.index
		const end = matches[index + 1]?.index ?? code.length
		const before = code.slice(matches[index - 1]?.index ?? 0, start)
		const at = before.search(/@Handler\s*\((?![\s\S]*@Handler\s*\()/)

		return {
			body: code.slice(start, end),
			end,
			file,
			handler: at < 0 ? undefined : before.slice(at),
			name: match[1] as string,
			start,
		}
	})
}

/** The identifiers after `event:` and inside `events: [ … ]` of `@Handler(…)` options. */
function handledEvents(options: string): string[] {
	const single = [
		...options.matchAll(/\bevent\s*:\s*([\w.]+)/g),
	].map((match) => match[1] as string)
	const many = [
		...options.matchAll(/\bevents\s*:\s*\[([^\]]*)\]/g),
	].flatMap((match) =>
		(match[1] as string)
			.split(',')
			.map((name) => name.trim())
			.filter(Boolean),
	)

	return [
		...single,
		...many,
	]
}

/** An event constant that names a deletion: `…Deleted`, never `…Undeleted`. */
const DELETION_EVENT = /(?<![Uu]n)Deleted$/

/** A handler of a parent's deletion: every event its `@Handler` subscribes to is a `…Deleted`. */
function handlesOnlyDeletions(unit: ClassUnit): boolean {
	if (!unit.handler) {
		return false
	}

	const events = handledEvents(unit.handler)

	if (events.length === 0) {
		return false
	}

	return events.every((event) =>
		DELETION_EVENT.test(event.split('.').pop() ?? ''),
	)
}

/** The classes whose own body injects `name` through `@Inject(Name)`. */
function injectorsOf(name: string, units: ClassUnit[]): ClassUnit[] {
	const injection = new RegExp(`@Inject\\s*\\(\\s*${name}\\s*\\)`)

	return units.filter((unit) => injection.test(unit.body))
}

/** A consumer of every event of the bus: its `@Handler` declares `allEvents: true`, or takes the options `@turystack/nestjs-audit` declares it in. */
function handlesAllEvents(unit: ClassUnit): boolean {
	return (
		unit.handler !== undefined &&
		/\ballEvents\s*:\s*true\b|\bAUDIT_TRAIL_HANDLER_OPTIONS\b/.test(
			unit.handler,
		)
	)
}

/**
 * An orchestrator that carries the parent's fact: besides the batch write of
 * the children, it injects a use-case that publishes — the parent's event,
 * whose payload is where the children's change is announced.
 */
function carriesParentFact(
	unit: ClassUnit,
	units: ClassUnit[],
	child: string,
): boolean {
	const orchestrator = composes(unit.file)

	if (!orchestrator) {
		return false
	}

	const injected = [
		...unit.body.matchAll(/@Inject\s*\(\s*(\w+)\s*\)/g),
	].map((match) => match[1] as string)

	return injected
		.filter((name) => name !== child)
		.some((name) =>
			units.some(
				(candidate) =>
					candidate.name === name &&
					/(?:^|\/)use-cases\//.test(candidate.file) &&
					PARENT_FACT.test(candidate.body),
			),
		)
}

/**
 * Reached only from a deletion, or only from orchestrators that publish the
 * parent's fact the children's batch change belongs to.
 */
function reachedOnlyFromParentFact(name: string, units: ClassUnit[]): boolean {
	return reachedOnlyFrom(
		name,
		units,
		(unit) =>
			handlesOnlyDeletions(unit) || carriesParentFact(unit, units, name),
	)
}

/** The aggregate an operation belongs to: `billing/invoice` of `domains/billing/src/use-cases/invoice/…`. */
function aggregateOf(file: string): string | undefined {
	const match =
		/(?:^|\/)domains\/([^/]+)\/src\/(?:use-cases|orchestrators)\/([^/]+)\/[^/]+\/[^/]+$/.exec(
			file,
		)

	return match ? `${match[1]}/${match[2]}` : undefined
}

/** The operations a class injects, by name. */
function injectedBy(unit: ClassUnit, units: ClassUnit[]): ClassUnit[] {
	const names = new Set(
		[
			...unit.body.matchAll(/@Inject\s*\(\s*(\w+)\s*\)/g),
		].map((match) => match[1] as string),
	)

	return units.filter((candidate) => names.has(candidate.name))
}

/**
 * A composition that announces the aggregate's fact itself: besides the write,
 * it runs — directly or through the operations it composes — another operation
 * of the same aggregate that publishes. The provider's id kept beside an
 * invoice that is then marked paid is one fact, `…invoice_paid`.
 */
function announcesAggregate(
	unit: ClassUnit,
	units: ClassUnit[],
	writer: ClassUnit,
	path: ReadonlySet<string> = new Set<string>(),
): boolean {
	const visited = path.has(unit.name)
	const composition = composes(unit.file)

	if (visited || !composition) {
		return false
	}

	const next = new Set([
		...path,
		unit.name,
	])

	return injectedBy(unit, units)
		.filter((candidate) => candidate.name !== writer.name)
		.some((candidate) => {
			const same = aggregateOf(candidate.file) === aggregateOf(writer.file)
			const publishes = PUBLISH.test(candidate.body)

			return (
				(same && publishes) ||
				announcesAggregate(candidate, units, writer, next)
			)
		})
}

/**
 * Reached only from handlers the predicate accepts: every class that injects
 * `name` is one, or an orchestrator whose own injectors all are.
 */
function reachedOnlyFrom(
	name: string,
	units: ClassUnit[],
	accepts: (unit: ClassUnit) => boolean,
	path: ReadonlySet<string> = new Set<string>(),
): boolean {
	if (path.has(name)) {
		return false
	}

	const injectors = injectorsOf(name, units)

	if (injectors.length === 0) {
		return false
	}

	const next = new Set([
		...path,
		name,
	])

	return injectors.every((injector) => {
		const accepted = accepts(injector)

		if (accepted) {
			return true
		}

		const orchestrator = composes(injector.file)

		if (!orchestrator) {
			return false
		}

		return reachedOnlyFrom(injector.name, units, accepts, next)
	})
}

/** Source that may inject an operation: TypeScript outside tests. */
function isInjectingSource(file: string): boolean {
	const typescript = /\.[cm]?tsx?$/.test(file)

	if (!typescript) {
		return false
	}

	return !TEST_FILE.test(file)
}

/**
 * `EVT-9` — a use-case or orchestrator that writes through a repository
 * publishes its event (`publisherService.publish`), which leaves after the
 * outermost commit. An action with no event is one nothing can react to
 * without editing the use-case.
 *
 * One write is exempt: the cascade of a parent's deletion. When the parent's
 * `…_deleted` event is the fact, its consumers take their own rows out in one
 * batch per table and announce nothing per row. Mechanically: the operation
 * writes only through `updateMany`, `softDeleteMany` or `deleteMany`, and
 * every class that injects its class is a handler whose `@Handler`
 * subscribes only to `…Deleted` events — directly, or through an
 * orchestrator that only such handlers inject.
 *
 * The same batch write is also exempt when it is the children's side of a
 * parent's fact: every class that injects it is an orchestrator that also
 * runs a use-case publishing that fact (the parent's `…_canceled`, whose
 * payload carries the children), or one only such orchestrators or deletion
 * handlers inject. The fact is announced once, by the parent, in the same
 * transaction; an event per child would announce it twice.
 *
 * A step of one fact is exempt too, whatever its write: every composition
 * that runs it also runs an operation of the same aggregate that publishes.
 * The aggregate changed once, in one transaction, and says so once. A write
 * of another aggregate, or one a controller or a handler reaches directly,
 * owes its own event.
 *
 * What is left is bookkeeping nobody can react to — a number sequence, a
 * lock, a provider's id — and the project declares it, one operation at a time
 * and with the reason, in `turystack.exceptions`.
 *
 * And the recorder of every fact: an operation reached only from handlers
 * declaring `{ allEvents: true }` (directly, or through an orchestrator only
 * they inject) writes the trace of facts already published — an audit trail.
 * An event of its own would reach the same handler and record itself, so it
 * publishes none.
 */
export const useCasePublishes: Check = {
	id: 'use-case-publishes',
	rules: [
		'EVT-9',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let writers = 0
		let units: ClassUnit[] | undefined

		const injectingClasses = async () => {
			units ??= (
				await Promise.all(
					context.files
						.filter(isInjectingSource)
						.map(async (file) =>
							classesOf(file, scan(await context.read(file)).code),
						),
				)
			).flat()

			return units
		}

		for (const file of context.files.filter(isOperation)) {
			const { code } = scan(await context.read(file))
			const write = REPOSITORY_WRITE.exec(code)

			if (!write) {
				continue
			}

			writers += 1

			const publishes = PUBLISH.test(code)

			if (publishes) {
				continue
			}

			const writer = classesOf(file, code).find(
				(unit) => unit.start <= write.index && write.index < unit.end,
			)
			const cascade =
				writer !== undefined &&
				writesOnlyInBatch(code) &&
				reachedOnlyFromParentFact(writer.name, await injectingClasses())

			if (cascade) {
				continue
			}

			const step =
				writer !== undefined &&
				aggregateOf(file) !== undefined &&
				reachedOnlyFrom(
					writer.name,
					await injectingClasses(),
					(unit) =>
						units !== undefined && announcesAggregate(unit, units, writer),
				)

			if (step) {
				continue
			}

			const recorder =
				writer !== undefined &&
				reachedOnlyFrom(writer.name, await injectingClasses(), handlesAllEvents)

			if (recorder) {
				continue
			}

			violations.push({
				file,
				line: lineOf(code, write.index),
				message:
					"writes through a repository and publishes nothing — every state change publishes its `<domain>.<entity>_<past>` event (`this.publisherService.publish(Event, data)`, after the commit); only the batch cascade of a parent's deletion (`updateMany`/`softDeleteMany`/`deleteMany`, injected only by a `@Handler` of `…Deleted` events or an orchestrator only such handlers inject) publishes nothing per row, nor the children's batch change an orchestrator announces in the parent's event, nor a step of a fact every composition running it announces through another operation of the same aggregate, and the recorder of every fact (injected only by `{ allEvents: true }` handlers) publishes nothing",
				rule: 'EVT-9',
			})
		}

		return conclude(
			'use-case-publishes',
			violations,
			writers,
			'writing operation(s)',
		)
	},
}

/** Where a request-time file lives: a domain or an app, outside the workers, scripts and tests. */
function isRequestSource(file: string): boolean {
	const inProject = /(?:^|\/)(?:domains|apps)\/[^/]+\/src\/.+\.[cm]?tsx?$/.test(
		file,
	)

	if (!inProject) {
		return false
	}

	const isTest = TEST_FILE.test(file) || isTestSupport(file)

	if (isTest) {
		return false
	}

	return !/(?:^|\/)apps\/workers\/|(?:^|\/)scripts\//.test(file)
}

/**
 * `EVT-10` — nothing outside the workers, scripts and tests delivers a
 * notification inline: no `/testing` deliverer of the lib
 * (`createNotificationsTestingModule`, its `channels.send`, `ChannelService`),
 * and no `await` on `notificationService.send` — it returns nothing and is
 * never awaited, the worker delivers after the commit.
 */
export const noInlineEmailSend: Check = {
	id: 'no-inline-email-send',
	rules: [
		'EVT-10',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter(isRequestSource)

		for (const file of files) {
			const source = await context.read(file)
			const testingImport =
				/from\s+'@turystack\/nestjs-notifications\/testing'/.exec(source)

			if (testingImport) {
				violations.push({
					file,
					line: lineOf(source, testingImport.index),
					message:
						'`@turystack/nestjs-notifications/testing` renders and delivers inside the call — a request sends with `notificationService.send`, and the workers deliver after the commit',
					rule: 'EVT-10',
				})
			}

			const { code } = scan(source)

			for (const match of code.matchAll(
				/\bawait\s+(?:this\s*\.\s*)?notification(?:s|Service)\s*\.\s*send\s*\(|\b(?:channelService|channels)\s*\.\s*send\s*\(/g,
			)) {
				violations.push({
					file,
					line: lineOf(code, match.index ?? 0),
					message:
						'a notification delivered or awaited inside the request — call `notificationService.send(topic, …)` without `await`: it publishes `NotificationRequested` after the commit, and the workers deliver it',
					rule: 'EVT-10',
				})
			}
		}

		return conclude(
			'no-inline-email-send',
			violations,
			files.length,
			'source file(s)',
		)
	},
}

/**
 * An import of a message template: an e-mail or WhatsApp file (the domain's
 * `notifications/emails/` and `notifications/whatsapp/`, or an old place), or
 * the shared templates package of before 2026-12-20.
 */
const TEMPLATE_IMPORT =
	/from\s+'(?:[^']*\/messaging-templates(?:\/[^']*)?|[^']*(?:\/emails\/|\.email\.js|\/whatsapp\/|\.whatsapp\.js)[^']*)'/

/** An import of a notification topic: the domain's `notifications/` folder, or a `.topic.js` file. */
const TOPIC_IMPORT = /from\s+'[^']*(?:\/notifications(?:\/[^']*)?|\.topic\.js)'/

/**
 * `EVT-11` — an operation notifies through `notificationService.send(topic,
 * …)`: one that imports a topic sends it there, and none imports a message
 * template itself nor renders or delivers one; no domain talks to a mail
 * provider. The topic is the one file that imports its templates — it sits in
 * the domain's `notifications/` beside them and is no operation, so this
 * check never reads it (where the templates live is `PRJ-15`,
 * `email-template-jsx`).
 */
export const emailThroughPublish: Check = {
	id: 'email-through-publish',
	rules: [
		'EVT-11',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let senders = 0

		for (const file of context.files.filter(isRequestSource)) {
			const source = await context.read(file)
			const providerImport =
				/(?:^|\/)domains\//.test(file) &&
				/from\s+'(?:@aws-sdk\/client-sesv2|nodemailer)'/.exec(source)

			if (providerImport) {
				violations.push({
					file,
					line: lineOf(source, providerImport.index),
					message:
						'a domain talks to the mail provider — a notification goes through `notificationService.send` and the workers deliver it',
					rule: 'EVT-11',
				})
			}

			if (!isOperation(file)) {
				continue
			}

			const templateImport = TEMPLATE_IMPORT.exec(source)
			const topicImport = TOPIC_IMPORT.test(source)

			if (!templateImport && !topicImport) {
				continue
			}

			senders += 1

			if (templateImport) {
				violations.push({
					file,
					line: lineOf(source, templateImport.index),
					message:
						"an operation imports a message template (e-mail or WhatsApp) — it sends a topic with `notificationService.send(topic, …)`, and only the topic imports its templates, beside it in the domain's `notifications/`",
					rule: 'EVT-11',
				})
				continue
			}

			const { code } = scan(source)
			const sendsTopic = /\bnotification(?:s|Service)\s*\.\s*send\s*\(/.test(
				code,
			)

			if (!sendsTopic) {
				violations.push({
					file,
					message:
						'imports a notification topic and does not send it with `notificationService.send` — the request is published after the commit and the workers deliver it',
					rule: 'EVT-11',
				})
			}
		}

		return conclude(
			'email-through-publish',
			violations,
			senders,
			'operation(s) sending notifications',
		)
	},
}

/**
 * `EVT-12` — a project that sends notifications deploys their worker:
 * `infra/infra.ts` declares `workers({ app })`, and that app holds the
 * `eventbridge-sqs` handler on `NotificationRequested` — the bus rule → one
 * queue → its DLQ — whose body is the library's `NotificationHandler`
 * (`@turystack/nestjs-notifications`).
 */
export const infraEmailPipeline: Check = {
	id: 'infra-email-pipeline',
	rules: [
		'EVT-12',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const infraFile = context.files.find((file) => file === 'infra/infra.ts')
		const manifests = context.files.filter((file) =>
			/(?:^|\/)(?:apps|domains)\/[^/]+\/package\.json$/.test(file),
		)
		let notifies = false

		for (const manifest of manifests) {
			const dependencies = await context.read(manifest)
			const declaresNotifications = dependencies.includes(
				'"@turystack/nestjs-notifications"',
			)

			if (declaresNotifications) {
				notifies = true
				break
			}
		}

		if (!infraFile || !notifies) {
			return conclude(
				'infra-email-pipeline',
				violations,
				0,
				'notification pipeline',
			)
		}

		const infra = scan(await context.read(infraFile)).code
		const declared = /\bworkers\s*\(\s*\{[^}]*\bapp\s*:\s*'([^']+)'/.exec(
			await context.read(infraFile),
		)

		if (!declared || !/\bworkers\s*\(/.test(infra)) {
			violations.push({
				file: infraFile,
				message:
					'the project sends notifications and infra/infra.ts declares no `workers({ app })` — nothing deploys the consumer of `NotificationRequested`, its queue or its DLQ',
				rule: 'EVT-12',
			})

			return conclude(
				'infra-email-pipeline',
				violations,
				1,
				'notification pipeline',
			)
		}

		const app = declared[1]
		const handlers = context.files.filter((file) =>
			new RegExp(`(?:^|/)apps/${app}/src/.+\\.handler\\.ts$`).test(file),
		)
		let consumer = false

		for (const file of handlers) {
			const { code } = scan(await context.read(file))
			const source = await context.read(file)
			// the source in either spelling: `'eventbridge-sqs'`, or the
			// deprecated `'EVENTBRIDGE-SQS'` the lib still accepts
			const queued = /(['"`])eventbridge-sqs\1/i.test(source)
			const onRequest = /\bevent\s*:\s*NotificationRequested\b/.test(code)
			const libraryBody = /\bextends\s+NotificationHandler\b/.test(code)

			if (queued && onRequest && libraryBody) {
				consumer = true
			}
		}

		if (!consumer) {
			violations.push({
				file: `apps/${app}`,
				message:
					"no `@Handler('eventbridge-sqs', { event: NotificationRequested })` class extending `NotificationHandler` — the notifications reach the bus and nothing delivers them",
				rule: 'EVT-12',
			})
		}

		return conclude(
			'infra-email-pipeline',
			violations,
			1,
			'notification pipeline',
		)
	},
}

/** An app's source, never its tests or what it generated. */
function isAppSource(file: string): boolean {
	const underApps = /^apps\/[^/]+\/src\/.+\.tsx?$/.test(file)

	if (!underApps) {
		return false
	}

	return !TEST_FILE.test(file)
}

/** A raw HTML element in JSX: what a template's body never writes. */
const RAW_ELEMENT =
	/<(?:p|div|span|a|h[1-6]|table|tr|td|img|br|hr|strong|b|em|button|section|html|body|head)[\s>/]/

/**
 * What the project's sources say about its notification topics: the names
 * bound to `defineTopic(…)` with an `email` channel and without one, and
 * every `const <name> = [ … ]` list, by name — what a module's `topics`
 * reads.
 */
type TopicIndex = {
	email: Set<string>
	lists: Map<string, string[]>
	other: Set<string>
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/g

async function topicIndex(context: CheckContext): Promise<TopicIndex> {
	const index: TopicIndex = {
		email: new Set(),
		lists: new Map(),
		other: new Set(),
	}

	for (const file of context.files) {
		const isSource = /\.tsx?$/.test(file) && !TEST_FILE.test(file)

		if (!isSource) {
			continue
		}

		const source = await context.read(file)
		const { code } = scan(source)

		for (const match of code.matchAll(
			/\bconst\s+(\w+)\s*(?::[^=]*)?=\s*defineTopic\s*(?:<[^>]*>)?\s*\(/g,
		)) {
			const open = (match.index ?? 0) + match[0].length - 1
			const close = closeOf(code, open)
			const body = code.slice(open, close === -1 ? undefined : close)
			const channel = /\bemail\s*:/.test(body) ? index.email : index.other

			channel.add(match[1] ?? '')
		}

		for (const match of source.matchAll(
			/\bconst\s+(\w+)\s*(?::[^=]*)?=\s*\[([^\]]*)\]/g,
		)) {
			index.lists.set(match[1] ?? '', (match[2] ?? '').match(IDENTIFIER) ?? [])
		}
	}

	return index
}

/**
 * Whether a `NotificationsModule.forRoot` sends e-mail: it configures the
 * `email` channel, or its `topics` may hold a topic with an e-mail channel.
 * The topics are followed through `const` lists (and their spreads); a name
 * that is no known `defineTopic`, or a `topics` the read cannot follow,
 * counts as e-mail — only a module whose every topic is known to send no
 * e-mail is let off.
 */
function configuresEmail(options: string, index: TopicIndex): boolean {
	const emailChannel = /\bemail\s*:/.test(options)

	if (emailChannel) {
		return true
	}

	const literal = /\btopics\s*:\s*\[([^\]]*)\]/.exec(options)
	const named = /\btopics\s*:\s*([A-Za-z_$][\w$]*)/.exec(options)
	const shorthand = /\btopics\s*[,}\n]/.test(options)

	if (!literal && !named && !shorthand) {
		return false
	}

	const pending = literal
		? [
				...((literal[1] ?? '').match(IDENTIFIER) ?? []),
			]
		: [
				named?.[1] ?? 'topics',
			]
	const seen = new Set<string>()

	while (pending.length > 0) {
		const name = pending.pop() ?? ''

		if (seen.has(name)) {
			continue
		}

		seen.add(name)

		if (index.email.has(name)) {
			return true
		}

		if (index.other.has(name)) {
			continue
		}

		const list = index.lists.get(name)

		if (!list) {
			return true
		}

		pending.push(...list)
	}

	return false
}

/**
 * `EVT-14` — every e-mail wears the brand's layout. Each app that registers
 * a `NotificationsModule.forRoot` sending e-mail — the `email` channel set,
 * or a topic with an `email` channel in its `topics`; a module whose topics
 * send no e-mail has none to dress — passes `email.layout`, its brand from
 * the brand package (`emailBrand(…)`) and its stage from `STAGE` — so the
 * logo, the signature and, off `prd`, the test banner reach every message —
 * and a template's body (`*.email.tsx`) is the lib's blocks, never raw HTML,
 * which would hold its own colours and miss the brand's.
 */
export const emailLayout: Check = {
	id: 'email-layout',
	rules: [
		'EVT-14',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let inspected = 0
		const topics = await topicIndex(context)

		for (const file of context.files.filter(isAppSource)) {
			const source = await context.read(file)
			const call = /\bNotificationsModule\s*\.\s*forRoot\s*\(/.exec(source)

			if (!call) {
				continue
			}

			const options = source.slice(call.index)
			const sendsEmail = configuresEmail(options, topics)

			// A module whose topics send no e-mail has none to dress.
			if (!sendsEmail) {
				continue
			}

			inspected += 1

			const hasLayout = /\blayout\s*:/.test(options)
			const brandFromPackage = /\bemailBrand\s*\(/.test(options)
			const stageFromConfig =
				/\bstage\s*:\s*config\s*\.\s*get\(\s*['"]STAGE['"]\s*\)/.test(options)

			if (!(hasLayout && brandFromPackage && stageFromConfig)) {
				violations.push({
					file,
					line: lineOf(source, call.index),
					message:
						"`NotificationsModule.forRoot` without `email: { layout: { brand: emailBrand(), stage: config.get('STAGE') } }` — its e-mails go out without the brand and, on a test stage, without the banner that marks them a test",
					rule: 'EVT-14',
				})
			}
		}

		for (const file of context.files) {
			const isTemplate = /\.email\.tsx$/.test(file)

			if (!isTemplate) {
				continue
			}

			inspected += 1

			const source = await context.read(file)
			const raw = RAW_ELEMENT.exec(source)

			if (raw) {
				violations.push({
					file,
					line: lineOf(source, raw.index),
					message: `a template's body is the lib's blocks (EmailHeading, EmailText, EmailStrong, EmailButton, EmailCode) — '${raw[0].trim()}' is raw HTML, styled by nobody`,
					rule: 'EVT-14',
				})
			}
		}

		return conclude(
			'email-layout',
			violations,
			inspected,
			'e-mail module(s) and template(s)',
		)
	},
}

export const EMAIL_EVENT_CHECKS: Check[] = [
	emailLayout,
	emailThroughPublish,
	infraEmailPipeline,
	noInlineEmailSend,
	useCasePublishes,
]
