import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'
import { OPERATION_SUFFIX, operationTreeOf } from '@/checks/operation-files.js'
import { isProjectSource } from '@/checks/project-source.js'
import { scan } from '@/checks/source.js'

/** The verbs of the table: one per intention, in a use-case and an orchestrator alike. */
export const TABLE_VERBS = [
	'Change',
	'Create',
	'Delete',
	'Find',
	'Get',
	'List',
	'Update',
] as const

/** The domain verbs of a lifecycle a use-case may take (`04-use-cases.md` › Naming). */
export const LIFECYCLE_VERBS = [
	'Claim',
	'Complete',
	'Consume',
	'Lock',
	'Renew',
	'Reset',
	'Revoke',
	'Rotate',
	'Verify',
] as const

/**
 * Synonyms of a row of the table (`04-use-cases.md` › Naming): a project never
 * declares one as a lifecycle verb — `Add` makes one, `Rename` changes one.
 */
const TABLE_SYNONYMS = new Set([
	'Add',
	'Discard',
	'Edit',
	'Found',
	'Issue',
	'Register',
	'Rename',
])

/** Where a project declares its own lifecycle verbs: the root `package.json`. */
export const PROJECT_VERBS_FILE = 'package.json'

/** The key, under `turystack`, that holds them: `{ "turystack": { "lifecycleVerbs": ["Take", "HandOver"] } }`. */
export const PROJECT_VERBS_KEY = 'lifecycleVerbs'

/** `HandOver`, `handOver` or `hand-over`: letters only, one or more words. */
const DECLARED_VERB = /^(?:[A-Za-z][a-z]*(?:[A-Z][a-z]*)*|[a-z]+(?:-[a-z]+)+)$/

export type ProjectVerbs = {
	/** Each declared verb in PascalCase (`HandOver`). */
	verbs: string[]
	/** What could not be read as a verb, one message per entry. */
	problems: string[]
}

const PROJECT_VERBS = new WeakMap<CheckContext, Promise<ProjectVerbs>>()

/** `hand-over`, `handOver` → `HandOver`. */
export function pascalVerb(verb: string): string {
	return verb
		.split('-')
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join('')
}

async function readProjectVerbs(context: CheckContext): Promise<ProjectVerbs> {
	const none: ProjectVerbs = {
		problems: [],
		verbs: [],
	}

	if (!context.files.includes(PROJECT_VERBS_FILE)) {
		return none
	}

	let declared: unknown

	try {
		const manifest: unknown = JSON.parse(await context.read(PROJECT_VERBS_FILE))
		const turystack =
			manifest !== null && typeof manifest === 'object'
				? (manifest as Record<string, unknown>).turystack
				: undefined

		declared =
			turystack !== null && typeof turystack === 'object'
				? (turystack as Record<string, unknown>)[PROJECT_VERBS_KEY]
				: undefined
	} catch {
		return none
	}

	if (declared === undefined) {
		return none
	}

	if (!Array.isArray(declared)) {
		return {
			problems: [
				`turystack.${PROJECT_VERBS_KEY} is not a list of verbs`,
			],
			verbs: [],
		}
	}

	const verbs: string[] = []
	const problems: string[] = []

	for (const entry of declared) {
		const readable = typeof entry === 'string' && DECLARED_VERB.test(entry)

		if (!readable) {
			problems.push(
				`turystack.${PROJECT_VERBS_KEY}: ${JSON.stringify(entry)} is no verb — letters only, PascalCase (HandOver), camelCase or kebab-case (hand-over)`,
			)
			continue
		}

		const verb = pascalVerb(entry)

		if (TABLE_SYNONYMS.has(verb)) {
			problems.push(
				`turystack.${PROJECT_VERBS_KEY}: '${verb}' is a synonym of a row of the table — it never enters the allowlist`,
			)
			continue
		}

		verbs.push(verb)
	}

	return {
		problems,
		verbs,
	}
}

/**
 * The lifecycle verbs the project declares beside the skill's (`UC-13`), read
 * once per context from the root `package.json`'s `turystack.lifecycleVerbs`.
 * The same list widens `gate:operation-naming` and `gate:route-operation-id`.
 */
export function projectLifecycleVerbs(
	context: CheckContext,
): Promise<ProjectVerbs> {
	let read = PROJECT_VERBS.get(context)

	if (!read) {
		read = readProjectVerbs(context)
		PROJECT_VERBS.set(context, read)
	}

	return read
}

/**
 * The verb a PascalCase name starts with, among `verbs`: the longest one that
 * ends where a word ends (`HandOverRental` → `HandOver`, `Handle` → none).
 */
export function leadingVerb(
	name: string,
	verbs: Iterable<string>,
): string | undefined {
	let found: string | undefined

	for (const verb of verbs) {
		const boundary =
			name.length === verb.length || /[A-Z0-9]/.test(name[verb.length] ?? '')
		const starts = name.startsWith(verb) && boundary

		if (starts && (found === undefined || verb.length > found.length)) {
			found = verb
		}
	}

	return found
}

/** The verbs an orchestrator takes beyond the table: what the person names. */
export const ORCHESTRATOR_VERBS = [
	'Accept',
	'Choose',
	'Confirm',
	'Invite',
	'Remove',
	'Request',
	'Resend',
	'Reset',
	'Send',
	'Sign',
	'Switch',
] as const

/** The verbs that only read: a use-case named by one never writes nor publishes. */
export const READ_VERBS = [
	'Find',
	'Get',
	'List',
] as const

/** A repository write, through the injected `<table>Repository`. */
const REPOSITORY_WRITE =
	/\b\w+Repository\s*\.\s*((?:insert|update|upsert|delete|softDelete|purge|restore)\w*)\s*\(/

/**
 * A publish through an injected service (`publisherService`, `realtimeService`),
 * or a notification sent (`notificationService.send`, which publishes too).
 */
const SERVICE_PUBLISH =
	/\b\w+Service\s*\.\s*publish\s*\(|\bnotification(?:s|Service)\s*\.\s*send\s*\(/

/** A read of many rows. */
const MANY_READ = /\.\s*(findMany|findPage)\s*\(/

const OPERATION_FILE =
	/^domains\/(?:[^/]+\/src\/(use-cases|orchestrators)|~orchestration\/src\/(flows|steps))\/[^/]+\/([^/]+)\/[^/]+$/

const pascal = (kebab: string) =>
	kebab
		.split('-')
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join('')

const firstWord = (name: string) => /^[A-Z][a-z]*/.exec(name)?.[0] ?? ''

/**
 * Backend `UC-13` — one verb per intention, the layer in the suffix.
 *
 * Every folder `domains/<domain>/src/{use-cases,orchestrators}/<context>/<operation>/`
 * holds exactly one `<operation>.use-case.ts` (or `.orchestrator.ts`) that
 * exports `<Operation>UseCase` (or `<Operation>Orchestrator`); every other
 * file of the folder is its test, its types or its barrel. The operation's
 * first word is a verb of the table, a lifecycle verb of the allowlist or of
 * the project's `turystack.lifecycleVerbs` (root `package.json`), or —
 * for an orchestrator — a verb the person names; `Add`/`Remove` in a use-case
 * only link a relation (`Add<X>To<Y>`, `Remove<X>From<Y>`). A use-case of a
 * read verb (`Get`, `Find`, `List`) never calls a repository write nor a
 * service's `publish`, and a `Find` never reads many (`findMany`, `findPage`):
 * that read is `List<Entities>By<Field>`.
 */
export const operationNaming: Check = {
	id: 'operation-naming',
	rules: [
		'UC-13',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const project = await projectLifecycleVerbs(context)

		for (const problem of project.problems) {
			violations.push({
				file: PROJECT_VERBS_FILE,
				message: problem,
				rule: 'UC-13',
			})
		}

		const folders = new Map<
			string,
			{
				files: string[]
				layer: string
				operation: string
			}
		>()

		for (const file of context.files) {
			const match = OPERATION_FILE.exec(file)

			if (!match || !isProjectSource(context, file)) {
				continue
			}

			const [, domainLayer, sharedLayer, operation = ''] = match
			const layer = domainLayer ?? sharedLayer ?? ''
			const folder = file.slice(0, file.lastIndexOf('/'))
			const entry = folders.get(folder) ?? {
				files: [],
				layer,
				operation,
			}

			entry.files.push(file)
			folders.set(folder, entry)
		}

		for (const [folder, { files, layer, operation }] of folders) {
			const useCase = layer === 'use-cases'
			const kind = operationTreeOf(files[0])?.kind ?? 'use-case'
			const suffix = OPERATION_SUFFIX[kind]
			const expectedFile = `${folder}/${operation}.${kind}.ts`
			const expectedClass = `${pascal(operation)}${suffix}`
			const allowed = new Set([
				expectedFile,
				`${folder}/${operation}.${kind}.test.ts`,
				`${folder}/${operation}.types.ts`,
				`${folder}/index.ts`,
			])

			for (const file of files) {
				if (!allowed.has(file)) {
					violations.push({
						file,
						message: `a file the ${kind} folder does not name — it holds ${operation}.${kind}.ts, its test, ${operation}.types.ts and index.ts`,
						rule: 'UC-13',
					})
				}
			}

			if (!files.includes(expectedFile)) {
				violations.push({
					file: folder,
					message: `no ${operation}.${kind}.ts — the folder is named after the ${kind} it holds`,
					rule: 'UC-13',
				})
			} else {
				const { code } = scan(await context.read(expectedFile))
				const readVerb = (READ_VERBS as readonly string[]).includes(
					firstWord(pascal(operation)),
				)
				const write = useCase && readVerb ? REPOSITORY_WRITE.exec(code) : null
				const publish = useCase && readVerb && SERVICE_PUBLISH.test(code)
				const many =
					useCase && firstWord(pascal(operation)) === 'Find'
						? MANY_READ.exec(code)
						: null

				if (write || publish) {
					violations.push({
						file: expectedFile,
						message: `\`${expectedClass}\` reads, yet it ${write ? `writes (\`${write[1]}\`)` : 'publishes'} — a Get/Find/List never writes nor publishes: answer what must be written and let the orchestrator call the write's own use-case`,
						rule: 'UC-13',
					})
				}

				if (many) {
					violations.push({
						file: expectedFile,
						message: `\`${expectedClass}\` reads many (\`${many[1]}\`) — \`Find\` reads one, absent as \`undefined\`; a read of every row whose field holds one of the values is \`List<Entities>By<Field>\``,
						rule: 'UC-13',
					})
				}

				const exported = [
					...code.matchAll(/\bexport\s+class\s+([A-Za-z_$][\w$]*)/g),
				].map((found) => found[1])

				if (!exported.includes(expectedClass)) {
					violations.push({
						file: expectedFile,
						message: `exports ${exported.join(', ') || 'no class'} — the ${kind} of ${operation}/ is \`${expectedClass}\``,
						rule: 'UC-13',
					})
				}
			}

			const operationName = pascal(operation)
			const verbs: readonly string[] = useCase
				? [
						...TABLE_VERBS,
						...LIFECYCLE_VERBS,
						...project.verbs,
					]
				: [
						...TABLE_VERBS,
						...LIFECYCLE_VERBS,
						...project.verbs,
						...ORCHESTRATOR_VERBS,
					]
			const verb = leadingVerb(operationName, verbs) ?? firstWord(operationName)
			const relation =
				useCase &&
				/^(?:Add[A-Z]\w*To[A-Z]\w*|Remove[A-Z]\w*From[A-Z]\w*)$/.test(
					operationName,
				)

			if (!verbs.includes(verb) && !relation) {
				violations.push({
					file: folder,
					message: `\`${verb}\` is no verb of the table${useCase ? ' nor of the lifecycle allowlist' : ', the lifecycle allowlist nor the orchestrator allowlist'} — name the intention with one (Create, Get, Find, List, Update, Change, Delete, …) or, when it is a real step of the product's lifecycle, declare it in the root package.json's turystack.${PROJECT_VERBS_KEY}`,
					rule: 'UC-13',
				})
			}
		}

		const declares = project.verbs.length + project.problems.length > 0

		return conclude(
			'operation-naming',
			violations,
			folders.size + (declares ? 1 : 0),
			'operation folder(s)',
			declares
				? ` · ${project.verbs.length} lifecycle verb(s) the project declares (package.json › turystack.${PROJECT_VERBS_KEY})`
				: '',
		)
	},
}

export const OPERATION_NAMING_CHECKS: Check[] = [
	operationNaming,
]
