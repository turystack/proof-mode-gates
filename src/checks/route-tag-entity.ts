import type { Check, CheckContext, Violation } from '@/types.js'

import { contractCalls } from '@/checks/action-decisions.js'
import { conclude } from '@/checks/conclude.js'
import { controllerPlace } from '@/checks/controller-tag.js'
import { isProjectSource, pascalFromKebab } from '@/checks/project-source.js'
import { importsOf, scan } from '@/checks/source.js'

/**
 * `CTL-2` — a route's `tag` is the PascalCase name of an entity of the domain
 * that owns the route.
 *
 * The tag groups the routes of the reference and names the SDK's module, so a
 * tag that is a screen (`Board`), a provider (`Stripe`) or a read model
 * (`EntitlementBalance`) opens a heading no table answers for, and the same
 * entity ends up split across headings. A screen that aggregates several
 * sources is a derived read of its main entity — a plural noun sub-resource
 * under that entity's collection (`custody-sea-sessions/board-cards`) — and
 * carries that entity's tag.
 *
 * What is read:
 *
 * - the owning domain is the controller's folder:
 *   `apps/<app>/src/controllers/<audience>/<domain>/…` (a route whose
 *   `audience` is absent — a single-audience API — reads
 *   `controllers/<domain>/…`; one that is not a literal still has one), so a
 *   provider webhook under `webhooks/billing/` belongs to `billing`;
 * - the domain's entities are the classes its `domains/<domain>/src/database.tables.ts`
 *   registers (`entity: Invoice`, or `entity: ns.Invoice`; a trailing `Entity`
 *   dropped), read with comments blanked and at any depth of the table's
 *   options, a name the file does not import ignored; a domain with no such file (a DynamoDB
 *   domain) has its `domains/<domain>/src/entities/<kebab>/` folders, in
 *   PascalCase;
 * - only the `tag` key of the `defineRoute({ … })` options object itself — a
 *   `tag:` inside a mock or an example is data, never read.
 *
 * The exceptions are named by the owner, one by one, in `NAMED_RESOURCES`:
 * `Profile` is the tag of the session's singleton, so it passes when the
 * route's path starts with `profile` (`profile`, `profile/impact`,
 * `profile:change-password`); `Otp`, `PlatformPlan`, `PaymentMethod` and
 * `Storage` name a resource of the API with no table of the domain behind it
 * (a code sent, the platform's plan, a card the provider keeps, a signed
 * upload); `Gear` is the API's short name of `MemberGear`, so it passes only
 * where the owning domain has that entity — the docs, the model and the table
 * keep `member_gear`. `Term` is the term of a kind, derived from its
 * versions with no table of its own, so it passes only where the owning
 * domain has `TermVersion`. Nothing else does.
 */

const ID = 'route-tag-entity'
const RULE = 'CTL-2'

const ROUTE_CONTRACT =
	/(?:^|\/)apps\/[^/]+\/src\/controllers\/.+\.controller\.contract\.ts$/

const TABLES_FILE = /^(?:.*\/)?domains\/([^/]+)\/src\/database\.tables\.ts$/

const ENTITY_FOLDER =
	/^(?:.*\/)?domains\/([^/]+)\/src\/entities\/([a-z0-9]+(?:-[a-z0-9]+)*)\//

/** A resource the owner named in the API that is not the tag of a table. */
export type NamedResource = {
	/** The tag of its routes. */
	tag: string
	/** Its collection or singleton in a path and a controller folder, kebab-case, singular. */
	segment: string
	/** Only on a route whose path (no leading `/`) matches. */
	path?: RegExp
	/** The entity of the owning domain it is the API's short name of (kebab-case): it passes only beside it. */
	standsFor?: string
}

/**
 * The owner's named exceptions to `CTL-2` (the tag is an entity of the owning
 * domain) and to `CTL-7`/`CTL-10` (a weak entity keeps its context in a path
 * and a folder). A list, so an exception is a decision written down here —
 * never a pattern a new tag can slip through.
 */
export const NAMED_RESOURCES: readonly NamedResource[] = [
	{
		path: /^profile(?:$|[/:])/,
		segment: 'profile',
		tag: 'Profile',
	},
	{
		segment: 'otp',
		tag: 'Otp',
	},
	{
		segment: 'platform-plan',
		tag: 'PlatformPlan',
	},
	{
		segment: 'payment-method',
		tag: 'PaymentMethod',
	},
	{
		segment: 'storage',
		tag: 'Storage',
	},
	{
		segment: 'gear',
		standsFor: 'member-gear',
		tag: 'Gear',
	},
	{
		segment: 'term',
		standsFor: 'term-version',
		tag: 'Term',
	},
]

/** Whether a tag is one of the owner's named exceptions, on this path, beside these entities. */
export function isNamedTag(
	tag: string,
	path: string,
	entities: readonly string[],
): boolean {
	return NAMED_RESOURCES.some(
		(named) =>
			named.tag === tag &&
			(named.path === undefined || named.path.test(path)) &&
			(named.standsFor === undefined ||
				entities.includes(pascalFromKebab(named.standsFor))),
	)
}

/** `entity: <Class>` or `entity: <ns>.<Class>`, in code with comments blanked. */
const ENTITY_OPTION =
	/\bentity\s*:\s*([A-Za-z_$][\w$]*)(?:\s*\.\s*([A-Za-z_$][\w$]*))?/g

/** The entity names of every domain, PascalCase, by domain folder. */
export async function domainEntityNames(
	context: CheckContext,
): Promise<Map<string, Set<string>>> {
	const registered = new Map<string, Set<string>>()
	const folders = new Map<string, Set<string>>()

	for (const file of context.files) {
		const tables = TABLES_FILE.exec(file)

		if (tables) {
			const domain = tables[1]
			const source = await context.read(file)
			const imported = new Set(importsOf(source).map((one) => one.local))
			const names = registered.get(domain) ?? new Set<string>()

			for (const match of scan(source).code.matchAll(ENTITY_OPTION)) {
				const binding = match[1]
				const entityClass = match[2] ?? binding

				// A name the file does not import is no class the registry can hold.
				if (!imported.has(binding)) {
					continue
				}

				names.add(entityClass.replace(/(?<=.)Entity$/, ''))
			}

			registered.set(domain, names)
			continue
		}

		const entity = ENTITY_FOLDER.exec(file)

		if (entity && isProjectSource(context, file)) {
			const domain = entity[1]
			const names = folders.get(domain) ?? new Set<string>()

			names.add(pascalFromKebab(entity[2]))
			folders.set(domain, names)
		}
	}

	const byDomain = new Map<string, Set<string>>(registered)

	for (const [domain, names] of folders) {
		if (!byDomain.has(domain)) {
			byDomain.set(domain, names)
		}
	}

	return byDomain
}

/** The domain that owns a route contract: its folder under `controllers/`. */
export function owningDomain(
	file: string,
	hasAudience: boolean,
): string | undefined {
	const place = controllerPlace(file)

	if (!place) {
		return undefined
	}

	const at = hasAudience ? 1 : 0

	// The folder must hold something below it: the domain is a folder, not the file.
	return place.segments.length > at + 1 ? place.segments[at] : undefined
}

export const routeTagEntity: Check = {
	id: 'route-tag-entity',
	rules: [
		RULE,
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const entitiesByDomain = await domainEntityNames(context)
		let routes = 0

		const contracts = context.files.filter(
			(file) =>
				ROUTE_CONTRACT.test(file) &&
				isProjectSource(context, file) &&
				!/\.(?:test|spec)\.ts$/.test(file),
		)

		for (const file of contracts) {
			for (const call of contractCalls(file, await context.read(file))) {
				routes += 1

				const operationId = call.operationId || '(no operationId)'
				const path = (call.path ?? '').replace(/^\/+/, '')
				const where = `${operationId} (${call.method ?? 'GET'} ${call.path ?? '?'})`
				// A non-literal audience (`null`) is still an audience: only an absent one is not.
				const domain = owningDomain(file, call.audience !== '')
				const entities = [
					...(entitiesByDomain.get(domain ?? '') ?? []),
				].sort()
				const accepted =
					entities.length > 0
						? entities.join(', ')
						: `none — domains/${domain ?? '?'}/src has no database.tables.ts and no entities/ folder`
				const flag = (message: string) =>
					violations.push({
						file,
						line: call.line,
						message,
						rule: RULE,
					})

				if (call.tag === null || call.tag === undefined) {
					flag(
						`${where}: the tag is not a string literal, so it cannot be read as an entity — write \`tag:\` as a literal; entities of \`${domain ?? '?'}\`: ${accepted}`,
					)
					continue
				}

				if (call.tag === '') {
					flag(
						`${where}: declares no tag — the tag is the PascalCase name of an entity of \`${domain ?? '?'}\`: ${accepted}`,
					)
					continue
				}

				const isNamed = isNamedTag(call.tag, path, entities)

				if (isNamed || entities.includes(call.tag)) {
					continue
				}

				flag(
					`${where}: tag '${call.tag}' is no entity of the owning domain \`${domain ?? '?'}\` — the tag is an entity of the domain in PascalCase (a screen that aggregates sources is a derived read of its main entity, with that entity's tag); accepted: ${accepted}`,
				)
			}
		}

		return conclude(ID, violations, routes, 'route(s) of a route contract')
	},
}
