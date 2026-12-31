import { posix } from 'node:path'

import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	decisionProblems,
	e2eDirectCallCeilingAtHead,
	projectDecisions,
} from '@/checks/project-decisions.js'
import {
	closeOf,
	importsOf,
	moduleReferences,
	objectEntries,
	type Scanned,
	scan,
	skipSpace,
	splitTopLevel,
} from '@/checks/source.js'

/**
 * How a test is written, where a reading can tell (`turystack-backend-pattern`
 * › `12-testing.md`, `turystack-frontend-pattern` › `13-testing.md`).
 */

/** A file of a project's code: an app, a domain, a package — never a dependency. */
const PROJECT_CODE = /^(?:apps|domains|packages)\/[^/]+\//
const TEST_FILE = /\.(?:test|spec)\.[cm]?tsx?$/
const SCRIPT = /\.[cm]?[jt]sx?$/

/**
 * A test helper, which waits the way the tests it serves do: a file of an
 * `e2e/`, `test/` or `testing/` folder (`apps/api/src/e2e/`, an app's
 * `e2e/`, `packages/oauth-clients/src/e2e/`, `src/support/test/`), an
 * `e2e.<name>.ts`, a suite's setup or global setup.
 */
export const TEST_HELPER =
	/(?:^|\/)(?:e2e|test|testing)\/|(?:^|\/)e2e\.[^/]+$|\.(?:setup|global)\.[cm]?[jt]sx?$|(?:^|\/)vitest\.e2e\.[^/]+$/

/**
 * Code of an E2E suite: an `*.e2e.test.ts` (or `*.e2e.ts`), a file of an
 * `e2e/` folder, an `e2e.<name>.ts`, the E2E setups. It runs against a real
 * clock — a stage's included — so it never fakes one.
 */
const E2E_CODE =
	/\.e2e(?:\.test)?\.[cm]?tsx?$|(?:^|\/)e2e\/|(?:^|\/)e2e\.[^/]+$|(?:^|\/)vitest\.e2e\.[^/]+$/

/**
 * A test of structure, not behaviour, by its name: the config schema, a
 * config, the contract, the scenarios, an entity's or a route's schema, a
 * catalogue — the errors, the permissions, the constants — the list of
 * providers a module registers, the module itself or a type. What it checks
 * — a mock against its schema, every scenario reproduced, an environment
 * that parses — is a gate (`gate:contract-mocks`, `gate:scenario-coverage`),
 * `tsc` or the library's own test; a copy in every project only tests the
 * library again (`TST-13`). Any level — unit, `.e2e` — and
 * either suffix, `.test` or `.spec`, `.ts` or `.tsx`.
 */
const STRUCTURE_TEST =
	/(?:^|\/)(?:config\.schema|config|contract|scenarios|[\w-]+\.(?:config|constants|contract|exceptions|module|permissions|providers|schema|types))(?:\.e2e|\.integration)?\.(?:test|spec)\.[cm]?tsx?$/

/**
 * Constants that hold JSX: they render, so their test is a render test, and
 * `gate:business-file-tested` asks for it.
 */
const RENDERED_CONSTANTS_TEST = /\.constants\.(?:test|spec)\.tsx$/

/**
 * A message catalogue test, in any app, domain or package, web or backend:
 * `tsc` holds the keys (`satisfies LocaleMessages<typeof base>`) and
 * `gate:messages-match-base` the placeholders.
 */
const CATALOGUE_TEST =
	/^(?:apps|domains|packages)\/[^/]+\/src\/i18n\/messages\.(?:test|spec)\.[cm]?tsx?$/

/**
 * `TST-14` — a check of structure is a gate, never a test. Every test file of
 * the project is read — every app (an API, a web app, a workers app alike),
 * every domain, every package: one named after a schema, a config, the
 * contract, the scenarios, a catalogue, a module or a type, or the catalogue
 * test of any of them, is reported. Its check lives in `tsc` and
 * `turystack-proof structure`, and the library tests its own behaviour.
 */
export const noStructureTest: Check = {
	id: 'no-structure-test',
	rules: [
		'TST-14',
	],
	run(context: CheckContext) {
		const tests = context.files.filter(
			(file) => PROJECT_CODE.test(file) && TEST_FILE.test(file),
		)
		const violations: Violation[] = []

		for (const file of tests) {
			const catalogue = CATALOGUE_TEST.test(file)
			const rendered = RENDERED_CONSTANTS_TEST.test(file)
			const structure = STRUCTURE_TEST.test(file) && !rendered

			if (structure || catalogue) {
				violations.push({
					file,
					message: catalogue
						? 'a test of the message catalogue — tsc holds every key (each other locale satisfies LocaleMessages<typeof base>) and gate:messages-match-base the placeholders, on every Pattern Gates; delete the test'
						: "a test of structure — a schema, a config, the contract, its scenarios, a catalogue, a module, a type — is a gate, tsc or the library's own test, never a project test: delete it (gate:contract-mocks, gate:scenario-coverage run the contract)",
					rule: 'TST-14',
				})
			}
		}

		return conclude(
			'no-structure-test',
			violations,
			tests.length,
			'test file(s)',
		)
	},
}

/** Where an `it`, a `test`, a `smoke` or a `localOnly` is named, never as a member (`/x/.test(…)`). */
const TEST_CALL = /(?<![\w$.])(?:it|test|smoke|localOnly)(?![\w$])/g
const MODIFIER = /^\.\s*[A-Za-z_$][\w$]*/

/**
 * The title an `it`, `test` or `smoke` opens on, with where it starts. Only
 * a literal title is read; one built at run time says nothing to a reading.
 *
 * The call is walked, not matched: a modifier (`.each`, `.skip`, `.runIf`)
 * may take arguments of its own, nested to any depth —
 * `smoke.runIf(outsideProduction())('creates a role', …)`,
 * `it.each([['a', 1]])('%s …', …)` — so each argument list is skipped by its
 * matching bracket until the one that opens on the title, and so is the
 * table of an it.each`…`.
 */
export function titlesOf(
	source: string,
	calls = TEST_CALL,
): {
	offset: number
	title: string
}[] {
	const found: {
		offset: number
		title: string
	}[] = []
	const scanned = scan(source)
	const { code } = scanned
	const literalAt = new Map(
		scanned.literals.map((literal) => [
			literal.start,
			literal,
		]),
	)

	for (const match of code.matchAll(calls)) {
		let at = match.index + match[0].length

		while (at < code.length) {
			at = skipSpace(code, at)

			const modifier = code[at] === '.' ? MODIFIER.exec(code.slice(at)) : null

			if (modifier) {
				at += modifier[0].length
				continue
			}

			const table = code[at] === '`' ? literalAt.get(at) : undefined

			if (table) {
				at += table.text.length
				continue
			}

			if (code[at] !== '(') {
				break
			}

			const literal = literalAt.get(skipSpace(code, at + 1))
			const isTitle = literal !== undefined && literal.kind !== 'regex'

			if (isTitle) {
				found.push({
					offset: match.index,
					title: literal.text.slice(1, -1),
				})
				break
			}

			const close = closeOf(code, at)

			if (close < 0) {
				break
			}

			at = close + 1
		}
	}

	return found
}

/** A title that names the code instead of the product: `should …`, `calls …`. */
const IMPLEMENTATION_TITLE =
	/^(?:it\s+)?(?:should|calls?|invokes?|triggers?)\b/i

/**
 * `TST-15` — a test is named for a behaviour of the product. A title that
 * opens on `should` or on the call it checks (`calls repository.save`) names
 * the code: it says nothing a person can confirm, and it survives the
 * product breaking. Write what the product does — "a member without
 * role.update cannot rename a role".
 */
export const testNameBehaviour: Check = {
	id: 'test-name-behaviour',
	rules: [
		'TST-15',
	],
	async run(context: CheckContext) {
		const tests = context.files.filter(
			(file) => PROJECT_CODE.test(file) && TEST_FILE.test(file),
		)
		const violations: Violation[] = []

		for (const file of tests) {
			const source = await context.read(file)

			for (const { offset, title } of titlesOf(source)) {
				const namesTheCode = IMPLEMENTATION_TITLE.test(title.trim())

				if (namesTheCode) {
					violations.push({
						file,
						line: lineOf(source, offset),
						message: `"${title.slice(0, 80)}" names the code, not the product — state the behaviour a person can confirm ("a member without role.update cannot rename a role")`,
						rule: 'TST-15',
					})
				}
			}
		}

		return conclude(
			'test-name-behaviour',
			violations,
			tests.length,
			'test file(s)',
		)
	},
}

/**
 * A fixed wait: a timer, a sleep, a delay, a page told to wait — called bare
 * or as a member (`page.waitForTimeout`, `timers.setTimeout`,
 * `window.setTimeout`). Playwright's `test.setTimeout(ms)` and
 * `testInfo.setTimeout(ms)` wait for nothing: they are how long the case may
 * take before it fails.
 */
const FIXED_WAIT =
	/(?<![\w$])(?!(?:test|testInfo|info)\s*\.\s*setTimeout\b)(?<!\b(?:test|testInfo|info)\s*\.\s*)((?:[\w$]+\s*\.\s*)?(?:setTimeout|sleep|delay|waitForTimeout))\s*\(/g

/** The promise timers of Node: `import { setTimeout as wait } from 'node:timers/promises'`. */
const PROMISE_TIMERS = /^(?:node:)?timers\/promises$/

/**
 * A faked clock: legitimate in a unit test, where the time is the input of
 * the code under test (a renewal timer, a debounce) and nothing is waited
 * for; never in an E2E suite, whose clock — a stage's included — is real.
 */
const FAKE_CLOCK =
	/\bvi\s*\.\s*(?:useFakeTimers|advanceTimers\w*|runAllTimers\w*|runOnlyPendingTimers\w*|setSystemTime)\s*\(/g

/**
 * `TST-16` — an asynchronous flow is waited on by its effect, never for a
 * time, in every test and every test helper. What a request or a click
 * starts and finishes later — a handler that ran, a provider object with the
 * run's mark, a toast, the list with the new row — is read until it shows:
 * `eventually` of `@turystack/nestjs-testing/e2e` (bounded, with backoff),
 * `findBy…`/`waitFor` in a component test, the web-first assertion in a
 * Playwright E2E. A fixed sleep is too short on a slow machine and too long
 * everywhere else, and a helper that sleeps hides it from the test that
 * calls it — so the E2E helpers (`apps/api/src/e2e/`, an app's `e2e/`, a
 * package's `src/e2e/`) and the fixtures are read with the tests. A unit
 * test may fake the clock it drives; an E2E suite never does.
 */
export const e2eNoSleep: Check = {
	id: 'e2e-no-sleep',
	rules: [
		'TST-16',
	],
	async run(context: CheckContext) {
		const files = context.files.filter((file) => {
			const isScript = SCRIPT.test(file) && !file.endsWith('.d.ts')
			const isTestCode = TEST_FILE.test(file) || TEST_HELPER.test(file)

			return PROJECT_CODE.test(file) && isScript && isTestCode
		})
		const violations: Violation[] = []

		for (const file of files) {
			const source = await context.read(file)
			const scanned = scan(source)
			const findings: {
				message: string
				offset: number
			}[] = []

			for (const match of scanned.code.matchAll(FIXED_WAIT)) {
				findings.push({
					message: `${match[1].replace(/\s+/gu, '')} in test code — wait for the effect, not for a time: findBy…/waitFor in a component test, the web-first assertion in a Playwright E2E, eventually(read, until, { timeoutMilliseconds }) for the server`,
					offset: match.index,
				})
			}

			for (const { module, offset } of moduleReferences(source, scanned)) {
				if (PROMISE_TIMERS.test(module)) {
					findings.push({
						message: `${module} in test code — its timers are fixed waits: wait for the effect (findBy…/waitFor, the web-first assertion, eventually)`,
						offset,
					})
				}
			}

			if (E2E_CODE.test(file)) {
				for (const match of scanned.code.matchAll(FAKE_CLOCK)) {
					findings.push({
						message: `${match[0].replace(/\s*\($/u, '').replace(/\s+/gu, '')} in an E2E suite — its clock is real, a stage's included: wait for the effect with eventually(read, until, { timeoutMilliseconds }) or the web-first assertion`,
						offset: match.index,
					})
				}
			}

			for (const { message, offset } of findings.sort(
				(left, right) => left.offset - right.offset,
			)) {
				violations.push({
					file,
					line: lineOf(source, offset),
					message,
					rule: 'TST-16',
				})
			}
		}

		return conclude(
			'e2e-no-sleep',
			violations,
			files.length,
			'test or test helper file(s)',
		)
	},
}

/** A file of an app's `e2e/` folder: the suite, or a helper it calls. */
const E2E_FOLDER_FILE = /^((?:.*\/)?e2e\/)(?!~sdk\/).+(?<!\.d)\.ts$/
/** The SDKs generated for the suite, one folder per audience. */
const E2E_SDK_FILE = /^((?:.*\/)?e2e\/)~sdk\//
const TESTING_CLIENT = '@turystack/nestjs-testing/e2e'

/** The methods of a client, each with the position of its path argument. */
type ClientMethods = ReadonlyMap<string, number>

/** `ApiClient` of `@turystack/nestjs-testing/e2e`: what `apiClient()` returns. */
const API_CLIENT: ClientMethods = new Map([
	[
		'get',
		0,
	],
	[
		'post',
		0,
	],
	[
		'put',
		0,
	],
	[
		'patch',
		0,
	],
	[
		'delete',
		0,
	],
	[
		'fetch',
		0,
	],
	[
		'request',
		1,
	],
])

/** `/api/v1/` as a path opens on it, behind the origin a `fetch` writes. */
const API_ROOT = String.raw`(?:\$\{[^}]*\})?\/?api\/v\d+\/`
/**
 * A path the caller writes: the parameter whole, or right after the prefix
 * the helper adds (`/api/v1/${audience}/${path}`). A parameter further in —
 * `products/${product_id}` — is a value of a path the helper wrote.
 */
const FORWARDED_PATH = new RegExp(
	String.raw`^\`(?:${API_ROOT}(?:(?:[\w-]+|\$\{[^}]*\})\/)?|\/)?\$\{\s*([\w$]+)\s*\}(\/?)`,
)
/** The test audience's routes and the webhooks: no audience's SDK has them. */
const OUTSIDE_THE_SDKS = new RegExp(
	String.raw`^['"\`]${API_ROOT}(?:test|webhooks)(?![\w-])`,
)
const API_PATH = /\/api\/v\d+\//
const IDENTIFIER = /(?<![\w$.])[A-Za-z_$][\w$]*/g
const ASSIGNMENT =
	/(?<![\w$.])([A-Za-z_$][\w$]*)(?:\s*:[^=;(){}]+)?\s*=(?![=>])\s*(?:await\s+)?/g
const REQUEST_METHOD =
	/\.\s*(get|post|put|patch|delete|request)\s*(?:<[^<>()]*>\s*)?\(/g
/** What only a request of the client is followed by: `.get('…').expect(200)`. */
const REQUEST_STEP = /^(?:expect|query|send|sendRaw|set)$/

/** How a direct call is written, for the summary. */
type DirectCallForm =
	| 'apiClient()'
	| 'fetch'
	| 'a helper that takes the path'
	| "a helper's client"

type DirectCall = {
	form: DirectCallForm
	/** Offset of the expression the call starts at. */
	offset: number
	/** The `(` of the call, and its `)`. */
	open: number
	close: number
	/** The path argument as written, or undefined when the call has none. */
	path?: string
	/** Allowed: the test audience, a webhook, a body sent as its bytes. */
	exempt: boolean
}

type NamedFunction = {
	name?: string
	/** The names each parameter binds: one, or the ones it destructures. */
	parameters: string[][]
	/** `[start, end)` of the body, its braces left out. */
	body: [
		number,
		number,
	]
	/** An arrow whose body is the value it returns. */
	isExpression: boolean
}

/** What a file's names stand for, once the helpers they come from are read. */
type EndToEndFile = {
	file: string
	source: string
	scanned: Scanned
	functions: NamedFunction[]
	/** Text constants, by name: `const SIGN_OUT = '/api/v1/…'`. */
	texts: Map<string, string>
	/** A variable that holds a client. */
	clients: Map<string, ClientMethods>
	/** A function that returns one: `apiClient`, a local `as(session)`. */
	makers: Map<string, ClientMethods>
	/** A function that sends to the path it is given: `requestAs(…, path)`. */
	forwarders: Map<string, number>
}

/** Where an expression that opens at `from` ends, in scanned code. */
function expressionEnd(code: string, from: number): number {
	let depth = 0

	for (let at = from; at < code.length; at += 1) {
		const character = code[at]

		if ('([{'.includes(character)) {
			depth += 1
		} else if (')]}'.includes(character)) {
			depth -= 1

			if (depth < 0) {
				return at
			}
		} else if (depth === 0 && (character === ',' || character === ';')) {
			return at
		} else if (depth === 0 && character === '\n') {
			const isOpen = /(?:[=>?:&|]|^)\s*$/.test(code.slice(from, at))
			const continues = /^\s*[.?:&|]/.test(code.slice(at, at + 200))

			if (!isOpen && !continues) {
				return at
			}
		}
	}

	return code.length
}

/** Past the return type a parameter list is followed by, if any. */
function afterReturnType(code: string, from: number): number {
	let at = skipSpace(code, from)

	if (code[at] !== ':') {
		return at
	}

	at = skipSpace(code, at + 1)

	while (at < code.length) {
		const character = code[at]
		const before = code.slice(from, at).trimEnd()
		const startsType = /[:|&]$/.test(before)

		if (code.startsWith('=>', at) || (character === '{' && !startsType)) {
			return at
		}

		const close = '([{<'.includes(character) ? closeOf(code, at) : at

		if (close === -1) {
			return code.length
		}

		at = skipSpace(code, close + 1)
	}

	return at
}

/** The function whose parameter list opens at `open`. */
function functionAt(
	code: string,
	open: number,
	name?: string,
): NamedFunction | undefined {
	const close = closeOf(code, open)

	if (close === -1) {
		return undefined
	}

	const parameters = splitTopLevel(code, open + 1, close).map(
		([start, end]) => {
			const text = code.slice(start, end).trim()

			return text.startsWith('{')
				? [
						...text
							.slice(0, closeOf(text, 0))
							.matchAll(/([\w$]+)\s*(?:=[^,]*)?(?=[,}\n]|$)/g),
					].map((match) => match[1])
				: [
						/^[\w$]+/.exec(text)?.[0] ?? '',
					]
		},
	)
	const afterType = afterReturnType(code, close + 1)
	const isArrow = code.startsWith('=>', afterType)
	const start = skipSpace(code, isArrow ? afterType + 2 : afterType)

	if (code[start] === '{') {
		const end = closeOf(code, start)

		return end === -1
			? undefined
			: {
					body: [
						start + 1,
						end,
					],
					isExpression: false,
					name,
					parameters,
				}
	}

	return isArrow
		? {
				body: [
					start,
					expressionEnd(code, start),
				],
				isExpression: true,
				name,
				parameters,
			}
		: undefined
}

function functionsOf(code: string): NamedFunction[] {
	const declared =
		/\bfunction\s+([\w$]+)\s*(?:<[^()]*>\s*)?\(|\b(?:const|let)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:<[^()]*>\s*)?\(/g

	return [
		...code.matchAll(declared),
	].flatMap((match) => {
		const open = match.index + match[0].length - 1

		return functionAt(code, open, match[1] ?? match[2]) ?? []
	})
}

/** The `(` a name is called at, behind its type arguments, or -1. */
function callAt(code: string, nameEnd: number): number {
	let at = skipSpace(code, nameEnd)

	if (code[at] === '<') {
		const close = closeOf(code, at)

		at = close === -1 ? at : skipSpace(code, close + 1)
	}

	return code[at] === '(' ? at : -1
}

/** The steps chained on what ends at `from`: `.send(…).expect(200)`. */
function stepsAfter(code: string, from: number): string[] {
	const steps: string[] = []
	let at = from

	while (at < code.length) {
		const step = /^\s*\.\s*([\w$]+)\s*/.exec(code.slice(at, at + 200))

		if (!step?.[1]) {
			break
		}

		steps.push(step[1])
		at += step[0].length

		if (code[at] === '(') {
			const close = closeOf(code, at)

			if (close === -1) {
				break
			}

			at = close + 1
		}
	}

	return steps
}

type ClientExpression = {
	methods: ClientMethods
	start: number
	end: number
}

/**
 * The client the name at `[start, end)` stands for — `api`, `apiClient()`,
 * `as(session)` — with the parentheses around it: `(await as(session))`.
 */
function clientAt(
	file: EndToEndFile,
	start: number,
	end: number,
): ClientExpression | undefined {
	const { code } = file.scanned
	const name = code.slice(start, end)
	const made = file.makers.get(name)
	const open = made ? callAt(code, end) : -1
	const close = open === -1 ? -1 : closeOf(code, open)
	const held = file.clients.get(name)
	const methods = close === -1 ? held : made

	if (!methods) {
		return undefined
	}

	const expression = {
		end: close === -1 ? end : close + 1,
		methods,
		start,
	}

	while (code[skipSpace(code, expression.end)] === ')') {
		const before = code
			.slice(Math.max(0, expression.start - 200), expression.start)
			.replace(/\bawait\s*$/, '')
			.trimEnd()
		// `(` right after a name is that name's call, not a grouping.
		const grouped = before.endsWith('(') && !/[\w$)\]>]\($/.test(before)

		if (!grouped) {
			break
		}

		expression.start = code.lastIndexOf('(', expression.start - 1)
		expression.end = skipSpace(code, expression.end) + 1
	}

	return expression
}

/** The path argument of the call at `[open, close]`, and the call as read. */
function directCall(
	file: EndToEndFile,
	form: DirectCallForm,
	[offset, open]: [
		number,
		number,
	],
	pathIndex: number,
): DirectCall | undefined {
	const { source } = file
	const { code, literals } = file.scanned
	const close = closeOf(code, open)

	if (close === -1) {
		return undefined
	}

	const range = splitTopLevel(code, open + 1, close)[pathIndex]
	const path = range ? source.slice(...range).trim() : undefined
	const written = file.texts.get(path ?? '') ?? path ?? ''
	// `requestAs(session, 'test', 'GET', 'runs')`: the audience, never the path.
	const outsideAudience = literals.some(
		(literal) =>
			literal.start >= offset &&
			literal.end <= close &&
			!(range && literal.start >= range[0] && literal.end <= range[1]) &&
			/^['"`](?:test|webhooks)['"`]$/.test(literal.text),
	)

	return {
		close,
		exempt:
			outsideAudience ||
			OUTSIDE_THE_SDKS.test(written) ||
			sendsBytes(code, offset, close + 1),
		form,
		offset,
		open,
		path,
	}
}

/**
 * Whether the request that ends at `end` is sent as the bytes it is
 * (`sendRaw`): a signed webhook, a binary body. Read on the chain, and on the
 * variable the request is kept in until that name is declared again.
 */
function sendsBytes(code: string, offset: number, end: number): boolean {
	if (stepsAfter(code, end).includes('sendRaw')) {
		return true
	}

	const kept = /\b(?:const|let)\s+([\w$]+)\s*=\s*(?:await\s+)?$/.exec(
		code.slice(Math.max(0, offset - 200), offset),
	)?.[1]

	if (!kept) {
		return false
	}

	const name = kept.replaceAll('$', String.raw`\$`)
	const rest = code
		.slice(end)
		.split(new RegExp(String.raw`\b(?:const|let)\s+${name}\b`))[0]

	return new RegExp(String.raw`(?<![\w$.])${name}\s*\.\s*sendRaw\s*\(`).test(
		rest ?? '',
	)
}

/**
 * Every direct call of a file, as far as its names are known. What they do
 * not resolve — a client taken out of an object an async helper returned —
 * is still read by its shape: a method given the path as text and followed by
 * a step only a request has. An SDK operation takes an object, so it never
 * matches.
 */
function directCallsOf(file: EndToEndFile): DirectCall[] {
	const { code, literals } = file.scanned
	const calls = new Map<number, DirectCall>()
	const add = (call: DirectCall | undefined) => {
		if (call) {
			calls.set(call.open, call)
		}
	}

	for (const match of code.matchAll(IDENTIFIER)) {
		const start = match.index
		const end = start + match[0].length
		const forwarded = file.forwarders.get(match[0])
		const isDeclaration = /\bfunction\s*$/.test(
			code.slice(Math.max(0, start - 20), start),
		)

		if (forwarded !== undefined && !isDeclaration) {
			const open = callAt(code, end)

			if (open !== -1) {
				add(
					directCall(
						file,
						match[0] === 'testFetch' ? 'fetch' : 'a helper that takes the path',
						[
							start,
							open,
						],
						forwarded,
					),
				)
			}
		}

		if (match[0] === 'fetch') {
			const open = callAt(code, end)
			const call =
				open === -1
					? undefined
					: directCall(
							file,
							'fetch',
							[
								start,
								open,
							],
							0,
						)

			// The global `fetch` also reads a signed URL or a provider.
			add(API_PATH.test(call?.path ?? '') ? call : undefined)
		}

		const client = isDeclaration ? undefined : clientAt(file, start, end)

		if (!client) {
			continue
		}

		const member = /^\s*[?!]?\.?\s*(?:([\w$]+)|\[)/.exec(
			code.slice(client.end, client.end + 200),
		)
		const isMember = /^\s*[?!]?[.[]/.test(code.slice(client.end))
		const memberEnd = client.end + (member?.[0].length ?? 0)
		const computedEnd =
			member?.[1] === undefined ? closeOf(code, memberEnd - 1) + 1 : 0
		const pathIndex = member?.[1] ? client.methods.get(member[1]) : 0
		const open = isMember ? callAt(code, computedEnd || memberEnd) : -1

		if (open !== -1 && pathIndex !== undefined) {
			add(
				directCall(
					file,
					client.methods === API_CLIENT ? 'apiClient()' : "a helper's client",
					[
						client.start,
						open,
					],
					pathIndex,
				),
			)
		}
	}

	const literalAt = new Map(
		literals.map((literal) => [
			literal.start,
			literal,
		]),
	)

	for (const match of code.matchAll(REQUEST_METHOD)) {
		const open = match.index + match[0].length - 1

		if (calls.has(open)) {
			continue
		}

		const pathIndex = match[1] === 'request' ? 1 : 0
		const close = closeOf(code, open)
		const range = splitTopLevel(code, open + 1, close)[pathIndex]
		const literal = range && literalAt.get(skipSpace(code, range[0]))
		const next = stepsAfter(code, close + 1)[0] ?? ''

		if (literal && literal.kind !== 'regex' && REQUEST_STEP.test(next)) {
			add(
				directCall(
					file,
					"a helper's client",
					[
						match.index + match[0].search(/[a-z]/),
						open,
					],
					pathIndex,
				),
			)
		}
	}

	return [
		...calls.values(),
	].sort((left, right) => left.offset - right.offset)
}

/** The position of the parameter `body` sends to as a path, or undefined. */
function forwardedBy(
	calls: DirectCall[],
	{ body, parameters }: NamedFunction,
): number | undefined {
	for (const call of calls) {
		const inside = call.offset >= body[0] && call.open < body[1]

		if (call.exempt || !inside || call.path === undefined) {
			continue
		}

		const template = FORWARDED_PATH.exec(call.path)
		// `/api/v1/${audience}/profile` gives an audience, not a path.
		const isAudience =
			template?.[2] === '/' && /^`[^$]*api\/v\d+\/\$\{/.test(call.path)
		const name = isAudience ? undefined : (template?.[1] ?? call.path)
		const index = parameters.findIndex((names) => names.includes(name ?? ''))

		if (index !== -1) {
			return index
		}
	}

	return undefined
}

/** The client the expression at `from` is, when it is one and nothing more. */
function clientExpression(
	file: EndToEndFile,
	calls: DirectCall[],
	from: number,
): ClientMethods | undefined {
	const { source } = file
	const { code } = file.scanned
	const lead = /^(?:\s|\(|await\b)*/.exec(code.slice(from, from + 200))
	const start = from + (lead?.[0].length ?? 0)

	if (code[start] === '{') {
		const methods = new Map<string, number>()

		for (const { key, value } of objectEntries(source, code, start)) {
			const open = code.indexOf('(', value[0])
			const isFunction =
				open !== -1 &&
				open < value[1] &&
				/^\s*(?:async\s*)?(?:[\w$]+\s*)?$/.test(code.slice(value[0], open))
			const member = isFunction ? functionAt(code, open) : undefined
			const index = member && forwardedBy(calls, member)

			if (key !== undefined && index !== undefined) {
				methods.set(key, index)
			}
		}

		return methods.size > 0 ? methods : undefined
	}

	const name = /^[A-Za-z_$][\w$]*/.exec(code.slice(start, start + 200))?.[0]
	const client = name && clientAt(file, start, start + name.length)

	return client && !/^\s*[.[(?]/.test(code.slice(client.end, client.end + 200))
		? client.methods
		: undefined
}

/** Learns what the file's own names stand for; true when it learned one. */
function learnNames(file: EndToEndFile): boolean {
	const { code } = file.scanned
	const calls = directCallsOf(file)
	const methodsOf = (names: Map<string, ClientMethods>) =>
		[
			...names.values(),
		].reduce((total, methods) => total + methods.size, 0)
	const known = () =>
		methodsOf(file.clients) + methodsOf(file.makers) + file.forwarders.size
	const before = known()

	for (const declared of file.functions) {
		if (!declared.name) {
			continue
		}

		const forwarded = forwardedBy(calls, declared)

		if (forwarded !== undefined) {
			file.forwarders.set(declared.name, forwarded)
		}

		const [start, end] = declared.body
		const returned = declared.isExpression
			? [
					start,
				]
			: [
					...code.slice(start, end).matchAll(/\breturn\b/g),
				].map((match) => start + match.index + match[0].length)

		for (const at of returned) {
			const methods = clientExpression(file, calls, at)

			if (methods) {
				file.makers.set(declared.name, methods)
			}
		}
	}

	for (const match of code.matchAll(ASSIGNMENT)) {
		const methods = clientExpression(file, calls, match.index + match[0].length)

		if (match[1] && methods) {
			file.clients.set(match[1], methods)
		}
	}

	// `api: ApiClient`, `management: ReturnType<typeof as>`.
	for (const match of code.matchAll(
		/(?<![\w$.])([\w$]+)\??\s*:\s*(?:ApiClient\b|ReturnType<\s*typeof\s+([\w$]+)\s*>)/g,
	)) {
		const methods = match[2] ? file.makers.get(match[2]) : API_CLIENT

		if (match[1] && methods) {
			file.clients.set(match[1], methods)
		}
	}

	return known() > before
}

/** The file a relative import names, among the ones read. */
function importedFile(
	files: Map<string, EndToEndFile>,
	from: string,
	module: string,
): EndToEndFile | undefined {
	const path = posix.join(posix.dirname(from), module)

	return [
		path.replace(/\.js$/, '.ts'),
		`${path}.ts`,
		`${path}/index.ts`,
	]
		.map((candidate) => files.get(candidate))
		.find((found) => found !== undefined)
}

/**
 * The files of the suite with every name resolved. Helpers call helpers,
 * across files, so the reading repeats until it learns nothing new.
 */
async function readEndToEndFiles(
	context: CheckContext,
	paths: string[],
): Promise<EndToEndFile[]> {
	const files = new Map<string, EndToEndFile>()
	const imports = new Map<string, ReturnType<typeof importsOf>>()

	for (const file of paths) {
		const source = await context.read(file)
		const scanned = scan(source)
		const read: EndToEndFile = {
			clients: new Map(),
			file,
			forwarders: new Map(),
			functions: functionsOf(scanned.code),
			makers: new Map(),
			scanned,
			source,
			texts: new Map(
				[
					...source.matchAll(
						/\bconst\s+([\w$]+)\s*=\s*((['"`])[^'"`\n]*\3)(?!\s*[.+])/g,
					),
				].map((match) => [
					match[1],
					match[2],
				]),
			),
		}
		const bindings = importsOf(source, scanned)

		for (const { imported, local, module } of bindings) {
			if (module === TESTING_CLIENT && imported === 'apiClient') {
				read.makers.set(local, API_CLIENT)
			} else if (module === TESTING_CLIENT && imported === 'testFetch') {
				read.forwarders.set(local, 0)
			}
		}

		files.set(file, read)
		imports.set(file, bindings)
	}

	let learned = true

	while (learned) {
		learned = false

		for (const file of files.values()) {
			for (const { imported, local, module } of imports.get(file.file) ?? []) {
				const from = module.startsWith('.')
					? importedFile(files, file.file, module)
					: undefined

				for (const kind of [
					'clients',
					'forwarders',
					'makers',
				] as const) {
					const meaning = from?.[kind].get(imported)

					if (meaning !== undefined) {
						;(file[kind] as Map<string, unknown>).set(local, meaning)
					}
				}
			}

			learned = learnNames(file) || learned
		}
	}

	return [
		...files.values(),
	]
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

/**
 * `TST-20` — an E2E calls the API through the SDK generated for its audience.
 *
 * A path written as text and a body with no type agree with nothing: a route
 * renamed in the contract, a field dropped from it, leave the suite compiling
 * and red minutes later on a running environment — or green, asserting a 404
 * for the wrong reason. The SDK in `e2e/~sdk/<audience>` comes from the same
 * contract, so `tsc` finds both.
 *
 * Read: every file of an app's `e2e/` that holds `~sdk/`, helpers included. A
 * direct call is a request of `apiClient()`, a `fetch` of an `/api/v1/…`
 * address, a helper that takes the path (`requestAs(session, 'member', 'GET',
 * path)`) or the client a helper returns (`as(session).get(path)`), local or
 * imported; the helper's own request counts too, since it is what goes last.
 *
 * Left alone, because no SDK has them: the test audience (`/api/v1/test/…`),
 * the webhooks, and a body sent as the bytes it is (`sendRaw`) — a signed
 * payload, a binary upload. `~sdk/` itself is not read. A suite with no
 * `~sdk/` has not adopted the SDKs, and the gate does not apply to it.
 *
 * The suite moves one domain at a time, so the project may declare how many
 * are left — the root `package.json`'s `turystack.e2eDirectCallCeiling`. One
 * more fails, one fewer asks for the ceiling to follow (`warn`), and a
 * ceiling above the last commit's fails: it only goes down.
 */
export const e2eNoDirectCall: Check = {
	id: 'e2e-no-direct-call',
	rules: [
		'TST-20',
	],
	async run(context: CheckContext) {
		const id = 'e2e-no-direct-call'
		const rule = 'TST-20'
		const suites = new Set(
			context.files.flatMap((file) => E2E_SDK_FILE.exec(file)?.[1] ?? []),
		)

		// A project may leave the generated folder out of git: an import names it.
		for (const file of context.files) {
			if (!E2E_FOLDER_FILE.test(file)) {
				continue
			}

			for (const { module } of moduleReferences(await context.read(file))) {
				const target = posix.join(posix.dirname(file), module)
				const suite = module.startsWith('.') && E2E_SDK_FILE.exec(target)?.[1]

				if (suite) {
					suites.add(suite)
				}
			}
		}

		const paths = context.files.filter((file) =>
			suites.has(E2E_FOLDER_FILE.exec(file)?.[1] ?? ''),
		)

		if (paths.length === 0) {
			return {
				id,
				state: 'skipped',
				summary: 'not applicable — no e2e/~sdk/ generated for the suite',
				violations: [],
			}
		}

		const decisions = await projectDecisions(context)
		const ceiling = decisions.e2eDirectCallCeiling ?? 0
		const committed = await e2eDirectCallCeilingAtHead(context)
		const refused = decisionProblems(decisions, id, rule)
		const changed = new Set(context.changed)
		const forms = new Map<DirectCallForm, number>()
		const findings: Violation[] = []

		for (const read of await readEndToEndFiles(context, paths)) {
			for (const call of directCallsOf(read)) {
				if (call.exempt) {
					continue
				}

				const callee = oneLine(read.source.slice(call.offset, call.open))
				const path = oneLine(call.path ?? '')

				forms.set(call.form, (forms.get(call.form) ?? 0) + 1)
				findings.push({
					file: read.file,
					line: lineOf(read.source, call.offset),
					message: `${callee.slice(0, 60)}(… ${path.slice(0, 80)} …) calls the API directly — nothing holds the path, the parameters or the body to the contract; call the audience's generated SDK: \`const member = createMember(e2eSdk(session))\`, then \`await member.<entity>.<operation>({ … })\` (e2e/~sdk/<audience>)`,
					rule,
				})
			}
		}

		if (committed !== undefined && ceiling > committed) {
			refused.push({
				file: 'package.json',
				message: `turystack.e2eDirectCallCeiling went from ${committed} to ${ceiling} — it only goes down: call the SDK in the new cases and put it back`,
				rule,
			})
		}

		const count = findings.length
		const breakdown = [
			...forms,
		]
			.map(([form, total]) => `${total} by ${form}`)
			.join(', ')

		if (count > ceiling) {
			const over: Violation[] =
				decisions.e2eDirectCallCeiling === undefined
					? []
					: [
							{
								file: 'package.json',
								message: `${count} direct call(s) in the E2E, over turystack.e2eDirectCallCeiling (${ceiling}) — ${count - ceiling} to move to the SDK; the calls of the changed files come first below`,
								rule,
							},
						]
			const isChanged = ({ file }: Violation) => changed.has(file)

			return conclude(
				id,
				[
					...refused,
					...over,
					...findings.filter(isChanged),
					...findings.filter((finding) => !isChanged(finding)),
				],
				paths.length,
				`E2E file(s) · ${count} direct call(s): ${breakdown}`,
			)
		}

		if (refused.length > 0 || count === 0) {
			const lowered: Violation[] =
				ceiling > 0 && refused.length === 0
					? [
							{
								file: 'package.json',
								message:
									'no direct call is left in the E2E — remove turystack.e2eDirectCallCeiling, and the next one fails',
								rule,
							},
						]
					: []
			const result = conclude(
				id,
				[
					...refused,
					...lowered,
				],
				paths.length,
				'E2E file(s)',
			)

			return lowered.length > 0
				? {
						...result,
						state: 'warn',
					}
				: result
		}

		return count === ceiling
			? {
					id,
					state: 'pass',
					summary: `${count} direct call(s) left, at the ceiling: ${breakdown}`,
					violations: [],
				}
			: {
					id,
					state: 'warn',
					summary: `${count} direct call(s) left, under the ceiling of ${ceiling}: ${breakdown}`,
					violations: [
						{
							file: 'package.json',
							message: `the E2E holds ${count} direct call(s) and the ceiling is ${ceiling} — lower turystack.e2eDirectCallCeiling to ${count}, or the ${ceiling - count} moved to the SDK can come back`,
							rule,
						},
					],
				}
	},
}

export const TEST_WRITING_CHECKS: Check[] = [
	e2eNoDirectCall,
	e2eNoSleep,
	noStructureTest,
	testNameBehaviour,
]
