import type { Check, CheckContext, Violation } from '@/types.js'

import { advise, conclude, lineOf } from '@/checks/conclude.js'
import { isProjectSource, isTestFile } from '@/checks/project-source.js'
import { closeOf, scan } from '@/checks/source.js'

/** Tests that stay green without proving what their name says. */

const testFiles = (context: CheckContext) =>
	context.files.filter(
		(file) => isTestFile(file) && isProjectSource(context, file),
	)

/** `const suite = ready ? describe : describe.skip`: the skip handed over, not called. */
const SKIP_AS_VALUE =
	/\b(?:describe|it|test)\s*\.\s*(?:skip|todo)\b(?!\s*[.(])/g
/** `context.skip()` inside a case, and a case that takes `{ skip }`. */
const SKIP_INSIDE =
	/\b(?:context|ctx)\s*\.\s*skip\s*\(|\(\s*\{[^{}()]*\bskip\b[^{}()]*\}\s*\)\s*=>/g
const CONDITION = /\bif\s*\(/g

/** Where a file leaves a case because a variable of the environment is missing. */
function environmentReturns(code: string): number[] {
	return [
		...code.matchAll(CONDITION),
	].flatMap((match) => {
		const open = match.index + match[0].length - 1
		const close = closeOf(code, open)
		const readsEnvironment = /\bprocess\s*\.\s*env\b/.test(
			code.slice(open, close),
		)
		const leaves = /^\s*(?:\{\s*)?return\s*(?:[;}]|\n)/.test(
			code.slice(close + 1),
		)

		return readsEnvironment && leaves
			? [
					match.index,
				]
			: []
	})
}

const CONDITIONAL =
	/\b(?:describe|it|test)\s*(?:\.\s*\w+\s*)*\.\s*(?:skipIf|runIf)\s*\(/g

/**
 * `TST-21` — a missing service fails the run; it never skips a case.
 *
 * `it.skipIf(!process.env.TEST_DATABASE_URL)` turns a pipeline without a
 * database green, and so do its other spellings: `ready ? describe :
 * describe.skip`, `context.skip()`, an `if (!process.env.…) return` in the
 * case. Only the machine's own kind (`process.platform`, `process.arch`) is a
 * reason, never beside a variable of the environment, and `smoke.runIf(outsideProduction())` and
 * `localOnly(…)` are the target's rule, not a skip.
 */
export const noSilentSkip: Check = {
	id: 'no-silent-skip',
	rules: [
		'TST-21',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = testFiles(context)

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)

			const conditional = [
				...code.matchAll(CONDITIONAL),
			].filter((match) => {
				const open = match.index + match[0].length - 1
				const condition = code.slice(open + 1, closeOf(code, open))

				return (
					!/\bprocess\s*\.\s*(?:platform|arch)\b/.test(condition) ||
					/\bprocess\s*\.\s*env\b/.test(condition)
				)
			})
			const offsets = [
				...conditional,
				...code.matchAll(SKIP_AS_VALUE),
				...code.matchAll(SKIP_INSIDE),
			].map((match) => match.index)

			for (const offset of [
				...offsets,
				...environmentReturns(code),
			].sort((left, right) => left - right)) {
				violations.push({
					file,
					line: lineOf(source, offset),
					message:
						'a case that skips itself — a run without the service stays green and proves nothing; let it fail, saying what to start',
					rule: 'TST-21',
				})
			}
		}

		return conclude('no-silent-skip', violations, files.length, 'test file(s)')
	},
}

const TEST_CASE =
	/\b(?:it|test|smoke|localOnly)\s*(?:\.\s*(?:only|concurrent|sequential)\s*)?(?:\.\s*(each|for|runIf|skipIf)\s*)?\(/g
const FAKED_FAILURE =
	/\.\s*(?:mockRejectedValue(?:Once)?|mockImplementation(?:Once)?)\s*\(/g
/** What shows the failure was met: a call asserted, or the refusal itself. */
const PROOF =
	/\btoHaveBeenCalled|\btoHaveBeenNthCalledWith|\btoHaveBeenLastCalledWith|\.\s*mock\s*\.\s*(?:calls|results|lastCall)|\.\s*rejects\b|\.\s*toThrow|\bexpectFailure\s*\(/

/**
 * `TST-22` — a faked failure is shown to have happened.
 *
 * A case that makes a call fail and then only checks that nothing broke stays
 * green when the call is renamed and the fake is never reached. It asserts the
 * call, or the refusal the failure becomes.
 *
 * A warning, not a failure: the outcome compared may itself be what the
 * failure turned the answer into (`resolves.toEqual([{ status: 'unavailable' }])`),
 * and the text does not tell that from the answer of a call never made.
 */
export const failureSpyUsed: Check = {
	id: 'failure-spy-used',
	rules: [
		'TST-22',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		// A screen's test shows the failure met by what the person then reads.
		const files = testFiles(context).filter((file) => !file.endsWith('.tsx'))
		let failures = 0

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)

			for (const match of code.matchAll(TEST_CASE)) {
				const first = match.index + match[0].length - 1
				// `it.each([…])('…', () => {})`: the case is the second call.
				const open =
					match[1] === undefined
						? first
						: code.indexOf('(', closeOf(code, first) + 1)
				const body = code.slice(open, closeOf(code, open) + 1)
				const faked = [
					...body.matchAll(FAKED_FAILURE),
				].find((call) => {
					const start = call.index + call[0].length - 1

					return (
						call[0].includes('Rejected') ||
						/\bthrow\b|\bPromise\s*\.\s*reject\b/.test(
							body.slice(start, closeOf(body, start)),
						)
					)
				})

				if (!faked) {
					continue
				}

				failures += 1

				// The fake asserted by name: `expect(slugsWritten(upsert))`.
				const fake = /([A-Za-z_$][\w$]*)\s*(?:=\s*vi\b[^;]*)?$/.exec(
					body.slice(0, faked.index),
				)?.[1]
				const isAsserted =
					fake !== undefined &&
					new RegExp(`\\bexpect\\s*\\([^;]*\\b${fake}\\b`).test(body)

				if (PROOF.test(body) || isAsserted) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, open + faked.index),
					message:
						'a faked failure nothing proves was met — assert the call (toHaveBeenCalled) or the refusal it becomes, or the case stays green when the call is renamed',
					rule: 'TST-22',
				})
			}
		}

		return advise(
			conclude('failure-spy-used', violations, failures, 'faked failure(s)'),
		)
	},
}

/** A name that starts with `_`; zod's own `_zod`, `_def`, `_input` and `_output` aside. */
const PRIVATE_NAME = '(_(?!zod\\b|def\\b|output\\b|input\\b|_)[a-zA-Z]\\w*)'
/** `x._runtime`, `x['_runtime']`: an array that lists `'_runtime'` is no access. */
const PRIVATE_MEMBER = new RegExp(
	`(?:(?<!\\.|\\bthis\\s*)\\.\\s*|(?<=[\\w$)\\].])\\[\\s*['"])${PRIVATE_NAME}`,
	'g',
)
/** `const { _runtime } = service`. */
const PRIVATE_TAKEN = new RegExp(
	`(?<=\\b(?:const|let|var)\\s*\\{(?:[^{}]*,)?\\s*)${PRIVATE_NAME}(?=\\s*[:,}=])`,
	'g',
)
/** A private member of a double the test itself writes. */
const PRIVATE_DECLARED =
	/\b(?:private|protected|public|readonly|static)\s+(_[a-zA-Z]\w*)/g

/**
 * `TST-23` — a test uses what its subject publishes.
 *
 * A member that starts with `_` is private: a test that reads or writes it
 * breaks on a refactor that changed nothing, and passes on one that broke the
 * public path. A double written in the test has privates of its own: a name
 * the file declares as a class member is not read.
 */
export const noPrivateInTest: Check = {
	id: 'no-private-in-test',
	rules: [
		'TST-23',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = testFiles(context)

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)

			const own = new Set(
				[
					...code.matchAll(PRIVATE_DECLARED),
				].map(([, name]) => name),
			)

			for (const match of [
				...source.matchAll(PRIVATE_MEMBER),
				...source.matchAll(PRIVATE_TAKEN),
			]) {
				const at = match.index
				const isCode = code[at] === source[at] && code[at] !== ' '

				if (!isCode || own.has(match[1])) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, at),
					message: `reaches the private ${match[1]} — a test drives its subject through what it publishes`,
					rule: 'TST-23',
				})
			}
		}

		return conclude(
			'no-private-in-test',
			violations,
			files.length,
			'test file(s)',
		)
	},
}

export const TEST_HONESTY_CHECKS: Check[] = [
	failureSpyUsed,
	noPrivateInTest,
	noSilentSkip,
]
