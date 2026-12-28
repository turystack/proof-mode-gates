import { posix } from 'node:path'

import type { Check, CheckContext, Violation } from '@/types.js'

import { portProvidersOf } from '@/checks/backend-boundaries.js'
import { conclude, lineOf } from '@/checks/conclude.js'
import {
	isOrchestration,
	ORCHESTRATION_ROOT,
} from '@/checks/operation-files.js'
import { operationGraph, operationNodes } from '@/checks/operation-graph.js'
import { manifestOf } from '@/checks/project-root.js'
import { isProjectSource, isTestFile } from '@/checks/project-source.js'
import { importsOf, scan } from '@/checks/source.js'

/**
 * What crosses domains: `domains/~orchestration`, its flows and its steps.
 *
 * A domain knows nothing of another. An operation that needs two of them is a
 * flow, which calls each domain's operation and hands the fact of one to the
 * other; a step is the piece two flows share. Who may receive what inside a
 * flow or a step is `gate:operation-composition`'s; here is what keeps a
 * domain from reaching around, and the package from growing a domain of its
 * own.
 */

const DOMAIN_MANIFEST = /^domains\/([^/]+)\/package\.json$/
const DOMAIN_SOURCE = /^domains\/([^/]+)\/src\//
const OPERATION_NAME = /(?:UseCase|Orchestrator)$/
const DYNAMIC_IMPORT = /\bimport\s*\(\s*['"]([^'"]+)['"]/g
const TEST_SUPPORT = /\/src\/support\/test\//

/** The folder of `domains/` each package name belongs to. */
async function domainsByPackage(
	context: CheckContext,
): Promise<Map<string, string>> {
	const domains = new Map<string, string>()

	for (const file of context.files) {
		const folder = DOMAIN_MANIFEST.exec(file)?.[1]

		if (folder) {
			const manifest = await manifestOf(context, `domains/${folder}`)
			const name = manifest?.name

			if (typeof name === 'string') {
				domains.set(name, folder)
			}
		}
	}

	return domains
}

/** The folder of `domains/` a module of a file is in: by package, a subpath of it, or a path. */
function domainOfModule(
	domains: ReadonlyMap<string, string>,
	file: string,
	module: string,
): string | undefined {
	if (module.startsWith('.')) {
		return /^domains\/([^/]+)\//.exec(
			posix.join(posix.dirname(file), module),
		)?.[1]
	}

	return [
		...domains,
	].find(([name]) => module === name || module.startsWith(`${name}/`))?.[1]
}

/**
 * The names a file takes of a namespace: `billing.GetPlanUseCase` of
 * `import * as billing`, or of what a dynamic `import()` answers.
 */
function namesTaken(code: string, local: string): string[] {
	return [
		...code.matchAll(
			new RegExp(`\\b${local.replaceAll('$', '\\$')}\\s*\\.\\s*(\\w+)`, 'g'),
		),
	].map(([, name]) => name ?? '')
}

/**
 * `ARC-LAY-4` — a domain never reaches another domain's operation.
 *
 * Read: every import of a domain's source (tests and `support/test/` aside),
 * types included, from another package of `domains/`: by its name, a subpath, a
 * path, `* as` or a dynamic `import()`. A name ending in
 * `UseCase` or `Orchestrator` is a finding, and so is anything of
 * `~orchestration`, which sits above the domains. What a domain does take from
 * another is what describes a row: its schema, its types, its catalogue.
 */
export const domainNoOtherOperation: Check = {
	id: 'domain-no-other-operation',
	rules: [
		'ARC-LAY-4',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const domains = await domainsByPackage(context)
		const files = context.files.filter(
			(file) =>
				DOMAIN_SOURCE.test(file) &&
				!isOrchestration(file) &&
				isProjectSource(context, file) &&
				!isTestFile(file) &&
				!TEST_SUPPORT.test(file),
		)

		for (const file of files) {
			const own = DOMAIN_SOURCE.exec(file)?.[1]
			const source = await context.read(file)

			const scanned = scan(source)
			const taken = importsOf(source, scanned).flatMap((binding) =>
				binding.imported === '*'
					? [
							'*',
							...namesTaken(scanned.code, binding.local),
						].map((name) => ({
							module: binding.module,
							name,
						}))
					: [
							{
								module: binding.module,
								name: binding.imported,
							},
						],
			)
			const awaited = [
				...source.matchAll(DYNAMIC_IMPORT),
			].flatMap((match) =>
				scanned.code[match.index ?? 0] === 'i'
					? [
							...scanned.code.matchAll(/\b\w+(?:UseCase|Orchestrator)\b/g),
						].map(([name]) => ({
							module: match[1] ?? '',
							name,
						}))
					: [],
			)
			const reported = new Set<string>()

			for (const { module, name } of [
				...taken,
				...awaited,
			]) {
				const other = domainOfModule(domains, file, module)
				const isForeign = other !== undefined && other !== own
				const isAbove = other === '~orchestration'
				const isOperation = OPERATION_NAME.test(name)

				if (
					!isForeign ||
					(!isAbove && !isOperation) ||
					reported.has(`${module} ${name}`) ||
					(isAbove && reported.has(module))
				) {
					continue
				}

				reported.add(isAbove ? module : `${module} ${name}`)
				violations.push({
					file,
					line: lineOf(source, source.indexOf(module)),
					message: isAbove
						? `imports ${name} of ${module} — the package composes the domains, so no domain imports it; an app calls the flow`
						: `imports ${name} of ${other} — a domain never calls another; the action is a flow of ${ORCHESTRATION_ROOT}src/flows/, which calls both and hands this operation the fact it needs in its input`,
					rule: 'ARC-LAY-4',
				})
			}
		}

		return conclude(
			'domain-no-other-operation',
			violations,
			files.length,
			'domain file(s)',
		)
	},
}

/** What `domains/~orchestration/src` holds besides `flows/` and `steps/`. */
const COMPOSITION_FILE =
	/^(?:index\.ts|(?:flows|steps)\/.+|support\/(?:test\/.+|[^/]+\.providers\.ts))$/

/** A table, a row or a provider reached from the code. */
const OWNED_BY_A_DOMAIN = [
	{
		pattern: /@InjectRepository\s*\(|\bRepository\s*</g,
		what: "a table's repository",
	},
	{
		pattern: /\bdefineDatabase(?:Tables|Schema)\s*\(/g,
		what: 'a table',
	},
	{
		pattern: /@Inject\s*\(\s*(?:[\w$]+\s*\.\s*)?[A-Z][A-Z0-9_]*_PORT\s*\)/g,
		what: 'a port',
	},
]

/**
 * `UC-16` — `domains/~orchestration` only composes.
 *
 * No table, entity, port, adapter, use-case, topic or helper: each is a
 * domain's, and the package that crosses every domain is where an ownerless
 * rule would settle first. Its `src/` holds `flows/`, `steps/`, the barrel and
 * the providers list (`support/<name>.providers.ts`), with `support/test/` for
 * its tests.
 */
export const orchestrationOnlyComposes: Check = {
	id: 'orchestration-only-composes',
	rules: [
		'UC-16',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const root = `${ORCHESTRATION_ROOT}src/`
		const files = context.files.filter((file) => file.startsWith(root))

		for (const file of files) {
			if (!COMPOSITION_FILE.test(file.slice(root.length))) {
				violations.push({
					file,
					message:
						'not a flow nor a step — domains/~orchestration only composes; a table, an entity, a rule, a port or a notification belongs to the domain that owns it',
					rule: 'UC-16',
				})
				continue
			}

			if (isTestFile(file) || TEST_SUPPORT.test(file)) {
				continue
			}

			const source = await context.read(file)
			const { code } = scan(source)

			for (const { pattern, what } of OWNED_BY_A_DOMAIN) {
				for (const match of code.matchAll(pattern)) {
					violations.push({
						file,
						line: lineOf(source, match.index ?? 0),
						message: `reaches ${what} — a flow and a step call the operations of the domain that owns it`,
						rule: 'UC-16',
					})
				}
			}
		}

		return conclude(
			'orchestration-only-composes',
			violations,
			files.length,
			'~orchestration file(s)',
		)
	},
}

/**
 * `UC-15` — a step is born at its second use.
 *
 * Every step is received by two flows or more. With one, it is a piece of that
 * flow read in another file; with none, it is dead code.
 */
export const stepReused: Check = {
	id: 'step-reused',
	rules: [
		'UC-15',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const operations = [
			...(await operationGraph(context)).values(),
		]
		const steps = operations.filter(({ kind }) => kind === 'step')

		for (const step of steps) {
			const flows = operations.filter(
				({ kind, receives }) => kind === 'flow' && receives.includes(step.name),
			)

			if (flows.length >= 2) {
				continue
			}

			violations.push({
				file: step.file,
				message:
					flows.length === 1
						? `${step.name} is used by ${flows[0].name} alone — a step is born at its second use; until then its lines belong to the flow`
						: `${step.name} is used by no flow — delete it`,
				rule: 'UC-15',
			})
		}

		return conclude('step-reused', violations, steps.length, 'step(s)')
	},
}

const DOMAIN_FOLDER = /^domains\/([^/]+)\//

/** A place that names an operation, and the domain it takes it from. */
type Caller = {
	domain: string | undefined
	folder: string
}

/** Where a call that keeps an operation alive is written. */
const CALLER = /^(?:apps|domains|packages)\/[^/]+\/src\/.+\.tsx?$/
const LISTING =
	/(?:^|\/)index\.ts$|\.providers\.ts$|^domains\/.+\.module\.ts$|\/support\/test\//

/**
 * `UC-17` — an operation has a caller.
 *
 * A use-case, an orchestrator or a flow nobody calls is code its tests keep
 * alive: it grows, it is refactored with the rest, and nothing a person does
 * reaches it. A caller names the class outside its own folder: a controller, a
 * handler, another operation, a seed,
 * an app's module or its test audience. A barrel, a domain's module, a providers list and
 * a test only list or exercise it, and are not one; a provider of a `*_PORT`
 * that hands the operation over does call it (`gate:port-external` refuses it). A step's callers are
 * `gate:step-reused`'s. Two domains may name an operation alike: a call then
 * counts for the one the caller imports, or the one of its own domain.
 */
export const operationCalled: Check = {
	id: 'operation-called',
	rules: [
		'UC-17',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const operations = (await operationNodes(context)).filter(
			({ kind }) => kind !== 'step',
		)
		const domains = await domainsByPackage(context)
		const callers = new Map<string, Caller[]>()

		if (operations.length > 0) {
			const files = context.files.filter(
				(file) => CALLER.test(file) && !isTestFile(file),
			)

			for (const file of files) {
				const folder = file.slice(0, file.lastIndexOf('/'))
				const source = await context.read(file)
				const scanned = scan(source)
				const { code } = scanned
				const imported = new Map(
					importsOf(source, scanned).map((binding) => [
						binding.imported,
						domainOfModule(domains, file, binding.module),
					]),
				)
				const calls = LISTING.test(file) ? portProvidersOf(code) : code

				for (const [name] of calls.matchAll(
					/\b[A-Z]\w*(?:UseCase|Orchestrator|Flow)\b/g,
				)) {
					callers.set(name, [
						...(callers.get(name) ?? []),
						{
							domain: imported.get(name) ?? DOMAIN_FOLDER.exec(file)?.[1],
							folder,
						},
					])
				}
			}
		}

		for (const { file, name } of operations) {
			const folder = file.slice(0, file.lastIndexOf('/'))
			const isAmbiguous =
				operations.filter((operation) => operation.name === name).length > 1
			const called = (callers.get(name) ?? []).some(
				(caller) =>
					caller.folder !== folder &&
					(!isAmbiguous || caller.domain === DOMAIN_FOLDER.exec(file)?.[1]),
			)

			if (!called) {
				violations.push({
					file,
					message: `no route, handler or operation calls ${name} — what only its tests reach is dead code: delete it, or write the route that should call it`,
					rule: 'UC-17',
				})
			}
		}

		return conclude(
			'operation-called',
			violations,
			operations.length,
			'operation(s)',
		)
	},
}

export const ORCHESTRATION_CHECKS: Check[] = [
	domainNoOtherOperation,
	operationCalled,
	orchestrationOnlyComposes,
	stepReused,
]
