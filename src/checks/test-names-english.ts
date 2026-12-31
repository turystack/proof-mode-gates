import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { titlesOf } from '@/checks/test-writing.js'

const RULE = 'ARC-TST-10'

const SCRIPT_TEST =
	/\.(?:test|spec|e2e)\.[cm]?[jt]sx?$|(?:^|\/)e2e\/.+\.[cm]?[jt]sx?$/
const SWIFT_TEST = /Tests?\.swift$/
const KOTLIN_TEST = /Tests?\.kt$/
/** The SDKs an E2E suite calls: generated, and with no test in them. */
const GENERATED = /(?:^|\/)~sdk\//

/** Where a case, a group or a step is named; `test.step(…)` opens on `test`. */
const NAMED_CALL =
	/(?<![\w$.])(?:describe|it|test|smoke|step|suite|localOnly)(?![\w$])/g

const words = (text: string) => new Set(text.trim().split(/\s+/))

/** Words no English name has: one is enough. */
const FOREIGN = words(`
	nao uma quando sem para pela pelo pelas pelos que fica ficam
	seu sua seus suas quem qual quais onde porque depois antes cada mais mesmo mesma outra nenhum nenhuma
	pode podem deve devem tem foi vai isso essa dele dela aos entre sobre desde
	abre fecha cria salva envia recebe recusa rejeita devolve retorna responde
	mostra aparece aceita falha funciona permite bloqueia apaga edita exige
	termina muda entrega vazio vazia usuario senha tela erro
	cuando pero hasta donde una muestra devuelve rechaza
	avec quand nicht wenn und ohne eine della senza
`)

/** Words that alone may be English, a locale or part of a name: it takes two. */
const DOUBTFUL = words(`
	o com de da das dos em na nas nos os um por se ao ou
	el la los las del con un
`)

/** The accented words English borrowed; any other is another language's. */
const BORROWED = words(`
	café cafés cliché clichés décor déjà façade façades jalapeño naïve piñata
	résumé résumés touché über voilà à
`)
const ACCENTED = /[à-öø-ÿ]/
/** Greek stays out: `µ`, `Δ` and `π` are symbols in an English sentence. */
const OTHER_ALPHABET =
	/(?:(?![\p{Script=Latin}\p{Script=Greek}])\p{L}){2,}|[¿¡]/u

const WORD = /^\p{L}+(?:[-'’]\p{L}+)*$/u
const CAPITALISED = /^\p{Lu}/u
const ACRONYM = /^\p{Lu}{2,}(?:-\p{Lu}+)*$/u

/** Drops `${…}` whole, whatever its expression nests. */
function withoutInterpolation(title: string): string {
	let text = ''
	let depth = 0

	for (let index = 0; index < title.length; index += 1) {
		const isOpening = depth === 0 && title.startsWith('${', index)

		if (isOpening) {
			text += ' _ '
			depth = 1
			index += 1
		} else if (depth === 0) {
			text += title[index]
		} else if (title[index] === '{') {
			depth += 1
		} else if (title[index] === '}') {
			depth -= 1
		}
	}

	return text
}

/** The author's own words: what is quoted belongs to the interface or to data. */
function authoredText(title: string): string {
	return (
		withoutInterpolation(title.replace(/\\\([^)]*\)/g, ' _ '))
			.replace(/\\(["'`])/g, '$1')
			.replace(/"[^"]*"|“[^”]*”|«[^»]*»|`[^`]*`|‘[^’]*’/g, ' _ ')
			// An apostrophe opens a quotation only at the start of a word: `user's` does not.
			.replace(/(?<![\p{L}\d])'[^']*'(?![\p{L}\d])/gu, ' _ ')
	)
}

/**
 * The words that show a name is not in English, or none. An id, a tag, a
 * domain or a path is one chunk with more than letters in it, so it is no word.
 */
export function foreignWords(title: string): string[] {
	const text = authoredText(title)
	const otherAlphabet = OTHER_ALPHABET.exec(text)

	if (otherAlphabet) {
		return [
			otherAlphabet[0],
		]
	}

	const chunks = text
		.split(/[\s—–…]+/)
		.map((chunk) => chunk.replace(/^[([]+|[)\],.;:!?]+$/g, ''))
		.filter((chunk) => chunk !== '')
	const doubtful = new Set<string>()

	for (const [index, chunk] of chunks.entries()) {
		// Past the first word, a capital is a proper name.
		const isName = index > 0 && CAPITALISED.test(chunk)

		if (!WORD.test(chunk) || ACRONYM.test(chunk) || isName) {
			continue
		}

		const word = chunk.toLowerCase()
		const isAccented =
			ACCENTED.test(word) && !CAPITALISED.test(chunk) && !BORROWED.has(word)

		if (FOREIGN.has(word) || isAccented) {
			return [
				chunk,
			]
		}

		// `Rio de Janeiro`, `Los Angeles`: a particle of the name after it.
		const isParticle = CAPITALISED.test(chunks[index + 1] ?? '')

		if (DOUBTFUL.has(word) && !isParticle) {
			doubtful.add(word)
		}
	}

	return doubtful.size > 1
		? [
				...doubtful,
			]
		: []
}

type TestName = {
	offset: number
	title: string
}

/** `testSemPlano`, `sem_plano` → the words of the name. */
function identifierWords(name: string): string {
	return name
		.replace(/_/g, ' ')
		.replace(/(?<=[\p{Ll}\d])(?=\p{Lu})/gu, ' ')
		.toLowerCase()
}

const SWIFT_NAMES = [
	/@(?:Test|Suite)\s*\(\s*"(?<text>(?:[^"\\\n]|\\.)*)"/gu,
	/\brunActivity\s*\(\s*named:\s*"(?<text>(?:[^"\\\n]|\\.)*)"/gu,
	/\bfunc\s+`(?<text>[^`\n]+)`/gu,
	/@Test\b[^{}]*?\bfunc\s+(?<identifier>[\p{L}\d_]+)/gu,
	/\bfunc\s+(?<identifier>test[\p{L}\d_]+)/gu,
]
const KOTLIN_NAMES = [
	/@DisplayName\s*\(\s*"(?<text>(?:[^"\\\n]|\\.)*)"/gu,
	/\bfun\s+`(?<text>[^`\n]+)`/gu,
	/@(?:Parameterized)?Test\b[^{}]*?\bfun\s+(?<identifier>[\p{L}\d_]+)/gu,
]

function nativeNames(source: string, patterns: readonly RegExp[]): TestName[] {
	// Keyed by where the name ends: `@Test func testX` answers to two patterns.
	const names = new Map<number, TestName>()

	for (const pattern of patterns) {
		for (const match of source.matchAll(pattern)) {
			const { identifier, text } = match.groups as Record<
				string,
				string | undefined
			>
			const line = source.slice(
				source.lastIndexOf('\n', match.index) + 1,
				match.index,
			)
			const isComment = /^\s*(?:\/\/|\/?\*)/.test(line)

			if (!isComment) {
				const end = match.index + match[0].length

				names.set(end, {
					offset: end - 1,
					title: identifier ? identifierWords(identifier) : (text ?? ''),
				})
			}
		}
	}

	return [
		...names.values(),
	].sort((left, right) => left.offset - right.offset)
}

function namesOf(file: string, source: string): TestName[] {
	if (SWIFT_TEST.test(file)) {
		return nativeNames(source, SWIFT_NAMES)
	}

	return KOTLIN_TEST.test(file)
		? nativeNames(source, KOTLIN_NAMES)
		: titlesOf(source, NAMED_CALL)
}

/**
 * `ARC-TST-10` — a test name is written in English; only a text quoted from
 * the interface or from data keeps the language of the product. There is no
 * dictionary: a name is refused by the short words another language cannot do
 * without, so a sentence with none of them is the reviewer's to refuse.
 */
export const testNamesEnglish: Check = {
	id: 'test-names-english',
	rules: [
		RULE,
	],
	async run(context: CheckContext) {
		const tests = context.files.filter(
			(file) =>
				!GENERATED.test(file) &&
				[
					SCRIPT_TEST,
					SWIFT_TEST,
					KOTLIN_TEST,
				].some((pattern) => pattern.test(file)),
		)
		const violations: Violation[] = []

		for (const file of tests) {
			const source = await context.read(file)

			for (const { offset, title } of namesOf(file, source)) {
				const found = foreignWords(title)

				if (found.length > 0) {
					violations.push({
						file,
						line: lineOf(source, offset),
						message: `"${title.slice(0, 80)}" is not in English (${found.join(', ')}) — write the name in English, and keep a text of the interface or of data between quotes`,
						rule: RULE,
					})
				}
			}
		}

		return conclude(
			'test-names-english',
			violations,
			tests.length,
			'test file(s)',
		)
	},
}
