import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { PREFIX_DECLARATION } from '@/docs-ids.js'
import type { CheckContext } from '@/types.js'

/**
 * Where a project keeps what it does and what it was built from.
 *
 * What the product does is `<blueprint>/content` — the Nextra site
 * `turystack create` generates, written per `turystack-blueprint`. The board every
 * task is taken from is `.board`, at the root of the repository, wherever the
 * blueprint is: `board.json`, with a file per task in `tasks/`, what shows it
 * working in `evidence/T-n/` and each delivery's report in `reports/T-n/`. One
 * resolver, because a gate that found them by a different rule than its
 * neighbour would report on a different tree.
 *
 * `<blueprint>` is a folder of the repository, read from the root
 * `package.json`'s `turystack.blueprint`. Without that key it is `blueprint`
 * — the folder at the root — unless the repository has no `blueprint/` and
 * still keeps the site at `apps/blueprint`, where older projects have it.
 */

/** Where the blueprint lives when the root `package.json` does not say. */
export const DEFAULT_BLUEPRINT = 'blueprint'

/** Where projects generated before the blueprint moved to the root keep it. */
export const LEGACY_BLUEPRINT = 'apps/blueprint'

/** The board's folder, from the root of the repository. */
export const BOARD_DIRECTORY = '.board'

/** Whose board it is. */
export const BOARD_FILE = `${BOARD_DIRECTORY}/board.json`

/** A file per task, `T-n.json`. */
export const TASKS_DIRECTORY = `${BOARD_DIRECTORY}/tasks`

/** A folder per recorded run, `T-n/run.json`. */
export const RUNS_DIRECTORY = `${BOARD_DIRECTORY}/runs`

/** A folder per delivered task, `T-n/`, with its reports. */
export const REPORTS_DIRECTORY = `${BOARD_DIRECTORY}/reports`

/** Every path of the blueprint a gate or the runner reads or writes. */
export type BlueprintPaths = {
	/** What the product does: `<blueprint>/content`. */
	content: string
	/** One folder per domain: `<blueprint>/content/domains`. */
	domains: string
	/** What the published site serves: `<blueprint>/public`. */
	public: string
	/** The ids the docs retired: `<blueprint>/ids-retired.json`. */
	retired: string
	/** The blueprint's folder, repository-relative, without a trailing `/`. */
	root: string
}

/** The paths of a blueprint kept at `root`. */
export function blueprintPaths(root: string): BlueprintPaths {
	const normalized = root.replace(/^\.\//, '').replace(/\/+$/, '')

	return {
		content: `${normalized}/content`,
		domains: `${normalized}/content/domains`,
		public: `${normalized}/public`,
		retired: `${normalized}/ids-retired.json`,
		root: normalized,
	}
}

/**
 * What the root `package.json` says under `turystack.blueprint`, or
 * undefined when it says nothing usable — a missing key, a value that is
 * not a relative path inside the repository.
 */
export function configuredBlueprint(manifest: unknown): string | undefined {
	const turystack =
		manifest !== null && typeof manifest === 'object'
			? (
					manifest as {
						turystack?: unknown
					}
				).turystack
			: undefined
	const value =
		turystack !== null && typeof turystack === 'object'
			? (
					turystack as {
						blueprint?: unknown
					}
				).blueprint
			: undefined

	if (typeof value !== 'string') {
		return undefined
	}

	const trimmed = value.trim().replace(/^\.\//, '').replace(/\/+$/, '')
	const insideRepository =
		trimmed !== '' &&
		!trimmed.startsWith('/') &&
		!trimmed.split('/').some((segment) => segment === '..' || segment === '')

	return insideRepository ? trimmed : undefined
}

/**
 * The blueprint's folder: the configured one; without a configuration,
 * `blueprint`, unless only `apps/blueprint` exists.
 */
export function chooseBlueprint(
	configured: string | undefined,
	exists: (folder: string) => boolean,
): string {
	if (configured !== undefined) {
		return configured
	}

	const atDefault = exists(DEFAULT_BLUEPRINT)

	if (atDefault) {
		return DEFAULT_BLUEPRINT
	}

	return exists(LEGACY_BLUEPRINT) ? LEGACY_BLUEPRINT : DEFAULT_BLUEPRINT
}

function readManifest(workingDirectory: string): unknown {
	try {
		return JSON.parse(
			readFileSync(join(workingDirectory, 'package.json'), 'utf8'),
		)
	} catch {
		return undefined
	}
}

/**
 * The blueprint's folder of the project at `workingDirectory`, read from the
 * disk: what the runner, the run commands and the context builder use.
 */
export function resolveBlueprint(workingDirectory: string): string {
	return chooseBlueprint(
		configuredBlueprint(readManifest(workingDirectory)),
		(folder) => existsSync(join(workingDirectory, folder)),
	)
}

/** The blueprint's paths of the project at `workingDirectory`. */
export function blueprintAt(workingDirectory: string): BlueprintPaths {
	return blueprintPaths(resolveBlueprint(workingDirectory))
}

const BLUEPRINTS = new WeakMap<CheckContext, BlueprintPaths>()

/**
 * The blueprint's paths, as a check reads them: the context's `blueprint`
 * when the runner resolved it; otherwise the configuration in the
 * `package.json` at the working directory, then the tracked files — `blueprint/`
 * first, `apps/blueprint/` when only that one has files. Computed once per
 * context.
 */
export function blueprintOf(context: CheckContext): BlueprintPaths {
	let found = BLUEPRINTS.get(context)

	if (!found) {
		const root =
			context.blueprint ??
			chooseBlueprint(
				configuredBlueprint(readManifest(context.workingDirectory)),
				(folder) => context.files.some((file) => file.startsWith(`${folder}/`)),
			)

		found = blueprintPaths(root)
		BLUEPRINTS.set(context, found)
	}

	return found
}

/**
 * A file of the blueprint app: anything under `<blueprint>/`.
 *
 * The blueprint app is the Nextra site that describes the product, not the product.
 * The code-shape gates — a webhook verifies its signature, a component file is
 * kebab-case, a call goes through the SDK, a primitive ships a story — are laws
 * of the product's apps, domains and packages. Read against the blueprint app they
 * report Nextra's `_meta.ts(x)`, a page *about* webhooks, or the sign-in form
 * that posts to the blueprint's own route handler: findings about code the law never
 * covered. Those gates set the blueprint app aside with this predicate, by name, so
 * the exception is one line to read rather than a pattern to reverse-engineer.
 * The docs gates read the same tree on purpose, and content gates such as
 * `secret-scan` and `no-bypass` still read it.
 */
export function isBlueprintApp(context: CheckContext, file: string): boolean {
	return file.startsWith(`${blueprintOf(context).root}/`)
}

/**
 * The route contract of a controller: `<name>.controller.contract.ts`, beside
 * the `<name>.controller.ts` that serves its routes. It holds each route's
 * `defineRoute`, the requests and responses (`.pick()` of the domain's
 * entities) and the mocks (`turystack-architecture-pattern` › `ARC-CTR-9`).
 */
const ROUTE_CONTRACT =
	/(?:^|\/)apps\/[^/]+\/src\/controllers\/.+\.controller\.contract\.ts$/

/**
 * The API's assembly: `contract.ts` (`defineContract` of every controller's
 * routes, the seed and the session), `openapi.ts` (the documents) and
 * `design.ts` (the Design's mock) — at `src/` or, laid out by role, under
 * `src/contract/`. No schema is declared there.
 */
const CONTRACT_ASSEMBLY =
	/(?:^|\/)apps\/api\/src\/(?:contract\/)?(?:contract|design|openapi)\.ts$/

/**
 * An entity schema of a domain: `<entity>.schema.ts` at the domain's root, or in
 * its aggregate's folder under `entities/` (`turystack-backend-pattern` ›
 * `PRJ-4`, `PRJ-6`). A config schema is not an entity.
 */
const ENTITY_SCHEMA =
	/(?:^|\/)domains\/[^/]+\/src\/(?:entities\/[^/]+\/)?[^/]+\.schema\.ts$/
const NOT_ENTITY = /(?:^|\/)(?:config|database)\.schema\.ts$/

/**
 * What a project kept in `packages/contract` before the contract moved beside
 * the controllers (roadmap item 25). Not the contract any more: a leftover,
 * reported by `gate:contract-schema-placement`.
 */
export const LEGACY_CONTRACT = /(?:^|\/)packages\/contract\//

/** A controller's route contract, `<name>.controller.contract.ts`. */
export function isRouteContract(file: string): boolean {
	return ROUTE_CONTRACT.test(file)
}

/** An entity schema of a domain, `<entity>.schema.ts` of an aggregate. */
export function isEntitySchema(file: string): boolean {
	const entitySchema = ENTITY_SCHEMA.test(file)

	if (!entitySchema) {
		return false
	}

	const notEntity = NOT_ENTITY.test(file)

	return !notEntity
}

/**
 * A TypeScript file of the contract: a controller's route contract, or the
 * API's assembly (`contract.ts`, `openapi.ts`, `design.ts`).
 */
export function isContractFile(file: string): boolean {
	const routeContract = isRouteContract(file)

	if (routeContract) {
		return true
	}

	return CONTRACT_ASSEMBLY.test(file)
}

/**
 * A file that declares the schemas the wire is built from, whatever it is
 * called: an entity schema of a domain, or a controller's route contract with
 * its requests and responses. Read by name alone, a schema filed elsewhere
 * would leave every model gate blind while each one still reported green.
 */
export function isContractSchema(file: string): boolean {
	const entitySchema = isEntitySchema(file)

	if (entitySchema) {
		return true
	}

	return isRouteContract(file)
}

/**
 * The client generated from the OpenAPI document. Its schemas repeat the
 * contract, which is where the laws of a schema are held: read here, one
 * finding there comes back once per app.
 */
export function isGeneratedSdk(file: string): boolean {
	return /(?:^|\/)~sdk\//.test(file)
}

/** Where a schema is declared: the contract, or a `*.schema.ts` the project wrote. */
export function isSchemaSource(file: string): boolean {
	const generated = isGeneratedSdk(file)

	if (generated) {
		return false
	}

	const namedSchema = /\.schema\.ts$/.test(file)

	if (namedSchema) {
		return true
	}

	return isContractSchema(file)
}

/** A page of the docs: any `.mdx` under `<blueprint>/content`. */
export function isDocsPage(context: CheckContext, file: string): boolean {
	const underContent = file.startsWith(`${blueprintOf(context).content}/`)

	if (!underContent) {
		return false
	}

	return file.endsWith('.mdx')
}

/** The docs' pages, repository-relative and sorted. */
export function docsPages(context: CheckContext): string[] {
	return context.files.filter((file) => isDocsPage(context, file)).sort()
}

/** The board file, when the project has one. */
export function resolveBoard(context: CheckContext): string | undefined {
	const hasBoard = context.files.includes(BOARD_FILE)

	return hasBoard ? BOARD_FILE : undefined
}

/**
 * The project's name, as the board has to carry it: the root `package.json`'s
 * `name`, which is what `turystack create` writes and what every package of
 * the workspace is scoped under. Nothing when it cannot be read.
 */
export async function projectName(
	context: CheckContext,
): Promise<string | undefined> {
	const hasPackageJson = context.files.includes('package.json')

	if (!hasPackageJson) {
		return undefined
	}

	try {
		const parsed: unknown = JSON.parse(await context.read('package.json'))
		const name =
			parsed !== null && typeof parsed === 'object'
				? (
						parsed as {
							name?: unknown
						}
					).name
				: undefined

		return typeof name === 'string' && name !== '' ? name : undefined
	} catch {
		return undefined
	}
}

/** The root `package.json` names `@turystack/react-ui`: the primitives library itself. */
export async function isReactUiProject(
	context: CheckContext,
): Promise<boolean> {
	return (await projectName(context)) === '@turystack/react-ui'
}

const MANIFESTS = new WeakMap<CheckContext, Set<string>>()

/** Every tracked `package.json`, computed once per context. */
function manifests(context: CheckContext): Set<string> {
	let found = MANIFESTS.get(context)

	if (!found) {
		found = new Set(
			context.files.filter((candidate) => {
				if (candidate === 'package.json') {
					return true
				}

				return candidate.endsWith('/package.json')
			}),
		)
		MANIFESTS.set(context, found)
	}

	return found
}

/** The workspace's package folders (`''` for the root), sorted. */
export function packageDirs(context: CheckContext): string[] {
	return [
		...manifests(context),
	]
		.map((file) =>
			file === 'package.json' ? '' : file.slice(0, -'/package.json'.length),
		)
		.sort()
}

/**
 * The folder of the nearest `package.json` above a file, among the files the
 * project tracks — `''` for the root, `undefined` when there is none. This is
 * the package a file belongs to in a workspace.
 */
export function packageOf(
	context: CheckContext,
	file: string,
): string | undefined {
	const known = manifests(context)
	const parts = file.split('/').slice(0, -1)

	for (let depth = parts.length; depth >= 0; depth -= 1) {
		const dir = parts.slice(0, depth).join('/')
		const manifest = dir === '' ? 'package.json' : `${dir}/package.json`
		const hasManifest = known.has(manifest)

		if (hasManifest) {
			return dir
		}
	}

	return undefined
}

/**
 * `EmptyStateProps` / `EmptyState` → `empty-state`, react-ui's folder for it.
 *
 * An acronym is one word: `OTPInput` → `otp-input`. Splitting only at a
 * lower-to-upper step read it as `otpinput`, a folder that does not exist, so
 * the contract came back empty and every file importing it fell to the coarse
 * reading — blind to OTPInput's members.
 */
export function reactUiFolder(name: string): string {
	return name
		.replace(/Props$/, '')
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.toLowerCase()
}

/**
 * A file of an installed `@turystack/react-ui`, looked up where a pnpm
 * workspace puts it: the package that holds `file` first, then the root, then
 * any package of the workspace. `''` when no installation has it.
 */
export async function readInstalledReactUi(
	context: CheckContext,
	file: string,
	inside: string,
): Promise<string> {
	const path = `node_modules/@turystack/react-ui/${inside}`
	const own = packageOf(context, file)

	for (const dir of new Set([
		...(own === undefined
			? []
			: [
					own,
				]),
		'',
		...packageDirs(context),
	])) {
		const contents = await context.read(dir === '' ? path : `${dir}/${path}`)

		if (contents !== '') {
			return contents
		}
	}

	return ''
}

/** The `.types.d.ts` an installed react-ui publishes for a component. */
export function reactUiTypes(
	context: CheckContext,
	file: string,
	component: string,
): Promise<string> {
	const folder = reactUiFolder(component)

	return readInstalledReactUi(
		context,
		file,
		`dist/components/${folder}/${folder}.types.d.ts`,
	)
}

/** A package folder's manifest, parsed; undefined when unreadable. */
export async function manifestOf(
	context: CheckContext,
	dir: string,
): Promise<Record<string, unknown> | undefined> {
	try {
		const parsed: unknown = JSON.parse(
			await context.read(dir === '' ? 'package.json' : `${dir}/package.json`),
		)

		return parsed !== null && typeof parsed === 'object'
			? (parsed as Record<string, unknown>)
			: undefined
	} catch {
		return undefined
	}
}

export type DocsDomain = {
	/** The folder name, which is also a task's `domain`. */
	folder: string
	/** `<blueprint>/content/domains/<folder>/index.mdx`, when it exists. */
	index: string | undefined
	/** The entity and flow pages: every `.mdx` in the folder but the index. */
	pages: string[]
	/** What `**Prefixo:**` says, verbatim — undefined when it says nothing. */
	prefix: string | undefined
}

/**
 * The domains the docs declares: every folder directly under
 * `content/domains/`, each with its index and its pages. A folder whose name
 * starts with `_` is not a domain.
 */
export async function docsDomains(
	context: CheckContext,
): Promise<DocsDomain[]> {
	const folders = new Map<string, string[]>()
	const { domains: domainsDir } = blueprintOf(context)
	const prefix = `${domainsDir}/`

	for (const file of context.files) {
		const underDomains = file.startsWith(prefix)

		if (!underDomains) {
			continue
		}

		const parts = file.slice(prefix.length).split('/')

		if (parts.length < 2) {
			continue
		}

		const privateFolder = parts[0].startsWith('_')

		if (privateFolder) {
			continue
		}

		folders.set(parts[0], [
			...(folders.get(parts[0]) ?? []),
			file,
		])
	}

	const domains: DocsDomain[] = []

	for (const [folder, files] of [
		...folders,
	].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
		const index = files.find(
			(file) => file === `${domainsDir}/${folder}/index.mdx`,
		)
		const declared = index
			? PREFIX_DECLARATION.exec(await context.read(index))?.[1]
			: undefined

		domains.push({
			folder,
			index,
			pages: files
				.filter((file) => {
					const isPage = file.endsWith('.mdx')

					return isPage && file !== index
				})
				.sort(),
			prefix: declared?.trim(),
		})
	}

	return domains
}
