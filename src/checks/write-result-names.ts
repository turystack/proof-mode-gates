import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { operationKind } from '@/checks/operation-files.js'
import {
	LIFECYCLE_VERBS,
	leadingVerb,
	projectLifecycleVerbs,
	READ_VERBS,
	TABLE_VERBS,
} from '@/checks/operation-naming.js'
import {
	isProjectSource,
	upperFirst,
	wordsOf,
} from '@/checks/project-source.js'
import {
	classesOf,
	closeOf,
	scan,
	skipSpace,
	splitTopLevel,
} from '@/checks/source.js'

/** The repository's writes that answer a row, and the ones that answer the rows. */
const ONE_ROW = new Map([
	[
		'deleteById',
		'Deleted',
	],
	[
		'insert',
		'Created',
	],
	[
		'restoreById',
		'Restored',
	],
	[
		'softDeleteById',
		'Deleted',
	],
	[
		'update',
		'Updated',
	],
	[
		'updateById',
		'Updated',
	],
	[
		'upsert',
		'Saved',
	],
])

/** `deleteManyByIds` and `purge…` answer a count, not rows. */
const MANY_ROWS = new Map([
	[
		'deleteMany',
		'Deleted',
	],
	[
		'insertMany',
		'Created',
	],
	[
		'softDeleteMany',
		'Deleted',
	],
	[
		'updateMany',
		'Updated',
	],
	[
		'upsertMany',
		'Saved',
	],
])

/** What the verbs of the table leave behind, for the name a finding suggests. */
const DONE = new Map([
	[
		'Change',
		'Changed',
	],
	[
		'Create',
		'Created',
	],
	[
		'Delete',
		'Deleted',
	],
	[
		'Update',
		'Updated',
	],
])

/** Verbs that answer, check or prepare: what they return was not written by them. */
const ANSWERING_VERBS = new Set<string>([
	...READ_VERBS,
	'Build',
	'Calculate',
	'Check',
	'Count',
	'Lock',
	'Prepare',
	'Quote',
	'Resolve',
	'Search',
	'Verify',
])

/** Past participles that do not end in `ed`. */
const IRREGULAR = new Set([
	'Bent',
	'Begun',
	'Blown',
	'Born',
	'Bought',
	'Bound',
	'Broadcast',
	'Broken',
	'Brought',
	'Built',
	'Cast',
	'Caught',
	'Chosen',
	'Cut',
	'Dealt',
	'Done',
	'Drawn',
	'Driven',
	'Fed',
	'Forbidden',
	'Forgiven',
	'Forgotten',
	'Fought',
	'Found',
	'Frozen',
	'Given',
	'Gone',
	'Grown',
	'Heard',
	'Held',
	'Hidden',
	'Hit',
	'Kept',
	'Known',
	'Laid',
	'Led',
	'Left',
	'Lent',
	'Lost',
	'Made',
	'Met',
	'Mistaken',
	'Paid',
	'Proven',
	'Put',
	'Read',
	'Ridden',
	'Risen',
	'Run',
	'Seen',
	'Sent',
	'Set',
	'Shaken',
	'Shown',
	'Shut',
	'Sold',
	'Sought',
	'Spent',
	'Split',
	'Spread',
	'Stolen',
	'Struck',
	'Swept',
	'Sworn',
	'Taken',
	'Taught',
	'Thrown',
	'Told',
	'Torn',
	'Understood',
	'Upheld',
	'Withdrawn',
	'Withheld',
	'Won',
	'Worn',
	'Written',
])

/** `Prepaid`, `Resent`, `Unset`: what goes before a participle and leaves it one. */
const PREFIX = /^(?:Mis|Over|Pre|Re|Un)(?=[a-z])/

/** Words that end in `ed` and tell nothing that happened. */
const NO_PARTICIPLE = new Set([
	'Bed',
	'Breed',
	'Embed',
	'Feed',
	'Hundred',
	'Need',
	'Red',
	'Seed',
	'Speed',
])

/** What follows a participle and belongs to it: `rentalUnitHandedOver`, `sessionCheckedIn`. */
const PARTICLES = new Set([
	'Back',
	'Down',
	'In',
	'Off',
	'On',
	'Out',
	'Over',
	'Up',
])

const PLURALS = new Map([
	[
		'Child',
		'Children',
	],
	[
		'Data',
		'Data',
	],
	[
		'Media',
		'Media',
	],
	[
		'Metadata',
		'Metadata',
	],
	[
		'Person',
		'People',
	],
	[
		'Staff',
		'Staff',
	],
])

const REPOSITORY_WRITE = new RegExp(
	`\\bthis\\s*\\.\\s*(\\w+)Repository\\s*\\.\\s*(${[
		...ONE_ROW.keys(),
		...MANY_ROWS.keys(),
	].join('|')})\\s*(?:<[^()]*>)?\\s*\\(`,
	'g',
)
const USE_CASE_CALL = /\bthis\s*\.\s*(\w+)UseCase\s*\.\s*execute\s*\(/g
const BINDING =
	/(?:\b(?:const|let|var)\s+|[;{}\n]\s*)([\w$]+|\[[^[\]]*\])\s*(?::[^=;{}\n]*)?=\s*((?:\(\s*)*)(?:await\s+)?((?:\(\s*)*)$/

/** What turns the result into another value: a comparison, a condition, a member of it. */
const TRANSFORMED =
	/^(?:\?\.|\.(?!\s*catch\b)|\[|\?(?!\?)|&&|[<>]|[=!]==?|(?:in|instanceof)\b)/

export const lowerFirst = (name: string) =>
	name.charAt(0).toLowerCase() + name.slice(1)

/** `Category` → `Categories`, `Box` → `Boxes`; a word already in `s` stays. */
function pluralOf(word: string): string {
	const irregular = PLURALS.get(word)
	const isPlural = [
		...PLURALS.values(),
	].includes(word)

	if (irregular || isPlural) {
		return irregular ?? word
	}

	if (/[^aeiou]y$/.test(word)) {
		return `${word.slice(0, -1)}ies`
	}

	if (/(?:ss|x|ch|sh)$/.test(word)) {
		return `${word}es`
	}

	return word.endsWith('s') ? word : `${word}s`
}

/** Every plural a noun may take: a word in `s` may be one already, or have its own (`Statuses`). */
function pluralsOf(word: string): string[] {
	const own = /sis$/.test(word) ? word.replace(/is$/, 'es') : `${word}es`

	return /[^s]s$/.test(word)
		? [
				word,
				own,
			]
		: [
				pluralOf(word),
			]
}

export const isSameNoun = (left: string, right: string) =>
	left === right ||
	pluralsOf(left).includes(right) ||
	pluralsOf(right).includes(left) ||
	pluralOf(left) === pluralOf(right)

export const wordsIn = (name: string) => wordsOf(upperFirst(name))

const isParticiple = (word: string) =>
	IRREGULAR.has(word) ||
	IRREGULAR.has(upperFirst(word.replace(PREFIX, ''))) ||
	(/[a-z]ed$/.test(word) && !NO_PARTICIPLE.has(word))

/** Whether a name ends by telling what happened: `orderPaid`, `unitHandedOver`, `cardSetAsDefault`. */
export function endsInParticiple(name: string): boolean {
	const all = wordsIn(name)
	const as = all.lastIndexOf('As')
	const words = as > 0 && as < all.length - 1 ? all.slice(0, as) : all
	const last = words.at(-1) ?? ''
	const told = PARTICLES.has(last) ? (words.at(-2) ?? '') : last

	return words.length > 1 && isParticiple(told)
}

type Bound = {
	/** Whether the name holds one element of a list: `const [sessionRevoked] = …`. */
	isElement: boolean
	name: string
	offset: number
}

/** The names a call's result goes to; none when it is read in place or returned. */
function boundTo(code: string, index: number, open: number): Bound[] {
	const close = closeOf(code, open)
	const from = Math.max(0, index - 400)
	const match = BINDING.exec(code.slice(from, index))

	if (close === -1 || !match) {
		return []
	}

	const [whole, target = '', outer = '', inner = ''] = match
	const opened = `${outer}${inner}`.replace(/\s/g, '').length
	let after = code.slice(close + 1).replace(/^\s*!(?!=)/, '')

	for (let count = 0; count < opened; count += 1) {
		after = after.replace(/^\s*\)\s*(?:!(?!=))?/, '')
	}

	const isTransformed = TRANSFORMED.test(after.trimStart())

	if (isTransformed) {
		return []
	}

	const at = from + match.index + whole.indexOf(target)

	if (!target.startsWith('[')) {
		return [
			{
				isElement: false,
				name: target,
				offset: at,
			},
		]
	}

	return splitTopLevel(code, at + 1, at + target.length - 1).flatMap(
		([start, end]) => {
			const first = skipSpace(code, start)
			const name = /^[A-Za-z_$][\w$]*/.exec(code.slice(first, end))?.[0]

			return name
				? [
						{
							isElement: true,
							name,
							offset: first,
						},
					]
				: []
		},
	)
}

/** Whether the file announces the result under its own name: `publish(OrderPaid, orderPaid)`. */
const isNamedAfterEvent = (code: string, name: string) =>
	new RegExp(
		`\\bpublish\\s*\\(\\s*${upperFirst(name).replaceAll('$', '\\$')}\\b`,
	).test(code)

/** The one event published with this result after it is bound, as a variable: `orderPaid`. */
function announcedAs(
	code: string,
	{ name, offset }: Bound,
): string | undefined {
	const published = new RegExp(
		`\\bpublish\\s*\\(\\s*([A-Z]\\w*)\\s*,\\s*(?:\\{\\s*\\.\\.\\.\\s*)?${name.replaceAll('$', '\\$')}\\s*[,)]`,
		'g',
	)
	const events = new Set(
		[
			...code.slice(offset).matchAll(published),
		].map(([, event = '']) => event),
	)
	const [event = ''] = events

	return events.size === 1 ? lowerFirst(event) : undefined
}

/** The event published for each row of a list, in the plural: `sessionsRevoked`. */
function announcedEach(
	code: string,
	{ name, offset }: Bound,
	noun: string,
): string | undefined {
	const row = new RegExp(
		`\\bfor\\s*\\(\\s*const\\s+(\\w+)\\s+of\\s+${name.replaceAll('$', '\\$')}\\s*\\)`,
	).exec(code.slice(offset))
	const event = row?.[1]
		? announcedAs(code, {
				isElement: true,
				name: row[1],
				offset: offset + row.index,
			})
		: undefined
	const words = event ? wordsIn(event) : []

	return words.includes(noun)
		? lowerFirst(
				words.map((word) => (word === noun ? pluralOf(noun) : word)).join(''),
			)
		: undefined
}

/**
 * Whether a use-case hands back the resource it is named after: it declares
 * `Promise<Order>`, or declares nothing and returns only what the resource's
 * own repository answered. Anything else — a token, a result with parts, a
 * list that may hold rows it left as they were — is not what it wrote.
 */
function answersResource(source: string, name: string, noun: string): boolean {
	const scanned = scan(source)
	const { code } = scanned
	const unit = classesOf(source, scanned).find(
		(candidate) => candidate.name === name,
	)
	const position =
		unit?.members.findIndex((member) => member.name === 'execute') ?? -1
	const execute = unit?.members[position]
	const isWriting =
		/Repository\s*\.\s*(?:insert|update|upsert|delete|softDelete|restore)/.test(
			code,
		)

	if (!unit || !execute?.parameters || !isWriting) {
		return false
	}

	const [, end] = execute.parameters
	const annotation = /^\)?\s*:\s*Promise\s*<\s*(\w+)\s*>/.exec(
		code.slice(end, end + 300),
	)?.[1]

	if (annotation) {
		return isSameNoun(wordsOf(annotation).at(-1) ?? '', noun)
	}

	if (/^\)?\s*:/.test(code.slice(end, end + 40))) {
		return false
	}

	const body = code.slice(
		end,
		unit.members[position + 1]?.offset ??
			closeOf(code, code.indexOf('{', unit.offset)),
	)
	const returned = [
		...body.matchAll(/\breturn\b\s*([^\n;]*)/g),
	].map(([, value = '']) => value.trim())
	const owned = [
		...body.matchAll(
			/\b(?:const|let)\s+(\w+)\s*(?::[^=;]*)?=\s*await\s+this\s*\.\s*(\w+)Repository\s*\.\s*(?!exists|count)\w+/g,
		),
	]
		.filter(([, , repository = '']) =>
			isSameNoun(wordsIn(repository).at(-1) ?? '', noun),
		)
		.map(([, variable]) => variable)

	return returned.length > 0 && returned.every((value) => owned.includes(value))
}

type Expected = {
	/** The event of each row, when the name holds a list of them. */
	announced?: string
	/** Whether the name holds a list, which is never named as one event. */
	isList?: boolean
	/** Whether a word of the name is the resource. */
	isResource: (word: string) => boolean
	/** What wrote it, for the message. */
	origin: string
	/** The name to suggest when no event gives one. */
	suggestion: string
}

/** A use-case's resource, when its verb writes: `cancelOrder` → `Order`. */
function resourceOf(
	operation: string,
	verbs: readonly string[],
):
	| {
			resource: string
			verb: string
	  }
	| undefined {
	const name = upperFirst(operation)
	const [firstWord = ''] = wordsOf(name)
	const verb = leadingVerb(name, verbs) ?? firstWord
	const resource = name.slice(verb.length)

	return ANSWERING_VERBS.has(firstWord) || resource === ''
		? undefined
		: {
				resource,
				verb,
			}
}

/**
 * Backend `PRJ-21` — the result of a write is named by its resource and what
 * happened to it: `productPublished`, never `saved`.
 *
 * It reads the use-cases, orchestrators, flows and steps of `domains/`. The
 * name ends in a past participle and carries the last word of the resource, so
 * a table's prefix may stay out (`billingProductRepository` →
 * `productCreated`) and a qualifier may come in (`previousItemCanceled`). The
 * rows of a `…Many` are plural; an element taken from them is singular. A name
 * that is the event the file publishes passes as it is.
 *
 * A use-case's result is read only when the use-case proves to answer the
 * resource it is named after.
 *
 * Limits: a result that reaches its name through a ternary, `&&`, an index, a `Promise.all`, a
 * transaction's callback or an object pattern is not read, nor is one of an
 * orchestrator, a flow or a step. What stays `manual`: whether the participle
 * is the right one, a read's plain name, and the context of a loose value (the
 * answer of a record's question is `gate:record-predicate-names`).
 */
export const writeResultNames: Check = {
	id: 'write-result-names',
	rules: [
		'PRJ-21',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const verbs = [
			...TABLE_VERBS,
			...LIFECYCLE_VERBS,
			...(await projectLifecycleVerbs(context)).verbs,
		]
		const files = context.files.filter(
			(file) =>
				file.startsWith('domains/') &&
				operationKind(file) !== undefined &&
				isProjectSource(context, file),
		)
		const useCases = new Map<string, string[]>()

		for (const file of files) {
			const name = /\/([^/]+)\.use-case\.ts$/.exec(file)?.[1]

			if (name) {
				const key = name.replaceAll('-', '')

				useCases.set(key, [
					...(useCases.get(key) ?? []),
					file,
				])
			}
		}

		const answers = async (operation: string, noun: string) => {
			const found = useCases.get(operation.toLowerCase()) ?? []
			const sources = await Promise.all(found.map((file) => context.read(file)))

			return (
				sources.length > 0 &&
				sources.every((source) =>
					answersResource(source, `${upperFirst(operation)}UseCase`, noun),
				)
			)
		}

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)

			const judge = (bound: Bound, expected: Expected) => {
				const { name, offset } = bound
				const words = wordsIn(name)
				const carries = words.some(expected.isResource)
				const isNamed =
					(carries && endsInParticiple(name)) ||
					(!expected.isList && isNamedAfterEvent(code, name))
				const announced = expected.isList
					? expected.announced
					: announcedAs(code, bound)

				if (!isNamed) {
					violations.push({
						file,
						line: lineOf(source, offset),
						message: `\`${name}\` holds what \`${expected.origin}\` wrote — name the resource and what happened to it, as its event reads: \`${announced ?? expected.suggestion}\``,
						rule: 'PRJ-21',
					})
				}
			}

			for (const match of code.matchAll(REPOSITORY_WRITE)) {
				const [whole, repository = '', method = ''] = match
				const isMany = MANY_ROWS.has(method)
				const noun = wordsIn(repository).at(-1) ?? ''
				const stem = lowerFirst(
					upperFirst(repository).slice(0, repository.length - noun.length),
				)
				const done = MANY_ROWS.get(method) ?? ONE_ROW.get(method) ?? ''

				for (const bound of boundTo(
					code,
					match.index,
					match.index + whole.length - 1,
				)) {
					const isList = isMany && !bound.isElement
					const spelled = isList ? pluralOf(noun) : noun

					judge(bound, {
						announced: isList ? announcedEach(code, bound, noun) : undefined,
						isList,
						isResource: (word) =>
							isList ? pluralsOf(noun).includes(word) : word === noun,
						origin: `${repository}Repository.${method}`,
						suggestion: lowerFirst(`${stem}${spelled}${done}`),
					})
				}
			}

			for (const match of code.matchAll(USE_CASE_CALL)) {
				const [whole, operation = ''] = match
				const named = resourceOf(operation, verbs)
				const bounds = named
					? boundTo(code, match.index, match.index + whole.length - 1)
					: []

				if (!named || bounds.length === 0) {
					continue
				}

				const noun = wordsOf(named.resource).at(-1) ?? ''
				const isAnswered = await answers(operation, noun)

				if (!isAnswered) {
					continue
				}

				for (const bound of bounds) {
					judge(bound, {
						isResource: (word) => isSameNoun(word, noun),
						origin: `${operation}UseCase`,
						suggestion: `${lowerFirst(named.resource)}${DONE.get(named.verb) ?? '<what happened>'}`,
					})
				}
			}
		}

		return conclude(
			'write-result-names',
			violations,
			files.length,
			'operation(s)',
		)
	},
}
