import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	classesOf,
	decoratorsBefore,
	readDecorators,
	scan,
} from '@/checks/source.js'

/**
 * `CTL-4` / `ARC-SEC-3` — every route that changes something states who may
 * do it, over which resource.
 *
 * The check is on mutating methods only. A `GET` may be public by design; a
 * `POST` that nobody authorized is either a hole or a decision nobody wrote
 * down, and both deserve to be seen. A route deliberately public says so with
 * `@Public()`, which is the difference between a decision and an omission.
 * A `@Public()` on the class is not either: the law is per route. `@Auth()`
 * alone is not an answer: CTL-4 stacks surface access *and* the
 * resource permission, so a mutating route under `@Auth()` still needs `@ACL`.
 */

const METHOD = /method:\s*'([A-Z]+)'/
const PATH = /path:\s*'([^']*)'/
const MUTATING = new Set([
	'POST',
	'PUT',
	'PATCH',
	'DELETE',
])

/** Decorators that answer "who may do this", in any order, on the method. */
const AUTHORIZED = /^@(?:ACL|Public|Webhook)\s*\(/

/**
 * Only the decorators attached to *this* route count — its whole decorator
 * run, above and below `@Route` (the skill's own scenarios write `@ACL` under
 * it), up to the method signature.
 *
 * A fixed window around the route does not work: the neighbour's `@ACL` sits
 * well inside it, so an unguarded route between two guarded ones reads as
 * covered. The run is read decorator by decorator, so it stops where this
 * method's signature starts and never reaches the previous member.
 */
export function routeIsAuthorized(source: string, blockStart: number): boolean {
	return routeDecorators(source, blockStart).some((decorator) =>
		AUTHORIZED.test(decorator),
	)
}

function routeDecorators(source: string, blockStart: number): string[] {
	const { code } = scan(source)
	const [run] = readDecorators(source, code, blockStart)

	return [
		...decoratorsBefore(source, code, blockStart),
		...run,
	]
}

export const aclCoverage: Check = {
	id: 'acl-coverage',
	rules: [
		'CTL-4',
		'ARC-SEC-3',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const controllers = context.files.filter((file) =>
			file.endsWith('.controller.ts'),
		)

		let routes = 0

		for (const file of controllers) {
			const source = await context.read(file)

			// One scan per file: each method's decorator run, above and below
			// `@Route`, comes from the class reader. A class-level `@Public()` is
			// not read — CTL-4 is per route, and a public route says so itself.
			for (const member of classesOf(source).flatMap((info) => info.members)) {
				const route = member.decorators.find((decorator) =>
					/^@Route\s*\(/.test(decorator),
				)

				if (!route) {
					continue
				}

				routes += 1

				const method = METHOD.exec(route)?.[1] ?? 'GET'

				const isMutating = MUTATING.has(method)

				if (!isMutating) {
					continue
				}

				const isAuthorized = member.decorators.some((decorator) =>
					AUTHORIZED.test(decorator),
				)

				if (isAuthorized) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, source.indexOf(route, member.offset)),
					message: `${method} ${PATH.exec(route)?.[1] ?? ''} has no @ACL — a mutating route states the operation and the scope, or declares itself @Public`,
					rule: 'CTL-4',
				})
			}
		}

		return conclude(
			'acl-coverage',
			violations,
			routes,
			`route(s) across ${controllers.length} controller(s)`,
		)
	},
}
