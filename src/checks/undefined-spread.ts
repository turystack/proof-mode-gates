import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { scan } from '@/checks/source.js'

/**
 * A key built around `undefined` by hand, in the project's backend: the
 * domains and the API. The repository skips a write key whose value is
 * `undefined`, and a use-case input reads a missing key and an `undefined`
 * one alike, so an optional value is handed on as it is.
 *
 * Both spellings of the same spread are caught, on code only (comments and
 * string contents are blanked first):
 * - `...(x === undefined ? {} : { x })`
 * - `...(x !== undefined ? { x } : {})`
 */

const BACKEND_SOURCE = /^(?:domains\/[^/]+|apps\/api)\/.+\.ts$/

const UNDEFINED_FIRST = /\.\.\.\(\s*[^()]*?===\s*undefined\s*\?\s*\{\s*\}\s*:/g

const UNDEFINED_LAST =
	/\.\.\.\(\s*[^()]*?!==\s*undefined\s*\?\s*\{[^{}]*\}\s*:\s*\{\s*\}\s*\)/g

export const noUndefinedSpread: Check = {
	id: 'no-undefined-spread',
	rules: [
		'REP-L2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter(
			(file) =>
				BACKEND_SOURCE.test(file) &&
				!file.includes('/node_modules/') &&
				!file.includes('/dist/'),
		)

		for (const file of files) {
			const { code } = scan(await context.read(file))

			for (const pattern of [
				UNDEFINED_FIRST,
				UNDEFINED_LAST,
			]) {
				for (const match of code.matchAll(pattern)) {
					violations.push({
						file,
						line: lineOf(code, match.index),
						message:
							'builds a key around undefined by hand — the repository skips an undefined key and an input reads it as missing: hand the value on as it is (`name: input.name`)',
						rule: 'REP-L2',
					})
				}
			}
		}

		return conclude(
			'no-undefined-spread',
			violations,
			files.length,
			'backend file(s)',
		)
	},
}
