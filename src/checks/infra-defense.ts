import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { closingBracket } from '@/checks/model-naming.js'
import {
	classesOf,
	objectEntries,
	parametersOf,
	scan,
	splitTopLevel,
} from '@/checks/source.js'

// turystack-proof:pattern-data — the codes below are the patterns being looked for, not uses of them.

/**
 * `ARC-RES-9` — no code for the day our own infrastructure is away.
 *
 * Postgres, Redis, DynamoDB, the queue, the bus, the bucket and the function
 * are assumed to be there. Their errors are thrown as they are, and the
 * platform retries, alarms and recovers. A catch on their calls may only name
 * the business refusal it waits for; one that names nothing answers an outage
 * as if it were a fact ("no product", "no session").
 *
 * A catch may hand the error to a function that names the refusal
 * (`.catch((error) => Seller.absentOf(error))`, a use-case's `execute`). That
 * function is opened and held to the same question; one that is not found, or
 * whose answer the catch does not return, names nothing.
 */

const BACKEND = /^(?:domains\/[^/]+|apps\/(?:api|workers)|packages\/[^/]+)\//

const isBackendSource = (file: string) => {
	const isBackend = BACKEND.test(file) && file.endsWith('.ts')
	const isAside =
		/\.(?:test|spec|d)\.ts$/.test(file) ||
		/(?:^|\/)(?:e2e|fixtures|scripts|testing)\//.test(file)

	return isBackend && !isAside
}

/** An external provider's own side: its failures are part of the business. */
const isExternal = (file: string) =>
	/\/adapters?\//.test(file) || /\.adapter\.ts$/.test(file)

/** A failure of the connection, the engine or the platform, by its code. */
const OUTAGE_CODE =
	/(['"`])(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENOTFOUND|08\d{3}|57P0\d|53\d{3}|MaxRetriesPerRequestError|ThrottlingException|ProvisionedThroughputExceededException|InternalServerError|ServiceUnavailable(?:Exception)?)\1/g

/** What reaches our storage, queue or bus: a repository, a lib's service, an operation. */
const OWN_CALL =
	/\bthis\s*\.\s*\w*(?:[rR]epository|(?:[cC]ache|[lL]ock|[pP]ublisher|[sS]torage|[dD]atabase|[rR]ealtime|[qQ]ueue|[iI]dempotency|[rR]ateLimit|[nN]otification|[aA]udit)Service|UseCase|Orchestrator|Step|Flow)\b/

/** A provider behind its port: catching its failure is `ARC-RES-1..8`. */
const EXTERNAL_CALL = /\bthis\s*\.\s*\w*(?:Port|Provider|Gateway|Adapter)\b/

/** Undoing an outside effect after a refused write (`UC-12`). */
const COMPENSATES = /\.\s*rollback\s*\(/

/** Classes every lost connection is an instance of. */
const ANY_FAILURE =
	'(?!(?:Error|DatabaseError|DrizzleQueryError|DrizzleError)\\b)'
/** Guards that ask whether the infrastructure is away, not what was refused. */
const OUTAGE_GUARD = '(?!is(?:Connection|Network|Retryable|Timeout|Transient))'

/** The catch names the refusal it waits for, and rethrows everything else. */
function namesFailure(handler: string, error: string | undefined): boolean {
	if (!error) {
		return false
	}

	const escaped = error.replace(/[$.]/g, '\\$&')
	const byClass = new RegExp(
		`\\b${escaped}\\s+instanceof\\s+${ANY_FAILURE}[\\w.]+`,
	)
	const byGuard = new RegExp(
		`\\b${OUTAGE_GUARD}(?:is|violates)[A-Z]\\w*\\(\\s*${escaped}\\b`,
	)
	const byCode = new RegExp(`\\b${escaped}\\b[^\\n]*\\.code\\s*===`)
	const rethrows = new RegExp(`\\bthrow\\s+\\(?\\s*${escaped}\\b`).test(handler)
	const isNamed = [
		byClass,
		byGuard,
		byCode,
	].some((shape) => shape.test(handler))

	return isNamed && rethrows
}

export type BlindCatch = {
	at: number
	/** The function the catch hands the error to, when that is all it does. */
	handedTo?: Delegate
}

/** A call that answers for the catch, and where the error sits in it. */
type Delegate = {
	/** `Seller`, a `this` property (`getSellerUseCase`), `this`, or nothing for a plain function. */
	owner?: string
	isProperty: boolean
	method: string
	argument: number
	/** The key of an object argument that carries the error. */
	key?: string
}

const REFERENCE = /^\(\s*([A-Z]\w*)\s*\.\s*(\w+)\s*\)$/
const ARROW = /^\(\s*(?:async\s*)?\(?\s*\w+[^=]*?=>\s*/
const CALLEE =
	/^(?:(this)\s*\.\s*(?:(\w+)\s*\.\s*)?|([A-Z]\w*)\s*\.\s*)?(\w+)\s*\(/
const MAXIMUM_HOPS = 4

/** The call an expression is, whole, when the error is one of its arguments. */
function delegateOf(expression: string, error: string): Delegate | undefined {
	const text = expression.trim().replace(/;$/, '').trimEnd()
	const callee = CALLEE.exec(text)

	if (!callee) {
		return undefined
	}

	const open = callee[0].length - 1

	if (closingBracket(text, open) !== text.length - 1) {
		return undefined
	}

	const values = splitTopLevel(text, open + 1, text.length - 1)

	for (const [argument, [start, end]] of values.entries()) {
		const value = text.slice(start, end).trim()
		const base = {
			argument,
			isProperty: callee[1] !== undefined && callee[2] !== undefined,
			method: callee[4],
			owner: callee[3] ?? callee[2] ?? callee[1],
		}

		if (value === error) {
			return base
		}

		if (value.startsWith('{')) {
			const carrier = objectEntries(value, value, 0).find(
				(entry) =>
					entry.key !== undefined &&
					value.slice(entry.value[0], entry.value[1]).trim() === error,
			)

			if (carrier) {
				return {
					...base,
					key: carrier.key,
				}
			}
		}
	}

	return undefined
}

/** The one thing a body answers: its only `return`, at its end. */
function onlyReturnOf(body: string): string | undefined {
	const returns = [
		...body.matchAll(/\breturn\b/g),
	]
	const [only] = returns

	if (!only || returns.length > 1) {
		return undefined
	}

	return body.slice(only.index + 'return'.length, body.lastIndexOf('}'))
}

/** Who a `.catch(…)` hands the error to: `Seller.absentOf`, or an arrow that returns the call. */
function handedTo(
	handler: string,
	error: string | undefined,
): Delegate | undefined {
	const reference = REFERENCE.exec(handler)

	if (reference) {
		return {
			argument: 0,
			isProperty: false,
			method: reference[2],
			owner: reference[1],
		}
	}

	const arrow = ARROW.exec(handler)

	if (!arrow || !error) {
		return undefined
	}

	const body = handler.slice(arrow[0].length, -1).trim().replace(/,$/, '')
	const isBlock = body.startsWith('{')
	const answer = isBlock ? onlyReturnOf(body) : body

	return answer === undefined ? undefined : delegateOf(answer, error)
}

/** Every `try … catch` and `.catch(…)` around our own calls that names no failure. */
export function blindCatches(source: string): BlindCatch[] {
	const { code } = scan(source)
	const found: BlindCatch[] = []

	const judge = (
		at: number,
		guarded: string,
		handler: string,
		error: string | undefined,
		delegate?: Delegate,
	) => {
		const isOwn = OWN_CALL.test(guarded) && !EXTERNAL_CALL.test(guarded)
		const isAnswered = namesFailure(handler, error) || COMPENSATES.test(handler)

		if (isOwn && !isAnswered) {
			found.push({
				at,
				handedTo: delegate,
			})
		}
	}

	for (const match of code.matchAll(/\btry\s*\{/g)) {
		const open = match.index + match[0].length - 1
		const close = closingBracket(code, open)
		const after =
			close === -1
				? null
				: /^\s*catch\s*(?:\(\s*(\w+)[^)]*\)\s*)?\{/.exec(code.slice(close + 1))

		if (!after) {
			continue
		}

		const handlerOpen = close + after[0].length
		const handlerClose = closingBracket(code, handlerOpen)
		const handler = code.slice(handlerOpen, handlerClose + 1)
		const answer = after[1] ? onlyReturnOf(handler) : undefined

		judge(
			close + 1 + after[0].indexOf('catch'),
			code.slice(open, close),
			handler,
			after[1],
			answer === undefined ? undefined : delegateOf(answer, after[1]),
		)
	}

	for (const match of code.matchAll(
		/\b(?:retry|withRetry|pRetry|backoff|withTimeout)\s*\(/g,
	)) {
		const open = match.index + match[0].length - 1

		judge(
			match.index,
			code.slice(open, closingBracket(code, open)),
			'',
			undefined,
		)
	}

	for (const match of code.matchAll(/\)\s*\.\s*catch\s*\(/g)) {
		const open = match.index + match[0].length - 1
		const handler = code.slice(open, closingBracket(code, open) + 1)
		const error = /^\(\s*(?:async\s*)?\(?\s*(\w+)/.exec(handler)?.[1]
		const start = statementStart(code, match.index)

		judge(
			match.index + match[0].indexOf('catch'),
			code.slice(start, match.index),
			handler,
			error,
			handedTo(handler, error),
		)
	}

	return found.sort((left, right) => left.at - right.at)
}

/** Where the expression that ends in the `)` at `end` begins. */
function statementStart(code: string, end: number): number {
	let depth = 0

	for (let index = end; index >= 0; index--) {
		const character = code[index]
		const isClosing = ')]}'.includes(character)
		const isOpening = '([{'.includes(character)

		if (isClosing) {
			depth += 1
		} else if (isOpening) {
			depth -= 1
		}

		const isOutside = depth < 0
		const isBoundary = depth === 0 && /[;=,?:]/.test(character)

		if (isOutside || isBoundary) {
			return index + 1
		}
	}

	return 0
}

type Declaration = {
	body: string
	/** What the error is called inside the body. */
	error: string | undefined
	source: string
}

/** Every class of the backend by name, with the sources that declare it. */
async function classSources(
	context: CheckContext,
	files: string[],
): Promise<Map<string, string[]>> {
	const classes = new Map<string, string[]>()

	for (const file of files) {
		const source = await context.read(file)

		for (const [, name = ''] of source.matchAll(
			/^(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/gm,
		)) {
			classes.set(name, [
				...(classes.get(name) ?? []),
				source,
			])
		}
	}

	return classes
}

/** Every declaration the call may reach: the class it names, this one, or a function of the file. */
function declarationsOf(
	delegate: Delegate,
	source: string,
	classes: ReadonlyMap<string, string[]>,
): Declaration[] {
	const { isProperty, owner } = delegate

	if (owner === undefined) {
		return functionOf(source, delegate)
	}

	if (owner === 'this') {
		return methodsOf(source, undefined, delegate)
	}

	const type = isProperty
		? new RegExp(`\\b${owner}\\s*[!?]?\\s*:\\s*(\\w+)`).exec(source)?.[1]
		: owner

	return (classes.get(type ?? '') ?? []).flatMap((declared) =>
		methodsOf(declared, type, delegate),
	)
}

/** Whether what the catch hands the error to names the refusal and rethrows the rest. */
function delegateNames(
	delegate: Delegate,
	source: string,
	classes: ReadonlyMap<string, string[]>,
	hops = 0,
): boolean {
	const declarations = declarationsOf(delegate, source, classes)
	const isNamed = declarations.every(({ body, error, source: declared }) => {
		if (namesFailure(body, error)) {
			return true
		}

		const answer = onlyReturnOf(body)
		const next =
			answer === undefined || !error ? undefined : delegateOf(answer, error)

		return (
			next !== undefined &&
			hops < MAXIMUM_HOPS &&
			delegateNames(next, declared, classes, hops + 1)
		)
	})

	return declarations.length > 0 && isNamed
}

/** What the error is called in a function, by the parameter that receives it. */
function errorNameIn(
	source: string,
	code: string,
	range: [
		number,
		number,
	],
	{ argument, key }: Delegate,
): string | undefined {
	const written = splitTopLevel(code, range[0], range[1])[argument]
	const text = written ? code.slice(written[0], written[1]).trim() : ''

	if (key !== undefined && text.startsWith('{')) {
		const taken = new RegExp(`[{,]\\s*${key}\\s*(?::\\s*(\\w+))?\\s*[,}]`).exec(
			text,
		)

		return taken ? (taken[1] ?? key) : undefined
	}

	const name = parametersOf(source, code, range)[argument]?.name

	return key !== undefined && name ? `${name}.${key}` : name
}

function bodyAfter(code: string, close: number): string | undefined {
	const open = code.indexOf('{', close)
	const end = open === -1 ? -1 : closingBracket(code, open)

	return end === -1 ? undefined : code.slice(open, end + 1)
}

/** The bodies of a class's method, read from the source that declares it. */
function methodsOf(
	source: string,
	owner: string | undefined,
	delegate: Delegate,
): Declaration[] {
	const scanned = scan(source)

	return classesOf(source, scanned)
		.filter(({ name }) => owner === undefined || name === owner)
		.flatMap(({ members }) => members)
		.flatMap(({ kind, name, parameters }) => {
			if (kind !== 'method' || name !== delegate.method || !parameters) {
				return []
			}

			const body = bodyAfter(scanned.code, parameters[1])

			return body
				? [
						{
							body,
							error: errorNameIn(source, scanned.code, parameters, delegate),
							source,
						},
					]
				: []
		})
}

/** The body of a function declared in the same file. */
function functionOf(source: string, delegate: Delegate): Declaration[] {
	const { code } = scan(source)
	const declared = new RegExp(`\\bfunction\\s+${delegate.method}\\s*\\(`).exec(
		code,
	)

	if (!declared) {
		return []
	}

	const open = declared.index + declared[0].length - 1
	const close = closingBracket(code, open)
	const body = bodyAfter(code, close)

	return body
		? [
				{
					body,
					error: errorNameIn(
						source,
						code,
						[
							open + 1,
							close,
						],
						delegate,
					),
					source,
				},
			]
		: []
}

export const noInfraDefense: Check = {
	id: 'no-infra-defense',
	rules: [
		'ARC-RES-9',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter(isBackendSource)
		const classes = await classSources(context, files)

		for (const file of files) {
			const source = await context.read(file)

			for (const { at, handedTo: delegate } of blindCatches(source)) {
				if (delegate && delegateNames(delegate, source, classes)) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, at),
					message:
						'this handling names no business refusal, or does not rethrow the rest, so it also answers for a database or a queue that is away — catch the business refusal by its class or its constraint and rethrow the rest, or remove it',
					rule: 'ARC-RES-9',
				})
			}

			if (isExternal(file)) {
				continue
			}

			for (const match of source.matchAll(OUTAGE_CODE)) {
				const start = source.lastIndexOf('\n', match.index) + 1
				const line = source.slice(start, source.indexOf('\n', match.index))
				const isDigits = /\d{5}/.test(match[0])
				const isAboutCode = /code|sqlstate/i.test(line)

				if (isDigits && !isAboutCode) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, match.index),
					message: `${match[0]} is a failure of the infrastructure — it is assumed to be there, its error is thrown as it is, and the platform retries`,
					rule: 'ARC-RES-9',
				})
			}
		}

		return conclude(
			'no-infra-defense',
			violations,
			files.length,
			'backend file(s)',
		)
	},
}
