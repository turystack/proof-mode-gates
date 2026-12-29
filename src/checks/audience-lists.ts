import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'
import { isDatabaseEnums, isDatabaseSchema } from '@/checks/database-files.js'
import { isContractFile } from '@/checks/project-root.js'
import { closeOf, scan } from '@/checks/source.js'

/** The audience a library serves with no document of the contract: the test audience. */
const LIBRARY_AUDIENCES = [
	'test',
]

const MAIN = /^apps\/([^/]+)\/src\/main\.ts$/
const CONTRACT = /^apps\/([^/]+)\/src\/contract\/contract\.ts$/
const API_SOURCE = /^apps\/[^/]+\/src\/(?!.*\.test\.ts$).+\.ts$/
const OAUTH_CLIENTS = /\boauthClients\(\{/
const HARNESS = /^apps\/([^/]+)\/e2e\/support\/harness\.ts$/
const CATALOGUE = /^domains\/[^/]+\/src\/.*permission\.constants\.ts$/
const CLIENT_REGISTRY = /^packages\/[^/]+\/src\/clients\.constants\.ts$/

/** The literal object or array that opens right after `opening`, as its bounds. */
function literalAfter(
	source: string,
	opening: RegExp,
): {
	close: number
	code: string
	open: number
} | null {
	const match = opening.exec(source)

	if (!match) {
		return null
	}

	const { code } = scan(source)
	const open = match.index + match[0].length - 1
	const close = closeOf(code, open)

	return close === -1
		? null
		: {
				close,
				code,
				open,
			}
}

/** Each top-level key of an object literal, with the source of its value. */
function entriesAfter(
	source: string,
	opening: RegExp,
): Map<string, string> | null {
	const literal = literalAfter(source, opening)

	if (!literal) {
		return null
	}

	const { close, code, open } = literal
	const entries = new Map<string, string>()
	let depth = 0
	let start = open + 1
	let key: string | undefined
	let valueStart = -1

	for (let at = open + 1; at <= close; at += 1) {
		const character = code[at] ?? ''
		const atTop = depth === 0

		if ('([{'.includes(character)) {
			depth += 1
			continue
		}

		if (at < close && ')]}'.includes(character)) {
			depth -= 1
			continue
		}

		const separates = atTop && (character === ',' || at === close)

		if (atTop && character === ':' && key === undefined) {
			key = source
				.slice(start, at)
				.trim()
				.replace(/^['"]|['"]$/g, '')
			valueStart = at + 1
			continue
		}

		if (separates) {
			if (key !== undefined && /^[a-z][\w-]*$/.test(key)) {
				entries.set(key, source.slice(valueStart, at))
			}

			key = undefined
			start = at + 1
		}
	}

	return entries
}

/** Every string literal inside the array that opens right after `opening`. */
function stringsAfter(source: string, opening: RegExp): string[] | null {
	const literal = literalAfter(source, opening)

	if (!literal) {
		return null
	}

	return [
		...source.slice(literal.open, literal.close).matchAll(/'([a-z][\w-]*)'/g),
	].map((match) => match[1] ?? '')
}

/**
 * The strings of an array constant, its spreads of other constants of the
 * same file resolved: `['auth', ...SESSION_CLIENTS]`.
 */
function resolvedStrings(
	source: string,
	name: string,
	seen: readonly string[] = [],
): string[] | null {
	const literal = literalAfter(
		source,
		new RegExp(`\\bexport const ${name}\\s*=\\s*\\[`),
	)

	if (!literal || seen.includes(name)) {
		return null
	}

	const body = source.slice(literal.open, literal.close)
	const spreads = [
		...body.matchAll(/\.\.\.([A-Z][A-Z0-9_]*)/g),
	].flatMap(
		(match) =>
			resolvedStrings(source, match[1] ?? '', [
				...seen,
				name,
			]) ?? [],
	)

	return [
		...[
			...body.matchAll(/'([a-z][\w-]*)'/g),
		].map((match) => match[1] ?? ''),
		...spreads,
	]
}

const sorted = (values: Iterable<string>) =>
	[
		...new Set(values),
	].sort()

function differ(
	left: readonly string[],
	right: readonly string[],
): {
	missing: string[]
	extra: string[]
} {
	return {
		extra: left.filter((value) => !right.includes(value)),
		missing: right.filter((value) => !left.includes(value)),
	}
}

/**
 * The audience each route of a contract file declares: the first of its
 * `defineRoute`, before its mocks, whose rows may hold an `audience` of their
 * own (a role's). A file that builds its routes through a helper is read whole.
 */
export function audiencesOf(source: string): string[] {
	const AUDIENCE = /\baudience:\s*'([a-z][\w-]*)'/
	const [, ...routes] = source.split(/\bdefineRoute\s*\(/)

	return routes.length > 0
		? routes.flatMap((route) => AUDIENCE.exec(route)?.[1] ?? [])
		: [
				...source.matchAll(new RegExp(AUDIENCE, 'g')),
			].map((match) => match[1] ?? '')
}

async function firstOf(
	context: CheckContext,
	pattern: RegExp,
): Promise<
	| {
			file: string
			source: string
	  }
	| undefined
> {
	const file = context.files.find((candidate) => pattern.test(candidate))

	return file
		? {
				file,
				source: await context.read(file),
			}
		: undefined
}

/** The enum file that declares `name`, among as many as the project splits them in. */
async function enumFileOf(context: CheckContext, name: string) {
	for (const file of context.files.filter(isDatabaseEnums)) {
		const source = await context.read(file)

		if (new RegExp(`\\bexport const ${name}\\s*=`).test(source)) {
			return {
				file,
				source,
			}
		}
	}

	return undefined
}

/** The file that hands the OAuth server its clients: a module of `modules/platform/`, or `app.module.ts` in an older project. */
async function oauthRegistration(context: CheckContext) {
	for (const file of context.files) {
		if (!API_SOURCE.test(file)) {
			continue
		}

		const source = await context.read(file)

		if (OAUTH_CLIENTS.test(source)) {
			return {
				file,
				source,
			}
		}
	}

	return undefined
}

/**
 * `CTL-2` — an audience is one surface, and the repository lists it in
 * several places that nothing ties together: the projects `main.ts` publishes,
 * the contract's audiences, the access each one declares
 * (`AUDIENCE_ACCESS`), and, per OAuth client, the registry, the session enum,
 * the OAuth server's origins and the e2e harness. One forgotten list is a
 * surface served without its document, an audience nobody declared — which
 * `AccessModule` refuses at boot — or a client whose first sign-in fails its
 * own schema. Read against the files: each list is compared with the one that
 * owns it, and a list the repository does not keep is not compared.
 */
export const audienceLists: Check = {
	id: 'audience-lists',
	rules: [
		'CTL-2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let inspected = 0

		const main = await firstOf(context, MAIN)
		const contract = await firstOf(context, CONTRACT)
		const api = main ? MAIN.exec(main.file)?.[1] : undefined
		const routeAudiences = new Set<string>()

		for (const file of context.files) {
			const ownRoute =
				api !== undefined &&
				file.startsWith(`apps/${api}/src/controllers/`) &&
				isContractFile(file)

			if (!ownRoute) {
				continue
			}

			for (const audience of audiencesOf(await context.read(file))) {
				routeAudiences.add(audience)
			}
		}

		const declaredAhead = contract
			? (stringsAfter(contract.source, /\baudiences:\s*\[/) ?? [])
			: []
		const audiences = sorted([
			...routeAudiences,
			...declaredAhead,
		])

		if (main && audiences.length > 0) {
			inspected += 1

			const projects = stringsAfter(main.source, /\bprojects:\s*\[/)
			const prefixes = sorted(
				[
					...main.source
						.slice(main.source.search(/\bprojects:\s*\[/))
						.matchAll(/\bprefix:\s*'([a-z][\w-]*)'/g),
				].map((match) => match[1] ?? ''),
			)
			const { extra, missing } = differ(projects ? prefixes : [], audiences)

			for (const audience of missing) {
				violations.push({
					file: main.file,
					message: `publishes no project for the \`${audience}\` audience the contract serves — it would have no OpenAPI document nor reference`,
					rule: 'CTL-2',
				})
			}

			for (const audience of extra) {
				violations.push({
					file: main.file,
					message: `publishes a \`${audience}\` project the contract does not serve — declare its routes, or the audience ahead of them in defineContract({ audiences })`,
					rule: 'CTL-2',
				})
			}
		}

		let access: Map<string, string> | null = null
		let catalogueFile = ''

		for (const file of context.files.filter((candidate) =>
			CATALOGUE.test(candidate),
		)) {
			access = entriesAfter(
				await context.read(file),
				/\bexport const AUDIENCE_ACCESS\s*=\s*\{/,
			)

			if (access) {
				catalogueFile = file
				break
			}
		}

		if (access && audiences.length > 0) {
			inspected += 1

			const { extra, missing } = differ(
				sorted(access.keys()),
				sorted([
					...audiences,
					...LIBRARY_AUDIENCES,
				]),
			)

			for (const audience of missing.filter(
				(name) => !LIBRARY_AUDIENCES.includes(name),
			)) {
				violations.push({
					file: catalogueFile,
					message: `AUDIENCE_ACCESS declares nothing for the \`${audience}\` audience the API serves — AccessModule refuses to boot on it`,
					rule: 'CTL-2',
				})
			}

			for (const audience of extra) {
				violations.push({
					file: catalogueFile,
					message: `AUDIENCE_ACCESS declares a \`${audience}\` audience the API does not serve`,
					rule: 'CTL-2',
				})
			}
		}

		const registry = await firstOf(context, CLIENT_REGISTRY)
		const clients = registry
			? entriesAfter(registry.source, /\bexport const CLIENTS\b[^=]*=\s*\{/)
			: null

		if (registry && clients) {
			const registered = sorted(clients.keys())
			// An installed app returns by its own scheme and opens no page: it has no web origin.
			const withOrigin = registered.filter(
				(client) => !/\bplatform:\s*'native'/.test(clients.get(client) ?? ''),
			)
			const lists: [
				string,
				string[] | null,
				string,
				readonly string[],
			][] = []
			const enums = await enumFileOf(context, 'SESSION_CLIENTS')
			const oauthModule = await oauthRegistration(context)
			const harness = await firstOf(context, HARNESS)

			if (enums) {
				lists.push([
					enums.file,
					stringsAfter(enums.source, /\bexport const SESSION_CLIENTS\s*=\s*\[/),
					'records no session for',
					registered,
				])
			} else {
				const schema = context.files.find(isDatabaseSchema)

				// The project has tables and its list was not found: a finding, or
				// the comparison would stop without a word.
				if (schema) {
					violations.push({
						file: schema,
						message:
							'no enum file of the database exports SESSION_CLIENTS — the clients a session is recorded for cannot be compared with the registry; declare it in database.enums.ts, or in schema/<domain>.enums.ts',
						rule: 'CTL-2',
					})
				}
			}

			if (oauthModule) {
				const origins = entriesAfter(oauthModule.source, OAUTH_CLIENTS)

				lists.push([
					oauthModule.file,
					origins ? sorted(origins.keys()) : null,
					'tells the OAuth server no origin for',
					withOrigin,
				])
			}

			if (harness) {
				const origins = entriesAfter(harness.source, /\bconst ORIGINS\s*=\s*\{/)

				lists.push([
					harness.file,
					origins ? sorted(origins.keys()) : null,
					'signs in through no origin for',
					withOrigin,
				])
			}

			for (const [file, list, verb, expected] of lists) {
				if (!list) {
					continue
				}

				inspected += 1

				const extra = sorted(list).filter(
					(client) => !registered.includes(client),
				)
				const missing = expected.filter((client) => !list.includes(client))

				for (const client of missing) {
					violations.push({
						file,
						message: `${verb} the \`${client}\` client the registry holds`,
						rule: 'CTL-2',
					})
				}

				for (const client of extra) {
					violations.push({
						file,
						message: `names a \`${client}\` client the registry (${registry.file}) does not hold`,
						rule: 'CTL-2',
					})
				}
			}

			const bindsClients =
				access !== null &&
				[
					...access.values(),
				].some((value) => /\bclients:/.test(value))

			if (access && bindsClients) {
				inspected += 1

				for (const client of registered) {
					const serving = [
						...access,
					].filter(([, value]) => {
						const listed = stringsAfter(value, /\bclients:\s*\[/) ?? []

						return listed.includes(client)
					})

					if (serving.length !== 1) {
						violations.push({
							file: catalogueFile,
							message: `the \`${client}\` client is served by ${serving.length === 0 ? 'no audience' : `${serving.length} audiences (${serving.map(([audience]) => audience).join(', ')})`} in AUDIENCE_ACCESS — its sessions are refused everywhere, or reach more than its app`,
							rule: 'CTL-2',
						})
					}
				}

				const catalogueSource = await context.read(catalogueFile)
				const pending =
					stringsAfter(
						catalogueSource,
						/\bexport const CLIENTS_WITHOUT_OAUTH\s*=\s*\[/,
					) ?? []
				const named = sorted(
					[
						...access.values(),
					].flatMap((value) => stringsAfter(value, /\bclients:\s*\[/) ?? []),
				)

				for (const client of named) {
					const known = registered.includes(client) || pending.includes(client)

					if (!known) {
						violations.push({
							file: catalogueFile,
							message: `AUDIENCE_ACCESS names a \`${client}\` client the registry does not hold and CLIENTS_WITHOUT_OAUTH does not list — a misspelled client, or one nobody registered`,
							rule: 'CTL-2',
						})
					}
				}

				for (const client of pending.filter((name) =>
					registered.includes(name),
				)) {
					violations.push({
						file: catalogueFile,
						message: `CLIENTS_WITHOUT_OAUTH still lists \`${client}\`, which the registry now holds — take it off the list`,
						rule: 'CTL-2',
					})
				}
			}

			const enumFile = await enumFileOf(context, 'AUDIENCES')
			const permissionAudiences = enumFile
				? resolvedStrings(enumFile.source, 'AUDIENCES')
				: null
			const catalogueSource = catalogueFile
				? await context.read(catalogueFile)
				: ''
			const seeds = literalAfter(
				catalogueSource,
				/\bexport const PERMISSIONS\b[^=]*=\s*\[/,
			)

			if (enumFile && permissionAudiences && seeds) {
				inspected += 1

				const namespaces = sorted(
					[
						...catalogueSource
							.slice(seeds.open, seeds.close)
							.matchAll(/\baudience:\s*'([a-z][\w-]*)'/g),
					].map((match) => match[1] ?? ''),
				)

				for (const namespace of namespaces.filter(
					(name) => !permissionAudiences.includes(name),
				)) {
					violations.push({
						file: enumFile.file,
						message: `AUDIENCES holds no \`${namespace}\`, the namespace of keys PERMISSIONS seeds — the permission column refuses them`,
						rule: 'CTL-2',
					})
				}

				for (const value of permissionAudiences.filter(
					(name) =>
						name !== 'auth' &&
						!namespaces.includes(name) &&
						!registered.includes(name),
				)) {
					violations.push({
						file: enumFile.file,
						message: `AUDIENCES holds \`${value}\`, which is no namespace of PERMISSIONS and no client`,
						rule: 'CTL-2',
					})
				}
			}
		}

		return conclude(
			'audience-lists',
			violations,
			inspected,
			'audience or client list(s)',
		)
	},
}
