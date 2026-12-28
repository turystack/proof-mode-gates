import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { closeOf, scan } from '@/checks/source.js'

/**
 * `ERR-L2` — a 429 says when to try again. Its metadata is
 * `retryAfter(seconds | Date)` of `@turystack/exceptions`, which puts
 * `retry_after` (whole seconds) and `retry_at` (the instant) in the body, and
 * `AppErrorTransform` writes the `Retry-After` header from it.
 *
 * Two throws are read, in the backend's own source (apps, domains, packages;
 * tests, mocks, `e2e/` and `testing/` aside):
 *
 * - `new TooManyRequestsError(…)` whose arguments never call `retryAfter(`;
 * - a code of a catalogue's `tooManyRequests: [...]` group
 *   (`createExceptions`) thrown as `new <catalogue>.<camelCode>(…)` — the
 *   catalogue named by the `export const <name> = createExceptions(` that
 *   declares it — whose arguments never call `retryAfter(`.
 *
 * Not judged: `RateLimitExceededError` of `@turystack/nestjs-rate-limit`
 * (the library computes the wait itself); a wait built into a variable before
 * the throw (`new x.locked(metadata)`) is read as missing — the wait is
 * written at the throw, where a reader sees it; a catalogue class mentioned
 * without `new` (a route's `exceptions`, a mock) is not a throw.
 */

const SOURCE_FILE = /^(?:apps|domains|packages)\/.+\.tsx?$/
const NOT_SOURCE =
	/(?:\.test\.tsx?$|\.spec\.tsx?$|\.mock\.ts$|\.d\.ts$|(?:^|\/)(?:e2e|mocks|__mocks__|testing|test|tests|node_modules|dist|~sdk)\/)/
const CATALOGUE =
	/export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*createExceptions\s*\(/g
const GROUP = /(?<![\w$.])tooManyRequests\s*:\s*\[/g
const BARE_429 = /\bnew\s+TooManyRequestsError\s*\(/g
const WAIT = /\bretryAfter\s*\(/

function camelOf(code: string): string {
	return code.replace(/_([a-z0-9])/g, (_, character: string) =>
		character.toUpperCase(),
	)
}

/** Whether the call whose `(` is at `open` passes `retryAfter(…)`. */
function passesWait(code: string, open: number): boolean {
	const close = closeOf(code, open)

	return WAIT.test(code.slice(open, close < 0 ? undefined : close))
}

export const retryAfterGate: Check = {
	id: 'retry-after',
	rules: [
		'ERR-L2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter(
			(file) => SOURCE_FILE.test(file) && !NOT_SOURCE.test(file),
		)
		const sources = new Map<string, Awaited<ReturnType<typeof scan>>>()

		for (const file of files) {
			sources.set(file, scan(await context.read(file)))
		}

		/** `iamExceptions` → `otpLimitExceeded`, `signInLocked`… */
		const throttled = new Map<string, Set<string>>()

		for (const { code, literals } of sources.values()) {
			for (const catalogue of code.matchAll(CATALOGUE)) {
				const name = catalogue[1]
				const open = catalogue.index + catalogue[0].length - 1
				const close = closeOf(code, open)
				const body = code.slice(open, close < 0 ? undefined : close)
				const offset = open

				for (const group of body.matchAll(GROUP)) {
					const groupOpen = offset + group.index + group[0].length - 1
					const groupClose = closeOf(code, groupOpen)
					const codes = throttled.get(name) ?? new Set<string>()

					for (const literal of literals) {
						const inside =
							literal.start > groupOpen &&
							(groupClose < 0 || literal.end <= groupClose)

						if (inside && literal.kind === 'string') {
							codes.add(camelOf(literal.text.slice(1, -1)))
						}
					}

					throttled.set(name, codes)
				}
			}
		}

		for (const [file, { code }] of sources) {
			for (const match of code.matchAll(BARE_429)) {
				const open = match.index + match[0].length - 1

				if (passesWait(code, open)) {
					continue
				}

				violations.push({
					file,
					line: lineOf(code, match.index),
					message:
						'throws a 429 without saying when to try again — pass `retryAfter(seconds | Date)` of @turystack/exceptions as its metadata, so the body carries `retry_after`/`retry_at` and the response the `Retry-After` header',
					rule: 'ERR-L2',
				})
			}

			for (const [catalogue, codes] of throttled) {
				if (codes.size === 0) {
					continue
				}

				const thrown = new RegExp(
					`\\bnew\\s+${catalogue}(?:\\s*\\.\\s*[A-Za-z_$][\\w$]*)*?\\s*\\.\\s*(${[
						...codes,
					].join('|')})\\s*\\(`,
					'g',
				)

				for (const match of code.matchAll(thrown)) {
					const open = match.index + match[0].length - 1

					if (passesWait(code, open)) {
						continue
					}

					violations.push({
						file,
						line: lineOf(code, match.index),
						message: `throws \`${catalogue}.${match[1]}\`, a 429, without saying when to try again — pass \`retryAfter(seconds | Date)\` of @turystack/exceptions in its metadata (\`new ${catalogue}.${match[1]}({ ...retryAfter(wait) })\`), so the body carries \`retry_after\`/\`retry_at\` and the response the \`Retry-After\` header`,
						rule: 'ERR-L2',
					})
				}
			}
		}

		return conclude('retry-after', violations, files.length, 'source file(s)')
	},
}
