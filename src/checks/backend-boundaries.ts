import type { Check, CheckContext, Violation } from '@/types.js'

import { dependenciesOf } from '@/checks/backend-structure.js'
import { advise, conclude, lineOf } from '@/checks/conclude.js'
import { operationGraph } from '@/checks/operation-graph.js'
import { isProjectSource, isTestFile } from '@/checks/project-source.js'
import { publishingFiles } from '@/checks/publish-payload.js'
import { closeOf, scan } from '@/checks/source.js'

/** What a file of the backend may reach, and what a library already does for it. */

const PORT_FILE = /^(domains\/[^/]+\/src)\/ports\/([^/]+)\/\2\.port\.ts$/
const PORT_PROVIDER =
	/\bprovide\s*:\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)?([A-Z][A-Z0-9_]*_PORT)\b/g
const OPERATION_CLASS = /\b[A-Z]\w*(?:UseCase|Orchestrator|Flow|Step)\b/g
const ADAPTER_FILE = /^domains\/[^/]+\/src\/adapters\/.+\.ts$/
const TEST_SUPPORT = /\/(?:support\/test|testing|e2e)\//
const BACKEND_SOURCE = /^(?:domains\/[^/]+|apps\/(?:api|workers))\/src\//

function isBackendSource(context: CheckContext, file: string): boolean {
	return (
		BACKEND_SOURCE.test(file) &&
		isProjectSource(context, file) &&
		!isTestFile(file) &&
		!TEST_SUPPORT.test(file)
	)
}

/** The object literal an offset sits in, blanked code. */
function objectAround(code: string, offset: number): string {
	let depth = 0

	for (let at = offset; at >= 0; at -= 1) {
		if (code[at] === '}') {
			depth += 1
		} else if (code[at] === '{') {
			if (depth === 0) {
				return code.slice(at, closeOf(code, at) + 1)
			}

			depth -= 1
		}
	}

	return ''
}

/** Every provider of a `*_PORT` in a module's blanked code, as one text. */
export function portProvidersOf(code: string): string {
	return [
		...code.matchAll(PORT_PROVIDER),
	]
		.map((match) => objectAround(code, match.index))
		.join('\n')
}

/**
 * `ADP-7` — a port stands for a provider outside the system, and nothing else.
 *
 * Every `domains/<d>/src/ports/<name>/<name>.port.ts` has an adapter of its
 * own domain, `domains/<d>/src/adapters/<name>/…`, and no provider of a
 * `*_PORT` hands it an operation: a `*UseCase`, an `*Orchestrator`, or a flow
 * or a step of the project in its object is a finding, and so is an adapter
 * that receives one. Another domain's operation is called by a flow, in the
 * open, where a test and a reader see the order.
 */
export const portExternal: Check = {
	id: 'port-external',
	rules: [
		'ADP-7',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const graph = await operationGraph(context)
		// `GoogleOAuthFlow` is a provider's word: a flow or a step is one of the project.
		const operationIn = (names: Iterable<string>) =>
			[
				...names,
			].find(
				(name) => /(?:UseCase|Orchestrator)$/.test(name) || graph.has(name),
			)
		let inspected = 0

		for (const file of context.files) {
			const [, root, name] = PORT_FILE.exec(file) ?? []

			if (root && name) {
				inspected += 1

				const hasAdapter = context.files.some(
					(candidate) =>
						candidate.startsWith(`${root}/adapters/${name}/`) &&
						!isTestFile(candidate),
				)

				if (!hasAdapter) {
					violations.push({
						file,
						message: `no adapter in ${root}/adapters/${name}/ — a port stands for a provider outside the system; what another domain answers is called by a flow of domains/~orchestration`,
						rule: 'ADP-7',
					})
				}
			}

			if (!isBackendSource(context, file)) {
				continue
			}

			const source = await context.read(file)
			const received = ADAPTER_FILE.test(file)
				? operationIn(
						dependenciesOf(source).flatMap((dependency) =>
							dependency.name === undefined
								? []
								: [
										dependency.name,
									],
						),
					)
				: undefined

			if (received) {
				violations.push({
					file,
					message: `receives ${received} — an adapter speaks to a provider outside the system, never to an operation; the flow that needs both calls both`,
					rule: 'ADP-7',
				})
			}

			if (!source.includes('_PORT')) {
				continue
			}

			const { code } = scan(source)

			for (const match of code.matchAll(PORT_PROVIDER)) {
				inspected += 1

				const operation = operationIn(
					[
						...objectAround(code, match.index).matchAll(OPERATION_CLASS),
					].map(([found]) => found),
				)

				if (operation) {
					violations.push({
						file,
						line: lineOf(source, match.index),
						message: `${match[1]} is answered by ${operation} — a port hides a provider outside the system, never an operation; the flow that needs both calls both`,
						rule: 'ADP-7',
					})
				}
			}
		}

		return conclude('port-external', violations, inspected, 'port(s)')
	},
}

/** `useCase.execute(`; a statement run on the connection (`database.execute(sql…)`) is none. */
const OPERATION_RUN =
	/(?<!\b(?:client|connection|database|databaseService|db|transaction|trx|tx))\s*\.\s*execute\s*\((?!\s*sql\b)/i

const SUPPORT_FILE = /^domains\/[^/]+\/src\/support\/.+\.tsx?$/

/**
 * `PRJ-11` — `support/` runs no operation.
 *
 * An `.execute(` there is a use-case called from a function no one looks for:
 * the order of the steps leaves the operation that owns it. What `support/`
 * keeps is the providers list, the exceptions, the seeds and the test doubles.
 */
export const supportNoOperation: Check = {
	id: 'support-no-operation',
	rules: [
		'PRJ-11',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter(
			(file) =>
				SUPPORT_FILE.test(file) &&
				isBackendSource(context, file) &&
				!/\.seed\.ts$/.test(file),
		)

		for (const file of files) {
			const source = await context.read(file)
			const call = OPERATION_RUN.exec(scan(source).code)

			if (call) {
				violations.push({
					file,
					line: lineOf(source, call.index),
					message:
						'runs an operation in support/ — the steps belong to the orchestrator or the flow that calls them, in its own private methods',
					rule: 'PRJ-11',
				})
			}
		}

		return conclude(
			'support-no-operation',
			violations,
			files.length,
			'support file(s)',
		)
	},
}

const WORKERS_HANDLER = /^apps\/workers\/src\/.+\.handler\.ts$/
const APP_WIDE_MODULE =
	/\b((?:Config|Context|Database|I18n|Logger|Workers)Module)\s*\.\s*(?:register|forRoot|registerAsync|forRootAsync)\s*\(/g

/**
 * `BGH-7` — what every handler needs is registered once.
 *
 * `apps/workers/src/workers.module.ts` registers the configuration, the
 * context, the logger, the database and the workers' runtime; a handler
 * imports it and adds only what it alone delivers. A handler registering one
 * of them again is a copy that drifts from the other forty.
 */
export const workersOneModule: Check = {
	id: 'workers-one-module',
	rules: [
		'BGH-7',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const handlers = context.files.filter(
			(file) => WORKERS_HANDLER.test(file) && isBackendSource(context, file),
		)

		for (const file of handlers) {
			const source = await context.read(file)

			for (const match of scan(source).code.matchAll(APP_WIDE_MODULE)) {
				violations.push({
					file,
					line: lineOf(source, match.index),
					message: `${match[1]} registered in a handler — apps/workers/src/workers.module.ts registers it once and every handler imports that module`,
					rule: 'BGH-7',
				})
			}
		}

		return conclude(
			'workers-one-module',
			violations,
			handlers.length,
			'workers handler file(s)',
		)
	},
}

const ACTOR_FILE = /\.event-actor\.ts$/
/** `actor: actorOf(profile)`; a constant's (`providerActor('stripe')`) reads no context. */
const ACTOR_CALL =
	/\bactor\s*:\s*(?:this\s*\.\s*)?(\w*[aA]ctor\w*)\s*\((?!\s*(['"])[^'"]*\2\s*\))/g
const ACTOR_VARIABLE =
	/\bconst\s+actor\s*=\s*(?:this\s*\.\s*)?(\w*[aA]ctor\w*)\s*\((?!\s*(['"])[^'"]*\2\s*\))/g
const PUBLISH_CALL = /\.\s*publish\s*\(/g

/** Whether a publish of the file names a variable `actor`, by the shorthand. */
function publishesActor(code: string): boolean {
	return [
		...code.matchAll(PUBLISH_CALL),
	].some((match) => {
		const open = match.index + match[0].length - 1

		return /[{,]\s*actor\s*[,}]/.test(code.slice(open, closeOf(code, open)))
	})
}

/**
 * `EVT-16` — the publisher fills who acted.
 *
 * `@turystack/nestjs-events` reads the actor off the operation's context and
 * fills the payload's `actor` when it is left out, so an operation that builds
 * one repeats the library, domain by domain, in the publish or in a variable
 * before it. An operation that knows better (a webhook, whose actor is the
 * provider) writes the literal, or a helper over one, which are not read here.
 */
export const eventActorFromPublisher: Check = {
	id: 'event-actor-from-publisher',
	rules: [
		'EVT-16',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = await publishingFiles(context)
		const copies = context.files.filter(
			(file) => ACTOR_FILE.test(file) && isBackendSource(context, file),
		)

		for (const file of copies) {
			violations.push({
				file,
				message:
					"builds an event's actor — the publisher fills it from the context; delete the file and leave `actor` out of the publish",
				rule: 'EVT-16',
			})
		}

		for (const file of files) {
			const source = await context.read(file)

			const { code } = scan(source)

			for (const match of [
				...code.matchAll(ACTOR_CALL),
				...(publishesActor(code) ? code.matchAll(ACTOR_VARIABLE) : []),
			]) {
				violations.push({
					file,
					line: lineOf(source, match.index),
					message: `actor built by ${match[1]}() — leave it out: the publisher fills it from the operation's context`,
					rule: 'EVT-16',
				})
			}
		}

		return conclude(
			'event-actor-from-publisher',
			violations,
			files.length + copies.length,
			'publishing file(s)',
		)
	},
}

const FORMATTER =
	/\bIntl\s*\.\s*DateTimeFormat\s*\(|\.\s*toLocaleDateString\s*\(/g
/** The locales that write a date as `YYYY-MM-DD`: a day read out of a text. */
const ISO_LOCALE = /^\s*(['"])(?:en-CA|sv-SE|fr-CA)\1/

/** Whether the first argument at an offset is such a locale, a constant of the file included. */
function takesIsoLocale(source: string, offset: number): boolean {
	const rest = source.slice(offset)
	const constant = /^\s*([A-Za-z_$][\w$]*)\s*[,)]/.exec(rest)?.[1]
	const value = constant
		? new RegExp(
				`\\bconst\\s+${constant.replaceAll('$', '\\$')}\\s*=([^\\n]*)`,
			).exec(source)?.[1]
		: rest

	return ISO_LOCALE.test(value ?? '')
}

/**
 * `PRJ-19` — a day in a time zone comes from `@turystack/units`.
 *
 * `dateInZone`, `addDaysToDate` and `dayInZone` answer which day it is there
 * and when it starts and ends. Read in the backend's source: a date's
 * `.formatToParts(`, and `Intl.DateTimeFormat` or `toLocaleDateString` in a
 * locale that writes `YYYY-MM-DD`, the ways a project rebuilds them. Adding 24
 * hours to midnight is wrong on the day the clock changes too, but it reads
 * like any duration: it stays with the review.
 */
export const dayFromUnits: Check = {
	id: 'day-from-units',
	rules: [
		'PRJ-19',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => isBackendSource(context, file))

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)
			const formatters = [
				...code.matchAll(FORMATTER),
			].filter((match) => takesIsoLocale(source, match.index + match[0].length))
			const [first] = [
				...formatters,
				// A number has parts as well (`Intl.NumberFormat`).
				...(/\bDateTimeFormat\b/.test(code)
					? code.matchAll(/\.\s*formatToParts\s*\(/g)
					: []),
			]

			if (first) {
				violations.push({
					file,
					line: lineOf(source, first.index),
					message:
						'computes a day in a time zone by hand — use dateInZone, addDaysToDate or dayInZone of @turystack/units, which hold on the day the clock changes',
					rule: 'PRJ-19',
				})
			}
		}

		return conclude(
			'day-from-units',
			violations,
			files.length,
			'backend file(s)',
		)
	},
}

/** `.send(topic, { …, recipient_user_ids: <value> })`. */
const LISTED = /\brecipient_user_ids\s*:\s*([^,}\n]+)/g

/**
 * `EVT-17` — a group of people is the topic's, resolved after the commit.
 *
 * A use-case that reads a list and names everyone in `recipient_user_ids`
 * holds its transaction while it reads people. `defineNotificationRecipients`
 * gives the topic a group the worker resolves. A warning, not a failure: the
 * list may be the fact's own (who was in the event when it was cancelled), and
 * only the author knows.
 */
export const notificationGroupOverList: Check = {
	id: 'notification-group-over-list',
	rules: [
		'EVT-17',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = await publishingFiles(context)

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)

			for (const match of code.matchAll(LISTED)) {
				if (!/\.\s*map\s*\(/.test(match[1])) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, match.index),
					message:
						'names a list read in the operation — a group on the topic (defineNotificationRecipients) is resolved in the worker, after the commit; keep the list only when the fact itself fixes who they are',
					rule: 'EVT-17',
				})
			}
		}

		return advise(
			conclude(
				'notification-group-over-list',
				violations,
				files.length,
				'publishing file(s)',
			),
		)
	},
}

export const BACKEND_BOUNDARY_CHECKS: Check[] = [
	dayFromUnits,
	eventActorFromPublisher,
	notificationGroupOverList,
	portExternal,
	supportNoOperation,
	workersOneModule,
]
