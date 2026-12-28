/**
 * The card of a library: the `turystack.catalog` field of its `package.json`.
 *
 * One card per library, kept in the library, is what the catalogue of the
 * harness is generated from (`scripts/library-catalog.mjs`) and what says
 * whether a library is used without asking, used because a need is there, or
 * used only with a person's ok.
 *
 * This file imports nothing: the script loads it as it is, so the two never
 * read a card by different rules.
 */

/**
 * - `always`: used without asking;
 * - `when-needed`: a real need makes it mandatory, no need keeps it out;
 * - `with-approval`: the library itself brings a service, an account or a cost.
 */
export const LIBRARY_LEVELS = [
	'always',
	'when-needed',
	'with-approval',
] as const

export type LibraryLevel = (typeof LIBRARY_LEVELS)[number]

/** The needs a card is filed under, in the order the catalogue shows them. */
export const LIBRARY_AREAS = [
	'API and data',
	'Sign-in',
	'Events, notices and routines',
	'State shared between processes',
	'Files, search and outside services',
	'Running in production',
	'Web',
	'iPhone and Android',
	'Languages and other clients',
	'Tests',
	'Project, deploy and quality',
] as const

export type LibraryArea = (typeof LIBRARY_AREAS)[number]

/** The infrastructures a person approves before a project has them, and their names in a decision. */
export const APPROVED_INFRASTRUCTURE = {
	'ai-translation': 'AI translation',
	'aws-deploy': 'AWS',
	elasticsearch: 'Elasticsearch',
	opensearch: 'OpenSearch',
	push: 'Push',
	realtime: 'Realtime',
	redis: 'Redis',
	whatsapp: 'WhatsApp',
} as const

export type Infrastructure = keyof typeof APPROVED_INFRASTRUCTURE

export type LibraryCard = {
	/** What in the library brings each infrastructure that needs a person's ok. */
	approval?: Partial<Record<Infrastructure, string>>
	area: LibraryArea
	/** Where to start instead, or when it is not the answer. */
	instead: string
	level: LibraryLevel
	purpose: string
	/** What it needs to run, in words. */
	requires: string
	/** The sign that the need is real: something a person can point at. */
	useWhen: string
}

/** Pieces of other libraries, never a choice: they carry no card. */
export const INTERNAL_LIBRARIES = [
	'@turystack/config',
	'@turystack/testing-client',
]

const TEXTS = [
	'purpose',
	'useWhen',
	'instead',
	'requires',
] as const

const FIELDS = new Set<string>([
	'approval',
	'area',
	'level',
	...TEXTS,
])

/** A line of a table: longer than this is documentation, and the library has its own. */
const LONGEST_TEXT = 180

/** A need somebody imagines is not a need somebody can point at. */
const IMAGINED =
	/\b(?:may|might|could|someday|eventually|future|useful|handy)\b/i

function isOneOf<T extends string>(
	values: readonly T[],
	value: unknown,
): value is T {
	return (values as readonly unknown[]).includes(value)
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined
}

/** What is wrong with a text of the card, or nothing. */
function textProblem(field: string, value: unknown): string | undefined {
	if (typeof value !== 'string' || value.trim() === '') {
		return `\`${field}\` is missing`
	}

	const breaksTable = /[|\n]/.test(value)

	if (breaksTable) {
		return `\`${field}\` holds a \`|\` or a line break, and it is a cell of a table`
	}

	return value.length > LONGEST_TEXT
		? `\`${field}\` has ${value.length} characters, at most ${LONGEST_TEXT}`
		: undefined
}

function approvalProblems(value: unknown, level: unknown): string[] {
	const approval = recordOf(value)

	if (value === undefined) {
		return level === 'with-approval'
			? [
					'`level` is `with-approval` and `approval` names no infrastructure',
				]
			: []
	}

	const entries = Object.entries(approval ?? {})

	if (entries.length === 0) {
		return [
			'`approval` names no infrastructure: leave it out, or say which one and what brings it',
		]
	}

	return entries.flatMap(([infrastructure, reason]) => {
		if (!Object.hasOwn(APPROVED_INFRASTRUCTURE, infrastructure)) {
			return [
				`\`approval.${infrastructure}\` is no infrastructure the catalogue knows (${Object.keys(APPROVED_INFRASTRUCTURE).join(', ')})`,
			]
		}

		return textProblem(`approval.${infrastructure}`, reason) ?? []
	})
}

/** Everything wrong with a library's card; an empty list is a valid card. */
export function cardProblems(card: unknown): string[] {
	const record = recordOf(card)

	if (!record) {
		return [
			'the card is missing: `turystack.catalog` says when the library is used (level, area, purpose, useWhen, instead, requires)',
		]
	}

	const problems = Object.keys(record)
		.filter((field) => !FIELDS.has(field))
		.map((field) => `\`${field}\` is no field of a card`)

	if (!isOneOf(LIBRARY_LEVELS, record.level)) {
		problems.push(`\`level\` is one of ${LIBRARY_LEVELS.join(', ')}`)
	}

	if (!isOneOf(LIBRARY_AREAS, record.area)) {
		problems.push(`\`area\` is one of ${LIBRARY_AREAS.join(' · ')}`)
	}

	for (const field of TEXTS) {
		const problem = textProblem(field, record[field])

		if (problem) {
			problems.push(problem)
		}
	}

	if (typeof record.useWhen === 'string' && IMAGINED.test(record.useWhen)) {
		problems.push(
			'`useWhen` describes a need somebody imagines: write the sign a person can point at today',
		)
	}

	return [
		...problems,
		...approvalProblems(record.approval, record.level),
	]
}

/**
 * What is wrong with the card of the library a `package.json` publishes, or
 * undefined when it publishes no library: a product, a private package, a
 * skill.
 */
export function manifestCardProblems(
	manifest: unknown,
	isSkill: boolean,
): string[] | undefined {
	const record = recordOf(manifest)
	const name = record?.name
	const isLibrary =
		typeof name === 'string' &&
		name.startsWith('@turystack/') &&
		record?.private !== true &&
		!isSkill

	if (!isLibrary) {
		return undefined
	}

	const card = recordOf(record?.turystack)?.catalog

	if (INTERNAL_LIBRARIES.includes(name)) {
		return card === undefined
			? []
			: [
					'an internal library carries no card: nobody chooses it',
				]
	}

	return cardProblems(card)
}
