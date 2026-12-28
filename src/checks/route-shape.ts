import type { Check, CheckContext, Violation } from '@/types.js'

import { contractCalls } from '@/checks/action-decisions.js'
import { conclude, lineOf } from '@/checks/conclude.js'
import { LIFECYCLE_VERBS, TABLE_VERBS } from '@/checks/operation-naming.js'
import {
	decisionProblems,
	isKeptRoute,
	projectDecisions,
} from '@/checks/project-decisions.js'
import { isContractFile } from '@/checks/project-root.js'
import {
	type ClassInfo,
	classesOf,
	closeOf,
	importsOf,
	objectEntries,
	parametersOf,
	rootName,
	scan,
	skipSpace,
} from '@/checks/source.js'

/**
 * `CTL-7` — a business action is a custom method (`::verb`, POST); a path
 * segment names a resource, never an action.
 *
 * Two shapes are caught. The obvious one is a verb as a segment
 * (`:invoiceId/pay`). The one that gets through a verb blacklist is a
 * **nominalized** action wearing a noun's coat (`:orderId/cancellation-impact`)
 * — which is why the rule is expressed positively: a segment must read as a
 * collection, so it is kebab-case — lowercase words joined by `-`, never
 * camelCase nor snake_case — whose last word is plural (`orders`,
 * `rental-units`) and whose first word is no verb of the table or the
 * lifecycle (`create-orders`); or, as the last segment, a singleton
 * sub-resource the skill names (CTL-8's `/{resources}/availability`, the
 * signed-in person's `profile`, and `profile/impact` — CTL-9's read of an
 * action on that singleton). `cancellation-impact` ends singular and is
 * refused. In the contract, a POST of the `webhooks` audience on one
 * kebab-case segment is a provider's endpoint (`stripe`, `app-store`): the
 * segment names who calls, not a resource.
 *
 * The limit is real and stated in the skill: a plural nominalization
 * (`/cancellations`) satisfies the shape and still names an action. That part
 * of `CTL-7` stays `manual`.
 *
 * Every `defineRoute` of the contract is read too, its path translated
 * from the contract's syntax (`orders/{order_id}:cancel` is
 * `orders/:order_id::cancel`), its params held to `{snake_case}`; the
 * contract's auth surface is the POSTs of its `auth` audience.
 *
 * Every `@Route` is read through the class reader, so a route is found however
 * its options are ordered. The regex this replaced stopped at the first `}` of
 * the decorator, and a route declaring `parameters: { … }` before `path:` —
 * seven of the nine routes of a fresh project — was never read at all.
 */

/**
 * A custom method's verb (`CTL-7`): one camelCase word (`cancel`, `markPaid`)
 * or kebab-case words (`sign-out`), letters only — the URL spells it as the
 * product does, and a hyphen inside the verb is still one action, not a
 * hyphenated resource segment. The same grammar `defineRoute` of
 * `@turystack/nestjs-server/contract` holds a contract path to.
 */
export const VERB = /^(?:[a-z]+(?:[A-Z][a-z]+)*|[a-z]+(?:-[a-z]+)+)$/

/** `{order_id}`: a contract path param, snake_case. */
const CONTRACT_PARAM = /^\{[a-z][a-z0-9]*(?:_[a-z0-9]+)*\}$/

/** The audience of the auth surface in the contract: its POSTs are the sign-in steps. */
const AUTH_AUDIENCE = 'auth'

/**
 * Singleton sub-resources the skill names, each with the methods it answers.
 * A singular segment is a resource only when it is one of these: `availability`
 * is CTL-8's read (GET only), `impact` is
 * CTL-9's read of what an action on the item reaches (`:order_id/impact`, GET
 * only — the action itself stays a `::verb`), `profile` is the signed-in
 * person's own record, read or changed in place. Any other singular segment —
 * `approve`, `cancel`, `export` — is a verb wearing a path.
 */
const SINGLETONS = new Map<string, Set<string>>([
	[
		'availability',
		new Set([
			'GET',
		]),
	],
	[
		'impact',
		new Set([
			'GET',
		]),
	],
	[
		'profile',
		new Set([
			'GET',
			'PATCH',
			'PUT',
		]),
	],
])

/**
 * The singletons that are a resource of their own, so an action can target
 * them (`profile:delete-account`, `CTL-9`): they own the impact read of that
 * action, `GET profile/impact?action=delete_account`, the singleton's twin of
 * `:order_id/impact`. `availability` and `impact` are reads, never an owner.
 */
const SINGLETON_OWNERS = new Set([
	'profile',
])

/**
 * A resource segment: lowercase words joined by `-` (`orders`,
 * `rental-units`), a word letters and digits after its first letter.
 * camelCase (`rentalUnits`) and snake_case (`rental_units`) are not one.
 */
const SEGMENT = /^[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*$/

/**
 * Verbs that never open a collection's name: the table's and the skill's
 * lifecycle verbs (`04-use-cases.md` › `UC-13`). `create-orders` is an action
 * in a plural coat; `join-requests` (`join` is no verb of this list) is a
 * resource. A verb the project declares is not read here — its words are its
 * nouns too (a `check-in`, a `hand-over`).
 */
const SEGMENT_VERBS = new Set(
	[
		...TABLE_VERBS,
		...LIFECYCLE_VERBS,
	].map((verb) => verb.toLowerCase()),
)

/** The audience of the provider webhooks in the contract (`CTL-2`'s isolated surface). */
const WEBHOOK_AUDIENCE = 'webhooks'

/**
 * A provider's webhook endpoint: one kebab-case segment naming the provider
 * (`stripe`, `app-store`), posted by the provider — there is no resource of
 * the product for a `::verb` to attach to, and the segment names who calls.
 */
const PROVIDER_SEGMENT = /^[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*$/

/** A controller of the webhooks audience: `apps/<app>/src/controllers/webhooks/…`. */
const WEBHOOK_CONTROLLER = /(?:^|\/)apps\/[^/]+\/src\/controllers\/webhooks\//

/** The impact read's segment, wherever it sits in the path. */
const IMPACT_SEGMENT = /(?:^|\/)impact(?:\/|$)/

/** Segments that are structure, not resources. */
const STRUCTURAL = new Set([
	'api',
	'v1',
	'v2',
	'app',
	'bko',
	'ops',
	'admin',
	'console',
	'internal',
	'webhooks',
])

export function inspectRoutePath(
	path: string,
	method: string,
): string | undefined {
	const custom = path.indexOf('::')

	// Any `::` is a custom method, whatever its verb or method: reading only the
	// well-formed ones let `:orderId::mark_paid` on a PATCH through as a param.
	if (custom !== -1) {
		const verb = path.slice(custom + 2)

		let notLast = verb.includes('/')

		if (!notLast) {
			notLast = verb.includes(':')
		}

		if (notLast) {
			return `'${path}' holds '::' before its last segment — a custom method ends the path`
		}

		const isVerb = VERB.test(verb)

		if (!isVerb) {
			return `custom method '${path}': '${verb}' is not a verb — one camelCase word or kebab-case words, letters only ('cancel', 'markPaid', 'mark-paid')`
		}

		if (method !== 'POST') {
			return `custom method '${path}' must be POST, not ${method}`
		}

		// The target of a custom method may be a singleton (`session::sign-out`,
		// `profile::delete-account`), so plurality is not asked of it — its
		// spelling is: kebab-case, like every resource segment.
		const misspelled = path
			.slice(0, custom)
			.split('/')
			.filter((segment) => segment !== '' && !segment.startsWith(':'))
			.find((segment) => !SEGMENT.test(segment))

		return misspelled === undefined
			? undefined
			: `segment '${misspelled}' is not kebab-case — a collection is lowercase words joined by '-' ('rental-units'), never camelCase nor snake_case`
	}

	const segments = path.split('/').filter(Boolean)

	for (const [index, segment] of segments.entries()) {
		const isParam = segment.startsWith(':')

		if (isParam) {
			continue
		}

		const structural = STRUCTURAL.has(segment)

		if (structural) {
			continue
		}

		const kebabCase = SEGMENT.test(segment)

		if (!kebabCase) {
			return `segment '${segment}' is not kebab-case — a collection is lowercase words joined by '-' ('rental-units'), never camelCase nor snake_case`
		}

		const words = segment.split('-')
		const head = words[0] ?? ''
		const last = words[words.length - 1] ?? ''
		const hyphenated = words.length > 1

		if (hyphenated && SEGMENT_VERBS.has(head)) {
			return `segment '${segment}' opens with the verb '${head}', which reads as an action rather than a resource — a business action is a '::verb' custom method`
		}

		const plural = last.endsWith('s')

		if (plural) {
			continue
		}

		if (hyphenated) {
			return `segment '${segment}' is hyphenated and its last word '${last}' is singular, which reads as an action rather than a resource — a collection in kebab-case ends plural ('rental-units'); a business action is a '::verb' custom method`
		}

		let allowedSingleton = false

		if (index === segments.length - 1) {
			allowedSingleton = SINGLETONS.get(segment)?.has(method) === true
		}

		if (!allowedSingleton) {
			const owner = SINGLETON_OWNERS.has(segment)
			const rest = segments.slice(index + 1).join('/')

			allowedSingleton = owner && rest === 'impact' && method === 'GET'
		}

		if (!allowedSingleton) {
			return `segment '${segment}' is singular, so it does not name a collection — a business action is a '::verb' custom method`
		}
	}

	return undefined
}

/**
 * A contract path (`orders/{order_id}:cancel`) in the controller syntax
 * `inspectRoutePath` reads (`orders/:order_id::cancel`), or the problem of its
 * params: a contract names each one `{snake_case}`.
 */
export function controllerPath(contractPath: string):
	| {
			path: string
	  }
	| {
			problem: string
	  } {
	const segments = contractPath.split('/')
	const out: string[] = []

	for (const [index, segment] of segments.entries()) {
		const colon = index === segments.length - 1 ? segment.indexOf(':') : -1
		const target = colon === -1 ? segment : segment.slice(0, colon)

		let hasBrace = target.includes('{')

		if (!hasBrace) {
			hasBrace = target.includes('}')
		}

		if (hasBrace) {
			const wellFormedParam = CONTRACT_PARAM.test(target)

			if (!wellFormedParam) {
				return {
					problem: `'${target}' is not a path param — a contract names it '{snake_case}': {order_id}`,
				}
			}
		}

		const isPathParam = CONTRACT_PARAM.test(target)
		const read = isPathParam ? `:${target.slice(1, -1)}` : target

		out.push(colon === -1 ? read : `${read}::${segment.slice(colon + 1)}`)
	}

	return {
		path: out.join('/'),
	}
}

export type RouteDeclaration = {
	/** The class declares the auth surface and this route is part of it. */
	authSurface: boolean
	/** `null` when the method is not a plain string literal. */
	method: string | null
	/** Offset of the `@Route` decorator in the source. */
	offset: number
	/** `null` when the path is not a plain string literal. */
	path: string | null
}

const OAUTH_MODULE = '@turystack/nestjs-oauth'
const ACCESS_MODULE = '@turystack/nestjs-access'
const SERVER_MODULE = '@turystack/nestjs-server'

/**
 * A top-level string option of a decorator's options object: `path: 'x'`.
 * `absent` when the object is written out and has no such key; `null` when the
 * value cannot be read as a literal — a non-literal value, an options object
 * that is not written out (`@Route(options)`), or a spread that may carry the
 * key. `as const` and `satisfies` are read through.
 */
export function stringOption(
	decorator: string,
	key: string,
	absent: string,
): string | null {
	const scanned = scan(decorator)
	const open = scanned.code.indexOf('(')
	const brace = skipSpace(scanned.code, open + 1)

	if (scanned.code[brace] !== '{') {
		return null
	}

	const entries = objectEntries(decorator, scanned.code, brace)
	const entry = entries.find((candidate) => candidate.key === key)

	if (!entry) {
		const spreads = entries.some((candidate) => candidate.spread !== undefined)

		return spreads ? null : absent
	}

	const literal =
		/^\s*(['"])([^'"]*)\1\s*(?:as\s+const|satisfies\s+[\w$.<>[\]\s|'"]+)?\s*$/.exec(
			decorator.slice(entry.value[0], entry.value[1]),
		)

	return literal ? literal[2] : null
}

/**
 * The parameter of the class's constructor that injects the OAuth
 * authorization server — typed, `@Inject`ed or `@Inject(forwardRef(() => …))`ed
 * as a value import of the `OAuthService` of `@turystack/nestjs-oauth` — and
 * that the class actually reads (`this.<name>`). An unused parameter, or a
 * type-only import Nest cannot inject, holds no authorization and grants
 * nothing.
 */
function injectsAuthorizationServer(
	source: string,
	code: string,
	info: ClassInfo,
	classEnd: number,
	oauthService: Set<string>,
): boolean {
	const ctor = info.members.find((member) => member.kind === 'constructor')

	if (!ctor?.parameters || oauthService.size === 0) {
		return false
	}

	const body = code.slice(info.offset, classEnd)

	return parametersOf(source, code, ctor.parameters).some((parameter) => {
		let injected = oauthService.has(rootName(parameter.type) ?? '')

		if (!injected) {
			injected = parameter.decorators.some((decorator) => {
				const token =
					/^@Inject\s*\(\s*(?:forwardRef\s*\(\s*\(\s*\)\s*=>\s*)?([\w$]+)\s*\)?\s*\)$/.exec(
						decorator,
					)

				if (token === null) {
					return false
				}

				return oauthService.has(token[1])
			})
		}

		if (!injected) {
			return false
		}

		return new RegExp(
			`\\bthis\\s*\\.\\s*${parameter.name.replace(/\$/g, '\\$')}(?![\\w$])`,
		).test(body)
	})
}

/**
 * Every `@Route` of every class in a controller file, with what the shape rule
 * needs to know about it.
 *
 * **The auth surface** (`CTL-7`'s stated exception in `turystack-backend-pattern`
 * › `03-controllers.md`) is identified by three facts together, none of them a
 * name: the class injects — and reads — the `OAuthService` of
 * `@turystack/nestjs-oauth`, the route is `@Public()` (the `Public` of
 * `@turystack/nestjs-access`, named or through a namespace import), and its
 * method is `POST`. Sign-in, sign-up, the sign-in code and the social sign-in
 * are steps of an OAuth authorization in progress, posted by a person who has
 * no session yet; their segments name the step, not a resource. An
 * authenticated route on that controller, a `GET` on it, and a public route on
 * any other controller are all still held to the shape.
 */
export function routeDeclarations(source: string): RouteDeclaration[] {
	const scanned = scan(source)
	const imports = importsOf(source, scanned)
	const localNames = (module: string, imported: string) =>
		new Set(
			imports
				.filter(
					(binding) =>
						binding.module === module &&
						binding.imported === imported &&
						!binding.typeOnly,
				)
				.map((binding) => binding.local),
		)
	const namespaces = (module: string) =>
		imports
			.filter(
				(binding) => binding.module === module && binding.imported === '*',
			)
			.map((binding) => binding.local)
	const oauthService = localNames(OAUTH_MODULE, 'OAuthService')
	const publicDecorator = new Set([
		...localNames(ACCESS_MODULE, 'Public'),
		...namespaces(ACCESS_MODULE).map((name) => `${name}.Public`),
	])
	const routeNames = new Set([
		...localNames(SERVER_MODULE, 'Route'),
		...namespaces(SERVER_MODULE).map((name) => `${name}.Route`),
	])

	// A fixture or a file that declares its own decorator still names it Route.
	if (routeNames.size === 0) {
		routeNames.add('Route')
	}

	const routes: RouteDeclaration[] = []

	for (const info of classesOf(source, scanned)) {
		let open = info.offset

		while (open < scanned.code.length && scanned.code[open] !== '{') {
			open += 1
		}

		const surface = injectsAuthorizationServer(
			source,
			scanned.code,
			info,
			closeOf(scanned.code, open),
			oauthService,
		)

		for (const member of info.members) {
			const route = member.decorators.find((decorator) =>
				routeNames.has(/^@([\w$.]+)\s*\(/.exec(decorator)?.[1] ?? ''),
			)

			if (!route) {
				continue
			}

			const method = stringOption(route, 'method', 'GET')
			const isPublic = member.decorators.some((decorator) => {
				const name = /^@([\w$.]+)\s*\(\s*\)$/.exec(decorator)?.[1]

				if (name === undefined) {
					return false
				}

				return publicDecorator.has(name)
			})

			routes.push({
				authSurface: surface && isPublic && method === 'POST',
				method,
				offset: source.indexOf(route, member.offset),
				path: stringOption(route, 'path', ''),
			})
		}
	}

	return routes
}

export const routeShape: Check = {
	id: 'route-shape',
	rules: [
		'CTL-7',
		'CTL-9',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const controllers = context.files.filter((file) =>
			file.endsWith('.controller.ts'),
		)
		const contracts = context.files.filter((file) => {
			const contractFile = isContractFile(file)

			if (!contractFile) {
				return false
			}

			const testOrDeclaration = /\.(?:test|spec|d)\.ts$/.test(file)

			return !testOrDeclaration
		})
		let routes = 0
		let surface = 0
		let webhooks = 0
		let kept = 0
		const decisions = await projectDecisions(context)

		violations.push(...decisionProblems(decisions, 'route-shape', 'CTL-7'))

		// The contract is the API's declaration before any controller exists, so
		// its paths are held to the same shape. Its auth surface is the `auth`
		// audience's POSTs — the sign-in steps the OAuth controller serves.
		for (const file of contracts) {
			for (const call of contractCalls(file, await context.read(file))) {
				routes += 1

				if (call.audience === AUTH_AUDIENCE && call.method === 'POST') {
					surface += 1
					continue
				}

				const providerEndpoint =
					call.audience === WEBHOOK_AUDIENCE &&
					call.method === 'POST' &&
					call.path !== null &&
					PROVIDER_SEGMENT.test(call.path)

				if (providerEndpoint) {
					webhooks += 1
					continue
				}

				// A path the owner decided to keep (`turystack.routeExceptions`).
				if (
					call.path !== null &&
					isKeptRoute(decisions, 'route-shape', call.path)
				) {
					kept += 1
					continue
				}

				if (call.path === null || call.method === null) {
					violations.push({
						file,
						line: call.line,
						message: `the route's ${call.path === null ? 'path' : 'method'} is not a string literal in a written-out defineRoute, so its shape cannot be read — write it as a literal, or the route is one this gate never checked`,
						rule: 'CTL-7',
					})
					continue
				}

				const read = controllerPath(call.path)
				const problem =
					'problem' in read
						? read.problem
						: inspectRoutePath(read.path, call.method)

				if (problem) {
					const impactRead = IMPACT_SEGMENT.test(call.path)

					violations.push({
						file,
						line: call.line,
						message: `${call.method} ${call.path}: ${problem}`,
						rule: impactRead ? 'CTL-9' : 'CTL-7',
					})
				}
			}
		}

		for (const file of controllers) {
			const source = await context.read(file)

			for (const route of routeDeclarations(source)) {
				routes += 1

				if (route.authSurface) {
					surface += 1
					continue
				}

				// The controller of a provider webhook (`controllers/webhooks/…`)
				// serves the contract's webhooks audience: its POST <provider> is
				// the same endpoint the contract already lets through.
				const providerEndpoint =
					WEBHOOK_CONTROLLER.test(file) &&
					route.method === 'POST' &&
					route.path !== null &&
					PROVIDER_SEGMENT.test(route.path)

				if (providerEndpoint) {
					webhooks += 1
					continue
				}

				if (
					route.path !== null &&
					isKeptRoute(decisions, 'route-shape', route.path)
				) {
					kept += 1
					continue
				}

				const line = lineOf(source, route.offset)

				if (route.path === null || route.method === null) {
					violations.push({
						file,
						line,
						message: `the route's ${route.path === null ? 'path' : 'method'} is not a string literal in a written-out options object, so its shape cannot be read — write \`${route.path === null ? 'path' : 'method'}:\` as a literal, or the route is one this gate never checked`,
						rule: 'CTL-7',
					})
					continue
				}

				const problem = inspectRoutePath(route.path, route.method)

				if (problem) {
					const impactRead = IMPACT_SEGMENT.test(route.path)

					violations.push({
						file,
						line,
						message: problem,
						// An `impact` segment is CTL-9's read, misplaced or not a GET.
						rule: impactRead ? 'CTL-9' : 'CTL-7',
					})
				}
			}
		}

		return conclude(
			'route-shape',
			violations,
			routes,
			`route(s) across ${controllers.length} controller(s) and ${contracts.length} contract file(s)`,
			[
				surface > 0
					? ` · ${surface} on the auth surface (public POST of the controller holding the OAuth authorization, or POST of the contract's auth audience)`
					: '',
				webhooks > 0
					? ` · ${webhooks} provider webhook endpoint(s) (POST <provider> of the contract's webhooks audience)`
					: '',
				kept > 0
					? ` · ${kept} kept by the owner (turystack.routeExceptions)`
					: '',
			].join(''),
		)
	},
}
