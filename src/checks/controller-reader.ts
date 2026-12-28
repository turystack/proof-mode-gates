import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { isProjectSource, isTestFile } from '@/checks/project-source.js'
import { scan } from '@/checks/source.js'

/**
 * `UC-14` — a controller builds the reader from the session, and parses one
 * from outside with the schema that cannot become the system.
 *
 * The reader travels in an operation's `options` as the entrypoint built it.
 * In a controller that entrypoint is the session:
 * `readerFromContext(context, '<audience>')` of `@turystack/nestjs-context`,
 * which throws with no actor rather than degrade. `systemReader()` there is a
 * request that reads every row — the system is what a consumer, a scheduler
 * or a script writes out, never a person's request. And a reader parsed from
 * what a caller sends is `externalReaderSchema` (`team`, `person`, `public`):
 * `readerSchema` accepts `system` and `operator`, so a body or a query could
 * name itself the platform.
 *
 * Read: every `systemReader` and every `readerSchema` (the whole word, so
 * `externalReaderSchema` is not it) in the code of
 * `apps/<app>/src/controllers/**` — a route contract included —, import
 * statements, comments and strings aside; tests are not read.
 */

const CONTROLLER_SOURCE = /^apps\/[^/]+\/src\/controllers\//
/** A webhook has no session: the provider's signature authenticates it, and it writes as the system. */
const WEBHOOK = /^apps\/[^/]+\/src\/controllers\/webhooks\//
const FORBIDDEN = /\b(systemReader|readerSchema)\b/g
const IMPORT_STATEMENT = /\bimport\b[^;]*?\bfrom\s*['"][^'"]*['"]/g

const REASON: Record<string, string> = {
	readerSchema:
		"`readerSchema` in a controller — it accepts `system` and `operator`, so what a caller sends could name itself the platform; a reader from outside is parsed with `externalReaderSchema` (team, person, public), and the session's own reader is `readerFromContext(context, '<audience>')`",
	systemReader:
		"`systemReader()` in a controller — a request reads as the session that made it, `readerFromContext(context, '<audience>')`; the system is what a consumer, a scheduler or a script writes out, and from a request it reads every row",
}

export const controllerReader: Check = {
	id: 'controller-reader',
	rules: [
		'UC-14',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter(
			(file) =>
				CONTROLLER_SOURCE.test(file) &&
				isProjectSource(context, file) &&
				!isTestFile(file),
		)

		for (const file of files) {
			const source = await context.read(file)
			const imports: Array<
				[
					number,
					number,
				]
			> = []
			const { code } = scan(source)

			for (const statement of code.matchAll(IMPORT_STATEMENT)) {
				const start = statement.index

				imports.push([
					start,
					start + statement[0].length,
				])
			}

			for (const match of code.matchAll(FORBIDDEN)) {
				const at = match.index
				const inImport = imports.some(([start, end]) => at >= start && at < end)

				const signed = match[1] === 'systemReader' && WEBHOOK.test(file)

				if (inImport || signed) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, at),
					message: REASON[match[1]],
					rule: 'UC-14',
				})
			}
		}

		return conclude(
			'controller-reader',
			violations,
			files.length,
			'controller source file(s)',
		)
	},
}
