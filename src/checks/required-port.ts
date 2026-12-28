import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { codeOf } from '@/checks/source.js'

/**
 * `ADP-9` — a port is never optional.
 *
 * `@Optional()` on the `@Inject` of a `*_PORT` token lets the app boot with
 * the binding missing, and the operation then answers as if the provider had
 * nothing: no charge, no refund, no signature, a sale refused for a reason
 * that is not the real one. The data and the action disappear in
 * silence, and nobody finds out until a person does. A missing binding has to
 * fail where it is cheapest to see — at boot, in the API and in every worker
 * — so the injection is required, and the operation never branches on the
 * port being `undefined`.
 *
 * Read: every `@Optional()` written next to an `@Inject(<TOKEN>_PORT)` on the
 * same constructor parameter, in either order and across decorators of the
 * parameter (`@Optional() @Inject(X_PORT)`, `@Inject(X_PORT) @Optional()`, a
 * namespaced `ns.X_PORT`), in the source of a domain's `src/` or an app's
 * `src/`. Tests, `e2e/`, `testing/`, `support/test/`, `dist/`, comments and
 * strings aside. An `@Optional()` on anything that is not a port (a library's
 * marker, a provider of the test audience) is not read.
 */

const isSource = (file: string) =>
	/\.[cm]?ts$/.test(file) &&
	!/\.d\.ts$/.test(file) &&
	!/\.(?:test|spec)\.ts$/.test(file) &&
	!/(?:^|\/)(?:node_modules|dist|e2e|testing)\//.test(file) &&
	!/(?:^|\/)support\/test\//.test(file) &&
	/(?:^|\/)(?:domains\/[^/]+\/src|apps\/[^/]+\/src)\//.test(file)

/** `@Inject(TOKEN_PORT)` or `@Inject(ns.TOKEN_PORT)`, capturing the token. */
const INJECT_PORT =
	/@Inject\s*\(\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)?([A-Z][A-Z0-9_]*_PORT)\s*\)/g

/** `@Optional()` — the decorator of `@nestjs/common`. */
const OPTIONAL = /@Optional\s*\(\s*\)/g

/** What may sit between two decorators of one parameter: blanks and other decorators. */
const BETWEEN = /^(?:\s|@[A-Za-z_$][\w$.]*\s*\([^()]*\)\s*)*$/

export const requiredPort: Check = {
	id: 'required-port',
	rules: [
		'ADP-9',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let injections = 0

		for (const file of context.files.filter(isSource)) {
			const raw = await context.read(file)

			if (!raw.includes('_PORT')) {
				continue
			}

			const code = codeOf(raw)
			const optionals = [
				...code.matchAll(OPTIONAL),
			].map((match) => ({
				end: (match.index ?? 0) + match[0].length,
				start: match.index ?? 0,
			}))

			for (const match of code.matchAll(INJECT_PORT)) {
				injections += 1

				const start = match.index ?? 0
				const end = start + match[0].length
				const token = match[1]
				const optional = optionals.find(
					(found) =>
						(found.end <= start &&
							BETWEEN.test(code.slice(found.end, start))) ||
						(found.start >= end && BETWEEN.test(code.slice(end, found.start))),
				)

				if (!optional) {
					continue
				}

				violations.push({
					file,
					line: lineOf(raw, Math.min(optional.start, start)),
					message: `@Optional() on the injection of ${token} — a port is never optional: the binding that is missing fails the boot of the API and of the worker instead of the operation answering as if the provider had nothing; drop @Optional(), drop the \`port === undefined\` branch, and bind the token where ADP-7 puts it (a test binds an explicit stub)`,
					rule: 'ADP-9',
				})
			}
		}

		return conclude(
			'required-port',
			violations,
			injections,
			'port injection(s)',
		)
	},
}
