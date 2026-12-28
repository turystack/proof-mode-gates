import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	decisionProblems,
	projectDecisions,
} from '@/checks/project-decisions.js'
import {
	classesOf,
	decoratorsBefore,
	objectEntries,
	scan,
	splitTopLevel,
} from '@/checks/source.js'

/**
 * Every action route has a permission of its own, named for its verb: each
 * custom method (`invitations/:invitation_id::revoke`) and each `DELETE` of a
 * controller is gated by a key no other route of the API asks for — the impact
 * read beside it (`<target>/impact`) excepted, which carries the action's key —
 * and never by the resource's `read`, `update` or `write`. A preview or a quote
 * of an action is a route of its own, with a key of its own. The same method
 * and path in two controllers (the console and the app of the team) is one
 * action offered twice, so one key of the catalogue gates both.
 *
 * Two mistakes no refusal test of another route would show are read here too: a
 * plain write (`POST`, `PATCH`, `PUT`) gated by a reading key (`read`, `list`),
 * and an action whose key is named for another action of the same target —
 * `<target>::cancel` asking for `invoice.refund` while `<target>::refund` runs.
 *
 * The impact read (`GET <target>/impact`) previews an action, so it asks for
 * the key of the action it previews, never the resource's read:
 *
 * - with one fixed key, `@ACL(PERMISSION.console.invitation.revoke)`, that key
 *   must be the key of an action route of the same target — a custom method
 *   `<target>::<verb>`, the `DELETE <target>` or the `PATCH`/`PUT <target>`;
 * - with the map of `@turystack/nestjs-access`,
 *   `@ACL({ byQuery: 'action', keys: { archive: KEY, delete: KEY } })`, each
 *   verb names the action route it previews on the same target — `delete` the
 *   `DELETE <target>`, `update` the `PATCH`/`PUT <target>`, any other verb the
 *   custom method `<target>::<verb>` (`change_offer` and `change-offer` are one
 *   verb) — and its key must be that route's key. A verb with no such route
 *   previews nothing (a dead verb). The resource's `update` is a legitimate
 *   value there: it is the `PATCH` route's own key.
 *
 * A key is read as `PERMISSION.<audience>.<resource>.<verb>` or as a string
 * literal (`'console:product.delete'`); any other expression is not judged.
 *
 * The person's own profile and sessions are self-service: every role holds
 * `<audience>:profile.*` and nobody grants a piece of it apart, so an action
 * under it is not read.
 */

const CONTROLLER_FILE = /^apps\/api\/src\/controllers\/.+\.controller\.ts$/
const BORROWED_ACTIONS = new Set([
	'read',
	'update',
	'write',
])
const READING_ACTIONS = new Set([
	'list',
	'read',
])
const WRITE_METHOD = /^(?:PATCH|POST|PUT)$/
const ROUTE = /^@Route\s*\(/
const ACL = /^@ACL\s*\(/
const METHOD = /\bmethod:\s*'(\w+)'/
const PATH = /\bpath:\s*'([^']*)'/
const PERMISSION_KEY = /^PERMISSION\s*\.\s*(\w+)\s*\.\s*(\w+)\s*\.\s*(\w+)$/
const STRING_KEY = /^(['"`])([\w-]+):([\w-]+)\.([\w-]+)\1$/
const IMPACT = /\/impact$/

type Key = {
	action: string
	key: string
	/** `customer` in `customer:order.create`. */
	namespace: string
	resource: string
}

export type GuardedRoute = {
	/** The fixed key, when `@ACL` names one. */
	fixed?: Key
	/** The verb → key map, when `@ACL` takes `{ byQuery, keys }`. */
	map?: Map<string, Key | undefined>
	index: number
	method: string
	path: string
}

/** `PERMISSION.console.product.delete` or `'console:product.delete'`, or nothing. */
function keyOf(expression: string): Key | undefined {
	const text = expression.trim()
	const permission = PERMISSION_KEY.exec(text)

	if (permission) {
		return {
			action: permission[3] ?? '',
			key: `${permission[1]}.${permission[2]}.${permission[3]}`,
			namespace: permission[1] ?? '',
			resource: permission[2] ?? '',
		}
	}

	const literal = STRING_KEY.exec(text)

	if (literal) {
		return {
			action: literal[4] ?? '',
			key: `${literal[2]}.${literal[3]}.${literal[4]}`,
			namespace: literal[2] ?? '',
			resource: literal[3] ?? '',
		}
	}

	return undefined
}

/** What one `@ACL(…)` asks for: a fixed key, a map, or nothing readable. */
function guardOf(decorator: string): Pick<GuardedRoute, 'fixed' | 'map'> {
	const { code } = scan(decorator)
	const open = code.indexOf('(')
	const close = code.lastIndexOf(')')

	if (open === -1 || close <= open) {
		return {}
	}

	const [first] = splitTopLevel(code, open + 1, close)

	if (!first) {
		return {}
	}

	const argument = code.slice(first[0], first[1])
	const lead = argument.length - argument.trimStart().length

	if (!argument.trimStart().startsWith('{')) {
		const fixed = keyOf(decorator.slice(first[0], first[1]))

		return fixed
			? {
					fixed,
				}
			: {}
	}

	const entries = objectEntries(decorator, code, first[0] + lead)
	const keys = entries.find((entry) => entry.key === 'keys')
	const byQuery = entries.some((entry) => entry.key === 'byQuery')

	if (!byQuery || !keys) {
		return {}
	}

	const keysOpen = code.indexOf('{', keys.value[0])

	if (keysOpen === -1 || keysOpen >= keys.value[1]) {
		return {}
	}

	const map = new Map<string, Key | undefined>()

	for (const entry of objectEntries(decorator, code, keysOpen)) {
		if (entry.key === undefined) {
			continue
		}

		map.set(entry.key, keyOf(decorator.slice(entry.value[0], entry.value[1])))
	}

	return {
		map,
	}
}

export function routesOf(source: string): GuardedRoute[] {
	return classesOf(source).flatMap((info) =>
		info.members.flatMap((member) => {
			const route = member.decorators.find((decorator) => ROUTE.test(decorator))
			const acl = member.decorators.find((decorator) => ACL.test(decorator))

			if (!route || !acl) {
				return []
			}

			const method = METHOD.exec(route)?.[1]
			const path = PATH.exec(route)?.[1]

			if (!method || !path) {
				return []
			}

			return [
				{
					...guardOf(acl),
					index: source.indexOf(acl, member.offset),
					method,
					path,
				},
			]
		}),
	)
}

/** The controller's own `path` (`@Controller({ path: 'invitations' })`), or none. */
export function controllerPathOf(source: string): string {
	const { code } = scan(source)
	const at = /\bclass\s/.exec(code)?.index ?? -1

	if (at === -1) {
		return ''
	}

	const controller = decoratorsBefore(
		source,
		code,
		at,
		/^\s*(?:export\s+)?$/,
	).find((decorator) => /^@Controller\s*\(/.test(decorator))

	return controller ? (PATH.exec(controller)?.[1] ?? '') : ''
}

export function joined(prefix: string, path: string): string {
	return [
		prefix,
		path,
	]
		.map((part) => part.replace(/^\/+|\/+$/g, ''))
		.filter(Boolean)
		.join('/')
}

function isAction(route: GuardedRoute): boolean {
	return route.method === 'DELETE' || route.path.includes('::')
}

function isImpact(route: GuardedRoute): boolean {
	return route.method === 'GET' && IMPACT.test(route.path)
}

function targetOf(route: GuardedRoute): string {
	if (isImpact(route)) {
		return route.path.replace(IMPACT, '')
	}

	return route.path.split('::')[0] ?? route.path
}

/** What an action is, wherever it is served: its method and its path, a parameter's name aside. */
const actionOf = ({ method, path }: GuardedRoute) =>
	`${method} ${path.replace(/:\w+(?=\/|::|$)/g, ':')}`

/**
 * The routes that ask for the key of an action and are not that action: every
 * other route of its controller, and the ones of the other controllers, each
 * told once however many controllers serve it.
 */
function sharingWith(
	route: GuardedRoute,
	routes: GuardedRoute[],
	others: GuardedRoute[],
): GuardedRoute[] {
	const isSharing = (other: GuardedRoute) =>
		other.fixed?.key === route.fixed?.key &&
		actionOf(other) !==
			actionOf({
				...route,
				method: 'GET',
				path: `${targetOf(route)}/impact`,
			})
	const here = routes.filter((other) => other !== route && isSharing(other))
	const told = new Set(
		[
			route,
			...here,
		].map(actionOf),
	)
	const elsewhere = others.filter((other) => {
		const action = actionOf(other)

		if (told.has(action) || !isSharing(other)) {
			return false
		}

		told.add(action)

		return true
	})

	return [
		...here,
		...elsewhere,
	]
}

const sameVerb = (left: string, right: string) =>
	left.replaceAll('-', '_') === right.replaceAll('-', '_')

/** The verb an action runs: its custom method's name, or `delete`. */
const verbOf = (route: GuardedRoute): string =>
	route.path.split('::')[1] ?? 'delete'

/** The other action of the same target whose verb this route's key names, or none. */
function actionNamedBy(
	route: GuardedRoute,
	routes: GuardedRoute[],
): GuardedRoute | undefined {
	const named = route.fixed?.action ?? ''

	if (sameVerb(named, verbOf(route))) {
		return undefined
	}

	return actionsOn(targetOf(route), routes).find(
		(other) =>
			other !== route &&
			isAction(other) &&
			// One key on both is told once, as a shared key.
			other.fixed?.key !== route.fixed?.key &&
			sameVerb(named, verbOf(other)),
	)
}

/** The action route a verb previews on a target, or none. */
function actionRouteFor(
	verb: string,
	target: string,
	routes: GuardedRoute[],
): GuardedRoute | undefined {
	return routes.find((route) => {
		if (verb === 'delete' && route.method === 'DELETE') {
			return route.path === target
		}

		if (verb === 'update' && /^(?:PATCH|PUT)$/.test(route.method)) {
			return route.path === target
		}

		const [base, custom] = route.path.split('::')

		return base === target && custom !== undefined && sameVerb(custom, verb)
	})
}

/** The routes that run an action on `target`: its custom methods, its DELETE, its PATCH/PUT. */
function actionsOn(target: string, routes: GuardedRoute[]): GuardedRoute[] {
	return routes.filter((route) => {
		if (/^(?:DELETE|PATCH|PUT)$/.test(route.method)) {
			return route.path === target
		}

		return route.path.split('::')[0] === target && route.path.includes('::')
	})
}

/**
 * Self-service: the person's own profile, or a namespace the project declares
 * a session holds whole (`turystack.selfServiceNamespaces`, the person buying
 * in a checkout) — no role grants a piece of it, so no route of it is read.
 */
const selfServiceOf =
	(namespaces: ReadonlySet<string>) => (key: Key | undefined) =>
		key !== undefined &&
		(key.resource === 'profile' || namespaces.has(key.namespace))

function impactViolations(
	route: GuardedRoute,
	routes: GuardedRoute[],
	isSelfService: (key: Key | undefined) => boolean,
): string[] {
	const target = targetOf(route)
	const where = `${route.method} ${route.path}`

	if (route.map) {
		const keys = [
			...route.map.values(),
		]

		if (keys.some(isSelfService)) {
			return []
		}

		return [
			...route.map,
		].flatMap(([verb, key]) => {
			const action = actionRouteFor(verb, target, routes)

			if (!action) {
				return [
					`${where} maps the verb \`${verb}\` to a key, and no action route of \`${target}\` runs it (\`<target>::${verb}\`, the DELETE or the PATCH/PUT) — a verb the impact previews is an action the controller runs; remove the dead verb or add its route`,
				]
			}

			if (!key || !action.fixed || action.fixed.key === key.key) {
				return []
			}

			return [
				`${where} maps \`${verb}\` to \`${key.key}\`, and ${action.method} ${action.path} asks for \`${action.fixed.key}\` — the impact of an action asks for that action's own key`,
			]
		})
	}

	const fixed = route.fixed

	if (!fixed || isSelfService(fixed)) {
		return []
	}

	const actions = actionsOn(target, routes)
	const isActionKey = actions.some((action) => action.fixed?.key === fixed.key)

	if (isActionKey) {
		return []
	}

	const accepted = actions
		.flatMap((action) =>
			action.fixed
				? [
						`\`${action.fixed.key}\``,
					]
				: [],
		)
		.join(', ')

	return [
		`${where} is gated by \`${fixed.key}\`, which is no action key of \`${target}\` — the impact asks for the key of the action it previews (${accepted || 'no action route of the target in this controller'}); when it previews several, declare the map: @ACL({ byQuery: 'action', keys: { <verb>: <action key> } })`,
	]
}

export const actionPermission: Check = {
	id: 'action-permission',
	rules: [
		'CTL-14',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const controllers = context.files.filter((file) =>
			CONTROLLER_FILE.test(file),
		)
		const decisions = await projectDecisions(context)
		const isSelfService = selfServiceOf(decisions.selfServiceNamespaces)

		violations.push(
			...decisionProblems(decisions, 'action-permission', 'CTL-14'),
		)

		const served = await Promise.all(
			controllers.map(async (file) => {
				const source = await context.read(file)
				const prefix = controllerPathOf(source)

				return {
					file,
					routes: routesOf(source).map((route) => ({
						...route,
						path: joined(prefix, route.path),
					})),
					source,
				}
			}),
		)

		for (const { file, routes, source } of served) {
			const others = served
				.filter((controller) => controller.file !== file)
				.flatMap((controller) => controller.routes)

			for (const route of routes) {
				if (isImpact(route)) {
					for (const message of impactViolations(
						route,
						routes,
						isSelfService,
					)) {
						violations.push({
							file,
							line: lineOf(source, route.index),
							message,
							rule: 'CTL-14',
						})
					}
					continue
				}

				const fixed = route.fixed

				if (!fixed || isSelfService(fixed)) {
					continue
				}

				const readsToWrite =
					!isAction(route) &&
					WRITE_METHOD.test(route.method) &&
					READING_ACTIONS.has(fixed.action)

				if (readsToWrite) {
					violations.push({
						file,
						line: lineOf(source, route.index),
						message: `${route.method} ${route.path} writes and is gated by \`${fixed.key}\` — whoever may only read would write; ask for the key of what it does (\`create\`, \`update\`)`,
						rule: 'CTL-14',
					})
				}

				if (!isAction(route)) {
					continue
				}

				const named = actionNamedBy(route, routes)

				if (named) {
					violations.push({
						file,
						line: lineOf(source, route.index),
						message: `${route.method} ${route.path} is gated by \`${fixed.key}\`, the name of ${named.method} ${named.path} — an action asks for the key of its own verb`,
						rule: 'CTL-14',
					})
				}

				const borrowed = BORROWED_ACTIONS.has(fixed.action)
				// A route whose @ACL is a map holds no one key, so it shares none.
				const shared = sharingWith(route, routes, others)

				if (borrowed) {
					violations.push({
						file,
						line: lineOf(source, route.index),
						message: `${route.method} ${route.path} is gated by \`${fixed.key}\` — an action has its own key, named for its verb (\`<audience>:<resource>.<verb>\`), never the resource's ${fixed.action}`,
						rule: 'CTL-14',
					})
				}

				for (const other of shared) {
					violations.push({
						file,
						line: lineOf(source, route.index),
						message: `${route.method} ${route.path} shares \`${fixed.key}\` with ${other.method} ${other.path} — each action has a key of its own, so a role may hold one without the other`,
						rule: 'CTL-14',
					})
				}
			}
		}

		return conclude(
			'action-permission',
			violations,
			controllers.length,
			'controller(s)',
		)
	},
}
