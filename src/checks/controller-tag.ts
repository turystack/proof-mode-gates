import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { stringOption } from '@/checks/route-shape.js'
import { closeOf, scan } from '@/checks/source.js'

/**
 * `CTL-2` — the audience is the `prefix`, and with it the OpenAPI document;
 * the `tag` is the resource the controller serves, singular.
 *
 * A tag that repeats the audience groups every route of a document under one
 * heading that names the document again — `Console` inside the console's own
 * reference — and the controller behind it becomes one per audience instead
 * of one per resource. So two shapes are caught:
 *
 * - a `@Controller` whose `tag` is its `prefix`, or the audience folder it
 *   lives in, compared without case or separators (`partner-portal` and
 *   `PartnerPortal` are one name);
 * - in an API that has audiences — some controller declares a `prefix` — a
 *   controller file that is not at `controllers/{audience}/{domain}/`: one
 *   directly under the audience folder is the per-audience controller the
 *   law replaces.
 *
 * A single-audience API (no `prefix` anywhere) keeps `controllers/{domain}/`,
 * and its folder is a domain, so neither the folder rule nor the folder
 * comparison applies there.
 *
 * What stays `manual`: whether the tag is the *right* noun, and webhooks in
 * an isolated surface — the gate reads names and places, not intent.
 */

export type ControllerDeclaration = {
	/** Offset of the `@Controller` decorator in the source. */
	offset: number
	/** `undefined` when the options declare none; `null` when not a literal. */
	prefix: string | null | undefined
	/** `undefined` when the options declare none; `null` when not a literal. */
	tag: string | null | undefined
}

const ABSENT = '\u0000absent'

/** Every `@Controller({ … })` of a file, with its literal prefix and tag. */
export function controllerDeclarations(
	source: string,
): ControllerDeclaration[] {
	const { code } = scan(source)
	const declarations: ControllerDeclaration[] = []

	for (const match of code.matchAll(/@Controller\s*\(/g)) {
		const offset = match.index ?? 0
		const open = offset + match[0].length - 1
		const close = closeOf(code, open)

		if (close === -1) {
			continue
		}

		const decorator = source.slice(offset, close + 1)
		const read = (key: string) => {
			const value = stringOption(decorator, key, ABSENT)

			return value === ABSENT ? undefined : value
		}

		declarations.push({
			offset,
			prefix: read('prefix'),
			tag: read('tag'),
		})
	}

	return declarations
}

/** A name without case or separators: `partner-portal` ≡ `PartnerPortal`. */
function bare(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/**
 * Where a file sits under its API's `controllers/` folder: the folder itself
 * (the key a project's audiences are counted by) and the segments after it.
 */
export function controllerPlace(file: string):
	| {
			root: string
			segments: string[]
	  }
	| undefined {
	const parts = file.split('/')
	const at = parts.lastIndexOf('controllers')

	if (at === -1) {
		return undefined
	}

	return {
		root: parts.slice(0, at + 1).join('/'),
		segments: parts.slice(at + 1),
	}
}

export const controllerTag: Check = {
	id: 'controller-tag',
	rules: [
		'CTL-2',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const controllers = context.files.filter((file) =>
			file.endsWith('.controller.ts'),
		)
		const read = new Map<
			string,
			{
				declarations: ControllerDeclaration[]
				source: string
			}
		>()

		for (const file of controllers) {
			const source = await context.read(file)

			read.set(file, {
				declarations: controllerDeclarations(source),
				source,
			})
		}

		// An API has audiences when any of its controllers declares a prefix.
		const withAudiences = new Set<string>()

		for (const [file, { declarations }] of read) {
			const place = controllerPlace(file)

			if (!place) {
				continue
			}

			const declaresPrefix = declarations.some(
				(declaration) =>
					typeof declaration.prefix === 'string' &&
					declaration.prefix.length > 0,
			)

			if (declaresPrefix) {
				withAudiences.add(place.root)
			}
		}

		for (const [file, { declarations, source }] of read) {
			const place = controllerPlace(file)
			let audiences = false

			if (place !== undefined) {
				audiences = withAudiences.has(place.root)
			}
			const folder = audiences ? place?.segments[0] : undefined

			if (audiences && place && place.segments.length < 3) {
				violations.push({
					file,
					line: declarations[0]
						? lineOf(source, declarations[0].offset)
						: undefined,
					message: `a controller directly under ${place.segments.length === 1 ? `${place.root}/` : `${place.root}/${place.segments[0]}/`} — in an API with audiences a controller lives in controllers/{audience}/{domain}/, one per resource, not one per audience`,
					rule: 'CTL-2',
				})
			}

			for (const declaration of declarations) {
				const line = lineOf(source, declaration.offset)

				if (declaration.tag === null) {
					violations.push({
						file,
						line,
						message:
							"the controller's tag is not a string literal in a written-out options object, so it cannot be told apart from its audience — write `tag:` as a literal",
						rule: 'CTL-2',
					})
					continue
				}

				if (declaration.tag === undefined) {
					continue
				}

				const tag = bare(declaration.tag)
				let repeatsPrefix = false

				if (
					typeof declaration.prefix === 'string' &&
					declaration.prefix.length > 0
				) {
					const barePrefix = bare(declaration.prefix)

					repeatsPrefix = tag === barePrefix
				}

				if (repeatsPrefix) {
					violations.push({
						file,
						line,
						message: `tag '${declaration.tag}' repeats the prefix '${declaration.prefix}' — the prefix is the audience and its OpenAPI document; the tag is the resource the controller serves, singular`,
						rule: 'CTL-2',
					})
					continue
				}

				let repeatsFolder = false

				if (folder !== undefined) {
					const bareFolder = bare(folder)

					repeatsFolder = tag === bareFolder
				}

				if (repeatsFolder) {
					violations.push({
						file,
						line,
						message: `tag '${declaration.tag}' repeats the audience folder '${folder}' — the tag is the resource the controller serves, singular, never the audience`,
						rule: 'CTL-2',
					})
				}
			}
		}

		return conclude(
			'controller-tag',
			violations,
			controllers.length,
			'controller(s)',
			withAudiences.size > 0
				? ` · ${withAudiences.size} API(s) with audiences`
				: '',
		)
	},
}
