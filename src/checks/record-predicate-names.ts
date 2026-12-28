import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { operationKind } from '@/checks/operation-files.js'
import { isProjectSource, upperFirst } from '@/checks/project-source.js'
import { closeOf, importsOf, scan } from '@/checks/source.js'
import {
	endsInParticiple,
	isSameNoun,
	lowerFirst,
	wordsIn,
} from '@/checks/write-result-names.js'

/** `const dirty = !product?.isDirty(`: the name, the negation, the record's path, the question. */
const ASKED =
	/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*boolean\s*)?=\s*((?:!\s*)*)(?:await\s+)?([A-Za-z_$][\w$]*(?:\s*(?:\?\.|!?\s*\.)\s*[A-Za-z_$][\w$]*)*?)\s*(?:\?\.|!?\s*\.)\s*((?:is|has|can)[A-Z][\w$]*)\s*\(/g

/** What makes the call a part of a larger expression, a fallback of `true`/`false` aside. */
const CONTINUES = /^(?:[.?&|=<>+\-*/%^[]|!=|(?:as|in|instanceof|satisfies)\b)/
const FALLBACK = /^\?\?\s*(?:true|false)\b/

/** Questions of the language's own values: an object, a set, a string. */
const BUILT_IN = new Set([
	'hasOwnProperty',
	'isDisjointFrom',
	'isPrototypeOf',
	'isSubsetOf',
	'isSupersetOf',
	'isWellFormed',
])

/** A collaborator or a setting answers for a rule or a provider, not for a record. */
const COLLABORATOR =
	/(?:Adapter|Gateway|Port|Repository|Service|UseCase|[Aa]ccess|[Cc]onfig|[Ff]eatures|[Ss]chema)$/

/** The words of a record's name that say which record it is: `orderPaid` → `Order`, `Paid`. */
function nounsOf(record: string): string[] {
	const words = wordsIn(record)

	return endsInParticiple(record) ? words : words.slice(-1)
}

/** `product.isDirty` → `productDirty`; `order.canCancel` → `orderCanCancel`; `stay.isCoveredBy` → `stayCovered`. */
function nameFor(record: string, question: string, isNegated: boolean): string {
	const asked = (
		question.startsWith('is') ? question.slice(2) : upperFirst(question)
	).replace(/(?<=[a-z])(?:At|By|From|In|Of|To)$/, '')

	return `${lowerFirst(record)}${isNegated ? 'Not' : ''}${asked}`
}

/**
 * Backend `PRJ-21` — the answer of a record's question is named after the
 * record: `productDirty = product.isDirty()`, never `dirty`.
 *
 * It reads the use-cases, orchestrators, flows and steps of `domains/`: a
 * variable whose whole value is `<record>.is…()`, `.has…()` or `.can…()`,
 * negated or not, carries the last word of the record.
 *
 * Not read: `this.…` (inside the entity the record is the class), a receiver
 * that is imported, capitalized (`Array`, `Number`) or a collaborator
 * (`…Service`, `config`), a question of the language's own values, and an answer that is
 * only a part of the expression (`order.isPaid() && …`).
 */
export const recordPredicateNames: Check = {
	id: 'record-predicate-names',
	rules: [
		'PRJ-21',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter(
			(file) =>
				file.startsWith('domains/') &&
				operationKind(file) !== undefined &&
				isProjectSource(context, file),
		)

		for (const file of files) {
			const source = await context.read(file)
			const scanned = scan(source)
			const { code } = scanned
			const imported = new Set(
				importsOf(source, scanned).map(({ local }) => local),
			)

			for (const match of code.matchAll(ASKED)) {
				const [whole, name = '', negation = '', path = '', question = ''] =
					match
				const steps = path.split(/[?!.\s]+/)
				const [root = ''] = steps
				const record = steps.at(-1) ?? ''
				const isRecord =
					root !== 'this' &&
					!imported.has(root) &&
					/^[a-z]/.test(root) &&
					/^[a-z]/.test(record) &&
					!COLLABORATOR.test(record) &&
					!BUILT_IN.has(question)
				const close = closeOf(code, match.index + whole.length - 1)
				const rest = code
					.slice(close + 1)
					.trimStart()
					.replace(FALLBACK, '')
					.trimStart()
				const isWhole = close !== -1 && !CONTINUES.test(rest)

				if (!isRecord || !isWhole) {
					continue
				}

				const nouns = nounsOf(record)
				const carries = wordsIn(name).some((word) =>
					nouns.some((noun) => isSameNoun(word, noun)),
				)

				if (carries) {
					continue
				}

				const isNegated = negation.replace(/\s/g, '').length % 2 === 1

				violations.push({
					file,
					line: lineOf(source, match.index),
					message: `\`${name}\` holds what \`${record}.${question}()\` answered — name the record too: \`${nameFor(record, question, isNegated)}\``,
					rule: 'PRJ-21',
				})
			}
		}

		return conclude(
			'record-predicate-names',
			violations,
			files.length,
			'operation(s)',
		)
	},
}
