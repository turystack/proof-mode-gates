import { CASE_REF, type Case, type Task } from '@/board-model.js'
import type { CheckContext } from '@/types.js'

/**
 * The cases a person answered on the review bar (`@turystack/react-reviewer`),
 * as the board's gates read them.
 *
 * The bar owns the file (`.review/cases/<feature>.json`) and a task only points
 * at a case in it, so what a case says and what it was answered live in one
 * place. The format is the bar's; this reads the few fields a gate needs, and
 * reads an answer the way the bar does: it is worth the text it was given to.
 */

type ReviewCase = {
	covers?: unknown
	given?: unknown
	id?: unknown
	kind?: unknown
	last_answer?: {
		given?: unknown
		then?: unknown
	} | null
	path?: unknown
	status?: unknown
	then?: unknown
}

const textOf = (value: unknown) => (typeof value === 'string' ? value : '')

/** The file and the case id a `from` names, or nothing when it names neither. */
export function caseRef(from: unknown):
	| {
			file: string
			id: string
	  }
	| undefined {
	const match = CASE_REF.exec(textOf(from))

	return match
		? {
				file: match[1],
				id: match[2],
			}
		: undefined
}

/** The cases of one file of the bar; none when it is missing or malformed. */
async function reviewCases(
	context: CheckContext,
	file: string,
): Promise<ReviewCase[]> {
	try {
		const parsed: unknown = JSON.parse(await context.read(file))
		const cases = (
			parsed as {
				cases?: unknown
			} | null
		)?.cases
		const casesIsList = Array.isArray(cases)

		return casesIsList
			? cases.filter((entry) => entry !== null && typeof entry === 'object')
			: []
	} catch {
		return []
	}
}

function answerOf(entry: ReviewCase): NonNullable<Case['answer']> {
	if (entry.kind === 'default') {
		return 'default'
	}

	if (entry.status !== 'right' && entry.status !== 'wrong') {
		return 'pending'
	}

	const last = entry.last_answer
	const textMoved =
		last !== null &&
		last !== undefined &&
		(last.given !== entry.given || last.then !== entry.then)

	return textMoved ? 'pending' : entry.status
}

const wording = (entry: ReviewCase) =>
	[
		textOf(entry.given),
		textOf(entry.then),
	]
		.filter(Boolean)
		.join(' → ')

/** A task's cases, each one a screen brought filled in from the bar's file. */
export async function answeredCases(
	context: CheckContext,
	task: Task,
): Promise<Case[]> {
	const declared = task.cases
	const declaredIsList = Array.isArray(declared)
	const cases: Case[] = []

	for (const entry of declaredIsList ? declared : []) {
		if (entry === null || typeof entry !== 'object') {
			continue
		}

		const ref = caseRef(entry.from)

		if (!ref) {
			cases.push(entry)
			continue
		}

		const found = (await reviewCases(context, ref.file)).find(
			(candidate) => candidate.id === ref.id,
		)
		const covers = found?.covers
		const coversIsList = Array.isArray(covers)
		const proves = (coversIsList ? covers : []).find((id) =>
			(task.covers ?? []).includes(id),
		)

		cases.push({
			...entry,
			answer: found ? answerOf(found) : 'missing',
			proves: entry.proves ?? proves ?? null,
			text: found ? wording(found) : entry.text,
		})
	}

	return cases
}

/**
 * The decisions still open on the screens a task's cases come from: cases of
 * the same file and the same `path`, asked and not answered right.
 */
export async function openOnTheSameScreens(
	context: CheckContext,
	task: Task,
): Promise<
	{
		answer: string
		file: string
		text: string
	}[]
> {
	const refs = (task.cases ?? []).flatMap((entry) => caseRef(entry?.from) ?? [])
	const open: {
		answer: string
		file: string
		text: string
	}[] = []

	for (const file of new Set(refs.map((ref) => ref.file))) {
		const all = await reviewCases(context, file)
		const own = new Set(
			refs.filter((ref) => ref.file === file).map((ref) => ref.id),
		)
		const paths = new Set(
			all.filter((entry) => own.has(textOf(entry.id))).map(({ path }) => path),
		)

		for (const entry of all) {
			const answer = answerOf(entry)
			const elsewhere = !paths.has(entry.path) || own.has(textOf(entry.id))

			if (elsewhere || answer === 'right' || answer === 'default') {
				continue
			}

			open.push({
				answer,
				file,
				text: wording(entry),
			})
		}
	}

	return open
}
