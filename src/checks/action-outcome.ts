import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { closeOf, scan } from '@/checks/source.js'

/**
 * `CTL-17` — an action's outcome is said in the standard shapes of
 * `@turystack/fields`, never in a shape each route invents:
 *
 * - the next step of a flow is `next_action`, the variants the route can
 *   answer (`NextActionSchema([RedirectNextActionSchema(), …], { id })`),
 *   never a loose `redirect_to` — the sign-in's included: it answers
 *   `nextActionResponseSchema` of `@turystack/nestjs-oauth/contract` (version
 *   2 removed `redirectResponseSchema`);
 * - `next_action` and `required_actions` are optional and dynamic: present
 *   only when there is something, never `null` nor `[]` — a schema writes
 *   `next_action: X.optional()`, never `X.nullable()` (contracts and domain
 *   schemas), and an answer leaves the key out instead of writing
 *   `next_action: null` / `required_actions: []` (contracts and their mocks,
 *   controllers, and the domains' sources: use-cases, orchestrators);
 * - a code sent is `CodeDispatchSchema()` (channel, masked destination,
 *   `expires_at`, `resend_available_at`), never `{ sent: true }` — read in
 *   the route contracts only: a domain entity may hold `sent` as data (a
 *   notification's delivery);
 * - work that runs later answers `202` with `AsyncOperationSchema()` (the
 *   operation's id, status and `poll` link), never a bare `202`.
 *
 * Read where a wire shape is declared: the route contracts
 * (`*.controller.contract.ts`), the domains' schemas (`domains/<d>/src/**\/
 * *.schema.ts`) and the controllers beside them — for the `202`, and for a
 * `redirect_to` a controller answers or a `redirectResponseSchema` it
 * documents, and for an empty `next_action: null` / `required_actions: []`
 * it answers — and the domains' other sources (`domains/<d>/src/**`: the
 * use-cases and orchestrators that build the answer) for that empty outcome
 * only.
 *
 * A `redirect_to:` key is a finding whatever its value: a schema
 * (`redirect_to: z.string()`), a mock's data
 * (`` redirect_to: `${CALLBACK}?code=x` ``) or a controller's answer
 * (`redirect_to: await oauth.completeAuthorization(…)`) — the mock answers
 * `next_action: { type: 'redirect', url }` like the route. So is any use of
 * `redirectResponseSchema`.
 *
 * What it does not judge:
 * - a `sent` key whose value is data (`sent: true`) — only `sent:
 *   z.boolean()` / `z.literal(…)`;
 * - a property read (`body.redirect_to`): the front and the e2e suites are
 *   not read here;
 * - a `.nullable()` inside the value (`next_action: z.object({ url:
 *   z.string().nullable() })`): only the value's own chain is read;
 * - comments, strings, tests, mock files and `e2e/` — a contract's own mocks,
 *   inside the `*.controller.contract.ts`, are read;
 * - a `202` whose response is a name declared in another file: it is read one
 *   definition deep, in the same file, and a name it cannot follow is a finding
 *   only when the file never calls `AsyncOperationSchema(`.
 */

const CONTRACT_FILE = /(?:^|\/)[^/]+\.controller\.contract\.ts$/
const CONTROLLER_FILE = /(?:^|\/)[^/]+\.controller\.ts$/
const DOMAIN_SCHEMA_FILE = /^domains\/[^/]+\/src\/.+\.schema\.ts$/
const DOMAIN_SOURCE_FILE = /^domains\/[^/]+\/src\/.+\.tsx?$/
const NOT_SOURCE =
	/(?:\.test\.tsx?$|\.spec\.tsx?$|\.mock\.ts$|\.d\.ts$|(?:^|\/)(?:e2e|mocks|__mocks__|testing|node_modules|dist)\/)/

/** A key at the start of an entry, written bare: `redirect_to:` / `sent:`. */
const REDIRECT_KEY = /(?<![\w$.])redirect_to\s*:/g
const SENT_KEY = /(?<![\w$.])sent\s*:\s*z\s*\.\s*(?:boolean|literal)\s*\(/g

/** The OAuth answer `@turystack/nestjs-oauth` 2 removed. */
const REDIRECT_RESPONSE_SCHEMA = /(?<![\w$])redirectResponseSchema(?![\w$])/g

const REDIRECT_KEY_MESSAGE =
	"names `redirect_to` — the next step of a flow is `next_action`, the variants the route can answer (`NextActionSchema([RedirectNextActionSchema(), …], { id })` of @turystack/fields), the sign-in’s too (`nextActionResponseSchema` of @turystack/nestjs-oauth/contract); a mock answers `next_action: { type: 'redirect', url }` like the route"
const REDIRECT_SCHEMA_MESSAGE =
	"uses `redirectResponseSchema`, which @turystack/nestjs-oauth 2 removed — the sign-in answers `nextActionResponseSchema` (`{ next_action: { type: 'redirect', url } }`) of @turystack/nestjs-oauth/contract"

/** `next_action:` / `required_actions:` written empty in an answer. */
const NEXT_ACTION_NULL = /(?<![\w$.])next_action\s*:\s*null(?![\w$])/g
const REQUIRED_ACTIONS_EMPTY = /(?<![\w$.])required_actions\s*:\s*\[\s*\]/g
const REQUIRED_ACTIONS_NULL = /(?<![\w$.])required_actions\s*:\s*null(?![\w$])/g
const NEXT_ACTION_KEY = /(?<![\w$.])next_action\s*:\s*/g
const REQUIRED_ACTIONS_KEY = /(?<![\w$.])required_actions\s*:\s*/g

const NULLABLE_MESSAGE =
	'declares `next_action` nullable — the next step is optional, never null: `next_action: NextActionSchema([…], { id }).optional()`, the key present only while the flow has a next step'
const REQUIRED_NULLABLE_MESSAGE =
	'declares `required_actions` nullable — the pending steps are optional, never null: `required_actions: RequiredActionsSchema([…], { id }).optional()`, the key present only while a step is pending'
const REQUIRED_ACTIONS_NULL_MESSAGE =
	'answers `required_actions: null` — leave the key out when nothing is pending: `required_actions` is optional, never null'
const NEXT_ACTION_NULL_MESSAGE =
	'answers `next_action: null` — leave the key out when the flow ends: `next_action` is optional, never null'
const REQUIRED_ACTIONS_EMPTY_MESSAGE =
	'answers `required_actions: []` — leave the key out when nothing is pending: `required_actions` is optional and never empty'

const DEFINE_ROUTE = /\bdefineRoute\s*\(/g
const STATUS_202 = /(?<![\w$])status\s*:\s*202\b/
const RESPONSE_KEY = /(?<![\w$.])response\s*:\s*/
const RESPONSES_202 = /(?<![\w$.])responses\s*:\s*\{/g
const HTTP_CODE_202 =
	/@HttpCode\s*\(\s*(?:202|HttpStatus\s*\.\s*ACCEPTED)\s*\)/g
const ASYNC_OPERATION = 'AsyncOperationSchema('

/** A line that opens a statement of its own ends the value before it. */
const NEXT_STATEMENT =
	/^\s*(?:export|const|let|var|function|class|import|type|interface)\b/

/** The expression after `key:` up to the next `,` or the closing bracket at depth 0. */
function valueAt(code: string, start: number): string {
	let depth = 0

	for (let at = start; at < code.length; at += 1) {
		const character = code[at] ?? ''

		if ('([{'.includes(character)) {
			depth += 1
		} else if (')]}'.includes(character)) {
			if (depth === 0) {
				return code.slice(start, at).trim()
			}

			depth -= 1
		} else if (depth === 0 && (character === ',' || character === ';')) {
			return code.slice(start, at).trim()
		} else if (
			depth === 0 &&
			character === '\n' &&
			NEXT_STATEMENT.test(code.slice(at + 1, at + 40))
		) {
			return code.slice(start, at).trim()
		}
	}

	return code.slice(start).trim()
}

/** Whether a response expression answers `AsyncOperationSchema()`, one definition deep. */
function answersAsyncOperation(code: string, expression: string): boolean {
	if (expression.includes(ASYNC_OPERATION)) {
		return true
	}

	const name = /^([A-Za-z_$][\w$]*)/.exec(expression)?.[1]

	if (!name) {
		return false
	}

	const declaration = new RegExp(
		`(?:const|let|var)\\s+${name}\\s*(?::[^=]+)?=\\s*`,
	).exec(code)

	if (!declaration) {
		// Not declared here: imported. The file is trusted only when it calls
		// the schema somewhere, since then the name may well be that call.
		return code.includes(ASYNC_OPERATION)
	}

	return valueAt(code, declaration.index + declaration[0].length).includes(
		ASYNC_OPERATION,
	)
}

/** Every `redirect_to:` key and every `redirectResponseSchema`, in source order. */
function redirectsIn(file: string, code: string): Violation[] {
	return [
		...[
			...code.matchAll(REDIRECT_KEY),
		].map((match) => ({
			index: match.index,
			message: REDIRECT_KEY_MESSAGE,
		})),
		...[
			...code.matchAll(REDIRECT_RESPONSE_SCHEMA),
		].map((match) => ({
			index: match.index,
			message: REDIRECT_SCHEMA_MESSAGE,
		})),
	]
		.sort((left, right) => left.index - right.index)
		.map((redirect) => ({
			file,
			line: lineOf(code, redirect.index),
			message: redirect.message,
			rule: 'CTL-17',
		}))
}

/** The expression with every bracket's contents dropped: its own chain only. */
function ownChain(expression: string): string {
	let depth = 0
	let out = ''

	for (const character of expression) {
		if (')]}'.includes(character)) {
			depth -= 1
		}

		if (depth === 0) {
			out += character
		}

		if ('([{'.includes(character)) {
			depth += 1
		}
	}

	return out
}

/** Every `next_action:` or `required_actions:` whose value is made nullable on its own chain. */
function nullableNextActions(file: string, code: string): Violation[] {
	return [
		...[
			...code.matchAll(NEXT_ACTION_KEY),
		].map((match) => ({
			index: match.index,
			length: match[0].length,
			message: NULLABLE_MESSAGE,
		})),
		...[
			...code.matchAll(REQUIRED_ACTIONS_KEY),
		].map((match) => ({
			index: match.index,
			length: match[0].length,
			message: REQUIRED_NULLABLE_MESSAGE,
		})),
	]
		.sort((left, right) => left.index - right.index)
		.filter((match) => {
			const chain = ownChain(valueAt(code, match.index + match.length))

			return (
				/\.\s*(?:nullable|nullish)\s*\(\s*\)/.test(chain) ||
				/^z\s*\.\s*(?:nullable|nullish)\s*\(/.test(chain)
			)
		})
		.map((match) => ({
			file,
			line: lineOf(code, match.index),
			message: match.message,
			rule: 'CTL-17',
		}))
}

/** Every answer that writes `next_action: null` or `required_actions: []`. */
function emptyOutcomes(file: string, code: string): Violation[] {
	return [
		...[
			...code.matchAll(NEXT_ACTION_NULL),
		].map((match) => ({
			index: match.index,
			message: NEXT_ACTION_NULL_MESSAGE,
		})),
		...[
			...code.matchAll(REQUIRED_ACTIONS_EMPTY),
		].map((match) => ({
			index: match.index,
			message: REQUIRED_ACTIONS_EMPTY_MESSAGE,
		})),
		...[
			...code.matchAll(REQUIRED_ACTIONS_NULL),
		].map((match) => ({
			index: match.index,
			message: REQUIRED_ACTIONS_NULL_MESSAGE,
		})),
	]
		.sort((left, right) => left.index - right.index)
		.map((finding) => ({
			file,
			line: lineOf(code, finding.index),
			message: finding.message,
			rule: 'CTL-17',
		}))
}

function sourceFile(file: string): boolean {
	return !NOT_SOURCE.test(file)
}

export const actionOutcome: Check = {
	id: 'action-outcome',
	rules: [
		'CTL-17',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const shapes = context.files.filter(
			(file) =>
				sourceFile(file) &&
				(CONTRACT_FILE.test(file) || DOMAIN_SCHEMA_FILE.test(file)),
		)
		const controllers = context.files.filter(
			(file) => sourceFile(file) && CONTROLLER_FILE.test(file),
		)
		// Where an answer is built: the domains' sources (use-cases,
		// orchestrators) beside the contracts and controllers read above.
		const domainSources = context.files.filter(
			(file) =>
				sourceFile(file) &&
				DOMAIN_SOURCE_FILE.test(file) &&
				!DOMAIN_SCHEMA_FILE.test(file),
		)

		for (const file of shapes) {
			const { code } = scan(await context.read(file))

			violations.push(...redirectsIn(file, code))
			violations.push(...nullableNextActions(file, code))
			violations.push(...emptyOutcomes(file, code))

			// A domain entity may hold `sent` as data (a delivery that went out);
			// only a route's answer is the code-dispatch outcome.
			const sentIsAnswer = CONTRACT_FILE.test(file)

			for (const match of sentIsAnswer ? code.matchAll(SENT_KEY) : []) {
				violations.push({
					file,
					line: lineOf(code, match.index),
					message:
						'answers `sent` as a boolean — a code sent is `CodeDispatchSchema()` of @turystack/fields (channel, masked destination, `expires_at`, `resend_available_at`), so the screen can say where it went and count down the resend',
					rule: 'CTL-17',
				})
			}

			if (!CONTRACT_FILE.test(file)) {
				continue
			}

			for (const call of code.matchAll(DEFINE_ROUTE)) {
				const open = call.index + call[0].length - 1
				const close = closeOf(code, open)
				const options = code.slice(open, close < 0 ? undefined : close)
				const status = STATUS_202.exec(options)

				if (!status) {
					continue
				}

				const response = RESPONSE_KEY.exec(options)
				const expression = response
					? valueAt(options, response.index + response[0].length)
					: ''

				if (answersAsyncOperation(code, expression)) {
					continue
				}

				violations.push({
					file,
					line: lineOf(code, open + status.index),
					message:
						'answers 202 without `AsyncOperationSchema()` — work that runs later answers the operation (`operation_id`, `status`, `poll`), so the client can follow it instead of guessing',
					rule: 'CTL-17',
				})
			}
		}

		for (const file of controllers) {
			const { code } = scan(await context.read(file))

			violations.push(...redirectsIn(file, code))
			violations.push(...emptyOutcomes(file, code))
			const contractFile = file.replace(
				/\.controller\.ts$/,
				'.controller.contract.ts',
			)
			const contract = context.files.includes(contractFile)
				? scan(await context.read(contractFile)).code
				: ''
			const contractAnswersOperation = contract.includes(ASYNC_OPERATION)

			for (const match of code.matchAll(HTTP_CODE_202)) {
				const answersOperation =
					contractAnswersOperation || code.includes(ASYNC_OPERATION)

				if (answersOperation) {
					continue
				}

				violations.push({
					file,
					line: lineOf(code, match.index),
					message:
						'answers 202 with no `AsyncOperationSchema()` in its contract — work that runs later answers the operation (`operation_id`, `status`, `poll`)',
					rule: 'CTL-17',
				})
			}

			for (const match of code.matchAll(RESPONSES_202)) {
				const open = match.index + match[0].length - 1
				const close = closeOf(code, open)
				const responses = code.slice(open, close < 0 ? undefined : close)
				const accepted = /(?<![\w$])202\s*:\s*/.exec(responses)

				if (!accepted) {
					continue
				}

				const expression = valueAt(
					responses,
					accepted.index + accepted[0].length,
				)
				const answersOperation =
					answersAsyncOperation(code, expression) ||
					(contractAnswersOperation && !expression.includes('z.'))

				if (answersOperation) {
					continue
				}

				violations.push({
					file,
					line: lineOf(code, open + accepted.index),
					message:
						'documents a 202 that is not `AsyncOperationSchema()` — work that runs later answers the operation (`operation_id`, `status`, `poll`)',
					rule: 'CTL-17',
				})
			}
		}

		for (const file of domainSources) {
			const { code } = scan(await context.read(file))

			violations.push(...emptyOutcomes(file, code))
		}

		return conclude(
			'action-outcome',
			violations,
			shapes.length + controllers.length + domainSources.length,
			'contract, schema, controller and domain source file(s)',
		)
	},
}
