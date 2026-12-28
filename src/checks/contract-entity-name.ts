import type { Check, CheckContext, Violation } from '@/types.js'

import { contractCalls } from '@/checks/action-decisions.js'
import { conclude } from '@/checks/conclude.js'
import {
	type ExtensionTable,
	type RegisteredEntity,
	readModel,
	weakEntityKey,
} from '@/checks/model-naming.js'
import {
	decisionProblems,
	isKeptRoute,
	projectDecisions,
} from '@/checks/project-decisions.js'
import { isProjectSource } from '@/checks/project-source.js'
import { NAMED_RESOURCES } from '@/checks/route-tag-entity.js'

/**
 * `CTL-10` and `CTL-7` — a weak entity's contract carries its context.
 *
 * A weak entity exists only inside its owner's context, so its name opens with
 * that context (`turystack-modeling-pattern` › `TAB-19`): the folder
 * `domains/custody/src/entities/custody-tag-sequence/`. The contract that
 * serves it spells the same name — the controller folder
 * `controllers/<audience>/custody/custody-tag-sequence/` and the collection
 * `custody-tag-sequences/{custody_tag_sequence_id}` — never the bare tail the
 * context was cut from (`tag-sequence/`, `tag-sequences`, `prices`,
 * `preferences`).
 *
 * What is read is only what the disk can prove. For every route contract under
 * `apps/<app>/src/controllers/<audience>/<domain>/<folder>/`, the entity
 * folders of `domains/<domain>/src/entities/` are the domain's names. A
 * **tail** of an entity is what is left once its first words are cut
 * (`custody-tag-sequence` → `tag-sequence`, `sequence`), unless that tail is
 * itself an entity of the domain (`sea-session-stay` → `stay` is the `Stay`
 * aggregate, so it names that one). The finding is a controller folder that is
 * a tail, or a path segment of its `defineRoute`s that is a tail or a tail's
 * plural, and no entity of the domain. A folder or segment that names no
 * entity at all (`session`, `password`, `profile`, `saas-plans`) is not
 * judged: a resource with no entity behind it has no context to forget. The
 * domain read is the controller's own: `members` under `iam/` is not
 * `partner-member` of `partner/`.
 *
 * The id in the path is the row's key (`TAB-2`): the param that follows a
 * weak entity's collection is its whole name plus `_id`
 * (`custody-tag-sequences/{custody_tag_sequence_id}`,
 * `product-prices/{product_price_id}`), the weak entity read from the
 * domain's `database.tables.ts` (`weakEntityKey`). A strong aggregate's param
 * is left to review — a public lookup by a natural key (`partners/{slug}`) is
 * a decision the path alone cannot judge — and so is an entity no registry
 * maps to a table. A 1:1 extension keyed by its parent's key
 * (`extensionTables` of `model-naming`) is reached by that key, the row's own:
 * `account-settings/{account_id}`.
 *
 * The owner's named resources (`NAMED_RESOURCES` of `gate:route-tag-entity`)
 * are not judged as a folder or a segment: `gear`/`gears` is the API's short
 * name of `member-gear` (only where that entity is the one cut), and
 * `profile`, `otp`, `platform-plans`, `payment-methods` and `storage` are
 * resources of the API by name — `profile` only on a path that starts with it.
 *
 * What stays `manual`: the operationIds and the contract's exports
 * (`getCustodyTagSequence`, `custodyTagSequenceConsoleRoutes`). A camelCase
 * name joins a verb, the entity and a qualifier with no separator a tail can
 * be cut on reliably (`getPartnerReviewSummary`), so the check leaves them to
 * `CTL-15`'s review.
 */

const ENTITY_FOLDER = /^domains\/([^/]+)\/src\/entities\/([a-z0-9-]+)\//

const CONTROLLER_FOLDER =
	/(?:^|\/)apps\/[^/]+\/src\/controllers\/([^/]+)\/([^/]+)\/([^/]+)\/\3\.controller(?:\.contract)?\.ts$/

const CONTRACT_FILE = /\.controller\.contract\.ts$/

/** Segments that are no collection of an entity: CTL-8, CTL-9 and CTL-13's reads. */
const READS = new Set([
	'availability',
	'counts',
	'impact',
])

/** The plural of a kebab-case name: only its last word changes. */
export function pluralOf(kebab: string): string {
	const words = kebab.split('-')
	const last = words.pop() ?? ''
	let plural = `${last}s`

	if (/[^aeiou]y$/.test(last)) {
		plural = `${last.slice(0, -1)}ies`
	} else if (/(?:s|x|z|ch|sh)$/.test(last)) {
		plural = `${last}es`
	}

	return [
		...words,
		plural,
	].join('-')
}

/**
 * Every tail of the domain's entities that is no entity itself, with the
 * entities it was cut from: `tag-sequence` → [`custody-tag-sequence`].
 */
export function tailsOf(entities: ReadonlySet<string>): Map<string, string[]> {
	const tails = new Map<string, string[]>()

	for (const entity of entities) {
		const words = entity.split('-')

		for (let cut = 1; cut < words.length; cut += 1) {
			const tail = words.slice(cut).join('-')

			if (entities.has(tail)) {
				continue
			}

			tails.set(tail, [
				...(tails.get(tail) ?? []),
				entity,
			])
		}
	}

	return tails
}

/** The weak entities a folder or segment names without their context, or none. */
export function bareNameOf(
	name: string,
	entities: ReadonlySet<string>,
	tails: ReadonlyMap<string, string[]>,
): string[] {
	const entityPlurals = new Set(
		[
			...entities,
		].map(pluralOf),
	)

	if (entities.has(name) || entityPlurals.has(name)) {
		return []
	}

	for (const [tail, owners] of tails) {
		if (name === tail || name === pluralOf(tail)) {
			return owners
		}
	}

	return []
}

/** The resource segments of a contract path: no param, no custom method, no read. */
export function resourceSegments(path: string): string[] {
	return path
		.split('/')
		.map((segment) => segment.replace(/:.*$/, ''))
		.filter(
			(segment) =>
				segment !== '' && !segment.startsWith('{') && !READS.has(segment),
		)
}

/**
 * The key each weak entity's id takes in a path, by domain and entity folder:
 * its whole name plus `_id` (`weakEntityKey`). A strong aggregate has none
 * here.
 *
 * A 1:1 extension keyed by its parent's key (`extensionTables`:
 * `account_settings.account_id`) is reached by that key, the row's own:
 * `account-settings/{account_id}`.
 */
export function pathKeysOf(
	entities: Iterable<RegisteredEntity>,
	prefixes: readonly string[] = [],
	extensions: ReadonlyMap<string, ExtensionTable> = new Map(),
): Map<string, Map<string, string>> {
	const keys = new Map<string, Map<string, string>>()

	for (const { domain, entity, table } of entities) {
		const weak = weakEntityKey(table, entity, prefixes)

		if (weak === null) {
			continue
		}

		const extension = extensions.get(table)
		const key =
			extension !== undefined && extension.column === extension.key
				? extension.key
				: weak
		const byEntity = keys.get(domain) ?? new Map<string, string>()

		byEntity.set(entity.replaceAll('_', '-'), key)
		keys.set(domain, byEntity)
	}

	return keys
}

/**
 * Each entity collection of a path followed by its id: `custody-tag-sequences`
 * and `tag_sequence_id` in `custody-tag-sequences/{tag_sequence_id}:reset`.
 */
export function pathParamsOf(path: string): {
	param: string
	segment: string
}[] {
	const parts = path.split('/')
	const pairs: {
		param: string
		segment: string
	}[] = []

	for (const [index, part] of parts.entries()) {
		const param = /^\{([^}]+)\}/.exec(parts[index + 1] ?? '')?.[1]

		if (param === undefined || part.startsWith('{')) {
			continue
		}

		pairs.push({
			param,
			segment: part.replace(/:.*$/, ''),
		})
	}

	return pairs
}

/** The entity a segment names, as itself or its plural. */
function entityOfSegment(
	segment: string,
	entities: ReadonlyMap<string, string>,
): string | null {
	for (const entity of entities.keys()) {
		if (segment === entity || segment === pluralOf(entity)) {
			return entity
		}
	}

	return null
}

/**
 * Whether a folder or segment is one of the owner's named resources, cut from
 * `owners` — on `path`, when the name is a route's segment.
 */
export function isNamedResource(
	name: string,
	owners: readonly string[],
	path?: string,
): boolean {
	return NAMED_RESOURCES.some(
		(named) =>
			(name === named.segment || name === pluralOf(named.segment)) &&
			(named.standsFor === undefined || owners.includes(named.standsFor)) &&
			(path === undefined || named.path === undefined || named.path.test(path)),
	)
}

const quoteAll = (names: string[]) =>
	names.map((name) => `\`${name}\``).join(' or ')

export const contractEntityName: Check = {
	id: 'contract-entity-name',
	rules: [
		'CTL-7',
		'CTL-10',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const entitiesByDomain = new Map<string, Set<string>>()

		for (const file of context.files) {
			const match = ENTITY_FOLDER.exec(file)

			if (!match || !isProjectSource(context, file)) {
				continue
			}

			const domain = match[1] ?? ''
			const entities = entitiesByDomain.get(domain) ?? new Set<string>()

			entities.add(match[2] ?? '')
			entitiesByDomain.set(domain, entities)
		}

		const { extensions, prefixes, registry } = await readModel(context)
		const keysByDomain = pathKeysOf(
			registry.entities.values(),
			prefixes,
			extensions,
		)
		const reportedFolders = new Set<string>()
		const decisions = await projectDecisions(context)
		let inspected = 0

		violations.push(
			...decisionProblems(decisions, 'contract-entity-name', 'CTL-7'),
		)

		for (const file of context.files) {
			const match = CONTROLLER_FOLDER.exec(file)

			if (!match || !isProjectSource(context, file)) {
				continue
			}

			const [, audience = '', domain = '', folder = ''] = match
			const entities = entitiesByDomain.get(domain)

			if (!entities) {
				continue
			}

			const tails = tailsOf(entities)
			const folderOwners = bareNameOf(folder, entities, tails)
			const folderPath = file.slice(0, file.lastIndexOf('/'))

			const isFolderNamed = isNamedResource(folder, folderOwners)

			if (
				folderOwners.length > 0 &&
				!isFolderNamed &&
				!reportedFolders.has(folderPath)
			) {
				reportedFolders.add(folderPath)
				violations.push({
					file,
					message: `controller folder \`${folder}/\` names the weak entity ${quoteAll(folderOwners)} of \`domains/${domain}\` without its context — the folder is the entity's name: \`controllers/${audience}/${domain}/${folderOwners[0]}/\``,
					rule: 'CTL-10',
				})
			}

			if (!CONTRACT_FILE.test(file)) {
				continue
			}

			inspected += 1

			for (const call of contractCalls(file, await context.read(file))) {
				if (call.path === null) {
					continue
				}

				// A path the owner decided to keep (`turystack.routeExceptions`).
				if (isKeptRoute(decisions, 'contract-entity-name', call.path)) {
					continue
				}

				const keys = keysByDomain.get(domain) ?? new Map<string, string>()

				for (const segment of resourceSegments(call.path)) {
					const owners = bareNameOf(segment, entities, tails)
					const isNamed = isNamedResource(
						segment,
						owners,
						call.path.replace(/^\/+/, ''),
					)

					if (owners.length === 0 || isNamed) {
						continue
					}

					const owner = owners[0] ?? ''
					const ownerKey = keys.get(owner)
					const withKey =
						ownerKey === undefined
							? 'the id in the path'
							: `\`{${ownerKey}}\` in the path`

					violations.push({
						file,
						line: call.line,
						message: `${call.method ?? 'route'} ${call.path}: segment \`${segment}\` names the weak entity ${quoteAll(owners)} without its context — its collection is \`${pluralOf(owner)}\`, ${withKey}`,
						rule: 'CTL-7',
					})
				}

				for (const { param, segment } of pathParamsOf(call.path)) {
					const entity = entityOfSegment(segment, keys)
					const key = entity === null ? undefined : keys.get(entity)

					if (key === undefined || key === param) {
						continue
					}

					violations.push({
						file,
						line: call.line,
						message:
							key === `${entity?.replaceAll('-', '_')}_id`
								? `${call.method ?? 'route'} ${call.path}: \`{${param}}\` follows \`${segment}\` — the id in the path is the key of the weak entity \`${entity}\`, its whole name: \`{${key}}\` (TAB-2, TAB-19)`
								: `${call.method ?? 'route'} ${call.path}: \`{${param}}\` follows \`${segment}\` — the id in the path is the key of \`${entity}\`, a 1:1 extension keyed by its parent's key: \`{${key}}\` (TAB-2, TAB-19)`,
						rule: 'CTL-7',
					})
				}
			}
		}

		return conclude(
			'contract-entity-name',
			violations,
			inspected,
			'route contract(s) of a domain with entities',
		)
	},
}
