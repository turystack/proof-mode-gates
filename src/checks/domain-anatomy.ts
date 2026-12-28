import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'
import { composes } from '@/checks/operation-files.js'

/**
 * `PRJ-4`, `PRJ-5` — how a domain package is laid out inside.
 *
 * Every aggregate has its own folder under `entities/`, the only one of a
 * domain included: one layout, so the second aggregate is a second folder and
 * nothing moves when it arrives. Flattened at the root of `src/`, the files
 * interleave by role rather than by owner, and the `iam.types.ts` that appears
 * to hold the leftovers is a file every folder imports from and therefore every
 * folder is coupled to.
 *
 * This is a path check because placement is what the law is about. It reads no
 * source: a file's owner is its name, and where it sits is the claim.
 */

/**
 * The files that belong to an aggregate rather than to an operation. A
 * `*.repository.ts` still counts toward the aggregate's prefix here, so a
 * stray one is placed like any other aggregate file; that it should not exist
 * at all is `gate:no-business-verb-in-repository`'s finding (`REP-1`).
 */
const ROLE = /\.(?:types|entity|repository|mock)\.ts$/

/**
 * An aggregate's schema and constants, read only at the root of `src/`: there
 * they can only be an aggregate's files left outside its folder (`order.schema.ts`
 * beside `index.ts`), while deeper a `*.schema.ts` or `*.constants.ts` may be
 * an adapter's or a port's.
 */
const ROOT_ROLE = /^[^/]+\.(?:schema|constants)\.ts$/

/** `domains/<name>/…` reached from a package root or from inside an app. */
const DOMAIN = /^(.*?domains\/[^/]+\/)(?:src\/)?(.+)$/

type Placed = {
	/** Where the file sits, after `src/`. */
	inner: string
	prefix: string
}

export function aggregatesOf(files: string[]): Map<string, Placed[]> {
	const domains = new Map<string, Placed[]>()

	for (const file of files) {
		const match = DOMAIN.exec(file)
		const inner = match?.[2]

		if (!match?.[1] || !inner) {
			continue
		}

		const isUseCase = inner.startsWith('use-cases/')

		if (isUseCase) {
			continue
		}

		const isComposition = composes(file)

		if (isComposition) {
			continue
		}

		// A port's or an adapter's `*.types.ts` names the integration, not an
		// aggregate: `ports/payment/payment.types.ts` is no aggregate called
		// payment.
		const isIntegrationTypes =
			/^(?:ports|adapters)\//.test(inner) && inner.endsWith('.types.ts')

		if (isIntegrationTypes) {
			continue
		}

		// A seed's own types type the rows its seed writes, beside them in
		// `support/` (`PRJ-18`): `support/iam.seed.types.ts` is no aggregate.
		const isSeedTypes = /^support\/[^/]+\.seed\.types\.ts$/.test(inner)

		if (isSeedTypes) {
			continue
		}

		const hasRole = ROLE.test(inner) || ROOT_ROLE.test(inner)

		if (!hasRole) {
			continue
		}

		const placed = domains.get(match[1]) ?? []

		placed.push({
			inner,
			prefix: (inner.split('/').pop() ?? '').split('.')[0] ?? '',
		})
		domains.set(match[1], placed)
	}

	return domains
}

export const domainAnatomy: Check = {
	id: 'domain-anatomy',
	rules: [
		'PRJ-4',
		'PRJ-5',
	],
	run(context: CheckContext) {
		const violations: Violation[] = []
		const domains = aggregatesOf(context.files)

		for (const [domain, placed] of domains) {
			// One aggregate or several, each lives in its own folder: the root
			// of `src/` holds no aggregate's file.
			for (const entry of placed) {
				const fileName = entry.inner.split('/').pop()
				const insideAggregateFolder =
					entry.inner === `entities/${entry.prefix}/${fileName}`

				if (insideAggregateFolder) {
					continue
				}

				const parent = /^entities\/([^/]+)\/.+\.entity\.ts$/.exec(
					entry.inner,
				)?.[1]

				violations.push({
					file: `${domain}src/${entry.inner}`,
					message: parent
						? `an entity's folder holds one \`.entity.ts\` — a child entity lives in \`${parent}.entity.ts\`, whatever its size, and an entity with a table of its own lives in \`entities/${entry.prefix}/\``
						: `this belongs in \`entities/${entry.prefix}/\` — every aggregate has its own folder, the only one of a domain included, and a file covering several is one every folder is coupled to`,
					rule: 'PRJ-4',
				})
			}
		}

		// Every aggregate is the same five files. The one that is missing is
		// always the one nobody thought the aggregate needed — a workspace with
		// no entity, a permission with no mock. The entity's schema is one of
		// them: the domain owns it, and the route contracts beside the API's
		// controllers pick from it (`gate:contract-schema-placement`). There is
		// no repository: the table's comes from @turystack/nestjs-database and
		// the use case injects it by name (`@InjectRepository('t')`).
		const held = new Map<string, Set<string>>()

		for (const file of context.files) {
			const match = /(?:^|\/)entities\/([^/]+)\/([^/]+)$/.exec(file)
			const name = match?.[2]

			if (!match?.[1] || !name) {
				continue
			}

			const folder = file.slice(0, file.lastIndexOf('/'))
			const seen = held.get(folder) ?? new Set<string>()

			seen.add(name)
			held.set(folder, seen)
		}

		for (const [folder, seen] of held) {
			const aggregate = folder.split('/').pop() ?? ''

			for (const required of [
				`${aggregate}.schema.ts`,
				`${aggregate}.types.ts`,
				`${aggregate}.entity.ts`,
				`${aggregate}.mock.ts`,
				'index.ts',
			]) {
				const present = seen.has(required)

				if (!present) {
					violations.push({
						file: folder,
						message: `no ${required} — every aggregate is the same five files (schema, types, entity, mock, barrel), and the missing one is where an invariant or a test double ends up living somewhere else`,
						rule: 'PRJ-4',
					})
				}
			}
		}

		// An operation is a folder holding the operation and a barrel. The
		// barrel is what the domain's own index imports, so adding a file to an
		// operation never changes the line that exports it.
		// Laid out by context (`use-cases/<context>/<op>/`), a context folder
		// holds operation folders and at most its barrel: it is not an
		// operation itself.
		const operations = new Map<string, Set<string>>()
		const contexts = new Set<string>()

		for (const file of context.files) {
			const deep =
				/^(.*?(?:^|\/)(?:use-cases|orchestrators)\/[^/]+)\/[^/]+\/[^/]+$/.exec(
					file,
				)

			if (deep?.[1]) {
				contexts.add(deep[1])
			}
		}

		for (const file of context.files) {
			const match =
				/(?:^|\/)(?:use-cases|orchestrators)\/(?:[^/]+\/)?([^/]+)\/([^/]+)$/.exec(
					file,
				)
			const name = match?.[2]

			if (!match?.[1] || !name) {
				continue
			}

			const isContextFolder = contexts.has(file.slice(0, file.lastIndexOf('/')))

			if (isContextFolder) {
				continue
			}

			const folder = file.slice(0, file.lastIndexOf('/'))
			const held = operations.get(folder) ?? new Set<string>()

			held.add(name)
			operations.set(folder, held)
		}

		for (const [folder, held] of operations) {
			const operation = folder.split('/').pop() ?? ''

			const layer = /(?:^|\/)orchestrators\//.test(folder)
				? 'orchestrator'
				: 'use-case'

			for (const required of [
				`${operation}.${layer}.ts`,
				'index.ts',
			]) {
				const present =
					held.has(required) ||
					held.has(required.replace(`.${layer}.ts`, '.ts'))

				if (!present) {
					violations.push({
						file: folder,
						message: `no ${required} in this operation's folder`,
						rule: 'PRJ-5',
					})
				}
			}
		}

		return conclude(
			'domain-anatomy',
			violations,
			domains.size,
			'domain package(s)',
		)
	},
}
