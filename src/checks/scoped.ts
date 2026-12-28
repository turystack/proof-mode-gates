import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { type OpeningTag, openingTags } from '@/checks/jsx-tags.js'
import { isSuffixedOperation } from '@/checks/operation-files.js'
import {
	isBlueprintApp,
	packageOf,
	reactUiTypes,
} from '@/checks/project-root.js'
import { isTestSupport } from '@/checks/project-source.js'
import { aside, scannable } from '@/checks/scope.js'
import { withoutComments } from '@/checks/slots.js'
import {
	importsOf,
	resolvedMembers,
	scan,
	typeDeclarations,
} from '@/checks/source.js'

// turystack-proof:pattern-data — the rule shapes below are the patterns being looked for, not uses of them.

/**
 * Laws that a lint plugin cannot hold, because they depend on *where the file
 * is*.
 *
 * Biome 2.2.2 loads GritQL plugins globally: the object form that accepts an
 * `includes` glob is parsed and then ignored, silently — the same config with
 * `plugins: ["./x.grit"]` reports two diagnostics and with
 * `plugins: [{ path: "./x.grit", includes: [...] }]` reports none, with no
 * error in between. So a rule that means "no `fetch` *outside the client*" or
 * "no branch on a rule *inside the boundary*" cannot be written as a plugin
 * without also firing everywhere the rule permits it.
 *
 * These live here instead, where the path is part of the input. That is not a
 * workaround — the path is genuinely part of these laws.
 */

const isBoundary = (file: string) =>
	/\.(?:controller|handler|subscriber|resolver)\.ts$/.test(file)

/**
 * An operation's own file: `use-cases/{context}/{operation}/{operation}.ts`,
 * or an orchestrator's under `orchestrators/`, the tree the backend skill lays
 * out (`UC-8`), or a `*.use-case.ts`. Reading only
 * the second left the gate with nothing to inspect on every generated domain.
 */
const isUseCase = (file: string) => {
	const named =
		/\.(?:use-case|orchestrator)\.ts$/.test(file) || isSuffixedOperation(file)

	if (named) {
		return true
	}

	return /(?:^|\/)(?:use-cases|orchestrators)\/(?:[^/]+\/)*([^/]+)\/\1\.ts$/.test(
		file,
	)
}

/**
 * Where the client lives. `~sdk/` is the folder Kubb generates into: its
 * bundled client (`~sdk/.kubb/fetch.ts`) is the one transport every call goes
 * through, and nobody edits it by hand.
 */
const isClient = (file: string) => {
	const underClientFolder = /(?:^|\/)(?:~?sdk|api|http)\//.test(file)

	if (underClientFolder) {
		return true
	}

	return /\.client\.ts$/.test(file)
}

const isTest = (file: string) => /\.(?:test|spec)\.tsx?$/.test(file)

/**
 * A story is a demo surface. Fetching sample data in one is the story doing its
 * job, not a call site skipping the client, and flagging it is how a real
 * finding gets lost in a list nobody reads.
 */
const isStory = (file: string) => /\.stories\.tsx?$/.test(file)

const isRoute = (file: string) => /(?:^|\/)routes?\/.+\.tsx$/.test(file)

/**
 * The browser's `fetch` (bare, or on `window`/`globalThis`/`self`) and axios.
 * A `.fetch(` on anything else is another object's method: `cancelOrder.fetch({
 * order_id })` is an operation of the generated SDK, the client itself.
 */
const NETWORK_CALL =
	/(?:(?<![\w.$])|\b(?:window|globalThis|self)\.)(?:fetch|axios|axiosInstance)\s*(?:\.\w+)?\(/g

/**
 * `API-1` / `FRM-6` — every call goes through the configured SDK client.
 *
 * The client is where the base URL, the auth header, the error envelope and the
 * retry policy live. A `fetch` at the call site has none of them, and it works
 * — until the session expires, or the envelope changes, or the endpoint moves.
 */
export const noFetchOutsideClient: Check = {
	id: 'no-fetch-outside-client',
	rules: [
		'API-1',
		'FRM-6',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const { excluded, files } = await scannable(context, (file) => {
			const isTypeScript = /\.(?:ts|tsx)$/.test(file)

			if (!isTypeScript) {
				return false
			}

			const client = isClient(file)

			if (client) {
				return false
			}

			const test = isTest(file) || isTestSupport(file)

			if (test) {
				return false
			}

			const story = isStory(file)

			if (story) {
				return false
			}

			const blueprintApp = isBlueprintApp(context, file)

			return !blueprintApp
		})

		for (const file of files) {
			const source = await context.read(file)

			for (const match of source.matchAll(NETWORK_CALL)) {
				violations.push({
					file,
					line: lineOf(source, match.index ?? 0),
					message:
						'calls the network directly — the client holds the base URL, the auth header, the error envelope and the retry policy, and this call has none of them',
					rule: 'API-1',
				})
			}
		}

		return conclude(
			'no-fetch-outside-client',
			violations,
			files.length,
			'call-site file(s)',
			aside(excluded),
		)
	},
}

/**
 * `ARC-DEL-1` — the delivery boundary translates, validates and delegates.
 *
 * A rule that lives in the controller is a rule the background handler does not
 * have, which is how the same operation behaves differently depending on
 * whether a person or a queue asked for it.
 */
const RULE_SHAPE =
	/\bif\s*\([^)]*\b(?:status|state|balance|total|quantity|role|plan|tier|limit)\b[^)]*[<>=!]/

export const noRuleInBoundary: Check = {
	id: 'no-rule-in-boundary',
	rules: [
		'ARC-DEL-1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const boundaries = context.files.filter(isBoundary)

		for (const file of boundaries) {
			const source = await context.read(file)
			const match = RULE_SHAPE.exec(source)

			if (!match) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, match.index),
				message:
					'branches on domain state — a rule here is a rule the queue path does not have, so the same operation behaves differently depending on who asked',
				rule: 'ARC-DEL-1',
			})
		}

		return conclude(
			'no-rule-in-boundary',
			violations,
			boundaries.length,
			'boundary file(s)',
		)
	},
}

const DOMAIN_COMPARISON =
	/\b(?:status|state|balance|total|quantity|role|plan|tier|limit)\b[\s\S]*[<>=!]/

/**
 * What reads as domain state and decides nothing about the domain: whether an
 * input came at all, how a settled promise ended, which operator a list's
 * filter carries.
 */
const NOT_A_RULE =
	/[!=]==\s*undefined\b|[!=]==\s*'(?:fulfilled|rejected)'|\.operator\s*[!=]==/

const RULE_CONDITION = new RegExp(`${RULE_SHAPE.source}[^{;]*`, 'g')

function ruleIndexOf(source: string): number | undefined {
	for (const match of source.matchAll(RULE_CONDITION)) {
		const decides = match[0]
			.split(/&&|\|\|/)
			.some(
				(clause) => DOMAIN_COMPARISON.test(clause) && !NOT_A_RULE.test(clause),
			)

		if (decides) {
			return match.index
		}
	}

	return undefined
}

/**
 * `UC-4` — a business rule is protected by the entity, not by an `if` in the
 * use case.
 *
 * Copied into the use case it holds for that one path. The entity is the only
 * place that holds for every path, including the ones written next year.
 */
export const noRuleInUseCase: Check = {
	id: 'no-rule-in-use-case',
	rules: [
		'UC-4',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const useCases = context.files.filter(isUseCase)

		for (const file of useCases) {
			const source = await context.read(file)
			const index = ruleIndexOf(source)

			if (index === undefined) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, index),
				message:
					'the rule is an `if` here — move it to an entity guard, which is the only place that holds for every path, including the ones written next year',
				rule: 'UC-4',
			})
		}

		return conclude(
			'no-rule-in-use-case',
			violations,
			useCases.length,
			'use case(s)',
		)
	},
}

/**
 * `ARC-TST-3` — test data comes from a factory derived from the contract.
 *
 * A hand-written literal is a copy of the shape at the moment it was typed. The
 * contract gains a required field, the factory fails to compile everywhere at
 * once, and the literal keeps passing while testing a shape that no longer
 * exists.
 */
export function handWrittenFixtures(source: string): number {
	return [
		...source.matchAll(
			/(?:const|let)\s+\w*(?:[Ff]ixture|[Mm]ock|[Ss]tub)\w*\s*(?::[^=]+)?=\s*\{/g,
		),
	].length
}

export const noLiteralFixture: Check = {
	id: 'no-literal-fixture',
	rules: [
		'ARC-TST-3',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const { excluded, files: tests } = await scannable(context, isTest)

		for (const file of tests) {
			const source = await context.read(file)
			const count = handWrittenFixtures(source)

			if (count === 0) {
				continue
			}

			violations.push({
				file,
				message: `${count} hand-written fixture object(s) — a literal is a copy of the shape at the moment it was typed, and it keeps passing after the contract moves`,
				rule: 'ARC-TST-3',
			})
		}

		return conclude(
			'no-literal-fixture',
			violations,
			tests.length,
			'test file(s)',
			aside(excluded),
		)
	},
}

/** Does the file hand the prop to the primitive? Where it draws none of it, or spreads into it, nothing says it does not. */
function receives(
	tags: OpeningTag[],
	primitive: string,
	member: string,
): boolean {
	const drawn = tags.filter(({ name }) => name.split('.')[0] === primitive)
	const straight = new RegExp(
		`\\s${member}\\s*=\\s*\\{\\s*(?:props\\.)?${member}\\s*\\}`,
	)

	return (
		drawn.length === 0 ||
		drawn.some((tag) => tag.spread || straight.test(tag.attributes))
	)
}

/** The names of React and of the language a primitive's contract is written with. */
const PLAIN_TYPES = new Set([
	'Array',
	'Date',
	'JSX',
	'Element',
	'MouseEvent',
	'Promise',
	'React',
	'ReactElement',
	'ReactNode',
	'Readonly',
	'ReadonlyArray',
	'Record',
	'Set',
])

/**
 * Does the type say something of the product's? `value: Workspace`,
 * `size?: OrganizationIdentitySize`, `options: Option<TValue>[]` narrow what
 * the primitive takes, and there is nothing of the primitive's to derive.
 * `value: string` beside a `Select` is the primitive's own, copied.
 */
function namesOwnType(type: string): boolean {
	const names = [
		...type.matchAll(/(?<![\w$.'"])[A-Z][\w$]*/g),
	].map((match) => match[0])

	return (
		/^\s*(?:never|unknown)\s*$/.test(type) ||
		names.some((name) => !PLAIN_TYPES.has(name))
	)
}

/**
 * `COM-5` / `USO-2` — a wrapper derives its props from the primitive.
 *
 * Retyped by hand, the wrapper's contract is a snapshot. The primitive adds a
 * prop and the wrapper cannot pass it; the primitive removes one and the
 * wrapper still advertises it.
 *
 * COM-5 names the violation itself: a component that "redeclares a parallel
 * contract (`value`/`onChange`/`placeholder`/`disabled` by hand)". So the
 * reading is by member, not by where the file sits: for every react-ui
 * component the file imports, its prop names come from the installed
 * `dist/components/<x>/<x>.types.d.ts`; the file violates when its own
 * `…Props` (in the `.tsx` or the sibling `.types.ts`) writes by hand a member
 * that primitive also declares. `children` is composition, not a retyped
 * contract; a member typed `XProps['member']`, or inherited through
 * `Omit`/`Pick`, is derived. A screen's `{ onSignedIn, tx }` beside `Card`
 * retypes nothing and passes; its `disabled` beside `Button` does not. And a
 * name two contracts happen to share is no wrapper: where the file draws the
 * primitive without that prop — a dialog's `description` beside a `Checkbox`
 * that gets none — the member is the component's own. So it is where the
 * component translates it (`onChange={handleChange}`, `value={format(value)}`)
 * or types it with a name of the product: only the prop handed straight
 * through, in the primitive's own terms, is a copy.
 *
 * When a primitive's types cannot be read, the file falls back to the coarse
 * reading — own `…Props` and no `Omit`/`Pick` is a finding — so a missing
 * install never reads as clean.
 */
export const noParallelContract: Check = {
	id: 'no-parallel-contract',
	rules: [
		'COM-5',
		'USO-2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const wrappers = context.files.filter((file) => {
			const isTsx = /\.tsx$/.test(file)

			if (!isTsx) {
				return false
			}

			const test = isTest(file)

			return !test
		})
		const contracts = new Map<string, Set<string> | undefined>()
		const contractOf = async (file: string, component: string) => {
			const key = `${packageOf(context, file) ?? ''}\0${component}`

			const cached = contracts.has(key)

			if (!cached) {
				const types = await reactUiTypes(context, file, component)

				// Followed through the .d.ts: `SelectProps` is a conditional over
				// two intersections of named types, none of them a literal.
				contracts.set(key, resolvedMembers(types, `${component}Props`))
			}

			return contracts.get(key)
		}
		let inspected = 0

		for (const file of wrappers) {
			const source = await context.read(file)
			const primitives = [
				...new Set(
					importsOf(source)
						.filter((binding) => {
							if (binding.module !== '@turystack/react-ui') {
								return false
							}

							if (binding.typeOnly) {
								return false
							}

							const isComponent = /^[A-Z]/.test(binding.imported)

							if (!isComponent) {
								return false
							}

							const isProps = /Props$/.test(binding.imported)

							return !isProps
						})
						.map((binding) => binding.imported),
				),
			]

			if (primitives.length === 0) {
				continue
			}

			inspected += 1

			const typesFile = file.replace(/\.tsx$/, '.types.ts')
			const hasTypesFile = context.files.includes(typesFile)
			const types = hasTypesFile ? await context.read(typesFile) : ''
			const own = [
				...typeDeclarations(source).map((declaration) => ({
					declaration,
					file,
					text: source,
				})),
				...typeDeclarations(types).map((declaration) => ({
					declaration,
					file: typesFile,
					text: types,
				})),
			]

			if (own.length === 0) {
				continue
			}

			const known = new Map<string, Set<string>>()
			const tags = openingTags(scan(source).code, new Set(primitives))
			let unreadable = false

			for (const primitive of primitives) {
				const contract = await contractOf(file, primitive)

				if (contract) {
					known.set(primitive, contract)
				} else {
					unreadable = true
				}
			}

			if (unreadable) {
				const derives = /\bOmit<|\bPick<|\bComponentProps(?:WithRef)?</.test(
					`${source}\n${types}`,
				)

				if (!derives) {
					const first = own[0]
					violations.push({
						file: first.file,
						line: lineOf(first.text, first.declaration.offset),
						message: `declares its own props beside ${primitives.join(', ')}, whose installed types cannot be read — so nothing proves this is not a retyped contract (install @turystack/react-ui to judge it by member)`,
						rule: 'COM-5',
					})
				}

				continue
			}

			for (const { declaration, file: where, text } of own) {
				// `Omit<SelectProps<Option, Locale>, 'onChange'> & { onChange }`:
				// the primitive already says it with the product's names.
				const inherited = text.slice(
					declaration.offset,
					declaration.members[0]?.offset,
				)
				const derives = (member: string) =>
					/\bOmit<\s*\w*Props\b/.test(inherited) &&
					inherited.includes(`'${member}'`)

				for (const member of declaration.members) {
					if (member.name === 'children') {
						continue
					}

					const borrowsProps = /\b\w*Props\s*\[/.test(member.type)

					const own = !derives(member.name) && namesOwnType(member.type)

					if (borrowsProps || own) {
						continue
					}

					const owner = [
						...known,
					].find(
						([primitive, contract]) =>
							contract.has(member.name) &&
							receives(tags, primitive, member.name),
					)?.[0]

					if (!owner) {
						continue
					}

					violations.push({
						file: where,
						line: lineOf(text, member.offset),
						message: `${declaration.name}.${member.name} is retyped by hand beside ${owner}, which declares it — derive it (Omit/Pick of ${owner}Props, or ${owner}Props['${member.name}']); a retyped contract is a snapshot, so the primitive gains a change this component cannot follow`,
						rule: 'COM-5',
					})
				}
			}
		}

		return conclude(
			'no-parallel-contract',
			violations,
			inspected,
			'component(s) beside a primitive',
		)
	},
}

/**
 * Whether a dialog file names a destructive action, read in code and copy but
 * not in comments.
 *
 * A bare `cancel` is how every dialog is dismissed — `t('cancel')`, a "Cancel"
 * button, `onCancel` — so it names no destructive action; `cancel` names one
 * only with its object: "Cancel order", `cancelSubscription`, `cancel-plan`.
 * Read as a word, it flagged every form dialog with a way out. TanStack Query's
 * `cancelQueries` stops a read in flight, and names none either.
 */
export function namesDestructiveAction(text: string): boolean {
	const destructiveVerb = /\b(?:delete|remove|destroy|revoke|excluir)\b/i.test(
		text,
	)

	if (destructiveVerb) {
		return true
	}

	return /\b[Cc]ancel(?:ar)?(?!Queries\b)(?:[ _-]+\p{L}|\p{Lu})/u.test(text)
}

/**
 * `COM-8` — a destructive confirmation composes the shared `Confirm`, or
 * `ActionImpact` (which composes `Confirm`) when it reaches other records.
 *
 * Reassembled from a dialog, a title and two buttons, it is a confirmation that
 * looks right and misses whatever the shared one learned: the focus trap, the
 * destructive tone, the impact list, the disabled state while the write runs.
 *
 * What it reads: a `.tsx` that names a destructive word and renders a
 * `Dialog`, `AlertDialog` or `Modal` must also render `<Confirm` or
 * `<ActionImpact` (or import `Confirm`). What stays `manual`: whether the
 * dialog it found is the confirmation at all (the words are a heuristic), a
 * confirmation built from something else (a `Drawer`, `window.confirm`),
 * whether `ActionImpact` — not a bare `Confirm` — is used for an action whose
 * route declares `impact: 'read'`, and whether the impact shown is the one
 * the authority read. The destructive word is read as `namesDestructiveAction`
 * says.
 */
export const noReassembledConfirm: Check = {
	id: 'no-reassembled-confirm',
	rules: [
		'COM-8',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const isTsx = /\.tsx$/.test(file)

			if (!isTsx) {
				return false
			}

			const test = isTest(file)

			if (test) {
				return false
			}

			const story = isStory(file)

			if (story) {
				return false
			}

			// The file that *is* the shared Confirm cannot compose the shared
			// Confirm. Flagging it made the fix for this law read as a
			// violation of it.
			const sharedConfirm = /(?:^|\/)components\/confirm\//.test(file)

			return !sharedConfirm
		})
		let candidates = 0

		for (const file of files) {
			const source = await context.read(file)
			const destructive = namesDestructiveAction(withoutComments(source))
			const usesDialog = /<(?:Dialog|AlertDialog|Modal)\b/.test(source)

			if (!destructive || !usesDialog) {
				continue
			}

			candidates += 1

			const composesConfirm =
				/<(?:Confirm|ActionImpact)\b|\bConfirm\b\s*from/.test(source)

			if (composesConfirm) {
				continue
			}

			violations.push({
				file,
				message:
					'assembles its own destructive confirmation — the shared Confirm carries the focus trap, the tone, the impact list and the pending state this one has to rediscover',
				rule: 'COM-8',
			})
		}

		return conclude(
			'no-reassembled-confirm',
			violations,
			candidates,
			'destructive dialog(s)',
		)
	},
}

/**
 * `RTE-L1` — a route exports `Route` by name.
 *
 * A default export cannot be found by grep, cannot be re-exported without
 * renaming, and makes every route file's public shape a matter of how it was
 * imported.
 */
export const noDefaultExportRoute: Check = {
	id: 'no-default-export-route',
	rules: [
		'RTE-L1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const routes = context.files.filter(isRoute)

		for (const file of routes) {
			const source = await context.read(file)
			const match = /^export default\b/m.exec(source)

			if (!match) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, match.index),
				message:
					'default-exports the route — export `Route` by name, so it can be found by grep and re-exported without being renamed',
				rule: 'RTE-L1',
			})
		}

		return conclude(
			'no-default-export-route',
			violations,
			routes.length,
			'route(s)',
		)
	},
}

export const SCOPED_CHECKS: Check[] = [
	noDefaultExportRoute,
	noFetchOutsideClient,
	noLiteralFixture,
	noParallelContract,
	noReassembledConfirm,
	noRuleInBoundary,
	noRuleInUseCase,
]
