import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { contractPath } from '@/checks/contract-first.js'
import { controllerDeclarations } from '@/checks/controller-tag.js'
import { stringOption } from '@/checks/route-shape.js'
import {
	classesOf,
	closeOf,
	decoratorsBefore,
	objectEntries,
	scan,
} from '@/checks/source.js'

/**
 * `CTL-20` — a route that asks for a session declares its 401, and one that
 * asks for a permission its 403.
 *
 * Nobody writes the two on a route: `defineContract({ access })` derives them
 * from the audiences `AccessModule` guards by. So there are two ways to lose
 * them, and both read as green everywhere else until the E2E suite starts:
 *
 * - the contract is never told the audiences, or is told others than the ones
 *   `AccessModule.register` receives;
 * - a route's guards are not what its audience says — a `@Public()` sign-out,
 *   a session with no permission — and its `defineRoute` does not say so with
 *   `access: 'public' | 'session'`, or says it of a route that is guarded.
 *
 * Read statically, so what cannot be read is not judged: a computed path or
 * `access`, a route the contract does not declare (`contract-drift`), a route
 * a library mounts (it declares its own) and a guard in a base class. The
 * E2E setup compares the whole of it with the document the API serves.
 */

type Access = 'permission' | 'public' | 'session'

const CONTROLLER = /^apps\/[^/]+\/src\/.+\.controller\.ts$/
const ASSEMBLY = /^(apps\/[^/]+)\/src\/(?:contract\/)?contract\.ts$/
const TEST = /\.(?:test|spec|d)\.ts$/
const ROUTE = /^@Route\s*\(/
const DEFINE_CONTRACT = /\bdefineContract\s*\(/g
const REGISTER = /\bAccessModule\s*\.\s*register(?:Async)?\s*\(/g
const DEFINE_ROUTE = /\bdefineRoute\s*(?:<[^(]*>)?\s*\(/g
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

/** What the guards of a decorator run enforce, or nothing when it has none. */
function guardOf(decorators: readonly string[]): Access | undefined {
	const has = (pattern: RegExp) =>
		decorators.some((decorator) => pattern.test(decorator))

	if (has(/^@ACL\s*\(/)) {
		return 'permission'
	}

	return has(/^@Auth\s*\(/) ? 'session' : undefined
}

/** The value of `key` in the first object literal of each call, as written. */
function optionOf(
	source: string,
	code: string,
	call: RegExp,
	key: string,
): {
	offset: number
	/** `undefined` when the literal has no such key; `null` when it is unread. */
	value: string | null | undefined
}[] {
	return [
		...code.matchAll(call),
	].map((match) => {
		const offset = match.index
		const open = offset + match[0].length - 1
		const close = closeOf(code, open)
		const brace = code.indexOf('{', open)

		if (close === -1 || brace === -1 || brace > close) {
			return {
				offset,
				value: null,
			}
		}

		const entries = objectEntries(source, code, brace)
		const entry = entries.find((candidate) => candidate.key === key)

		if (entry) {
			return {
				offset,
				value: source.slice(entry.value[0], entry.value[1]).trim() || key,
			}
		}

		return {
			offset,
			value: entries.some((candidate) => candidate.spread !== undefined)
				? null
				: undefined,
		}
	})
}

/** The audiences the project declares public, in the object of that name. */
async function publicAudiencesOf(
	context: CheckContext,
	name: string,
): Promise<Set<string> | undefined> {
	const declaration = new RegExp(
		`\\bexport\\s+const\\s+${name.replaceAll('$', '\\$')}\\b[\\s\\S]*?=\\s*(?=\\{)`,
	)

	for (const file of context.files) {
		if (!/\.ts$/.test(file) || TEST.test(file)) {
			continue
		}

		const source = await context.read(file)

		if (!source.includes(name)) {
			continue
		}

		const { code } = scan(source)
		const match = declaration.exec(code)

		if (!match) {
			continue
		}

		return new Set(
			objectEntries(source, code, match.index + match[0].length)
				.filter((entry) =>
					/\bpublic\s*:\s*true\b/.test(
						code.slice(entry.value[0], entry.value[1]),
					),
				)
				.map((entry) => entry.key)
				.filter((key): key is string => typeof key === 'string'),
		)
	}

	return undefined
}

/** A `version: 2` written out; `null` when it is not a literal. */
function versionOf(call: string, absent: string | null): string | null {
	const { code } = scan(call)
	const brace = code.indexOf('{')

	if (brace === -1) {
		return absent
	}

	const entry = objectEntries(call, code, brace).find(
		(candidate) => candidate.key === 'version',
	)

	if (!entry) {
		return absent
	}

	const written = call.slice(entry.value[0], entry.value[1]).trim()

	return /^(['"]?)(\d+)\1$/.exec(written)?.[2] ?? null
}

/** What a name stands for, when the file only renames it: `const a = B`. */
function aliased(source: string, name: string): string {
	const alias = new RegExp(
		`\\bconst\\s+${name.replaceAll('$', '\\$')}\\s*=\\s*([A-Za-z_$][\\w$]*)\\s*(?:;|\\n|$)`,
	).exec(scan(source).code)

	return alias?.[1] ?? name
}

type Handler = {
	access: Access
	audience: string | null
	file: string
	key: string
	line: number
}

/** Each `@Route` of a controller file, with what its guards enforce. */
function handlersOf(file: string, source: string): Handler[] {
	const scanned = scan(source)
	const { code } = scanned
	const controllers = controllerDeclarations(source)
	const handlers: Handler[] = []

	for (const info of classesOf(source, scanned)) {
		const own = decoratorsBefore(
			source,
			code,
			info.offset,
			/^\s*(?:(?:export|default|abstract)\s+)*$/,
		)
		const controller = own.find((decorator) =>
			/^@Controller\s*\(/.test(decorator),
		)
		const declaration = controllers.find(
			({ offset }) =>
				controller !== undefined &&
				offset < info.offset &&
				source.startsWith(controller, offset),
		)
		const base =
			controller === undefined ? null : stringOption(controller, 'path', '')

		for (const member of info.members) {
			const route = member.decorators.find((decorator) => ROUTE.test(decorator))

			if (!route || base === null) {
				continue
			}

			const path = stringOption(route, 'path', '')
			const method = stringOption(route, 'method', 'GET')

			const version = versionOf(route, versionOf(controller as string, '1'))

			if (path === null || method === null || version === null) {
				continue
			}

			handlers.push({
				access:
					guardOf([
						...own,
						...member.decorators,
					]) ?? 'public',
				audience: declaration?.prefix ?? null,
				file,
				key: `${method} ${version === '1' ? '' : `v${version} `}${contractPath(base, path)}`,
				line: lineOf(source, source.indexOf(route, member.offset)),
			})
		}
	}

	return handlers
}

type Declared = {
	access: string | null
	line: number
}

/** What each `defineRoute` of a route contract says of its access. */
function declaredOf(source: string): Map<string, Declared> {
	const { code } = scan(source)
	const declared = new Map<string, Declared>()

	for (const match of code.matchAll(DEFINE_ROUTE)) {
		const open = match.index + match[0].length - 1
		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		const call = source.slice(open, close + 1)
		const method = stringOption(call, 'method', '')
		const path = stringOption(call, 'path', '')

		const version = versionOf(call, '1')

		if (method === null || path === null || version === null) {
			continue
		}

		declared.set(`${method} ${version === '1' ? '' : `v${version} `}${path}`, {
			access: stringOption(call, 'access', ''),
			line: lineOf(source, match.index),
		})
	}

	return declared
}

/** What the contract of a route loses, or invents, against its guards. */
function mismatch(declared: Access, guarded: Access): string {
	if (guarded === 'public') {
		return 'a public route promising refusals no guard answers'
	}

	if (guarded === 'session') {
		return declared === 'public'
			? 'a route with a session and no 401'
			: 'a route that asks for no permission promising a 403'
	}

	return declared === 'public'
		? 'a route with a session and a permission, and neither its 401 nor its 403'
		: 'a route with a permission and no 403'
}

export const routeAccess: Check = {
	id: 'route-access',
	rules: [
		'CTL-20',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const assemblies = context.files.filter((file) => ASSEMBLY.test(file))
		let inspected = 0

		for (const assembly of assemblies) {
			const api = ASSEMBLY.exec(assembly)?.[1] as string
			const source = await context.read(assembly)
			const [contract] = optionOf(
				source,
				scan(source).code,
				DEFINE_CONTRACT,
				'access',
			)

			if (!contract) {
				continue
			}

			if (contract.value && IDENTIFIER.test(contract.value)) {
				contract.value = aliased(source, contract.value)
			}

			const handlers: Handler[] = []
			const registered: string[] = []

			for (const file of context.files) {
				if (
					!file.startsWith(`${api}/src/`) ||
					!/\.ts$/.test(file) ||
					TEST.test(file)
				) {
					continue
				}

				const text = await context.read(file)

				if (CONTROLLER.test(file)) {
					handlers.push(...handlersOf(file, text))
				}

				if (!text.includes('AccessModule')) {
					continue
				}

				for (const { value } of optionOf(
					text,
					scan(text).code,
					REGISTER,
					'audiences',
				)) {
					if (value && IDENTIFIER.test(value)) {
						registered.push(aliased(text, value))
					}
				}
			}

			// An API nobody signs in to has nothing to declare.
			if (
				registered.length === 0 &&
				handlers.every(({ access }) => access === 'public')
			) {
				continue
			}

			inspected += handlers.length || 1

			const line = lineOf(source, contract.offset)

			if (contract.value === undefined) {
				violations.push({
					file: assembly,
					line,
					message: `defineContract is not told who may call each audience — a route with a session goes without its 401 and one with a permission without its 403; pass \`access: ${registered[0] ?? 'AUDIENCE_ACCESS'}\`, the audiences AccessModule.register receives`,
					rule: 'CTL-20',
				})
				continue
			}

			const isAnother =
				contract.value !== null &&
				registered.length > 0 &&
				!registered.includes(contract.value)

			if (isAnother) {
				violations.push({
					file: assembly,
					line,
					message: `the contract's access is not the audiences AccessModule.register receives (${registered.join(', ')}) — the guards and the contract read one object, or they diverge`,
					rule: 'CTL-20',
				})
			}

			const name =
				contract.value && IDENTIFIER.test(contract.value)
					? contract.value
					: registered[0]
			const open = name ? await publicAudiencesOf(context, name) : undefined

			if (!open) {
				continue
			}

			const contracts = new Map<string, Map<string, Declared>>()

			for (const handler of handlers) {
				const file = handler.file.replace(/\.ts$/, '.contract.ts')

				if (handler.audience === null || !context.files.includes(file)) {
					continue
				}

				const known =
					contracts.get(file) ?? declaredOf(await context.read(file))
				contracts.set(file, known)

				const declared = known.get(handler.key)

				if (!declared || declared.access === null) {
					continue
				}

				const isOpenAudience = open.has(handler.audience)
				const derived =
					declared.access || (isOpenAudience ? 'public' : 'permission')

				if (derived === handler.access) {
					continue
				}

				const isMisplaced = isOpenAudience && handler.access !== 'public'
				const written =
					handler.access === 'permission'
						? 'drop its `access`'
						: `write \`access: '${handler.access}'\` on its defineRoute`
				const fix = isMisplaced
					? `'${handler.audience}' is a public audience: serve it on one people sign in to`
					: written

				violations.push({
					file,
					line: declared.line,
					message: `${handler.key}: ${mismatch(derived as Access, handler.access)} — guarded as '${handler.access}' (${handler.file}:${handler.line}), declared '${derived}'; ${fix}`,
					rule: 'CTL-20',
				})
			}
		}

		return conclude(
			'route-access',
			violations,
			inspected,
			`route(s) across ${assemblies.length} contract(s)`,
		)
	},
}
