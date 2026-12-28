import { posix } from 'node:path'

import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { resolveImport } from '@/checks/contracts.js'
import { inWebApp, webApps } from '@/checks/direct-imports.js'
import { entityClassesOf } from '@/checks/entity-classes.js'
import {
	isUnderOperations,
	operationKind,
	operationNameOf,
} from '@/checks/operation-files.js'
import { isSchemaSource } from '@/checks/project-root.js'
import { layerOf } from '@/checks/project-source.js'
import {
	classesOf,
	closeOf,
	type ImportBinding,
	importsOf,
	moduleReferences,
	objectEntries as objectEntriesOf,
	parametersOf,
	rootName,
	type Scanned,
	scan,
} from '@/checks/source.js'

/**
 * The placement laws of a backend feature.
 *
 * These are the rules a lint rule cannot reach: they are about which file a
 * declaration lives in, and which files exist beside it. A GritQL plugin sees
 * one syntax tree with no path attached; a structural check has the tree of the
 * project, which is exactly what "placement" means.
 */

const isFeature = (file: string) => /(?:^|\/)(?:src\/)?features\//.test(file)

const DATA_VERB =
	/^(?:find|get|list|search|count|exists|save|insert|create|update|upsert|delete|remove|stream|purge|restore|soft)/

/** Class members, roughly: a name followed by an argument list, at indent. */
const MEMBER =
	/^\s{2}(?:public |private |protected |readonly |async |static )*([a-zA-Z_]\w*)\s*[(<]/gm

/** A file inside a domain package — `domains/<name>/…`. */
const IN_DOMAIN = /(?:^|\/)domains\/[^/]+\//

/**
 * `REP-1` — the repository moves rows, the use case decides.
 *
 * The check is positive on purpose. A blacklist of business verbs catches
 * `cancelOrder` and misses `orderCancellation`, which is the same decision
 * wearing a noun. Requiring a data verb catches both, and it is the shape the
 * law actually states.
 */
export function offendingRepositoryMembers(source: string): string[] {
	return [
		...source.matchAll(MEMBER),
	]
		.map((match) => match[1])
		.filter((name) => {
			if (name === 'constructor') {
				return false
			}

			const isDataVerb = DATA_VERB.test(name)

			return !isDataVerb
		})
}

/**
 * Two findings, one law. Inside a domain package a `*.repository.ts` is itself
 * the violation: the table's repository comes from `@turystack/nestjs-database`
 * (`@InjectRepository('orders')` + `Repository<'orders'>`), whose methods are
 * all data verbs, and a class wrapping it is the one place a business verb can
 * still grow. Outside a domain — a lib that owns its own persistence — the
 * member check still runs.
 */
export const noBusinessVerbInRepository: Check = {
	id: 'no-business-verb-in-repository',
	rules: [
		'REP-1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) =>
			/\.repository\.(?:ts|impl\.ts)$/.test(file),
		)

		for (const file of files) {
			const insideDomain = IN_DOMAIN.test(file)

			if (insideDomain) {
				violations.push({
					file,
					message:
						"a domain repository class — inject the table's repository from @turystack/nestjs-database (`@InjectRepository('t')` + `Repository<'t'>`); a wrapper is where a business verb grows",
					rule: 'REP-1',
				})
				continue
			}

			const source = await context.read(file)

			for (const name of offendingRepositoryMembers(source)) {
				violations.push({
					file,
					line: lineOf(source, source.indexOf(name)),
					message: `\`${name}\` is not a data verb — a repository speaks in find/save/update/delete, so the decision stays in the use case`,
					rule: 'REP-1',
				})
			}
		}

		return conclude(
			'no-business-verb-in-repository',
			violations,
			files.length,
			'repository file(s)',
		)
	},
}

/** `domains/<domain>/src` — where a domain's ports and adapters sit. */
const DOMAIN_SOURCE = /^((?:.*\/)?domains\/[^/]+\/src)\//

/** `<domain src>/adapters/<name>/<provider>/<provider>.adapter.ts`. */
const DOMAIN_ADAPTER =
	/^((?:.*\/)?domains\/[^/]+\/src)\/adapters\/([^/]+)\/([^/]+)\/\3\.adapter\.ts$/

/** An app's or a package's folder: `apps/api`, `packages/payment`. */
const WORKSPACE_MEMBER = /^((?:apps|packages)\/[^/]+)\//

/** A folder that should not exist: an app's adapters, a domain's `support/ports`. */
const MISPLACED_FOLDER =
	/^(apps\/[^/]+\/src\/adapters|(?:.*\/)?domains\/[^/]+\/src\/support\/ports)\//

const isTestFile = (file: string) => /\.(?:test|spec)\.tsx?$/.test(file)

/** A test's own double or harness: under `e2e/`, `testing/` or `support/test/`. */
const isTestSupport = (file: string) =>
	/(?:^|\/)(?:e2e|testing|support\/test)\//.test(file)

/**
 * Where a port belongs: its own folder, named for it —
 * `domains/<domain>/src/ports/<name>/<name>.port.ts`.
 */
const PLACED_PORT =
	/^(?:.*\/)?domains\/[^/]+\/src\/ports\/([^/]+)\/\1\.port\.ts$/

/**
 * The old flat layout, `domains/<domain>/src/ports/<name>.port.ts` or
 * `<name>.types.ts` straight under `ports/`: a port without its folder.
 */
const FLAT_PORT_FILE =
	/^((?:.*\/)?domains\/[^/]+\/src\/ports)\/([^/]+)\.(port|types)\.ts$/

/** Any file inside a port's folder: `ports/<folder>/<file>`. */
const PORT_FOLDER_FILE =
	/^((?:.*\/)?domains\/[^/]+\/src\/ports)\/([^/]+)\/([^/]+)$/

/** `ports/<folder>/<name>.port.ts` — a port in a folder, named or not for it. */
const FOLDERED_PORT =
	/^(?:.*\/)?domains\/[^/]+\/src\/ports\/([^/]+)\/([^/]+)\.port\.ts$/

/** `export interface <Name>` — the port's contract. */
const PORT_INTERFACE = /^\s*export\s+interface\s+[A-Za-z_]\w*/m

/** `export const <TOKEN> = Symbol(...)` — the token the use-case injects. */
const PORT_TOKEN = /^\s*export\s+const\s+[A-Za-z_]\w*\s*=\s*Symbol\s*\(/m

/**
 * A port in its place still has a shape: the interface and its `Symbol` in
 * `ports/<name>/<name>.port.ts`, its inputs and outputs in the sibling
 * `ports/<name>/<name>.types.ts`.
 */
async function portShapeViolations(
	file: string,
	files: ReadonlySet<string>,
	context: CheckContext,
): Promise<Violation[]> {
	const violations: Violation[] = []
	const types = file.replace(/\.port\.ts$/, '.types.ts')
	const name = posix.basename(file, '.port.ts')

	if (!files.has(types)) {
		violations.push({
			file,
			message: `no ports/${name}/${name}.types.ts beside the port — the port's inputs and outputs live there, so the adapter speaks them without importing the domain`,
			rule: 'ADP-L1',
		})
	}

	const source = await context.read(file)
	const missing = [
		PORT_INTERFACE.test(source) ? undefined : 'an exported interface',
		PORT_TOKEN.test(source) ? undefined : 'an exported Symbol(...) token',
	].filter((part): part is string => part !== undefined)

	if (missing.length > 0) {
		violations.push({
			file,
			message: `the port lacks ${missing.join(' and ')} — a port is the interface the use-case depends on plus the Symbol it injects, both in ${name}.port.ts`,
			rule: 'ADP-L1',
		})
	}

	return violations
}

/**
 * `ADP-L1` — an adapter lives in the domain that owns its port. An adapter
 * held by an app or a package breaks the constitution's half of it,
 * `ARC-LAY-8` ("no app and no package holds an adapter"), and is filed there;
 * every layout finding inside the domain stays `ADP-L1`.
 *
 * The port (`src/ports/<name>/<name>.port.ts`: the interface and its token,
 * in a folder of its own beside `<name>.types.ts`) is what
 * the domain's operations depend on; the adapter that fulfils it is
 * quarantined in the same domain, under `src/adapters/<name>/`, with the
 * module that builds its client from the options the domain's module hands
 * it. An adapter in an app or a package is infrastructure the domain cannot
 * configure and the app can reach by name; a port under `support/ports/` is a
 * port nobody finds; a second interface inside `adapters/` is a contract that
 * drifts from the port. A port flat in `ports/` (`ports/<name>.port.ts`, the
 * old layout) is a port without its folder. A library's own adapters — a repository with no
 * `apps/`, `packages/` or `domains/` — are not a product's, and are not read.
 */
export const adapterStructure: Check = {
	id: 'adapter-structure',
	rules: [
		'ADP-L1',
		'ARC-LAY-8',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = new Set(context.files)
		const reported = new Set<string>()
		let inspected = 0

		for (const file of context.files) {
			const folder = MISPLACED_FOLDER.exec(file)?.[1]

			if (folder) {
				const alreadyReported = reported.has(folder)

				if (!alreadyReported) {
					reported.add(folder)
					inspected += 1
					violations.push({
						file: folder,
						message: folder.endsWith('/ports')
							? "a port under support/ — a port is the domain's src/ports/<name>/<name>.port.ts (interface + Symbol), beside the operations that depend on it"
							: "an app's adapters/ — an adapter lives in the domain that owns its port (domains/<domain>/src/adapters/<name>/); the app hands the domain's module its configuration and never sees the adapter",
						rule: folder.endsWith('/ports') ? 'ADP-L1' : 'ARC-LAY-8',
					})
				}

				continue
			}

			const domainSource = DOMAIN_SOURCE.exec(file)?.[1]
			const insideAdapters =
				domainSource !== undefined &&
				file.startsWith(`${domainSource}/adapters/`)
			const secondInterface = insideAdapters && /\.interface\.ts$/.test(file)

			if (secondInterface) {
				inspected += 1
				violations.push({
					file,
					message:
						'an interface inside adapters/ — the port in src/ports/ is the one contract; a second one drifts from it, and the operations end up depending on whichever they found first',
					rule: 'ADP-L1',
				})
				continue
			}

			const flat = FLAT_PORT_FILE.exec(file)

			if (flat?.[2] && !isTestFile(file)) {
				const name = flat[2]
				const what = flat[3] === 'port' ? 'a port' : "a port's types"
				inspected += 1
				violations.push({
					file,
					message: `${what} flat in ports/ — each port has a folder of its own, named for it: ports/${name}/${name}.port.ts beside ports/${name}/${name}.types.ts, no index.ts; this file moves to ports/${name}/${name}.${flat[3]}.ts`,
					rule: 'ADP-L1',
				})
				continue
			}

			const inFolder = PORT_FOLDER_FILE.exec(file)

			if (inFolder?.[2] && inFolder[3] && !isTestFile(file)) {
				const folder = inFolder[2]
				const entry = inFolder[3]
				const own =
					entry === `${folder}.port.ts` || entry === `${folder}.types.ts`

				if (!own && FOLDERED_PORT.test(file) === false) {
					inspected += 1
					violations.push({
						file,
						message: `${entry} inside ports/${folder}/ — a port's folder holds only ${folder}.port.ts and ${folder}.types.ts: no index.ts, no other file; the port is imported by its own path`,
						rule: 'ADP-L1',
					})
					continue
				}

				const typesWithoutPort =
					entry === `${folder}.types.ts` &&
					!files.has(`${inFolder[1]}/${folder}/${folder}.port.ts`)

				if (typesWithoutPort) {
					inspected += 1
					violations.push({
						file,
						message: `ports/${folder}/${folder}.types.ts with no ports/${folder}/${folder}.port.ts beside it — the types of a port live only with the port they describe`,
						rule: 'ADP-L1',
					})
					continue
				}
			}

			const isPort =
				/\.port\.ts$/.test(file) && !isTestFile(file) && !isTestSupport(file)
			const portInProduct =
				isPort && (domainSource !== undefined || WORKSPACE_MEMBER.test(file))
			const foldered = FOLDERED_PORT.exec(file)

			if (portInProduct && !PLACED_PORT.test(file) && foldered) {
				inspected += 1
				violations.push({
					file,
					message: `a port in ports/${foldered[1]}/ named ${foldered[2]} — the folder is named for the port it holds: ports/${foldered[2]}/${foldered[2]}.port.ts, beside ports/${foldered[2]}/${foldered[2]}.types.ts`,
					rule: 'ADP-L1',
				})
				continue
			}

			if (portInProduct && !PLACED_PORT.test(file)) {
				inspected += 1
				violations.push({
					file,
					message:
						'a port off its place — a port is domains/<domain>/src/ports/<name>/<name>.port.ts, in the domain whose operations depend on it; never in an app, a package, support/ or an operation folder',
					rule: 'ADP-L1',
				})
				continue
			}

			if (portInProduct) {
				inspected += 1
				violations.push(...(await portShapeViolations(file, files, context)))
				continue
			}

			const isImplementation =
				/\.adapter\.ts$/.test(file) && !isTestFile(file) && !isTestSupport(file)

			if (!isImplementation) {
				continue
			}

			const placed = DOMAIN_ADAPTER.exec(file)

			if (placed?.[1] && placed[2]) {
				inspected += 1
				const source = placed[1]
				const name = placed[2]
				const module = `${source}/adapters/${name}/${name}.module.ts`
				const hasModule = files.has(module)

				if (!hasModule) {
					violations.push({
						file,
						message: `no ${name}.module.ts in adapters/${name}/ — the module builds the provider's client from the options the domain's module hands it, and binds the adapter to its port`,
						rule: 'ADP-L1',
					})
				}

				const hasPort = files.has(`${source}/ports/${name}/${name}.port.ts`)

				if (!hasPort) {
					violations.push({
						file,
						message: `no ports/${name}/${name}.port.ts in this domain — without the port (interface + Symbol) the operations depend on the implementation, which is the boundary this file exists to create`,
						rule: 'ADP-L1',
					})
				}

				continue
			}

			const member = WORKSPACE_MEMBER.exec(file)?.[1]
			const inProduct = domainSource !== undefined || member !== undefined

			if (!inProduct) {
				continue
			}

			inspected += 1
			violations.push({
				file,
				message:
					domainSource === undefined
						? `an adapter in ${member} — an adapter lives in the domain that owns its port (domains/<domain>/src/adapters/<name>/<provider>/<provider>.adapter.ts), never in an app or a package`
						: 'not at src/adapters/<name>/<provider>/<provider>.adapter.ts — one folder per integration, one per provider inside it, the file named for the provider',
				rule: domainSource === undefined ? 'ARC-LAY-8' : 'ADP-L1',
			})
		}

		return conclude(
			'adapter-structure',
			violations,
			inspected,
			'adapter(s), port(s) and adapter or port folder(s)',
		)
	},
}

/** A domain file that is the wiring, not a reader: its module at the root of `src/`. */
const DOMAIN_MODULE = /^(?:.*\/)?domains\/[^/]+\/src\/[^/]+\.module\.ts$/

/** A script under a domain's `src/`, or anywhere in a delivery app. */
const DOMAIN_SCRIPT = /^(?:.*\/)?domains\/[^/]+\/src\/.+\.[cm]?tsx?$/

const APP_SCRIPT = /^apps\/[^/]+\/.+\.[cm]?[jt]sx?$/

/** A path that lands in a domain's adapters. */
const IN_DOMAIN_ADAPTERS = /(?:^|\/)domains\/[^/]+\/src\/adapters(?:\/|$)/

/** `<domain src>` and `<name>` of a file inside `adapters/<name>/`. */
const ADAPTER_FOLDER = /^((?:.*\/)?domains\/[^/]+\/src)\/adapters\/([^/]+)\//

/** The workspace's domain packages, by name: `@acme/billing`. */
async function domainPackages(context: CheckContext): Promise<string[]> {
	const names: string[] = []

	for (const file of context.files) {
		const isManifest = /^(?:.*\/)?domains\/[^/]+\/package\.json$/.test(file)

		if (!isManifest) {
			continue
		}

		try {
			const { name } = JSON.parse(await context.read(file)) as {
				name?: unknown
			}

			if (typeof name === 'string') {
				names.push(name)
			}
		} catch {}
	}

	return names
}

/** The domain package `module` names, when it names one. */
function domainPackageOf(
	module: string,
	packages: readonly string[],
): string | undefined {
	return packages.find(
		(name) => module === name || module.startsWith(`${name}/`),
	)
}

/**
 * Whether `module`, imported from `file`, reaches a domain's `adapters/`: a
 * relative path that lands there, the domain's own `@/adapters` alias, or a
 * domain package's subpath through `adapters`.
 */
export function reachesAdapters(
	file: string,
	module: string,
	packages: readonly string[],
): boolean {
	const isRelative = module.startsWith('./') || module.startsWith('../')

	if (isRelative) {
		return IN_DOMAIN_ADAPTERS.test(posix.join(posix.dirname(file), module))
	}

	const isAlias = module.startsWith('@/')

	if (isAlias) {
		const fromDomain = DOMAIN_SOURCE.test(file)

		return fromDomain && /^@\/adapters(?:\/|$)/.test(module)
	}

	const owner = domainPackageOf(module, packages)

	if (!owner) {
		return false
	}

	return /(?:^|\/)adapters(?:\/|$)/.test(module.slice(owner.length + 1))
}

/**
 * Whether `module`, imported from an adapter's `file`, reaches the domain
 * beyond what an adapter may speak: any domain package, or a path of its own
 * domain outside `ports/` (every port's folder, `ports/<port>/`) and its own
 * `adapters/<name>/`.
 */
export function reachesDomain(
	file: string,
	module: string,
	packages: readonly string[],
): boolean {
	const folder = ADAPTER_FOLDER.exec(file)
	const source = folder?.[1]
	const name = folder?.[2]

	if (!source || !name) {
		return false
	}

	const isRelative = module.startsWith('./') || module.startsWith('../')
	const isAlias = module.startsWith('@/')

	if (!isRelative && !isAlias) {
		return domainPackageOf(module, packages) !== undefined
	}

	const target = isAlias
		? `${source}/${module.slice(2)}`
		: posix.join(posix.dirname(file), module)
	const insideDomain = target.startsWith(`${source}/`)
	const allowed =
		target.startsWith(`${source}/ports/`) ||
		target.startsWith(`${source}/adapters/${name}/`)

	return insideDomain && !allowed
}

/**
 * `ARC-LAY-2`, `ADP-3` — the infrastructure stays behind the port.
 *
 * Inside a domain, only its module (`src/<domain>.module.ts`) and the
 * adapter's own files read `adapters/`: a use-case, an orchestrator, an
 * entity, a provider list or the barrel that imports from there depends on
 * the implementation it was meant not to know, or hands it out. An app that
 * reaches a domain's `adapters/` holds its infrastructure by name. And an
 * adapter speaks its port's types and its own: one that imports an entity, an
 * operation or a domain package knows the domain (`ADP-3`). Every door counts
 * — `import`, `export … from`, `import()`, `require()` — and tests too: a test
 * that builds the adapter instead of mocking the port proves the wrong thing.
 */
export const adapterImports: Check = {
	id: 'adapter-imports',
	rules: [
		'ARC-LAY-2',
		'ADP-3',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const packages = await domainPackages(context)
		const files = context.files.filter(
			(file) =>
				!file.includes('node_modules/') &&
				!DOMAIN_MODULE.test(file) &&
				(DOMAIN_SCRIPT.test(file) || APP_SCRIPT.test(file)),
		)

		for (const file of files) {
			const source = await context.read(file)
			const insideAdapter = ADAPTER_FOLDER.test(file)

			for (const reference of moduleReferences(source)) {
				const line = lineOf(source, reference.offset)

				if (insideAdapter) {
					const knowsDomain = reachesDomain(file, reference.module, packages)

					if (knowsDomain) {
						violations.push({
							file,
							line,
							message: `imports ${reference.module} — an adapter speaks its port's types (src/ports/) and its own; an entity, an operation or a domain package is the domain it must not know`,
							rule: 'ADP-3',
						})
					}

					continue
				}

				const reached = reachesAdapters(file, reference.module, packages)

				if (!reached) {
					continue
				}

				violations.push({
					file,
					line,
					message: DOMAIN_SOURCE.test(file)
						? `imports ${reference.module} — inside the domain only its module binds an adapter to its port; a use-case injects the port's Symbol (src/ports/), and nothing else reaches adapters/`
						: `imports ${reference.module} — an app imports a domain's module, use-cases and orchestrators and hands the module its configuration; it never reaches the domain's adapters`,
					rule: 'ARC-LAY-2',
				})
			}
		}

		return conclude(
			'adapter-imports',
			violations,
			files.length,
			'domain or app file(s)',
		)
	},
}

/**
 * `ENT-L1` — an entity declares its persistence mapping where the entity is.
 *
 * A mapping declared elsewhere drifts: the entity gains a field, the mapping
 * does not, and the column that was never created fails at runtime in the one
 * environment that has real data.
 */
export const entityDecorator: Check = {
	id: 'entity-decorator',
	rules: [
		'ENT-L1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const entities = context.files.filter((file) => /\.entity\.ts$/.test(file))

		for (const file of entities) {
			const source = await context.read(file)

			const decoratedAsEntity = /@Entity\s*\(/.test(source)

			if (!decoratedAsEntity) {
				violations.push({
					file,
					message:
						'no @Entity() — the persistence mapping belongs on the entity, where a new field cannot be added without seeing it',
					rule: 'ENT-L1',
				})
				continue
			}

			for (const { isDecorated, name, offset } of entityClassesOf(source)) {
				if (isDecorated) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, offset),
					message: `\`${name}\` has no @Entity() of its own — each entity of the file is registered by its name, a child entity included`,
					rule: 'ENT-L1',
				})
			}
		}

		return conclude(
			'entity-decorator',
			violations,
			entities.length,
			'entity file(s)',
		)
	},
}

/**
 * `SCH-2` — one role per file.
 *
 * A file that declares the canonical schema *and* the transport DTOs makes the
 * import graph lie: everything that wants the shape now also depends on the
 * transport, and the transport cannot change without touching the domain.
 */
export const fileRoles: Check = {
	id: 'file-roles',
	rules: [
		'SCH-2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		// The contract splits the entity (the domain's `order.schema.ts`) from
		// what crosses the wire (`order.controller.contract.ts`, beside its
		// controller), which is all DTO by design.
		const schemas = context.files.filter((file) => {
			const schemaSource = isSchemaSource(file)

			if (!schemaSource) {
				return false
			}

			const isContract = /\.contract\.ts$/.test(file)

			return !isContract
		})

		for (const file of schemas) {
			const source = await context.read(file)
			const hasDto = /export (?:const|type) \w+(?:Request|Response)\b/.test(
				source,
			)
			const hasCanonical = /export const \w+Schema\b/.test(source)

			if (hasDto && hasCanonical) {
				violations.push({
					file,
					line: lineOf(
						source,
						source.search(/export (?:const|type) \w+(?:Request|Response)\b/),
					),
					message:
						'the canonical schema and its transport DTOs share a file — everything importing the shape then depends on the transport too',
					rule: 'SCH-2',
				})
			}
		}

		return conclude('file-roles', violations, schemas.length, 'schema file(s)')
	},
}

/**
 * `SCH-4` / `SCH-L4` — every field carries the metadata the generated contract
 * needs, as `.meta({ description, example })` chained on the field.
 *
 * Without it the published contract has a field name and a type, and the
 * consumer has to guess the rest. The generator can only publish what the
 * schema declared. Judged per top-level field: one described field does not
 * describe its neighbours. A field that is a bare reference to a named schema
 * (`statusSchema`, `z.array(priceSchema)`, `identitySchema.nullish()`) carries
 * that schema's metadata and is not restated, and so does a projection of one
 * (`userSchema.pick({ … })`): each field it keeps was described on the entity.
 */
const SCHEMA_ROOT = /^[A-Za-z_$][\w$]*Schema\b/

/** What a field may chain on a named schema and keep that schema's metadata. */
const PROJECTION = new Set([
	'catch',
	'default',
	'extend',
	'nullable',
	'nullish',
	'optional',
	'pick',
])

/** `statusSchema`, or a projection of one: a response picks what it publishes. */
function isSchemaReference(text: string): boolean {
	let at = SCHEMA_ROOT.exec(text)?.[0].length

	if (at === undefined) {
		return false
	}

	// `organizationSchema.shape.organization_id` is the owner's field, with the
	// owner's metadata — the reference `SCH-11` asks for, not a restatement.
	const field = /^\s*\.\s*shape\s*\.\s*[A-Za-z_$][\w$]*/.exec(text.slice(at))

	at += field?.[0].length ?? 0

	while (at < text.length) {
		const call = /^\s*\.\s*(\w+)\s*\(/.exec(text.slice(at))

		let isProjection = false

		if (call?.[1]) {
			isProjection = PROJECTION.has(call[1])
		}

		if (!call || !isProjection) {
			return text.slice(at).trim() === ''
		}

		const close = closeOf(text, at + call[0].length - 1)

		if (close === -1) {
			return false
		}

		at = close + 1
	}

	return true
}

/** What `z.array(…)` holds, when nothing but nullability is chained after it. */
function arrayItem(text: string): string | undefined {
	const open = /^z\s*\.\s*array\(/.exec(text)?.[0].length

	if (open === undefined) {
		return undefined
	}

	const close = closeOf(text, open - 1)

	if (close === -1) {
		return undefined
	}

	const onlyModifiersAfter =
		/^(?:\s*\.\s*(?:nullable|nullish|optional)\(\s*\))*\s*$/.test(
			text.slice(close + 1),
		)

	return onlyModifiersAfter
		? text.slice(open, close).trim().replace(/,$/, '').trim()
		: undefined
}

/** The argument range of a `.name(` call on the expression's own chain. */
function chainCall(
	code: string,
	name: string,
):
	| [
			number,
			number,
	  ]
	| undefined {
	let depth = 0

	for (let at = 0; at < code.length; at += 1) {
		const character = code[at]
		const isOpening = '([{'.includes(character)

		if (isOpening) {
			depth += 1
			continue
		}

		const isClosing = ')]}'.includes(character)

		if (isClosing) {
			depth -= 1
			continue
		}

		if (depth !== 0 || character !== '.') {
			continue
		}

		const call = new RegExp(`^\\.\\s*${name}\\s*\\(`).exec(code.slice(at))

		if (call) {
			const open = at + call[0].length - 1

			return [
				open + 1,
				closeOf(code, open),
			]
		}
	}

	return undefined
}

/**
 * What a field's value expression (literals blanked) says about its metadata:
 * `undefined` when it carries `.meta({ description, … })` on its own chain or
 * is a bare reference to a named schema; otherwise the finding.
 */
export function fieldMetadataProblem(value: string):
	| {
			rule: 'SCH-4' | 'SCH-L4'
			message: string
	  }
	| undefined {
	const text = value.trim()

	const referencesSchema = isSchemaReference(text)

	if (referencesSchema) {
		return undefined
	}

	const item = arrayItem(text)

	if (item !== undefined) {
		const itemReferencesSchema = isSchemaReference(item)

		if (itemReferencesSchema) {
			return undefined
		}
	}

	const meta = chainCall(text, 'meta')

	if (meta) {
		const describesField = /\bdescription\b/.test(text.slice(meta[0], meta[1]))

		return describesField
			? undefined
			: {
					message: 'carries .meta() without a description',
					rule: 'SCH-4',
				}
	}

	const describe = chainCall(text, 'describe')

	if (describe) {
		return {
			message:
				'carries its metadata through .describe() — the mechanism is .meta({ description, example }) chained on the field',
			rule: 'SCH-L4',
		}
	}

	return {
		message: 'carries no .meta({ description, example })',
		rule: 'SCH-4',
	}
}

export const schemaMetadata: Check = {
	id: 'schema-metadata',
	rules: [
		'SCH-4',
		'SCH-L4',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const schemas = context.files.filter(
			// A page's search schema is never published.
			(file) => isSchemaSource(file) && layerOf(context, file) === 'backend',
		)

		for (const file of schemas) {
			const source = await context.read(file)
			const { code } = scan(source)

			for (const match of code.matchAll(
				/export const (\w+(?:Schema|Body|Query|Params|Response))\s*=\s*z\s*\.\s*object\(\s*\{/g,
			)) {
				const open = (match.index ?? 0) + match[0].length - 1

				for (const entry of objectEntriesOf(source, code, open)) {
					if (entry.key === undefined || entry.spread !== undefined) {
						continue
					}

					const problem = fieldMetadataProblem(
						code.slice(entry.value[0], entry.value[1]),
					)

					if (!problem) {
						continue
					}

					violations.push({
						file,
						line: lineOf(source, entry.offset),
						message: `${match[1]}.${entry.key} ${problem.message} — the generated contract can only publish what the schema said`,
						rule: problem.rule,
					})
				}
			}
		}

		return conclude(
			'schema-metadata',
			violations,
			schemas.length,
			'schema file(s)',
		)
	},
}

/**
 * `UC-1` — a use case exposes one entry point.
 *
 * Two public methods on a use case means two operations sharing a name, and the
 * name stops telling the reader what the class does. The second one is a new
 * use case that has not been given its file yet.
 */
export function publicUseCaseMembers(source: string): string[] {
	// Read from the class body, not from the indentation. Matching "a name and
	// a paren at two spaces" read `if (`/`for (` inside a top-level helper as
	// methods and missed every member of a tab-indented class.
	return classesOf(source)
		.flatMap((info) => info.members)
		.filter(
			(member) =>
				member.visibility === 'public' &&
				(member.kind === 'method' ||
					(member.kind === 'property' && member.isFunction)),
		)
		.map((member) => member.name)
}

export { operationKind }

export const useCaseShape: Check = {
	id: 'use-case-shape',
	rules: [
		'UC-1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const useCases = context.files.filter(
			(file) => operationKind(file) !== undefined,
		)

		for (const file of useCases) {
			const source = await context.read(file)
			const members = publicUseCaseMembers(source)

			if (members.length <= 1) {
				continue
			}

			violations.push({
				file,
				message: `${members.length} public entry points (${members.join(', ')}) — a use case is one operation; the others are use cases without a file yet`,
				rule: 'UC-1',
			})
		}

		return conclude(
			'use-case-shape',
			violations,
			useCases.length,
			'operation(s)',
		)
	},
}

/** The constructor's parameter list — what the class receives by injection. */
export function constructorParameters(source: string): string {
	const scanned = scan(source)
	const initializer = classesOf(source, scanned)
		.flatMap((info) => info.members)
		.find((member) => member.kind === 'constructor')

	return initializer?.parameters
		? source.slice(initializer.parameters[0], initializer.parameters[1])
		: ''
}

/** One thing a class receives from the container. */
export type Dependency = {
	/** Where it is declared, for the line. */
	offset: number
	/** What the report shows: the type, the token, or the call. */
	shown: string
	/**
	 * The exported name it resolves to — an alias undone through the import
	 * table (`CreateWalletUseCase as CreateWallet` is `CreateWalletUseCase`).
	 * Undefined for a string token or a dependency with no type.
	 */
	name?: string
	/** The module the name was imported from, when it was. */
	module?: string
	/** A string token (`@Inject('PAYMENTS')`), unquoted. */
	token?: string
	how: 'constructor' | 'locator' | 'property'
}

const INJECT_ARGUMENT = /^@Inject\s*\(\s*([\s\S]*?)\s*\)$/

/**
 * Everything an operation receives: constructor parameters, `@Inject`-ed
 * properties, and what it pulls from a `ModuleRef` (`get`/`resolve`/`create`).
 * Each is resolved through the import table, so renaming an import does not
 * rename the dependency.
 */
export function dependenciesOf(source: string): Dependency[] {
	const scanned = scan(source)
	const { code } = scanned
	const imports = new Map<string, ImportBinding>(
		importsOf(source, scanned).map((binding) => [
			binding.local,
			binding,
		]),
	)
	const resolve = (
		local: string | undefined,
	): Pick<Dependency, 'module' | 'name'> => {
		if (!local) {
			return {}
		}

		const binding = imports.get(local)

		return binding && binding.imported !== 'default' && binding.imported !== '*'
			? {
					module: binding.module,
					name: binding.imported,
				}
			: {
					module: binding?.module,
					name: local,
				}
	}
	const fromDecorator = (decorators: string[]) => {
		for (const decorator of decorators) {
			const argument = INJECT_ARGUMENT.exec(decorator)?.[1]

			if (argument === undefined) {
				continue
			}

			const quoted = /^(['"`])([\s\S]*)\1$/.exec(argument)

			return quoted
				? {
						token: quoted[2],
					}
				: resolve(rootName(argument))
		}

		return undefined
	}
	const dependencies: Dependency[] = []
	const locators = new Set<string>()

	const add = (
		offset: number,
		how: Dependency['how'],
		decorators: string[],
		type: string | undefined,
		name: string,
	) => {
		const injected = fromDecorator(decorators)
		const typed = resolve(rootName(type))
		const resolved =
			injected && ('token' in injected || injected.name) ? injected : typed

		if (typed.name === 'ModuleRef') {
			locators.add(name)
		}

		dependencies.push({
			how,
			offset,
			shown:
				decorators.length > 0
					? `${decorators.join(' ')} ${name}`
					: `${name}: ${type ?? '(untyped)'}`,
			...resolved,
		})
	}

	for (const info of classesOf(source, scanned)) {
		for (const member of info.members) {
			if (member.kind === 'constructor' && member.parameters) {
				for (const parameter of parametersOf(source, code, member.parameters)) {
					add(
						parameter.offset,
						'constructor',
						parameter.decorators,
						parameter.type,
						parameter.name,
					)
				}
			}

			let injectedProperty = false

			if (member.kind === 'property') {
				injectedProperty = member.decorators.some((decorator) =>
					/^@Inject\w*\b/.test(decorator),
				)
			}

			if (injectedProperty) {
				add(
					member.offset,
					'property',
					member.decorators,
					member.type,
					member.name,
				)
			}
		}
	}

	for (const locator of locators) {
		const call = new RegExp(
			`\\b(?:this\\.)?${locator}\\s*\\.\\s*(?:get|resolve|create)\\s*(?:<[^>]*>)?\\s*\\(\\s*([\\w$]+|['"\`])`,
			'g',
		)

		for (const match of code.matchAll(call)) {
			const offset = match.index ?? 0
			const argument = match[1]
			const quote = /['"`]/.test(argument)
			const literal = quote
				? scanned.literals.find(
						(item) => item.start === offset + match[0].length - 1,
					)
				: undefined

			dependencies.push({
				how: 'locator',
				offset,
				shown:
					source.slice(offset, offset + match[0].length).replace(/\s+/g, ' ') +
					(quote ? `${literal?.text.slice(1) ?? ''})` : ')'),
				...(quote
					? {
							token: literal?.text.slice(1, -1) ?? '',
						}
					: resolve(argument)),
			})
		}
	}

	return dependencies
}

const IS_OPERATION = /(?:UseCase|Orchestrator)$/
const TOKEN_OPERATION = /use[-_ ]?case|orchestrator/i

/**
 * The operation classes a project declares, by kind. The skill names them
 * `CancelOrderUseCase`, and the CLI generates `SignUp` and `GetProfile`; the
 * suffix alone would miss every generated one, so a name also counts when the
 * project declares a class of that name in an operation file.
 */
export type OperationIndex = {
	flows: Set<string>
	orchestrators: Set<string>
	steps: Set<string>
	useCases: Set<string>
}

export async function operationIndex(
	context: CheckContext,
): Promise<OperationIndex> {
	const index: OperationIndex = {
		flows: new Set(),
		orchestrators: new Set(),
		steps: new Set(),
		useCases: new Set(),
	}
	const buckets = {
		flow: index.flows,
		orchestrator: index.orchestrators,
		step: index.steps,
		'use-case': index.useCases,
	}

	for (const file of context.files) {
		const kind = operationKind(file)

		if (!kind) {
			continue
		}

		for (const info of classesOf(await context.read(file))) {
			if (info.name) {
				buckets[kind].add(info.name)
			}
		}
	}

	return index
}

const EMPTY_INDEX: OperationIndex = {
	flows: new Set(),
	orchestrators: new Set(),
	steps: new Set(),
	useCases: new Set(),
}

const isUseCaseName = (name: string, index: OperationIndex) => {
	const endsInUseCase = /UseCase$/.test(name)

	if (endsInUseCase) {
		return true
	}

	return index.useCases.has(name)
}

const isOperationName = (name: string, index: OperationIndex) => {
	const endsInOperation = IS_OPERATION.test(name)

	if (endsInOperation) {
		return true
	}

	const knownUseCase = index.useCases.has(name)

	if (knownUseCase) {
		return true
	}

	return (
		index.orchestrators.has(name) ||
		index.flows.has(name) ||
		index.steps.has(name)
	)
}

const isOrchestratorName = (name: string, index: OperationIndex) =>
	/Orchestrator$/.test(name) || index.orchestrators.has(name)

/**
 * The moment and the session: read by a composition so every operation it runs
 * works on the same instant and the same reader. Neither reads a table nor
 * causes an effect, so the class still only composes.
 */
const AMBIENT_READERS = new Set([
	'ClockService',
	'ContextService',
])

function readsAmbient(dependency: Dependency): boolean {
	const injected = dependency.how !== 'locator'

	return injected && AMBIENT_READERS.has(dependency.name ?? '')
}

/**
 * What an orchestrator may receive — the whole list. A deny-list let every
 * name nobody thought of through (`StorageService`, `CacheService`,
 * `PaymentGateway`), so the rule is the law's own wording: use-cases, and
 * `@turystack/saga`.
 */
function allowedInOrchestrator(
	dependency: Dependency,
	index: OperationIndex,
): boolean {
	const fromSaga = dependency.module?.startsWith('@turystack/saga')

	if (fromSaga || readsAmbient(dependency)) {
		return true
	}

	if (dependency.name === undefined) {
		return false
	}

	return isUseCaseName(dependency.name, index)
}

/**
 * What a flow or a step may receive: the operations of any domain, and — a
 * flow only — the steps. A flow calling a flow, or a step calling a step,
 * would put the depth of a request back out of sight.
 */
function allowedInOrchestration(
	kind: 'flow' | 'step',
	dependency: Dependency,
	index: OperationIndex,
): boolean {
	const fromSaga = dependency.module?.startsWith('@turystack/saga')

	if (fromSaga || readsAmbient(dependency)) {
		return true
	}

	const { name } = dependency

	if (name === undefined || dependency.how === 'locator') {
		return false
	}

	const isDomainOperation =
		isUseCaseName(name, index) || isOrchestratorName(name, index)

	return isDomainOperation || (kind === 'flow' && index.steps.has(name))
}

/** What a refused dependency is, in the reader's words. */
function described(dependency: Dependency, index: OperationIndex): string {
	const name = dependency.name ?? ''

	if (dependency.token !== undefined) {
		return `the string token '${dependency.token}' — whatever it resolves to is invisible from here`
	}

	if (name === 'ModuleRef') {
		return 'ModuleRef — a service locator reaches anything, and nothing outside the class can say what'
	}

	if (dependency.how === 'locator') {
		return `${name} through ModuleRef`
	}

	if (isOrchestratorName(name, index)) {
		return `another orchestrator (${name})`
	}

	if (index.flows.has(name)) {
		return `a flow (${name})`
	}

	if (index.steps.has(name)) {
		return `a step (${name})`
	}

	if (name === 'DatabaseService') {
		return 'DatabaseService'
	}

	let isRepository = /Repository$/.test(name)

	if (!isRepository) {
		isRepository = /^@InjectRepository/.test(dependency.shown)
	}

	if (isRepository) {
		return `a table's repository (${dependency.shown.trim()})`
	}

	const isAdapter = /Adapter$|ADAPTER/.test(name)

	if (isAdapter) {
		return `an adapter (${name})`
	}

	if (name === 'PublisherService') {
		return 'the publisher'
	}

	return name
		? `${name}, which is not a use-case`
		: `an untyped dependency (${dependency.shown.trim()})`
}

/**
 * Operations reached by a use-case: an injected `*UseCase`/`*Orchestrator`
 * (through any alias, `@Inject` token or `ModuleRef`), a `ModuleRef` itself,
 * or a value import from another operation's folder. A type-only import is not
 * a call, and the operation's own folder is its own business.
 */
export function composedOperations(
	file: string,
	source: string,
	index: OperationIndex = EMPTY_INDEX,
): string[] {
	const own = operationNameOf(file)
	const scanned = scan(source)
	const injected = dependenciesOf(source)
		.filter((dependency) => {
			if (dependency.name !== undefined) {
				const isOperation = isOperationName(dependency.name, index)

				if (isOperation || dependency.name === 'ModuleRef') {
					return true
				}
			}

			if (dependency.token === undefined) {
				return false
			}

			return TOKEN_OPERATION.test(dependency.token)
		})
		.map((dependency) =>
			dependency.token !== undefined
				? `'${dependency.token}'`
				: (dependency.name as string),
		)
	const values = importsOf(source, scanned).filter(
		(binding) => !binding.typeOnly,
	)
	const imported = values
		.filter((binding) => {
			const match = /\b(?:use-cases|orchestrators)\/([^']+)/.exec(
				binding.module,
			)
			const segments = match?.[1]?.split('/') ?? []
			const ownFolder = segments.includes(own ?? '')

			return match !== null && !ownFolder
		})
		.map((binding) => binding.module)
	// `../<sibling>` from `use-cases/[<context>/]<op>/` is another operation of
	// the same folder; from a context's operation, `../../<x>` is one of
	// another context.
	const inContext =
		/(?:^|\/)(?:use-cases|orchestrators)\/[^/]+\/[^/]+\/[^/]+$/.test(file)
	const siblings = values
		.filter((binding) => {
			const sibling = /^\.\.\/([^./][^/]*)/.exec(binding.module)

			if (sibling !== null) {
				return sibling[1] !== own
			}

			return inContext && /^\.\.\/\.\.\/[^./]/.test(binding.module)
		})
		.map((binding) => binding.module)

	return [
		...new Set([
			...injected,
			...imported,
			...siblings,
		]),
	]
}

/**
 * `ARC-LAY-9` — an operation never calls another operation; composing is an
 * orchestrator's only job.
 *
 * Two directions, one law. A use-case that injects a `*UseCase` hides a graph
 * inside a class: its dependency list grows with every callee's and nobody can
 * say from the outside which writes one call makes. An orchestrator that
 * receives anything but use-cases (`@turystack/saga` and the ambient readers
 * `ClockService` and `ContextService` aside) is no longer only
 * composing — it has become an operation with a query or an effect of its
 * own, which is the copy `ARC-LAY-10` forbids. And an orchestrator calling an
 * orchestrator is a second level, so a request's depth stops reading from one
 * file.
 *
 * Every way in counts: a constructor parameter under any import alias, an
 * `@Inject('TOKEN')`, an `@Inject`-ed property and a `ModuleRef` lookup.
 */
export const operationComposition: Check = {
	id: 'operation-composition',
	rules: [
		'ARC-LAY-9',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const operations = context.files.filter(
			(file) => operationKind(file) !== undefined,
		)
		const index = await operationIndex(context)

		for (const file of operations) {
			const source = await context.read(file)

			const kind = operationKind(file)

			if (kind === 'use-case') {
				const dependencies = dependenciesOf(source)

				for (const reached of composedOperations(file, source, index)) {
					const at =
						dependencies.find(
							(dependency) =>
								dependency.name === reached ||
								`'${dependency.token}'` === reached,
						)?.offset ?? Math.max(source.indexOf(reached), 0)

					violations.push({
						file,
						line: lineOf(source, at),
						message: `a use-case reaching ${reached} — an operation never calls another; compose both in an orchestrator of the domain, or in a flow of domains/~orchestration when they are of two domains`,
						rule: 'ARC-LAY-9',
					})
				}
				continue
			}

			if (kind === 'flow' || kind === 'step') {
				for (const dependency of dependenciesOf(source)) {
					if (allowedInOrchestration(kind, dependency, index)) {
						continue
					}

					violations.push({
						file,
						line: lineOf(source, dependency.offset),
						message: `a ${kind} receiving ${described(dependency, index)} — ${kind === 'flow' ? "it composes the domains' operations and the steps, never another flow" : "it composes the domains' operations, never another step nor a flow"}; the read, the write, the rule or the provider belongs to an operation of the domain that owns it`,
						rule: 'ARC-LAY-9',
					})
				}
				continue
			}

			for (const dependency of dependenciesOf(source)) {
				const allowed = allowedInOrchestrator(dependency, index)

				if (allowed) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, dependency.offset),
					message: `an orchestrator receiving ${described(dependency, index)} — it composes use-cases only (and @turystack/saga, ClockService, ContextService); the read, the write or the effect belongs to a use-case it calls`,
					rule: 'ARC-LAY-9',
				})
			}
		}

		return conclude(
			'operation-composition',
			violations,
			operations.length,
			'operation(s)',
		)
	},
}

/**
 * `CTL-L1` — a route declares the schema it validates against.
 *
 * A route with no schema accepts whatever arrives and discovers the shape by
 * failing somewhere deeper, where the error no longer names the input.
 */
export const routeSchemas: Check = {
	id: 'route-schemas',
	rules: [
		'CTL-L1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const controllers = context.files.filter((file) =>
			file.endsWith('.controller.ts'),
		)
		let routes = 0

		for (const file of controllers) {
			const source = await context.read(file)

			for (const match of source.matchAll(/@Route\(\s*\{[\s\S]*?\}\s*\)/g)) {
				routes += 1
				const block = match[0]
				const method = /method:\s*'([A-Z]+)'/.exec(block)?.[1] ?? 'GET'
				const declaresBody = /(?:body|input|schema):/.test(block)

				const carriesBody = /^(?:POST|PUT|PATCH)$/.test(method)

				if (!carriesBody || declaresBody) {
					continue
				}

				// A handler that takes nothing from the request — "delete my
				// account", read off the session — has no input to validate.
				const after = source.slice((match.index ?? 0) + block.length)
				const signature = /^\s*(?:async\s+)?\w+\s*\(/.exec(after)
				const open = signature ? signature[0].length - 1 : -1
				const parameters =
					open === -1 ? '' : after.slice(open, closeOf(after, open) + 1)
				const takesInput =
					open === -1 || /@(?:Request|Body|Query|Param|Req)\b/.test(parameters)

				if (!takesInput) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, match.index ?? 0),
					message: `${method} route declares no request schema — an unvalidated body fails deeper, where the error no longer names the input`,
					rule: 'CTL-L1',
				})
			}
		}

		return conclude('route-schemas', violations, routes, 'route(s)')
	},
}

/**
 * `PRJ-3` — a shared artifact lives in `shared/`, not in the feature that
 * happened to need it first.
 *
 * The moment a second feature imports it, the first feature becomes a
 * dependency of the second for no reason anyone chose.
 *
 * The law is the backend's. In a web app a feature composes another one's
 * components and hooks on purpose, and what stays private is `STR-2`'s, read by
 * `gate:direct-imports`.
 */
export const sharedArtifactPlacement: Check = {
	id: 'shared-artifact-placement',
	rules: [
		'PRJ-3',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const apps = webApps(context)
		const features = context.files.filter((file) => {
			const feature = isFeature(file)
			const inApp = inWebApp(apps, file)

			return feature && !inApp
		})
		const featureOf = (file: string) => /features\/([^/]+)\//.exec(file)?.[1]

		for (const file of features) {
			const owner = featureOf(file)
			const source = await context.read(file)

			for (const match of source.matchAll(/from '([^']+)'/g)) {
				const reached = /features\/([^/]+)\//.exec(
					resolveImport(file, match[1]),
				)

				if (!reached || reached[1] === owner) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, match.index ?? 0),
					message: `imports from feature '${reached[1]}' — what two features share belongs in shared/, or the dependency is one nobody chose`,
					rule: 'PRJ-3',
				})
			}
		}

		return conclude(
			'shared-artifact-placement',
			violations,
			features.length,
			'feature file(s)',
		)
	},
}

/**
 * `PRJ-2` — a module is registered once.
 *
 * Registered twice, the container has two instances of something written to be
 * one, and the bug it produces is intermittent by construction.
 */
export const singleRegistration: Check = {
	id: 'single-registration',
	rules: [
		'PRJ-2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const modules = context.files.filter((file) => /\.module\.ts$/.test(file))
		const registrations = new Map<string, string[]>()

		for (const file of modules) {
			const source = await context.read(file)

			for (const match of source.matchAll(
				/(?:provide|register|bind)\(\s*([\w.]+)/g,
			)) {
				const token = match[1]
				registrations.set(token, [
					...(registrations.get(token) ?? []),
					file,
				])
			}
		}

		for (const [token, files] of registrations) {
			if (files.length < 2) {
				continue
			}

			violations.push({
				file: files[1],
				message: `${token} is registered in ${files.length} modules (${files.join(', ')}) — two instances of something written to be one`,
				rule: 'PRJ-2',
			})
		}

		return conclude(
			'single-registration',
			violations,
			modules.length,
			'module(s)',
		)
	},
}

/**
 * `PRJ-L1` (backend) / `STR-L1` (frontend) — the project extends the shared
 * config instead of restating it.
 *
 * A restated config drifts the day the shared one gains a rule, and the drift
 * is invisible: both files are valid, they just no longer agree. The finding
 * names the law of the package the config belongs to: a package that depends on
 * `@turystack/frontend-config` answers to the frontend skill's `STR-L1`, any
 * other to the backend skill's `PRJ-L1`.
 */
export const configExtends: Check = {
	id: 'config-extends',
	rules: [
		'PRJ-L1',
		'STR-L1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []

		// Only a package that *depends* on the shared config can extend it.
		// Without this the check fired on all thirty packages in the monorepo,
		// the config packages themselves included — a finding with no action
		// behind it, which is the kind that gets a gate switched off.
		const manifests = context.files.filter((file) =>
			/(?:^|\/)package\.json$/.test(file),
		)

		let consumes = false

		for (const file of manifests) {
			const manifest = await context.read(file)
			const dependsOnSharedConfig = /@turystack\/[\w-]*config/.test(manifest)

			if (dependsOnSharedConfig) {
				consumes = true
				break
			}
		}

		const configs = consumes
			? context.files.filter((file) => /(?:^|\/)biome\.jsonc?$/.test(file))
			: []

		for (const file of configs) {
			const source = await context.read(file)

			const extendsSharedConfig =
				/"extends"\s*:\s*\[[^\]]*@turystack\/[\w-]*config/.test(source)

			if (extendsSharedConfig) {
				continue
			}

			const manifest = file.replace(/biome\.jsonc?$/, 'package.json')
			const hasManifest = context.files.includes(manifest)
			let frontend = false

			if (hasManifest) {
				const manifestSource = await context.read(manifest)

				frontend = /@turystack\/frontend-config/.test(manifestSource)
			}

			violations.push({
				file,
				message:
					'does not extend @turystack/*-config — a restated config stops agreeing with the shared one the day it gains a rule',
				rule: frontend ? 'STR-L1' : 'PRJ-L1',
			})
		}

		return conclude(
			'config-extends',
			violations,
			configs.length,
			'config file(s)',
		)
	},
}

/**
 * `REP-9` — a migration declares its phase and how it comes back.
 *
 * A migration with no `down` is a deploy with no way out, and the moment you
 * need one is the moment nobody has time to write it.
 */
export const migrationShape: Check = {
	id: 'migration-shape',
	rules: [
		'REP-9',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const migrations = context.files.filter((file) =>
			/migrations?\/.*\.ts$/.test(file),
		)

		for (const file of migrations) {
			const source = await context.read(file)

			const canRevert = /\b(?:down|revert)\s*[(:=]/.test(source)

			if (!canRevert) {
				violations.push({
					file,
					message:
						'declares no down/revert — a migration with no way back is a deploy with no way out',
					rule: 'REP-9',
				})
			}
		}

		return conclude(
			'migration-shape',
			violations,
			migrations.length,
			'migration(s)',
		)
	},
}

/** `domains/<name>/` — the package a file belongs to. */
const DOMAIN_ROOT = /^(.*?(?:^|\/)domains\/[^/]+\/)/

/** A table declared in the database package, and whether it has `deleted_at`. */
export type DeclaredTable = {
	file: string
	line: number
	name: string
	softDeletable: boolean
}

/**
 * The tables a database schema file declares — `name: schema.table({…})`
 * inside `defineDatabaseSchema`, or Drizzle's own `pgTable('name', {…})` —
 * each with whether its columns include `deleted_at`.
 */
export function declaredTables(file: string, source: string): DeclaredTable[] {
	const { code } = scan(source)
	const tables: DeclaredTable[] = []
	const starts = [
		...[
			...code.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*[\w$]+\s*\.\s*table\s*\(/g),
		].map((match) => ({
			index: match.index ?? 0,
			name: match[1],
			open: (match.index ?? 0) + match[0].length - 1,
		})),
		...[
			...code.matchAll(/\b(?:pg|mysql|sqlite)Table\s*\(\s*(['"])/g),
		].map((match) => {
			const quote = (match.index ?? 0) + match[0].length - 1
			const close = source.indexOf(match[1], quote + 1)

			return {
				index: match.index ?? 0,
				name: source.slice(quote + 1, close),
				open: (match.index ?? 0) + match[0].indexOf('('),
			}
		}),
	]

	for (const start of starts) {
		let depth = 0
		let end = start.open

		for (; end < code.length; end += 1) {
			const isOpening = '([{'.includes(code[end])

			if (isOpening) {
				depth += 1
				continue
			}

			const isClosing = ')]}'.includes(code[end])

			if (isClosing) {
				depth -= 1

				if (depth === 0) {
					break
				}
			}
		}

		tables.push({
			file,
			line: lineOf(source, start.index),
			name: start.name,
			softDeletable: /\bdeleted_at\s*:/.test(code.slice(start.open, end)),
		})
	}

	return tables
}

/** A table a domain registers in `defineDatabaseTables`, and how. */
export type RegisteredTable = {
	file: string
	line: number
	name: string
	softDelete: boolean
}

/** The entries of every `defineDatabaseTables(schema, { … })` in a file. */
export function registeredTables(
	file: string,
	source: string,
): RegisteredTable[] {
	const { code } = scan(source)
	const registered: RegisteredTable[] = []

	for (const match of code.matchAll(/\bdefineDatabaseTables\s*\(/g)) {
		const open = (match.index ?? 0) + match[0].length - 1
		let depth = 0
		let brace = -1

		for (let at = open; at < code.length; at += 1) {
			const isOpening = '([{'.includes(code[at])

			if (isOpening) {
				depth += 1

				if (code[at] === '{' && depth === 2) {
					brace = at
					break
				}

				continue
			}

			const isClosing = ')]}'.includes(code[at])

			if (isClosing) {
				depth -= 1

				if (depth === 0) {
					break
				}
			}
		}

		if (brace === -1) {
			continue
		}

		for (const entry of objectEntriesOf(source, code, brace)) {
			if (!entry.key) {
				continue
			}

			const value = source.slice(entry.value[0], entry.value[1])

			registered.push({
				file,
				line: lineOf(source, entry.offset),
				name: entry.key,
				softDelete: /\bsoftDelete\s*:\s*['"]deleted_at['"]/.test(value),
			})
		}
	}

	return registered
}

/**
 * `REP-3` — a soft-deleted row is excluded by the repository, not by the caller.
 *
 * Left to the caller it is excluded in the queries someone remembered and
 * present in the ones they did not, which is how deleted records reappear in
 * exports and reports. `@turystack/nestjs-database` makes the exclusion
 * mechanical, but only for a table registered with `softDelete`: then every
 * read adds `deleted_at IS NULL` and `deleteById` is absent from the type.
 *
 * Two sources of `deleted_at`, read both. In a generated project the columns
 * live in the database package (`packages/database`, `defineDatabaseSchema`), and
 * each domain registers the tables it owns in `database.tables.ts`; every
 * soft-deletable table there must be registered, by some domain, with
 * `softDelete: 'deleted_at'`. An entity schema with `deleted_at` lives in its
 * domain (`domains/<domain>/src/…/<entity>.schema.ts`) and is counted against
 * that domain's registrations.
 */
export const softDeleteFilter: Check = {
	id: 'soft-delete-filter',
	rules: [
		'REP-3',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const typescript = context.files.filter((file) => {
			const isTypeScript = /\.ts$/.test(file)

			if (!isTypeScript) {
				return false
			}

			const isTestOrDeclaration = /\.(?:test|spec|d)\.ts$/.test(file)

			return !isTestOrDeclaration
		})
		const declared: DeclaredTable[] = []
		const registered: RegisteredTable[] = []
		const domainSchemas = new Map<string, string[]>()

		for (const file of typescript) {
			const source = await context.read(file)

			const declaresTables =
				/\bdefineDatabaseSchema\s*\(|\b(?:pg|mysql|sqlite)Table\s*\(/.test(
					source,
				)

			if (declaresTables) {
				declared.push(...declaredTables(file, source))
			}

			const registersTables = /\bdefineDatabaseTables\s*\(/.test(source)

			if (registersTables) {
				registered.push(...registeredTables(file, source))
			}

			let softDeletableEntity = /\.schema\.ts$/.test(file)

			if (softDeletableEntity) {
				softDeletableEntity = DOMAIN_ROOT.test(file)
			}

			if (softDeletableEntity) {
				const kind = operationKind(file.replace(/\.schema\.ts$/, '.ts'))

				softDeletableEntity = kind === undefined
			}

			if (softDeletableEntity) {
				const declaresDatabaseSchema = /\bdefineDatabaseSchema\s*\(/.test(
					source,
				)

				softDeletableEntity = !declaresDatabaseSchema
			}

			if (softDeletableEntity) {
				softDeletableEntity = /\bdeleted_at\s*:/.test(scan(source).code)
			}

			if (softDeletableEntity) {
				const domain = DOMAIN_ROOT.exec(file)?.[1] ?? ''

				domainSchemas.set(domain, [
					...(domainSchemas.get(domain) ?? []),
					file,
				])
			}
		}

		const softDeletable = declared.filter((table) => table.softDeletable)

		for (const table of softDeletable) {
			const registrations = registered.filter(
				(entry) => entry.name === table.name,
			)

			if (registrations.length === 0) {
				violations.push({
					file: table.file,
					line: table.line,
					message: `table \`${table.name}\` declares deleted_at and no domain registers it in defineDatabaseTables — with no \`softDelete: 'deleted_at'\` nothing filters its removed rows`,
					rule: 'REP-3',
				})
				continue
			}

			for (const registration of registrations) {
				if (registration.softDelete) {
					continue
				}

				violations.push({
					file: registration.file,
					line: registration.line,
					message: `registers \`${table.name}\` without \`softDelete: 'deleted_at'\`, and ${table.file}:${table.line} declares deleted_at — reads return removed rows and deleteById compiles`,
					rule: 'REP-3',
				})
			}
		}

		for (const [domain, files] of domainSchemas) {
			const count = registered.filter((entry) => {
				const insideDomain = entry.file.startsWith(domain)

				return insideDomain && entry.softDelete
			}).length

			if (count >= files.length) {
				continue
			}

			for (const file of files) {
				violations.push({
					file,
					message: `declares deleted_at, and the domain registers ${count} of ${files.length} soft-deleted table(s) with \`softDelete: 'deleted_at'\` in defineDatabaseTables — unregistered, reads return removed rows and deleteById compiles`,
					rule: 'REP-3',
				})
			}
		}

		return conclude(
			'soft-delete-filter',
			violations,
			softDeletable.length +
				[
					...domainSchemas.values(),
				].flat().length,
			'soft-deleted table(s) or row schema(s)',
		)
	},
}

/**
 * Where `DatabaseService` is refused: an operation and a delivery boundary.
 *
 * Its typed `raw`/`query` reach every table of every domain, so in a use-case
 * it is the one door `REP-10` (only your own domain's tables) cannot see
 * through, and in a controller or a handler it is the boundary reaching the
 * data layer `ARC-DEL-1` keeps out. What legitimately needs it is
 * infrastructure — the migrations and the schema in the database package, a
 * health probe, a cleanup or retention job — and none of those is an
 * operation; a boundary file is exempt only when its path names one of them.
 */
const BOUNDARY_FILE = /\.(?:controller|handler|subscriber|resolver)\.ts$/
const INFRASTRUCTURE_PATH =
	/(?:^|\/)(?:migrations?|drizzle|health|cleanup|retention|purge)[\w.-]*(?:\/|$)/

export function databaseServiceScope(
	file: string,
): 'boundary' | 'operation' | undefined {
	const isTestOrSupport = /\.(?:test|spec|mock|d)\.ts$/.test(file)

	if (isTestOrSupport) {
		return undefined
	}

	const isTypeScript = /\.ts$/.test(file)

	if (!isTypeScript) {
		return undefined
	}

	const insideOperation = isUnderOperations(file)

	if (insideOperation) {
		return 'operation'
	}

	const isBoundary = BOUNDARY_FILE.test(file)

	if (isBoundary) {
		const isInfrastructure = INFRASTRUCTURE_PATH.test(file)

		if (!isInfrastructure) {
			return 'boundary'
		}
	}

	return undefined
}

const DATABASE_PACKAGE = '@turystack/nestjs-database'
const DATABASE_SOURCE = /(?:^|\/)nestjs-database\//
const TEST_FILE = /\.(?:test|spec)\.tsx?$/
const escapeName = (name: string) => name.replace(/\$/g, '\\$')

/**
 * Every name a file gives `DatabaseService`.
 *
 * `names` are the bindings that *are* the class: the import under any alias,
 * and a local `type`/`const`/`class … extends`/`interface … extends`/`import =`
 * or destructuring alias of one, followed to a fixed point. `namespaces` are
 * the bindings of the package itself (`import * as ndb`, `import ndb =
 * require(…)`), through which the class is `ndb.DatabaseService`.
 */
function databaseServiceNames(
	source: string,
	scanned: Scanned,
): {
	declarations: {
		at: number
		name: string
	}[]
	names: Set<string>
	namespaces: Set<string>
	reference: () => string
} {
	const bindings = importsOf(source, scanned)
	const names = new Set([
		'DatabaseService',
		...bindings
			.filter((binding) => binding.imported === 'DatabaseService')
			.map((binding) => binding.local),
	])
	const namespaces = new Set(
		bindings
			.filter(
				(binding) =>
					binding.module === DATABASE_PACKAGE &&
					(binding.imported === '*' || binding.imported === 'default'),
			)
			.map((binding) => binding.local),
	)

	for (const match of scanned.code.matchAll(
		/\bimport\s+([\w$]+)\s*=\s*require\s*\(\s*(['"])/g,
	)) {
		const quote = (match.index ?? 0) + match[0].length - 1
		const literal = scanned.literals.find((item) => item.start === quote)

		const requiredModule = literal?.text.slice(1, -1)

		if (requiredModule === DATABASE_PACKAGE) {
			namespaces.add(match[1])
		}
	}

	const reference = () =>
		[
			...[
				...names,
			].map((name) => `(?<![\\w$.])${escapeName(name)}`),
			...[
				...namespaces,
			].map(
				(name) =>
					`(?<![\\w$.])${escapeName(name)}\\s*\\??\\.\\s*DatabaseService`,
			),
		].join('|')
	const declarations: {
		at: number
		name: string
	}[] = []
	let grew = true

	while (grew) {
		grew = false
		const ref = `(?:${reference()})(?![\\w$])`
		const namespace = [
			...namespaces,
		]
			.map((name) => escapeName(name))
			.join('|')
		const patterns: [
			RegExp,
			Set<string>,
		][] = [
			[
				new RegExp(
					`\\b(?:type|const|let|var|class|interface|import)\\s+([\\w$]+)\\s*(?:<[^=\\n]*?>)?\\s*(?::[^=\\n]*)?(?:=|\\bextends\\b)\\s*(?:typeof\\s+)?${ref}`,
					'g',
				),
				names,
			],
			[
				/\b(?:const|let|var)\s*\{[^}]*?\bDatabaseService\s*:\s*([\w$]+)[^}]*\}\s*=/g,
				names,
			],
		]

		if (namespace) {
			patterns.push([
				new RegExp(
					`\\b(?:const|let|var|import)\\s+([\\w$]+)\\s*(?::[^=\\n]*)?=\\s*(?<![\\w$.])(?:${namespace})(?![\\w$.])`,
					'g',
				),
				namespaces,
			])
		}

		for (const [pattern, into] of patterns) {
			for (const match of scanned.code.matchAll(pattern)) {
				const knownName = names.has(match[1])

				if (knownName) {
					continue
				}

				const knownNamespace = namespaces.has(match[1])

				if (knownNamespace) {
					continue
				}

				into.add(match[1])
				declarations.push({
					at: match.index ?? 0,
					name: match[1],
				})
				grew = true
			}
		}
	}

	return {
		declarations,
		names,
		namespaces,
		reference,
	}
}

/** The offsets of the file's `import … from` and `export … from` statements. */
function moduleStatements(code: string): [
	number,
	number,
][] {
	return [
		...code.matchAll(/(^|[;\n])\s*import\b[\s\S]*?\bfrom\s*['"][^'"\n]*['"]/g),
		...code.matchAll(
			/(^|[;\n])\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*['"][^'"\n]*['"]/g,
		),
	].map((match) => [
		match.index ?? 0,
		(match.index ?? 0) + match[0].length,
	])
}

/**
 * Where an operation or a boundary names `DatabaseService` in code.
 *
 * Under any import alias, through the package namespace (`ndb.DatabaseService`
 * after `import * as ndb`), and as any member or key named `DatabaseService`
 * (`(await import(…)).DatabaseService`, `ndb['DatabaseService']`) — in a file
 * that may not touch the class, a property of that name is the class.
 */
export function databaseServiceUse(source: string): number | undefined {
	const scanned = scan(source)
	const { reference } = databaseServiceNames(source, scanned)
	const statements = moduleStatements(scanned.code)
	const inStatement = (at: number) =>
		statements.some(([from, to]) => at >= from && at < to)
	const hits = [
		...scanned.code.matchAll(
			new RegExp(`(?:${reference()}|\\.\\s*DatabaseService)(?![\\w$])`, 'g'),
		),
	].map((match) => match.index ?? 0)
	const keys = scanned.literals
		.filter((literal) => /^['"`]DatabaseService['"`]$/.test(literal.text))
		.map((literal) => literal.start)
	const outside = [
		...hits,
		...keys,
	]
		.filter((at) => !inStatement(at))
		.sort((left, right) => left - right)

	return outside[0] ?? hits.sort((left, right) => left - right)[0]
}

/**
 * Where a file hands `DatabaseService` on under another door.
 *
 * `export { DatabaseService as Db }`, `export * from '@turystack/nestjs-database'`,
 * `export type Db = DatabaseService`, `export class Db extends ndb.DatabaseService`,
 * `export default DatabaseService`: each one lets an operation import the class
 * under a name and from a path the operation-side check never sees. Following
 * the alias into the operation would need the project's module resolution —
 * `@/` paths, workspace package names, barrels, `.js`→`.ts` — and every gap in
 * that resolver is a silent pass. Refusing the re-export is one hop, read from
 * the file itself: no chain can start without one.
 */
export function databaseServiceExport(source: string): number | undefined {
	const scanned = scan(source)
	const { code, literals } = scanned
	const { declarations, names, namespaces, reference } = databaseServiceNames(
		source,
		scanned,
	)
	const found: number[] = []

	for (const match of code.matchAll(
		/(^|[;\n])\s*export\s+(?:type\s+)?(\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(['"])/g,
	)) {
		const at = (match.index ?? 0) + match[0].indexOf('export')
		const quote = (match.index ?? 0) + match[0].length - 1
		const module = literals
			.find((item) => item.start === quote)
			?.text.slice(1, -1)
		const clause = match[2]

		const isNamespaceExport = clause.startsWith('*')

		if (isNamespaceExport) {
			if (module === DATABASE_PACKAGE) {
				found.push(at)
			}

			continue
		}

		const sources = clause
			.slice(1, -1)
			.split(',')
			.map((part) => /^\s*(?:type\s+)?([\w$]+)/.exec(part)?.[1])

		const reexportsDatabaseService = sources.includes('DatabaseService')

		if (reexportsDatabaseService) {
			found.push(at)
		}
	}

	for (const match of code.matchAll(
		/(^|[;\n])\s*export\s+(?:type\s+)?\{([^}]*)\}(?!\s*from\b)/g,
	)) {
		const locals = match[2]
			.split(',')
			.map((part) => /^\s*(?:type\s+)?([\w$]+)/.exec(part)?.[1])

		const exportsDatabaseName = locals.some((local) => {
			if (local === undefined) {
				return false
			}

			const knownName = names.has(local)

			if (knownName) {
				return true
			}

			return namespaces.has(local)
		})

		if (exportsDatabaseName) {
			found.push((match.index ?? 0) + match[0].indexOf('export'))
		}
	}

	for (const declaration of declarations) {
		const line = code.slice(
			code.lastIndexOf('\n', declaration.at) + 1,
			declaration.at,
		)

		const exported =
			/\bexport\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?$/.test(line)

		if (exported) {
			found.push(declaration.at)
		}
	}

	for (const match of code.matchAll(
		new RegExp(
			`\\bexport\\s*(?:default\\b|=)\\s*(?:${[
				reference(),
				...[
					...namespaces,
				].map((name) => `(?<![\\w$.])${escapeName(name)}`),
			].join('|')})(?![\\w$.])`,
			'g',
		),
	)) {
		found.push(match.index ?? 0)
	}

	return found.sort((left, right) => left - right)[0]
}

/**
 * `REP-10` · `ARC-DEL-1` — `DatabaseService` stays in infrastructure.
 *
 * Refused in `use-cases/**`, `orchestrators/**`, controllers and background
 * handlers (`*.controller.ts`, `*.handler.ts`, `*.subscriber.ts`,
 * `*.resolver.ts`), under any alias or namespace. Allowed everywhere else —
 * the database package with its migrations, and a boundary whose path names a
 * health probe or a cleanup/retention job — but never re-exported: a project
 * file that hands the class on under another name or path is the door around
 * the operation-side check. An operation reads and writes through the table's
 * repository (`@InjectRepository('order')`), which is scoped to one table.
 */
export const databaseServiceScopeCheck: Check = {
	id: 'database-service-scope',
	rules: [
		'REP-10',
		'ARC-DEL-1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter(
			(file) => databaseServiceScope(file) !== undefined,
		)
		const exporters = context.files.filter((file) => {
			const isTypeScript = /\.(?:ts|tsx|mts|cts)$/.test(file)

			if (!isTypeScript) {
				return false
			}

			const scope = databaseServiceScope(file)

			if (scope !== undefined) {
				return false
			}

			const isTest = TEST_FILE.test(file)

			if (isTest) {
				return false
			}

			const isDatabaseSource = DATABASE_SOURCE.test(file)

			return !isDatabaseSource
		})
		let mentioning = 0

		for (const file of files) {
			const source = await context.read(file)
			const at = databaseServiceUse(source)

			if (at === undefined) {
				continue
			}

			const operation = databaseServiceScope(file) === 'operation'

			violations.push({
				file,
				line: lineOf(source, at),
				message: operation
					? "an operation reaching DatabaseService — its raw/query reach every domain's tables; inject the table's repository (@InjectRepository('t')), scoped to this domain"
					: 'a boundary reaching DatabaseService — the controller or handler calls the use-case that owns the read or the write; DatabaseService is for migrations, health and cleanup jobs',
				rule: operation ? 'REP-10' : 'ARC-DEL-1',
			})
		}

		for (const file of exporters) {
			const source = await context.read(file)

			const mentionsService = source.includes('DatabaseService')

			if (!mentionsService) {
				const mentionsPackage = source.includes(DATABASE_PACKAGE)

				if (!mentionsPackage) {
					continue
				}
			}

			mentioning += 1
			const at = databaseServiceExport(source)

			if (at === undefined) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, at),
				message: `re-exports DatabaseService under another name or path — an operation importing it from here walks past this gate; import it from ${DATABASE_PACKAGE} where it is used, and only in infrastructure`,
				rule: 'REP-10',
			})
		}

		return conclude(
			'database-service-scope',
			violations,
			files.length + mentioning,
			'operation or boundary file(s) and other file(s) naming the database package',
		)
	},
}

export const BACKEND_STRUCTURE_CHECKS: Check[] = [
	adapterImports,
	adapterStructure,
	configExtends,
	databaseServiceScopeCheck,
	entityDecorator,
	fileRoles,
	migrationShape,
	noBusinessVerbInRepository,
	operationComposition,
	routeSchemas,
	schemaMetadata,
	sharedArtifactPlacement,
	singleRegistration,
	softDeleteFilter,
	useCaseShape,
]
