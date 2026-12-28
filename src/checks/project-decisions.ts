import type { CheckContext, Violation } from '@/types.js'

/**
 * The owner's decisions a project records beside its code, in the root
 * `package.json` under `turystack`, for the gates that read them:
 *
 * - `routeExceptions`: a route path the named gates leave as it is, because
 *   the owner decided to keep it —
 *   `{ "gates": ["route-shape"], "path": "sellers/{seller_id}/balance", "reason": "…" }`.
 *   The path is written as the contract writes it (`{param}`, `:verb`) or as
 *   the controller does (`:param`, `::verb`), and covers itself and every path
 *   beneath it (`…/impact`, `…:cancel`). The reason is required: a decision
 *   with no reason is not a decision, and the gate reports the entry instead
 *   of honouring it.
 * - `selfServiceNamespaces`: the permission namespaces a session holds whole,
 *   with no role granting a piece of them (the person buying in a checkout).
 *   `gate:action-permission` reads their keys as it reads `<audience>:profile.*`:
 *   nobody holds one action without the other, so two actions sharing a key
 *   cannot split a role.
 * - `e2eDirectCallCeiling`: how many direct API calls the E2E suite still holds
 *   while it moves to the generated SDKs, a whole number that only goes down.
 *   `gate:e2e-no-direct-call` reads it; without it the ceiling is zero.
 *
 * An entry that cannot be read is reported by the gate it names, on
 * `package.json`, never skipped in silence.
 */

const DECISIONS_FILE = 'package.json'
const NAMESPACE = /^[a-z][a-z0-9_]*$/

export type RouteException = {
	gates: string[]
	/** The path in the contract's form: `{param}` and `:verb`, no leading slash. */
	path: string
	reason: string
}

export type ProjectDecisions = {
	/** The direct API calls the E2E suite may still hold, when declared. */
	e2eDirectCallCeiling?: number
	problems: {
		/** The gate the entry names, or undefined when it names none. */
		gates: string[] | undefined
		message: string
	}[]
	routeExceptions: RouteException[]
	selfServiceNamespaces: Set<string>
}

const READ = new WeakMap<CheckContext, Promise<ProjectDecisions>>()

/**
 * A route path in the contract's form: a segment `:param` becomes `{param}`,
 * `::verb` becomes `:verb` (a `:verb` already in that form stays), and the
 * leading and trailing slashes go.
 */
export function contractFormOf(path: string): string {
	return path
		.trim()
		.replace(/^\/+|\/+$/g, '')
		.replace(/(^|\/):([a-z_][a-z0-9_]*)/gi, '$1{$2}')
		.replaceAll('::', ':')
}

/** The manifest's `turystack` object, or undefined when it holds none. */
function turystackOf(text: string): Record<string, unknown> | undefined {
	try {
		const manifest: unknown = JSON.parse(text)
		const declared =
			manifest !== null && typeof manifest === 'object'
				? (manifest as Record<string, unknown>).turystack
				: undefined

		return declared !== null && typeof declared === 'object'
			? (declared as Record<string, unknown>)
			: undefined
	} catch {
		return undefined
	}
}

function isCeiling(value: unknown): value is number {
	return Number.isInteger(value) && (value as number) >= 0
}

/**
 * The ceiling as the last commit has it — what tells a raise from a
 * reduction. Undefined outside a repository, or when it held none.
 */
export async function e2eDirectCallCeilingAtHead(
	context: CheckContext,
): Promise<number | undefined> {
	const committed = await context.atHead?.(DECISIONS_FILE)
	const ceiling = turystackOf(committed ?? '')?.e2eDirectCallCeiling

	return isCeiling(ceiling) ? ceiling : undefined
}

async function readDecisions(context: CheckContext): Promise<ProjectDecisions> {
	const decisions: ProjectDecisions = {
		problems: [],
		routeExceptions: [],
		selfServiceNamespaces: new Set(),
	}

	if (!context.files.includes(DECISIONS_FILE)) {
		return decisions
	}

	const turystack = turystackOf(await context.read(DECISIONS_FILE))

	if (turystack === undefined) {
		return decisions
	}

	const exceptions = turystack.routeExceptions

	if (exceptions !== undefined && !Array.isArray(exceptions)) {
		decisions.problems.push({
			gates: undefined,
			message:
				'turystack.routeExceptions is not a list of { gates, path, reason }',
		})
	}

	for (const entry of Array.isArray(exceptions) ? exceptions : []) {
		const record =
			entry !== null && typeof entry === 'object'
				? (entry as Record<string, unknown>)
				: {}
		const gates = Array.isArray(record.gates)
			? record.gates.filter((gate): gate is string => typeof gate === 'string')
			: []
		const path = typeof record.path === 'string' ? record.path.trim() : ''
		const reason = typeof record.reason === 'string' ? record.reason.trim() : ''

		if (gates.length === 0 || path === '' || reason === '') {
			decisions.problems.push({
				gates: gates.length > 0 ? gates : undefined,
				message: `turystack.routeExceptions: ${JSON.stringify(entry)} is not honoured — an exception names its gates, the path and the reason the owner gave`,
			})
			continue
		}

		decisions.routeExceptions.push({
			gates,
			path: contractFormOf(path),
			reason,
		})
	}

	const namespaces = turystack.selfServiceNamespaces

	if (namespaces !== undefined && !Array.isArray(namespaces)) {
		decisions.problems.push({
			gates: [
				'action-permission',
			],
			message: 'turystack.selfServiceNamespaces is not a list of namespaces',
		})
	}

	for (const namespace of Array.isArray(namespaces) ? namespaces : []) {
		if (typeof namespace !== 'string' || !NAMESPACE.test(namespace)) {
			decisions.problems.push({
				gates: [
					'action-permission',
				],
				message: `turystack.selfServiceNamespaces: ${JSON.stringify(namespace)} is no permission namespace (snake_case, as in \`customer:profile.read\`)`,
			})
			continue
		}

		decisions.selfServiceNamespaces.add(namespace)
	}

	const ceiling = turystack.e2eDirectCallCeiling

	if (isCeiling(ceiling)) {
		decisions.e2eDirectCallCeiling = ceiling
	} else if (ceiling !== undefined) {
		decisions.problems.push({
			gates: [
				'e2e-no-direct-call',
			],
			message: `turystack.e2eDirectCallCeiling: ${JSON.stringify(ceiling)} is no ceiling — a whole number, zero or more`,
		})
	}

	return decisions
}

/** The project's recorded decisions, read once per context. */
export function projectDecisions(
	context: CheckContext,
): Promise<ProjectDecisions> {
	let read = READ.get(context)

	if (!read) {
		read = readDecisions(context)
		READ.set(context, read)
	}

	return read
}

/**
 * Whether the owner kept `path` (either form) for `gate`: the exception's path
 * itself or a path beneath it — a further segment (`/…`) or a custom method
 * (`:verb`).
 */
export function isKeptRoute(
	decisions: ProjectDecisions,
	gate: string,
	path: string,
): boolean {
	const route = contractFormOf(path)

	return decisions.routeExceptions.some((exception) => {
		if (!exception.gates.includes(gate)) {
			return false
		}

		if (route === exception.path) {
			return true
		}

		const next = route.charAt(exception.path.length)

		return route.startsWith(exception.path) && (next === '/' || next === ':')
	})
}

/** The unreadable entries that name `gate` (or none), as violations on `package.json`. */
export function decisionProblems(
	decisions: ProjectDecisions,
	gate: string,
	rule: string,
): Violation[] {
	return decisions.problems
		.filter(
			(problem) => problem.gates === undefined || problem.gates.includes(gate),
		)
		.map((problem) => ({
			file: DECISIONS_FILE,
			message: problem.message,
			rule,
		}))
}
