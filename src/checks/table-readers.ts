import type { Check, CheckContext, Violation } from '@/types.js'

import { dependenciesOf, operationKind } from '@/checks/backend-structure.js'
import { conclude, lineOf } from '@/checks/conclude.js'
import { isProjectSource, isTestFile } from '@/checks/project-source.js'
import {
	classesOf,
	closeOf,
	objectEntries,
	scan,
	splitTopLevel,
} from '@/checks/source.js'

/**
 * `REP-13` — a table read by more than one audience declares its `readers`;
 * `ENT-11` — an entity holds no visibility check (`checkIfReadableBy`).
 *
 * Which rows each kind of reader sees is declared once, beside the table
 * (`defineReaders` of `@turystack/nestjs-database`, registered as
 * `defineDatabaseTables(schema, { <table>: { readers } })`), and the
 * repository ANDs it into every read. A table two audiences reach with no
 * `readers` leaves that filter to each use-case — the copy that drifts, and
 * the row of another organization that comes back. And once the repository
 * filters, a `checkIfReadableBy` left on an entity is a second, older answer
 * to the same question.
 *
 * How a table is reached is traced, not guessed:
 *
 * - the audience is the controller's folder,
 *   `apps/<app>/src/controllers/<audience>/…/<resource>.controller.ts`;
 * - what the controller injects is resolved through its imports to an
 *   operation class of a domain (`<domain>/src/use-cases|orchestrators/…`, the
 *   domain read from the package name when the import names one); an
 *   orchestrator is followed to the operations it injects, and a `*_PORT` to
 *   the operations its binding names (`useExisting`, or the `inject` list of a
 *   `useFactory`), as far as they go;
 * - a use-case reaches the tables of its `@InjectRepository('<table>')`; a
 *   controller that injects a repository reaches it directly;
 * - the tables are the keys of each `defineDatabaseTables(…, { … })` of
 *   `domains/<domain>/src/database.tables.ts`; one whose options have no
 *   `readers` key and that two or more audiences reach is the finding, on its
 *   line, naming the audiences and one controller of each.
 *
 * The limits, written down: a table named by anything but a string literal
 * (`@InjectRepository(TABLE)`), an operation reached through `ModuleRef` or a
 * string token, a port bound with `useClass`/`useValue` (an adapter) and a
 * handler of `apps/workers` (it reads as `system`, no audience) are not
 * followed, so the finding is a floor, never a ceiling. Every audience folder
 * counts, `webhooks` and `auth` included.
 *
 * `ENT-11` reads every `domains/*\/src/entities/**\/*.entity.ts` (tests aside)
 * for a `checkIfReadableBy` in code — declared or called.
 */

const ID = 'table-readers'
const READERS_RULE = 'REP-13'
const ENTITY_RULE = 'ENT-11'

const CONTROLLER =
	/^apps\/[^/]+\/src\/controllers\/([^/]+)\/.+\.controller\.ts$/
const TABLES_FILE = /^domains\/([^/]+)\/src\/database\.tables\.ts$/
const DOMAIN_SOURCE = /^domains\/([^/]+)\/src\//
const PACKAGE_FILE = /^domains\/([^/]+)\/package\.json$/
const ENTITY_FILE = /^domains\/[^/]+\/src\/entities\/.+\.entity\.ts$/
const INJECT_REPOSITORY = /@InjectRepository\s*\(\s*(['"])([\w-]+)\1\s*\)/g
const READABLE_CHECK = /\bcheckIfReadableBy\b/g
const DEFINE_TABLES = /\bdefineDatabaseTables\s*\(/g
const PROVIDE_PORT =
	/\bprovide\s*:\s*(?:[\w$]+\s*\.\s*)?([A-Z][A-Z0-9_]*_PORT)\b/g

type Operation = {
	domain: string
	file: string
	/** What the class injects, by resolved name. */
	reaches: {
		module?: string
		name: string
	}[]
	tables: string[]
}

type Table = {
	domain: string
	file: string
	hasReaders: boolean
	line: number
}

/** Each table a `defineDatabaseTables(…, { … })` registers, and whether it declares `readers`. */
export function tablesOf(source: string): {
	hasReaders: boolean
	name: string
	offset: number
}[] {
	const { code } = scan(source)
	const found: {
		hasReaders: boolean
		name: string
		offset: number
	}[] = []

	for (const match of code.matchAll(DEFINE_TABLES)) {
		const open = match.index + match[0].length - 1
		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		const [, second] = splitTopLevel(code, open + 1, close)

		if (!second) {
			continue
		}

		const brace = code.indexOf('{', second[0])

		if (brace === -1 || brace >= second[1]) {
			continue
		}

		for (const entry of objectEntries(source, code, brace)) {
			if (entry.key === undefined) {
				continue
			}

			const optionsOpen = code.indexOf('{', entry.value[0])
			const hasObject = optionsOpen !== -1 && optionsOpen < entry.value[1]
			const hasReaders = hasObject
				? objectEntries(source, code, optionsOpen).some(
						(option) => option.key === 'readers',
					)
				: false

			found.push({
				hasReaders,
				name: entry.key,
				offset: entry.offset,
			})
		}
	}

	return found
}

/** The tables a class injects by `@InjectRepository('<table>')`, in code. */
export function repositoriesOf(source: string): string[] {
	const { code } = scan(source)

	return [
		...source.matchAll(INJECT_REPOSITORY),
	]
		.filter((match) => code[match.index] === '@')
		.map((match) => match[2])
}

/** Port token → the operation names its binding points at. */
function portBindings(source: string): Map<string, string[]> {
	const { code } = scan(source)
	const bindings = new Map<string, string[]>()

	for (const match of code.matchAll(PROVIDE_PORT)) {
		const at = match.index
		let depth = 0
		let open = -1

		for (let index = at; index >= 0; index -= 1) {
			if (code[index] === '}') {
				depth += 1
			} else if (code[index] === '{') {
				if (depth === 0) {
					open = index
					break
				}

				depth -= 1
			}
		}

		const close = open === -1 ? -1 : closeOf(code, open)

		if (close === -1) {
			continue
		}

		const provider = code.slice(open, close)
		const names = [
			...[
				...provider.matchAll(/\buseExisting\s*:\s*([\w$]+)/g),
			].map((found) => found[1]),
			...[
				...provider.matchAll(/\binject\s*:\s*\[([^\]]*)\]/g),
			].flatMap((found) => found[1].match(/[A-Za-z_$][\w$]*/g) ?? []),
		]
		const token = match[1]

		bindings.set(token, [
			...(bindings.get(token) ?? []),
			...names,
		])
	}

	return bindings
}

export const tableReaders: Check = {
	id: 'table-readers',
	rules: [
		READERS_RULE,
		ENTITY_RULE,
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const sources = context.files.filter(
			(file) => isProjectSource(context, file) && !isTestFile(file),
		)

		// The domain package names, so `@acme/partner` reads as `partner`.
		const domainOfPackage = new Map<string, string>()

		for (const file of context.files) {
			const domain = PACKAGE_FILE.exec(file)?.[1]

			if (!domain) {
				continue
			}

			try {
				const name = (
					JSON.parse(await context.read(file)) as {
						name?: unknown
					}
				).name

				if (typeof name === 'string') {
					domainOfPackage.set(name, domain)
				}
			} catch {
				// A manifest that is not JSON names no package.
			}
		}

		const tables = new Map<string, Table>()
		const operations = new Map<string, Operation[]>()
		const ports = new Map<string, string[]>()
		let entities = 0

		for (const file of sources) {
			const tablesFile = TABLES_FILE.exec(file)
			const domain = DOMAIN_SOURCE.exec(file)?.[1]
			const kind = operationKind(file)
			const isEntity = ENTITY_FILE.test(file)
			const mayBind = /^(?:apps|domains)\/[^/]+\/src\//.test(file)

			if (!tablesFile && !kind && !isEntity && !mayBind) {
				continue
			}

			const source = await context.read(file)

			if (tablesFile) {
				for (const table of tablesOf(source)) {
					tables.set(table.name, {
						domain: tablesFile[1],
						file,
						hasReaders: table.hasReaders,
						line: lineOf(source, table.offset),
					})
				}
			}

			if (mayBind && source.includes('_PORT')) {
				for (const [token, names] of portBindings(source)) {
					ports.set(token, [
						...(ports.get(token) ?? []),
						...names,
					])
				}
			}

			if (isEntity) {
				entities += 1

				const { code } = scan(source)

				for (const match of code.matchAll(READABLE_CHECK)) {
					violations.push({
						file,
						line: lineOf(source, match.index),
						message:
							"checkIfReadableBy on an entity — who may see a row is the table's `readers` (defineReaders, registered in defineDatabaseTables), applied by the repository to every read; the entity keeps only business rules. Remove it and pass the reader as the repository option: findFirstOrThrow({ reader: options.reader, where })",
						rule: ENTITY_RULE,
					})
				}
			}

			if (kind && domain) {
				const used = repositoriesOf(source)
				const reaches = dependenciesOf(source).flatMap((dependency) =>
					dependency.name
						? [
								{
									module: dependency.module,
									name: dependency.name,
								},
							]
						: [],
				)

				for (const info of classesOf(source)) {
					operations.set(info.name, [
						...(operations.get(info.name) ?? []),
						{
							domain,
							file,
							reaches,
							tables: used,
						},
					])
				}
			}
		}

		const resolveOperation = (
			name: string,
			module: string | undefined,
			fromDomain: string | undefined,
		): Operation[] => {
			const candidates = operations.get(name) ?? []
			const packageDomain = module ? domainOfPackage.get(module) : undefined
			const domain =
				packageDomain ??
				(module?.startsWith('@/') || module?.startsWith('.')
					? fromDomain
					: undefined)

			if (domain === undefined || candidates.length <= 1) {
				return candidates
			}

			return candidates.filter((candidate) => candidate.domain === domain)
		}

		const tablesReachedBy = (
			start: {
				module?: string
				name: string
			}[],
			fromDomain: string | undefined,
		): Set<string> => {
			const reached = new Set<string>()
			const seen = new Set<Operation>()
			const seenPorts = new Set<string>()
			const queue = start.map((item) => ({
				...item,
				fromDomain,
			}))

			while (queue.length > 0) {
				const next = queue.shift()

				if (!next) {
					break
				}

				const bound = ports.get(next.name)

				if (bound) {
					if (seenPorts.has(next.name)) {
						continue
					}

					seenPorts.add(next.name)
					queue.push(
						...bound.map((name) => ({
							fromDomain: undefined,
							module: undefined,
							name,
						})),
					)
					continue
				}

				for (const operation of resolveOperation(
					next.name,
					next.module,
					next.fromDomain,
				)) {
					if (seen.has(operation)) {
						continue
					}

					seen.add(operation)

					for (const table of operation.tables) {
						reached.add(table)
					}

					queue.push(
						...operation.reaches.map((item) => ({
							...item,
							fromDomain: operation.domain,
						})),
					)
				}
			}

			return reached
		}

		// table → audience → the first controller that reaches it.
		const audiencesOf = new Map<string, Map<string, string>>()
		let controllers = 0

		for (const file of sources) {
			const audience = CONTROLLER.exec(file)?.[1]

			if (!audience) {
				continue
			}

			controllers += 1

			const source = await context.read(file)
			const direct = repositoriesOf(source)
			const reached = tablesReachedBy(
				dependenciesOf(source).flatMap((dependency) =>
					dependency.name
						? [
								{
									module: dependency.module,
									name: dependency.name,
								},
							]
						: [],
				),
				undefined,
			)

			for (const table of [
				...direct,
				...reached,
			]) {
				const byAudience = audiencesOf.get(table) ?? new Map<string, string>()

				if (!byAudience.has(audience)) {
					byAudience.set(audience, file)
				}

				audiencesOf.set(table, byAudience)
			}
		}

		for (const [name, table] of [
			...tables,
		].sort(([left], [right]) => left.localeCompare(right))) {
			const byAudience = audiencesOf.get(name)

			if (table.hasReaders || !byAudience || byAudience.size < 2) {
				continue
			}

			const reach = [
				...byAudience,
			]
				.sort(([left], [right]) => left.localeCompare(right))
				.map(([audience, controller]) => `${audience} (${controller})`)
				.join(', ')

			violations.push({
				file: table.file,
				line: table.line,
				message: `table \`${name}\` is reached by ${byAudience.size} audiences — ${reach} — and declares no \`readers\`: declare which rows each reader sees once, beside the schema (defineReaders(${name}, { team, person, public, operator, system })), and register it here: ${name}: { entity, readers }`,
				rule: READERS_RULE,
			})
		}

		return conclude(
			ID,
			violations,
			tables.size + entities,
			'table(s) and entity file(s)',
			` · ${controllers} controller(s) traced`,
		)
	},
}
