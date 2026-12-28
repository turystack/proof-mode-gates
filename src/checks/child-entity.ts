import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { type EntityClass, entityClassesOf } from '@/checks/entity-classes.js'
import { TABLE_ENTITY, TABLES_FILE } from '@/checks/model-naming.js'
import {
	isProjectSource,
	isTestFile,
	pascalFromKebab,
} from '@/checks/project-source.js'
import { importsOf } from '@/checks/source.js'

const IN_ENTITY_FOLDER =
	/^(domains\/([^/]+)\/src)\/entities\/([a-z0-9-]+)\/(.+)$/
const OPERATION_FOLDER = /^(domains\/[^/]+\/src)\//
const REPOSITORY_OF =
	/(?:@InjectRepository\s*\(\s*|\bRepository\s*<\s*)(['"])([\w-]+)\1/g

type Child = EntityClass & {
	domain: string
	file: string
	folder: string
	sourceRoot: string
}

const snakeOf = (pascal: string) =>
	pascal
		.replace(/Entity$/, '')
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
		.toLowerCase()

/** `order` is `Order` or `OrderEntity`, an acronym spelled either way. */
function isOwnEntity(name: string, folder: string): boolean {
	return (
		name.replace(/Entity$/, '').toLowerCase() ===
		pascalFromKebab(folder).toLowerCase()
	)
}

/** `CampaignEvaluatorUsage` opens with `CampaignEvaluator` and goes on in a new word. */
function carriesParent(name: string, folder: string): boolean {
	const parent = pascalFromKebab(folder)
	const opens = name.toLowerCase().startsWith(parent.toLowerCase())

	return opens && /^[A-Z0-9]/.test(name.slice(parent.length))
}

/** Each class a domain registers with a table, by the name its file exports. */
async function registeredEntities(context: CheckContext) {
	const registered = new Map<
		string,
		{
			file: string
			line: number
			table: string
		}
	>()

	for (const file of context.files) {
		const sourceRoot = TABLES_FILE.exec(file)?.[1]

		if (sourceRoot === undefined) {
			continue
		}

		const source = await context.read(file)
		const imports = importsOf(source)

		for (const match of source.matchAll(TABLE_ENTITY)) {
			const [, table = '', local = ''] = match
			const binding = imports.find((one) => one.local === local)

			registered.set(`${sourceRoot}:${binding?.imported ?? local}`, {
				file,
				line: lineOf(source, match.index),
				table,
			})
		}
	}

	return registered
}

/**
 * Backend `ENT-12` — a child entity lives in its parent's `.entity.ts`, carries
 * the parent's name and has no table.
 *
 * It reads `domains/<domain>/src/entities/<parent>/`. The folder's own entity is
 * the class named after it; every other entity class of the file is a child.
 * An extra `*.entity.ts` in the folder is `gate:domain-anatomy`'s finding; an
 * entity class in any other file of the folder is this one's.
 *
 * What stays `manual`: whether the group of methods needed a child at all, a
 * limit the use-case still decides by itself, and a child handed to another
 * table's write.
 */
export const childEntity: Check = {
	id: 'child-entity',
	rules: [
		'ENT-12',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const children: Child[] = []
		const registered = await registeredEntities(context)
		let inspected = 0

		const refuse = (file: string, line: number, message: string) => {
			violations.push({
				file,
				line,
				message,
				rule: 'ENT-12',
			})
		}

		for (const file of context.files) {
			const [, sourceRoot = '', domain = '', folder = '', inner = ''] =
				IN_ENTITY_FOLDER.exec(file) ?? []
			const isRead =
				folder !== '' && isProjectSource(context, file) && !isTestFile(file)

			if (!isRead) {
				continue
			}

			const isEntityFile = inner === `${folder}.entity.ts`
			const source = await context.read(file)
			const classes = entityClassesOf(source)

			if (!isEntityFile) {
				const isAnatomyFinding = inner.endsWith('.entity.ts')

				for (const { name, offset } of isAnatomyFinding ? [] : classes) {
					refuse(
						file,
						lineOf(source, offset),
						`\`${name}\` is an entity outside \`${folder}.entity.ts\` — a child entity lives in its parent's file, whatever its size`,
					)
				}

				continue
			}

			inspected += 1

			const own =
				classes.find(({ name }) => isOwnEntity(name, folder)) ??
				classes.find(({ name }) => registered.has(`${sourceRoot}:${name}`)) ??
				(classes.length === 1 ? classes[0] : undefined)
			const imports = importsOf(source)

			for (const entityClass of classes) {
				if (entityClass === own) {
					continue
				}

				const { name, offset, schema } = entityClass
				const line = lineOf(source, offset)
				const hasParentName = carriesParent(name, folder)
				const schemaModule = imports.find((one) => one.local === schema)?.module
				const isParentSchema = new RegExp(
					`(?:^|/)${folder}(?:\\.schema|/index)(?:\\.[cm]?[jt]s)?$`,
				).test(schemaModule ?? '')

				children.push({
					...entityClass,
					domain,
					file,
					folder,
					sourceRoot,
				})

				if (!hasParentName) {
					refuse(
						file,
						line,
						`\`${name}\` is a child of \`${folder}\` and does not say so — it opens with the parent's name: \`${pascalFromKebab(folder)}${name.replace(/Entity$/, '')}\``,
					)
				}

				if (schema !== undefined && !isParentSchema) {
					refuse(
						file,
						line,
						`the schema of \`${name}\` is not in \`${folder}.schema.ts\` — a child's schema lives in its parent's schema file`,
					)
				}
			}
		}

		for (const { folder, name, sourceRoot } of children) {
			const table = registered.get(`${sourceRoot}:${name}`)

			if (table) {
				refuse(
					table.file,
					table.line,
					`table \`${table.table}\` is registered with \`${name}\`, a child in \`${folder}.entity.ts\` — a child has no table; once it is stored it is an entity of its own, in its own folder under \`entities/\``,
				)
			}
		}

		if (children.length > 0) {
			for (const file of context.files) {
				const sourceRoot = OPERATION_FOLDER.exec(file)?.[1]
				const siblings = children.filter(
					(child) => child.sourceRoot === sourceRoot,
				)
				const isRead =
					siblings.length > 0 &&
					isProjectSource(context, file) &&
					!isTestFile(file)

				if (!isRead) {
					continue
				}

				const source = await context.read(file)
				const seen = new Set<string>()

				for (const match of source.matchAll(REPOSITORY_OF)) {
					const table = (match[2] ?? '').replaceAll('-', '_')
					const child = siblings.find(({ domain, name }) => {
						const snake = snakeOf(name)

						return (
							table === snake ||
							table === `${domain.replaceAll('-', '_')}_${snake}`
						)
					})

					if (!child || seen.has(table)) {
						continue
					}

					seen.add(table)
					refuse(
						file,
						lineOf(source, match.index),
						`a repository of \`${table}\` is injected, and \`${child.name}\` is a child in \`${child.folder}.entity.ts\` — a child has no repository and is never written`,
					)
				}
			}
		}

		return conclude(
			'child-entity',
			violations,
			inspected,
			'entity file(s)',
			`, ${children.length} child entit${children.length === 1 ? 'y' : 'ies'}`,
		)
	},
}
