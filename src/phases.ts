import {
	IMPACT_FIELDS,
	type Impact,
	PHASES,
	PHASES_BY_IMPACT,
	phasesFor,
} from '@/board-model.js'

/**
 * What a delivery's `phases` block owes its task's impact (`BRD-10`, D3).
 *
 * One reading, used twice: by `phase-evidence` over the reports a board keeps,
 * and by the report's own verdict when it is written. Two readings of one block
 * would disagree the first time either is touched, and the disagreement would
 * always be a report that calls itself green while the gate calls it red.
 *
 * Every phase the impact implies shows `done` with at least one piece of real
 * evidence, or `n/a` with a reason. Phases the impact does not imply may be
 * omitted; when present they are still read, because a listed phase with
 * invented evidence is the same claim whether or not anyone asked for it.
 */

export type PhaseEvidence = {
	file?: string
	gate?: string
	test?: string
}

export type PhaseEntry = {
	evidence?: PhaseEvidence[]
	phase?: string
	reason?: string
	state?: string
}

/** What evidence can be checked against. Every member is optional. */
export type EvidenceWorld = {
	/**
	 * Whether a path names a folder so wide it shows nothing in particular —
	 * one that holds the board itself, say. The repository root is refused
	 * whether or not this is given.
	 */
	coversTooMuch?: (file: string) => boolean
	/** Whether a repository-relative file exists. Omitted: files are not judged. */
	fileExists?: (file: string) => boolean
	/**
	 * The gates the report shows as passed: ladder rungs and structural
	 * checks whose state is `pass`. Omitted: gates are not judged.
	 */
	passedGates?: ReadonlySet<string>
	/** The `test` paths the report's own specs list. */
	specTests?: ReadonlySet<string>
	/**
	 * Whether a test file exists in the repository. Omitted: a test is judged
	 * only against the report's specs.
	 */
	testExists?: (test: string) => boolean
}

/** `.`, `./`, `/` and the like: the whole repository, which shows nothing. */
function isRoot(file: string): boolean {
	return /^(?:\.?\/?)+$/.test(file.replace(/\/+/g, '/'))
}

function text(value: unknown): string | undefined {
	if (typeof value !== 'string') {
		return undefined
	}

	const trimmed = value.trim()

	return trimmed !== '' ? trimmed : undefined
}

/** Why one evidence item is not evidence, or nothing when it is. */
function evidenceProblem(
	item: unknown,
	world: EvidenceWorld,
): string | undefined {
	if (item === null || typeof item !== 'object') {
		return 'an evidence item that is not an object'
	}

	const { file, gate, test } = item as PhaseEvidence
	const named = {
		file: text(file),
		gate: text(gate),
		test: text(test),
	}

	if (!named.file && !named.gate && !named.test) {
		return 'an evidence item that names no file, test or gate'
	}

	if (named.file) {
		const namedFile = named.file
		let tooBroad = isRoot(namedFile)

		if (!tooBroad) {
			tooBroad = Boolean(world.coversTooMuch?.(namedFile))
		}

		if (tooBroad) {
			return `file ${namedFile}, which is the repository (or a folder holding the board) rather than something the phase produced`
		}

		if (world.fileExists) {
			const fileExists = world.fileExists(namedFile)

			if (!fileExists) {
				return `file ${namedFile}, which is not in the repository`
			}
		}
	}

	// A gate is written as the skills bind it — `gate:route-shape` — or bare,
	// and it is evidence only when this report shows it run and passed.
	if (named.gate && world.passedGates) {
		const gateId = named.gate.replace(/^gate:/, '')
		const passed = world.passedGates.has(gateId)

		if (!passed) {
			return `gate ${named.gate}, which this report does not show as passed — neither a ladder rung nor a structural check of it with state pass`
		}
	}

	if (named.test && world.specTests) {
		const namedTest = named.test
		const listedInReport = [
			...world.specTests,
		].some((listed) => {
			if (listed === namedTest) {
				return true
			}

			const listedUnder = listed.endsWith(`/${namedTest}`)

			if (listedUnder) {
				return true
			}

			return namedTest.endsWith(`/${listed}`)
		})

		if (!listedInReport) {
			return `test ${namedTest}, which no spec in the report lists`
		}
	}

	if (named.test && world.testExists) {
		const testExists = world.testExists(named.test)

		if (!testExists) {
			return `test ${named.test}, which is not in the repository`
		}
	}

	return undefined
}

/** The findings, as sentences — the caller says where and under which law. */
export function phaseProblems(
	value: unknown,
	impact: Impact | undefined,
	world: EvidenceWorld = {},
): string[] {
	const problems: string[] = []
	const required = phasesFor(impact)
	const valueIsList = Array.isArray(value)

	if (!valueIsList) {
		if (required.length > 0) {
			problems.push(
				`the report has no phases block, and the impact implies ${required.join(', ')}`,
			)
		}

		return problems
	}

	const phases = value as PhaseEntry[]

	for (const entry of phases) {
		const phase = entry?.phase ?? ''

		const knownPhase = (PHASES as readonly string[]).includes(phase)

		if (!knownPhase) {
			problems.push(
				`${JSON.stringify(entry?.phase ?? null)} is not a phase — they are ${PHASES.join(', ')}`,
			)
			continue
		}

		if (entry.state !== 'done' && entry.state !== 'n/a') {
			problems.push(
				`phase ${phase} is ${JSON.stringify(entry.state ?? null)} — a delivered phase is done or n/a`,
			)
			continue
		}

		if (entry.state === 'done') {
			const evidenceIsList = Array.isArray(entry.evidence)

			if (!evidenceIsList) {
				problems.push(
					`the ${phase} phase lists its evidence as ${JSON.stringify(entry.evidence ?? null)} — evidence is a list of { file, test, gate }`,
				)
				continue
			}
		}

		if (entry.state === 'done') {
			for (const item of entry.evidence ?? []) {
				const problem = evidenceProblem(item, world)

				if (problem) {
					problems.push(
						`the ${phase} phase cites ${problem} — evidence is something a reader can open`,
					)
				}
			}
		}
	}

	for (const phase of required) {
		const entries = phases.filter((candidate) => candidate?.phase === phase)
		const entry = entries[0]
		const because = IMPACT_FIELDS.filter((field) => {
			const declared = (impact?.[field] ?? []).length > 0

			if (!declared) {
				return false
			}

			return PHASES_BY_IMPACT[field].includes(phase)
		})
			.map((field) => `impact.${field}`)
			.join(', ')

		if (!entry) {
			problems.push(
				`${because} implies the ${phase} phase, and the report says nothing about it`,
			)
		} else if (entries.length > 1) {
			problems.push(
				`the ${phase} phase is listed ${entries.length} times — one phase, one entry`,
			)
		} else if (entry.state === 'n/a') {
			const reason = text(entry.reason)

			if (!reason) {
				problems.push(
					`the ${phase} phase is n/a with no reason — ${because} implies it, so not doing it is a decision that has to say why`,
				)
			}
		} else if (entry.state === 'done') {
			const evidence = entry.evidence
			const evidenceIsList = Array.isArray(evidence)

			if (evidenceIsList) {
				const hasEvidence = evidence.some(
					(item) => evidenceProblem(item, world) === undefined,
				)

				if (!hasEvidence) {
					problems.push(
						`the ${phase} phase is done with no evidence — name the file, test or gate that shows it`,
					)
				}
			}
		}
	}

	return problems
}

/**
 * The gates a payload shows as passed: every ladder rung and every structural
 * check whose state is `pass`. A gate the report never ran, or ran red, is
 * not evidence of anything, however real its name.
 */
export function passedGatesOf(payload: unknown): Set<string> {
	const record = (payload ?? {}) as Record<string, unknown>
	const passed = new Set<string>()

	for (const key of [
		'ladder',
		'structure',
	]) {
		const entries = record[key]
		const entriesIsList = Array.isArray(entries)

		if (!entriesIsList) {
			continue
		}

		for (const entry of entries) {
			const { id, state } = (entry ?? {}) as {
				id?: unknown
				state?: unknown
			}

			if (typeof id === 'string' && state === 'pass') {
				passed.add(id)
			}
		}
	}

	return passed
}

/** The `test` paths a gate-report's specs list, backend and frontend. */
export function specTestsOf(payload: unknown): Set<string> {
	const tests = new Set<string>()
	const record = (payload ?? {}) as Record<string, unknown>

	for (const side of [
		'backend',
		'frontend',
	]) {
		const specs = (
			record[side] as
				| {
						specs?: unknown
				  }
				| undefined
		)?.specs

		const specsIsList = Array.isArray(specs)

		if (!specsIsList) {
			continue
		}

		for (const spec of specs) {
			const test = text(
				(
					spec as {
						test?: unknown
					} | null
				)?.test,
			)

			if (test) {
				tests.add(test)
			}
		}
	}

	return tests
}
