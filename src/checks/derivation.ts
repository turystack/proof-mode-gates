import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import {
	isContractFile,
	isContractSchema,
	isEntitySchema,
	isReactUiProject,
} from '@/checks/project-root.js'
import {
	camelFromSnake,
	isProjectSource,
	isTestFile,
	ruleFor,
	upperFirst,
} from '@/checks/project-source.js'
import {
	closeOf,
	objectEntries,
	scan,
	typeDeclarations,
} from '@/checks/source.js'

/**
 * Types and schemas derived from their owner, never written again (owner,
 * 2026-11-08). Each law here was a `manual` sentence the first generated
 * project broke: `organization_id` redefined in seven schemas and two of them
 * disagreeing, `key: string` beside a `Role` that has a `key`, a sign-up form
 * that rewrote by hand the schema the SDK already generated.
 */

const OBJECT_OPENERS =
	/(?:\bz\s*\.\s*(?:object|strictObject|looseObject)|\.\s*(?:extend|safeExtend))\s*\(\s*\{/g

type SchemaObject = {
	/** The `const` the object belongs to, when there is one. */
	owner?: string
	open: number
}

/** Every object literal given to `z.object(`/`.extend(`, with the `const` it belongs to. */
export function schemaObjects(code: string): SchemaObject[] {
	const declarations = [
		...code.matchAll(/\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=/g),
	].map((match) => ({
		at: match.index ?? 0,
		name: match[1],
	}))
	const objects: SchemaObject[] = []

	for (const match of code.matchAll(OBJECT_OPENERS)) {
		const open = (match.index ?? 0) + match[0].length - 1
		const owner = declarations.filter((declaration) => declaration.at < open)

		objects.push({
			open,
			owner: owner.at(-1)?.name,
		})
	}

	return objects
}

/** `organization_id` → `organizationSchema`: the schema that owns an id. */
export function ownerOfId(key: string): string {
	return `${camelFromSnake(key.slice(0, -'_id'.length))}Schema`
}

/**
 * A value written in place — `z.uuid()`, `z.string()`, or an id factory of
 * `@turystack/fields` (`PrefixedIdSchema('org')`, `IdSchema()`) — rather than
 * referenced. `z.array(organizationSchema.shape.organization_id)` holds the
 * reference, and a list filter's factory (`IdsSchema()` of query-dsl) is the
 * query grammar, not the id restated: neither is judged.
 */
export function isSchemaWrittenInPlace(value: string): boolean {
	const idFactory = /^(?:PrefixedIdSchema|IdSchema)\s*\(/.test(value)

	if (idFactory) {
		return true
	}

	const zod = /^z\s*\./.test(value)
	const arrayOfReference = /^z\s*\.\s*array\s*\(\s*[a-z][\w$]*Schema\b/.test(
		value,
	)

	return zod && !arrayOfReference
}

/**
 * `SCH-11` — an `*_id` is declared once, in its entity's schema, and
 * referenced everywhere else.
 *
 * Seven schemas each writing `organization_id` is seven chances to disagree,
 * and they did: three said `z.uuid()`, the rest `z.string()`. Outside
 * `organizationSchema` the field is `organizationSchema.shape.organization_id`
 * — a `PrefixedIdSchema('org')` written again is the same restatement, with
 * the prefix typed twice.
 * Read in the domains' entity schemas and the route contracts. An id whose
 * owner no entity schema declares is not judged.
 */
export const idSchemaOwner: Check = {
	id: 'id-schema-owner',
	rules: [
		'SCH-11',
	],
	async run(context: CheckContext) {
		const files = context.files.filter((file) => {
			let contract = isContractFile(file)

			if (!contract) {
				contract = isEntitySchema(file)
			}

			const test = isTestFile(file)

			return contract && !test
		})
		const parsed = new Map<
			string,
			{
				code: string
				objects: SchemaObject[]
				source: string
			}
		>()
		const declared = new Set<string>()

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)
			const objects = schemaObjects(code)

			parsed.set(file, {
				code,
				objects,
				source,
			})

			for (const object of objects) {
				if (object.owner !== undefined) {
					declared.add(object.owner)
				}
			}
		}

		const violations: Violation[] = []
		let judged = 0

		for (const [file, { code, objects, source }] of parsed) {
			for (const object of objects) {
				for (const entry of objectEntries(source, code, object.open)) {
					const key = entry.key ?? ''
					const identifier = /^[a-z][a-z0-9_]*_id$/.test(key)

					if (!identifier) {
						continue
					}

					const owner = ownerOfId(key)
					const known = declared.has(owner)

					if (!known) {
						continue
					}

					judged += 1

					const value = source.slice(entry.value[0], entry.value[1]).trim()
					const own = object.owner === owner
					const inPlace = isSchemaWrittenInPlace(value)

					if (own || !inPlace) {
						continue
					}

					violations.push({
						file,
						line: lineOf(source, entry.offset),
						message: `\`${key}\` is written again (\`${value.slice(0, 40)}\`) — it is declared once, in ${owner}; reference it: \`${owner}.shape.${key}\``,
						rule: 'SCH-11',
					})
				}
			}
		}

		return conclude(
			'id-schema-owner',
			violations,
			judged,
			'id field(s) with a known owner',
		)
	},
}

const RAW_PRIMITIVE =
	/^(?:readonly\s+)?(?:string|number|boolean)(?:\[\])?(?:\s*\|\s*(?:null|undefined))*$|^(?:Readonly)?Array<(?:string|number|boolean)>$/

/** An adapter's types spell what the provider sends: its wire, not our entity. */
const ADAPTER_SOURCE = /^(?:.*\/)?domains\/[^/]+\/src\/adapters\//

/** A port's types carry the provider's facts: its `status` is not our `status`. */
const PORT_SOURCE = /^(?:.*\/)?domains\/[^/]+\/src\/ports\//

/** The domain a file belongs to; `~orchestration` composes them all, so it is none. */
export function domainOf(file: string): string | undefined {
	const name = /^(?:.*\/)?domains\/([^/]+)\//.exec(file)?.[1]
	const composes = name?.startsWith('~') ?? false

	return composes ? undefined : name
}

/** Every key of every schema object of the given schema files. */
export async function entityFieldNames(
	context: CheckContext,
	accepts: (file: string) => boolean = isContractSchema,
): Promise<Set<string>> {
	const names = new Set<string>()

	for (const file of context.files.filter(accepts)) {
		const source = await context.read(file)
		const { code } = scan(source)

		for (const object of schemaObjects(code)) {
			for (const entry of objectEntries(source, code, object.open)) {
				if (entry.key !== undefined) {
					names.add(entry.key)
				}
			}
		}
	}

	return names
}

/** The fields of each entity schema, by the entity's PascalCase name. */
async function fieldsByEntity(
	context: CheckContext,
): Promise<Map<string, Set<string>>> {
	const entities = new Map<string, Set<string>>()

	for (const file of context.files.filter(isEntitySchema)) {
		const source = await context.read(file)
		const { code } = scan(source)

		for (const object of schemaObjects(code)) {
			const name = upperFirst(object.owner?.replace(/Schema$/, '') ?? '')
			const names = entities.get(name) ?? new Set<string>()

			for (const entry of objectEntries(source, code, object.open)) {
				if (entry.key !== undefined) {
					names.add(entry.key)
				}
			}

			entities.set(name, names)
		}
	}

	return entities
}

/**
 * Is a one-word field (`amount`, `reason`) the subject's own? The subject is
 * the entity the type's name carries (`RoleSeed`, `CreateRoleInput`): the
 * folder proves nothing, since an entity's types also describe the neighbours
 * it reads (`CustodyServiceRequestFacts` beside a stay).
 */
function isSubjectField(
	entities: Map<string, Set<string>>,
	type: string,
	field: string,
): boolean {
	return [
		...entities,
	].some(([entity, names]) => {
		const carried = new RegExp(`${entity}(?:$|[A-Z])`).test(type)

		return entity !== '' && carried && names.has(field)
	})
}

/**
 * `SCH-1` (backend) / `COM-2` (frontend) — an internal type is derived from
 * the schema or the entity, never written again.
 *
 * `RoleSeed = { key: string; name: string }` beside a `Role` that has both: the
 * day the role's key becomes a literal union the seed still takes any string,
 * and the typo is a 403 at run time instead of a compile error. The testable
 * half: a member typed as a bare `string`/`number`/`boolean` in a `*.types.ts`
 * whose name is a field of an entity schema of the contract. Derive it —
 * `Pick<Role, 'key' | 'name'>`, `Role['key']`, `z.infer`.
 *
 * Only what the file can derive from is judged. A domain imports neither
 * another domain nor a route contract, so its types are read against its own
 * entity schemas; `~orchestration` composes domains and is read against every
 * entity schema; an app is read against the whole contract, which is what its
 * SDK is generated from. An adapter's types are the provider's wire and derive
 * from nothing of ours.
 *
 * A name alone proves nothing when it is one common word: `amount`, `reason`
 * or `label` is the entity's only where the entity is the type's subject. A
 * compound name (`provider_account_id`) is judged wherever it can be derived:
 * in an app snake_case is the wire's spelling, while a menu option's `label`
 * is nobody's column.
 */
export const derivedInternalType: Check = {
	id: 'derived-internal-type',
	rules: [
		'SCH-1',
		'COM-2',
	],
	async run(context: CheckContext) {
		const fields = await entityFieldNames(context)

		if (fields.size === 0) {
			return conclude(
				'derived-internal-type',
				[],
				0,
				'types file(s)',
				' — no entity schema in a domain to derive from',
			)
		}

		const files = context.files.filter((file) => {
			const typesFile = file.endsWith('.types.ts')
			const source = isProjectSource(context, file)
			const adapter = ADAPTER_SOURCE.test(file)

			return typesFile && source && !adapter
		})
		const violations: Violation[] = []
		const entityFields = await entityFieldNames(context, isEntitySchema)
		const entities = await fieldsByEntity(context)
		const byDomain = new Map<string, Set<string>>()
		const fieldsFor = async (file: string) => {
			const domain = domainOf(file)

			if (domain === undefined) {
				const orchestration = /^(?:.*\/)?domains\//.test(file)

				return orchestration ? entityFields : fields
			}

			const own =
				byDomain.get(domain) ??
				(await entityFieldNames(context, (candidate) => {
					const entitySchema = isEntitySchema(candidate)

					return entitySchema && domainOf(candidate) === domain
				}))

			byDomain.set(domain, own)

			return own
		}

		for (const file of files) {
			const source = await context.read(file)
			const derivable = await fieldsFor(file)

			// A component's props are its own API (`name: string` on a field is
			// not the entity's name); the law is about internal types.
			for (const declaration of typeDeclarations(source, /^(?!.*Props$)/)) {
				for (const member of declaration.members) {
					const primitive = RAW_PRIMITIVE.test(member.type)
					const entityField = derivable.has(member.name)

					if (!primitive || !entityField) {
						continue
					}

					const compound = member.name.includes('_')
					const port = PORT_SOURCE.test(file)
					const subject =
						!port && isSubjectField(entities, declaration.name, member.name)

					if (!compound && !subject) {
						continue
					}

					violations.push({
						file,
						line: lineOf(source, member.offset),
						message: `\`${declaration.name}.${member.name}: ${member.type}\` restates a field an entity schema already types — derive it (\`Pick<Entity, '${member.name}'>\`, \`Entity['${member.name}']\`, \`z.infer\`)`,
						rule: ruleFor(context, file, {
							backend: 'SCH-1',
							frontend: 'COM-2',
						}),
					})
				}
			}
		}

		return conclude(
			'derived-internal-type',
			violations,
			files.length,
			'types file(s)',
		)
	},
}

const FRONTEND_PIECE =
	/^(?:apps\/[^/]+\/src\/(?:features|ui|layouts)|packages\/web-ui\/src)\/.+\.tsx?$/
const WEB_UI_SOURCE = /^packages\/web-ui\//

/**
 * `FRM-1` — a form's schema comes from the SDK.
 *
 * Fifteen forms of the first generated project rebuilt by hand the schema Kubb
 * already generated, and none of them imported `~sdk/schemas`. The form takes
 * the SDK's schema and `.extend`s it with what exists only in the form (a
 * password confirmation); a `z.object(` in a feature, a `ui/` piece, a layout
 * or anywhere in `packages/web-ui/src` is a parallel contract. An object inside
 * the `.extend(` is one more field the form alone has, and is not judged.
 *
 * `packages/web-ui` has no SDK — it fetches nothing, and its types arrive
 * through `Register` — so there the field schemas come from
 * `@turystack/fields` (`PersonNameSchema`, `PasswordSchema`…), the ones the
 * API's contract is built from, and the finding says so.
 */
export const noHandWrittenFormSchema: Check = {
	id: 'no-hand-written-form-schema',
	rules: [
		'FRM-1',
	],
	async run(context: CheckContext) {
		const files = context.files.filter((file) => {
			const piece = FRONTEND_PIECE.test(file)
			const source = isProjectSource(context, file)
			const test = isTestFile(file)

			return piece && source && !test
		})
		const violations: Violation[] = []

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)

			const extended = [
				...code.matchAll(/\.\s*extend\s*(?=\()/g),
			].map((match) => {
				const open = (match.index ?? 0) + match[0].length

				return [
					open,
					closeOf(code, open),
				] as const
			})
			const webUi = WEB_UI_SOURCE.test(file)
			const message = webUi
				? 'a schema written by hand in @<scope>/web-ui — the package has no SDK: validate each field with the schema of `@turystack/fields` the contract is built from (`PersonNameSchema`, `PasswordSchema`…)'
				: "a schema written by hand in a component — take the SDK's (`~sdk/schemas`) and `.extend` it only with what the form alone has"

			for (const match of code.matchAll(
				/\bz\s*\.\s*(?:object|strictObject|looseObject)\s*\(/g,
			)) {
				const at = match.index ?? 0
				const formOnly =
					!webUi && extended.some(([open, close]) => at > open && at < close)

				if (formOnly) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, at),
					message,
					rule: 'FRM-1',
				})
			}
		}

		return conclude(
			'no-hand-written-form-schema',
			violations,
			files.length,
			'frontend file(s)',
		)
	},
}

/** The react-ui fields that take a `placeholder`. */
export const PLACEHOLDER_FIELDS = new Set([
	'CurrencyInput',
	'DateInput',
	'DateRangeInput',
	'DateTimeInput',
	'DocumentInput',
	'Input',
	'MaskInput',
	'NumberInput',
	'OTPInput',
	'OtpInput',
	'PasswordInput',
	'PhoneInput',
	'Select',
	'TagsInput',
	'Textarea',
	'TimeInput',
])

/** The fields that show their own pattern (`dd/mm/yyyy`) when none is given. */
const SELF_DESCRIBED_FIELDS = new Set([
	'DateInput',
	'DateRangeInput',
	'DateTimeInput',
	'DocumentInput',
])

/** `...field` as the rest of a component's own props: the caller's placeholder. */
const OWN_REST = /\bfunction\s+[\w$]+\s*\(\s*\{[^{}()]*\.\.\.\s*field\s*,?\s*\}/

/** A spread that carries the form library's binding, never a placeholder. */
const BINDING_SPREAD = /^\{\s*\.\.\.\s*(?:field|[\w$.]+\.field|register\s*\()/

/** Where the opening tag that starts at `open` ends, in scanned code. */
function tagEnd(code: string, open: number): number {
	let depth = 0

	for (let at = open + 1; at < code.length; at += 1) {
		const character = code[at]

		if (character === '{') {
			depth += 1
		} else if (character === '}') {
			depth -= 1
		} else if (character === '>' && depth === 0) {
			return at
		}
	}

	return -1
}

/** Every top-level `{…}` of a tag's attributes. */
function spreadsOf(code: string, from: number, to: number): string[] {
	const spreads: string[] = []

	for (let at = from; at < to; at += 1) {
		if (code[at] !== '{') {
			continue
		}

		const close = closeOf(code, at)
		const text = code.slice(at, close + 1)
		const spread = /^\{\s*\.\.\./.test(text)

		if (spread) {
			spreads.push(text)
		}

		at = close === -1 ? to : close
	}

	return spreads
}

/**
 * `FRM-12` — every form field has a placeholder.
 *
 * Twenty-five files of the first generated project held a form field and four
 * of them named a placeholder. The placeholder is an example of the format
 * (`ana@empresa.com.br`), never the label again. A field whose props arrive
 * through a spread other than the form binding is not judged: its placeholder
 * may come from the caller. A date or a document field shows its own pattern
 * and is not judged. Whether a field also needs a hint or a tooltip is
 * a judgement about the rule behind it, and stays review.
 */
export const fieldPlaceholder: Check = {
	id: 'field-placeholder',
	rules: [
		'FRM-12',
	],
	async run(context: CheckContext) {
		const library = await isReactUiProject(context)

		if (library) {
			return conclude('field-placeholder', [], 0, 'form field(s)')
		}

		const files = context.files.filter((file) => {
			const component = file.endsWith('.tsx')
			const source = isProjectSource(context, file)
			const test = isTestFile(file)

			return component && source && !test
		})
		const violations: Violation[] = []
		let judged = 0

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)
			const wrapsField = OWN_REST.test(code)

			for (const match of code.matchAll(/<([A-Z][\w$]*)(?=[\s/>])/g)) {
				const field =
					PLACEHOLDER_FIELDS.has(match[1]) &&
					!SELF_DESCRIBED_FIELDS.has(match[1])

				if (!field) {
					continue
				}

				const open = match.index ?? 0
				const end = tagEnd(code, open)
				const attributes = code.slice(open, end === -1 ? undefined : end)
				const foreignSpread = spreadsOf(code, open, end).some(
					(spread) => wrapsField || !BINDING_SPREAD.test(spread),
				)

				if (foreignSpread) {
					continue
				}

				judged += 1

				const placeholder =
					/\splaceholder\s*=\s*(?!""|''|\{\s*['"]{2}\s*\})/.test(attributes)
				const written = source.slice(open, end === -1 ? undefined : end)
				const hidden = /\stype\s*=\s*["']hidden["']/.test(written)

				if (placeholder || hidden) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, open),
					message: `<${match[1]}> has no placeholder — give an example of the format (\`ana@empresa.com.br\`), never the label again`,
					rule: 'FRM-12',
				})
			}
		}

		return conclude('field-placeholder', violations, judged, 'form field(s)')
	},
}

export const DERIVATION_CHECKS: Check[] = [
	derivedInternalType,
	fieldPlaceholder,
	idSchemaOwner,
	noHandWrittenFormSchema,
]
