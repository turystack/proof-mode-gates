import type { Check, CheckContext, Violation } from '@/types.js'

import { contractCalls } from '@/checks/action-decisions.js'
import { conclude } from '@/checks/conclude.js'
import {
	LIFECYCLE_VERBS,
	leadingVerb,
	ORCHESTRATOR_VERBS,
	PROJECT_VERBS_KEY,
	projectLifecycleVerbs,
	TABLE_VERBS,
} from '@/checks/operation-naming.js'
import { isContractFile } from '@/checks/project-root.js'
import { closeOf, scan } from '@/checks/source.js'

/**
 * The verbs an operationId may start with, in PascalCase: the table, the
 * lifecycle and the person's, a relation's `Add`, and the lifecycle verbs the
 * project declares (`turystack.lifecycleVerbs`, `UC-13`).
 */
const SKILL_VERBS = [
	...TABLE_VERBS,
	...LIFECYCLE_VERBS,
	...ORCHESTRATOR_VERBS,
	'Add',
]

/** `HandOver` → `handOver`: how a verb opens an operationId. */
const camelVerb = (verb: string) =>
	`${verb.charAt(0).toLowerCase()}${verb.slice(1)}`

/** camelCase letters and digits: `revokeInvitation`, `getMemberImpact`. */
const OPERATION_ID = /^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)*$/

const HTTP_VERBS = '(?:get|post|put|patch|delete)'

const pascal = (word: string) =>
	word
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join('')

/** The literal `operationId:` of one `defineRoute({…})`: `undefined` when absent, `null` when not a literal. */
function operationIdOf(call: string): string | null | undefined {
	const { code } = scan(call)
	const open = code.indexOf('{')
	const close = open === -1 ? -1 : closeOf(code, open)
	const body = close === -1 ? code : code.slice(open + 1, close)
	let depth = 0

	for (let at = 0; at < body.length; at += 1) {
		const character = body[at]

		if ('([{'.includes(character)) {
			depth += 1
			continue
		}

		if (')]}'.includes(character)) {
			depth -= 1
			continue
		}

		const isKey =
			depth === 0 &&
			body.startsWith('operationId', at) &&
			!/[\w$]/.test(body[at - 1] ?? '')

		if (!isKey) {
			continue
		}

		const rest = call.slice(open + 1 + at + 'operationId'.length)
		const literal = /^\s*:\s*(['"`])([^'"`$]*)\1/.exec(rest)
		const shorthandOrExpression = /^\s*[:,]/.test(rest)

		if (literal) {
			return literal[2]
		}

		return shorthandOrExpression ? null : undefined
	}

	return undefined
}

/** Every `defineRoute({…})` of a source, as written. */
function routeCalls(source: string): string[] {
	const { code } = scan(source)
	const calls: string[] = []

	for (const match of code.matchAll(/\bdefineRoute\s*(?:<[^(]*>)?\s*\(/g)) {
		const open = match.index + match[0].length - 1
		const close = closeOf(code, open)

		if (close !== -1) {
			calls.push(source.slice(open, close + 1))
		}
	}

	return calls
}

/**
 * What Kubb appends to an operation's own name, token by token: its hooks'
 * keys and options, its types, its responses by status and their enums
 * (`getMemberQueryOptions`, `GetMemberQueryResponse`, `GetMember404`,
 * `getMemberImpactQueryParamsActionEnumKey`). The whole remainder is read, so
 * a name that only starts like one (`getMemberQueryLog`) is not one.
 */
const SDK_SUFFIX =
	/^(?:\d{3}|Suspense|Query|Mutation|Key|Options|Request|Response|Path|Header|Params|Schema|(?:[A-Z][a-z0-9]*)+?Enum)*$/

/**
 * Whether a name is one the SDK generated from an operationId the audience
 * the app reads declares — the operation itself, its hook or one of its
 * helpers — and so no name read off the path, even when its resource reads
 * like an audience: `getMember` of the console's members beside a `member`
 * audience.
 */
function isDeclaredName(
	name: string,
	operationIds: ReadonlySet<string>,
): boolean {
	const bare = name.replace(/^use(?=[A-Z])/, '')
	const camel = `${bare.charAt(0).toLowerCase()}${bare.slice(1)}`

	for (const operationId of operationIds) {
		const named =
			camel.startsWith(operationId) &&
			SDK_SUFFIX.test(camel.slice(operationId.length))

		if (named) {
			return true
		}
	}

	return false
}

const KUBB_INPUT = /openapi\/([a-z][a-z0-9-]*)\.json/

/**
 * The audience whose document an app's SDK is generated from: the input its
 * `kubb.config.ts` reads, else the app's own name. A workspace package reads
 * none.
 */
async function audienceReadBy(
	file: string,
	context: CheckContext,
): Promise<string | undefined> {
	const app = /^apps\/([^/]+)\//.exec(file)?.[1]

	if (!app) {
		return undefined
	}

	const config = `apps/${app}/kubb.config.ts`
	const hasConfig = context.files.includes(config)
	const input = hasConfig
		? KUBB_INPUT.exec(await context.read(config))?.[1]
		: undefined

	return input ?? app
}

const FRONTEND_SOURCE =
	/^(?:apps\/[^/]+\/src|packages\/web-ui\/src)\/(?!.*\/~sdk\/).+\.tsx?$/

/**
 * Backend `CTL-15`, frontend `API-10` — a route is named by its intention.
 *
 * Every `defineRoute` of the contract declares a literal `operationId` in
 * camelCase whose first word is a verb of the table, a lifecycle verb (the
 * skill's, or one the project declares in its root `package.json`'s
 * `turystack.lifecycleVerbs`: `handOverRental`) or a verb the person names
 * (`revokeInvitation`, `listRoles`, `signIn`), unique
 * per audience and version: it is what the document publishes and what the
 * SDK's hook (`useRevokeInvitation`) is generated from. A frontend that
 * imports a path-shaped name of the SDK — `usePostConsoleInvitations…`,
 * `getBackofficeUsersQueryOptions`, `@/~sdk/clients/getConsole…` — reads a
 * route that lost its name.
 */
export const routeOperationId: Check = {
	id: 'route-operation-id',
	rules: [
		'CTL-15',
		'API-10',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const published = new Map<string, string>()
		const audiences = new Set<string>()
		const operationIds = new Map<string, Set<string>>()
		const project = await projectLifecycleVerbs(context)
		const verbs = new Set([
			...SKILL_VERBS,
			...project.verbs,
		])
		let routes = 0

		const contracts = context.files.filter(
			(file) => isContractFile(file) && !/\.(?:test|spec|d)\.ts$/.test(file),
		)

		for (const file of contracts) {
			const source = await context.read(file)
			const calls = contractCalls(file, source)
			const written = routeCalls(source)

			for (const [index, call] of calls.entries()) {
				routes += 1

				if (call.audience) {
					audiences.add(call.audience)
				}

				const where = `${call.method ?? '?'} ${call.path ?? '?'}`
				const operationId = operationIdOf(written[index])

				if (operationId === undefined || operationId === null) {
					violations.push({
						file,
						line: call.line,
						message: `${where}: ${operationId === null ? 'its operationId is not a string literal' : 'declares no operationId'} — name the route by its intention, verb + resource (revokeInvitation, listRoles): the SDK's hook is use<OperationId>`,
						rule: 'CTL-15',
					})
					continue
				}

				const camelCase = OPERATION_ID.test(operationId)
				const verb = camelCase
					? leadingVerb(
							`${operationId.charAt(0).toUpperCase()}${operationId.slice(1)}`,
							verbs,
						)
					: undefined

				if (verb === undefined) {
					violations.push({
						file,
						line: call.line,
						message: `${where}: operationId '${operationId}' — camelCase, starting with a verb of the table (${[
							...verbs,
						]
							.map(camelVerb)
							.sort()
							.join(
								', ',
							)}); a real step of the product's lifecycle is declared in the root package.json's turystack.${PROJECT_VERBS_KEY} first (UC-13)`,
						rule: 'CTL-15',
					})
				}

				const declared = operationIds.get(call.audience ?? '') ?? new Set()

				declared.add(operationId)
				operationIds.set(call.audience ?? '', declared)

				const key = `${call.audience ?? '?'} v${call.version ?? 1} ${operationId}`
				const other = published.get(key)

				if (other) {
					violations.push({
						file,
						line: call.line,
						message: `${where}: operationId '${operationId}' is ${other}'s too on ${call.audience} — one name, one operation`,
						rule: 'CTL-15',
					})
				} else {
					published.set(key, where)
				}
			}
		}

		const audienceNames = [
			...audiences,
		]
			.map(pascal)
			.filter(Boolean)
		const pathShaped =
			audienceNames.length === 0
				? undefined
				: new RegExp(
						`(?:\\buse(?:Get|Post|Put|Patch|Delete)|\\b${HTTP_VERBS}|\\b(?:Get|Post|Put|Patch|Delete))(?:${audienceNames.join('|')})(?:[A-Z_]\\w*)?\\b`,
						'g',
					)
		let frontendFiles = 0

		if (pathShaped) {
			const frontend = context.files.filter((file) =>
				FRONTEND_SOURCE.test(file),
			)

			for (const file of frontend) {
				frontendFiles += 1

				const source = await context.read(file)
				const readsSdk = source.includes('~sdk')

				if (!readsSdk) {
					continue
				}

				const audience = await audienceReadBy(file, context)
				const readable = operationIds.get(audience ?? '') ?? new Set<string>()

				for (const match of source.matchAll(pathShaped)) {
					const declared = isDeclaredName(match[0], readable)

					if (declared) {
						continue
					}

					violations.push({
						file,
						line: source.slice(0, match.index).split('\n').length,
						message: `'${match[0]}' is a name read off the path and the HTTP method — the route lost its operationId; name it in the contract and import use<OperationId>`,
						rule: 'API-10',
					})
				}
			}
		}

		return conclude(
			'route-operation-id',
			violations,
			routes + frontendFiles,
			'route(s) and frontend file(s)',
		)
	},
}
