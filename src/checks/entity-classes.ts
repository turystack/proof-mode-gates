import { decoratorsBefore, rootName, scan } from '@/checks/source.js'

export type EntityClass = {
	/** Whether `@Entity(…)` stands right before it. */
	isDecorated: boolean
	name: string
	/** Offset of the `class` keyword. */
	offset: number
	/** What `EntityOf(…)` opens with: `orderSchema`, or `z` for one written in place. */
	schema?: string
}

const CLASS = /\bclass\s+([A-Za-z_$][\w$]*)/g
const EXTENDS_ENTITY =
	/^class\s+[\w$]+\s+extends\s+(?:TrackedEntity\b|EntityOf\s*(?:<[^()]*>\s*)?\(([\s\S]{0,200}))/
const BEFORE_CLASS = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?$/

/** Every entity a file declares: a class over `EntityOf(…)`, or one marked `@Entity(…)`. */
export function entityClassesOf(source: string): EntityClass[] {
	const { code } = scan(source)

	return [
		...code.matchAll(CLASS),
	].flatMap((match) => {
		const [, name = ''] = match
		const extended = EXTENDS_ENTITY.exec(code.slice(match.index))
		const isDecorated = decoratorsBefore(
			source,
			code,
			match.index,
			BEFORE_CLASS,
		).some((decorator) => /^@Entity\s*\(/.test(decorator))

		return extended || isDecorated
			? [
					{
						isDecorated,
						name,
						offset: match.index,
						schema: rootName(extended?.[1]),
					},
				]
			: []
	})
}
