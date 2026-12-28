import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'
import { isProjectSource } from '@/checks/project-source.js'
import { scan } from '@/checks/source.js'

const ENTITY_SCHEMA_FILE =
	/^domains\/[^/]+\/src\/entities\/([a-z0-9-]+)\/([a-z0-9-]+)\.schema\.ts$/

/** `user-social-identity` → `userSocialIdentity`. */
export const camelOf = (kebab: string) =>
	kebab.replace(/-([a-z0-9])/g, (_, letter: string) => letter.toUpperCase())

/** The entity folder an import path reaches: `@/entities/<x>/…` or `../<x>/…`. */
function ownerOf(from: string): string | undefined {
	return /(?:@\/entities\/|^\.\.\/)([a-z0-9-]+)\//.exec(from)?.[1]
}

/** `xSchema` is `<camel>Schema` or `<camel><Upper>…Schema`. */
export function carriesName(name: string, camel: string): boolean {
	if (name === `${camel}Schema`) {
		return true
	}

	return name.startsWith(camel) && /^[A-Z]/.test(name.slice(camel.length))
}

type Exported = {
	/** The name the file exports. */
	name: string
	/** The entity folder it comes from, when it is another entity's. */
	owner?: string
}

/**
 * Every `…Schema` the file exports: `export const`, and the names of an
 * `export { a, b as c }` list — with the entity it comes from when the list
 * re-exports (`from '@/entities/<x>/…'`) or the name was imported from one.
 */
function exportedSchemas(source: string): Exported[] {
	const { code } = scan(source)
	const found: Exported[] = []
	const imported = new Map<string, string>()

	for (const match of code.matchAll(
		/\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*/g,
	)) {
		const rest = source.slice(match.index + match[0].length)
		const from = /^['"]([^'"]+)['"]/.exec(rest)?.[1] ?? ''
		const owner = ownerOf(from)

		if (!owner) {
			continue
		}

		for (const part of match[1].split(',')) {
			const local = part
				.trim()
				.replace(/^type\s+/, '')
				.split(/\s+as\s+/)
				.pop()
				?.trim()

			if (local) {
				imported.set(local, owner)
			}
		}
	}

	for (const match of code.matchAll(
		/\bexport\s+const\s+([A-Za-z_$][\w$]*Schema)\b/g,
	)) {
		found.push({
			name: match[1],
		})
	}

	for (const match of code.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}/g)) {
		const rest = source.slice(match.index + match[0].length)
		const from = /^\s*from\s*['"]([^'"]+)['"]/.exec(rest)?.[1]
		const listOwner = from ? ownerOf(from) : undefined

		for (const part of match[1].split(',')) {
			const [local = '', exported = local] = part
				.trim()
				.replace(/^type\s+/, '')
				.split(/\s+as\s+/)
				.map((word) => word.trim())

			if (!exported.endsWith('Schema')) {
				continue
			}

			found.push({
				name: exported,
				owner: listOwner ?? (from ? undefined : imported.get(local)),
			})
		}
	}

	return found
}

/**
 * Backend `SCH-5` — a closed set or sub-schema carries its entity's name.
 *
 * Every `…Schema` that `domains/<domain>/src/entities/<entity>/<entity>.schema.ts`
 * exports is the entity's own (`<entity>Schema`) or opens with the entity's
 * camelCase name (`productServiceTypeSchema`, `userSocialIdentityEventDataSchema`,
 * `organizationIdentitySchema`) — never a bare `serviceTypeSchema` that reads as
 * the whole product's. A schema the file re-exports from another entity's folder
 * carries THAT entity's name instead.
 */
export const entitySchemaPrefix: Check = {
	id: 'entity-schema-prefix',
	rules: [
		'SCH-5',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let inspected = 0

		for (const file of context.files) {
			const match = ENTITY_SCHEMA_FILE.exec(file)

			if (!match || match[1] !== match[2] || !isProjectSource(context, file)) {
				continue
			}

			inspected += 1

			const entity = match[1]
			const base = `${entity}.schema.ts`
			const source = await context.read(file)

			for (const { name, owner } of exportedSchemas(source)) {
				const expected = camelOf(owner ?? entity)

				if (carriesName(name, expected)) {
					continue
				}

				violations.push({
					file,
					message: owner
						? `\`${name}\` in ${base} is re-exported from ${owner}/ — a closed set or sub-schema carries its entity's name: \`${expected}…Schema\``
						: `\`${name}\` in ${base} — a closed set or sub-schema carries its entity's name: \`${expected}…Schema\``,
					rule: 'SCH-5',
				})
			}
		}

		return conclude(
			'entity-schema-prefix',
			violations,
			inspected,
			'entity schema file(s)',
		)
	},
}
