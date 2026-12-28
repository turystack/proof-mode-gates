import {
	APPROVED_INFRASTRUCTURE,
	type Infrastructure,
	manifestCardProblems,
} from '@/library-card.js'
import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { blueprintOf } from '@/checks/project-root.js'
import { codeOf, scan } from '@/checks/source.js'

// turystack-proof:pattern-data — the names below are the patterns being looked for, not uses of them.

/**
 * `HRN-53` — a library says when it is used.
 *
 * Runs in the repository of a `@turystack/*` library, on its `package.json`:
 * a card that is missing or cannot be read leaves the catalogue of the harness
 * without the library, and the agent that meets the need writes it by hand.
 */
export const libraryCard: Check = {
	id: 'library-card',
	rules: [
		'HRN-53',
	],
	async run(context: CheckContext) {
		const file = 'package.json'
		const hasManifest = context.files.includes(file)
		let manifest: unknown

		try {
			manifest = hasManifest ? JSON.parse(await context.read(file)) : undefined
		} catch {
			manifest = undefined
		}

		const problems = manifestCardProblems(
			manifest,
			context.files.includes('SKILL.md'),
		)

		return conclude(
			'library-card',
			(problems ?? []).map((message) => ({
				file,
				message,
				rule: 'HRN-53',
			})),
			problems === undefined ? 0 : 1,
			'library',
		)
	},
}

/** Where a sign is read, and what it looks like there. */
type Sign = {
	/** Which files carry it. */
	in: RegExp
	/** Read on the code, comments aside; a string keeps its text. */
	looksLike: RegExp
}

const MANIFEST = /(?:^|\/)package\.json$/
const COMPOSE = /^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/
const CONFIG = /(?:^|\/)config\.schema\.ts$/
const INFRA = /^infra\/infra\.ts$/
const PIPELINE = /^pipeline\/pipeline\.ts$/
const SOURCE = /^(?:apps|domains|packages)\/.+\/src\/.+\.tsx?$/

/** A value import, `import type` aside: the type of a channel sends nothing. */
const importOf = (path: string) =>
	new RegExp(
		String.raw`\b(?:import|export)\s+(?!type\b)[^;'"]*?\bfrom\s*['"]${path}['"]`,
	)

const SIGNS: Record<Infrastructure, Sign[]> = {
	'ai-translation': [
		// Not TRANSLATION_PROVIDER: `none` and `local` are values of it, and
		// call no AI. The model and the key are what only a paid provider asks for.
		{
			in: CONFIG,
			looksLike:
				/\b(?:TRANSLATION_MODEL|(?:ANTHROPIC|GEMINI|OPENAI)_API_KEY)\b/,
		},
		{
			in: INFRA,
			looksLike:
				/\bTRANSLATION_PROVIDER['"]?\s*:\s*['"`](?:anthropic|gemini|openai)['"`]/,
		},
		{
			in: SOURCE,
			looksLike: /\bprovider\s*:\s*['"](?:anthropic|gemini|openai)['"]/,
		},
	],
	'aws-deploy': [
		// The repository whose workflows may deploy: `turystack-infra bootstrap`
		// asks for it, so nothing was published before it was written.
		{
			in: INFRA,
			looksLike: /^\s*repository\s*:\s*['"`][^'"`]+['"`]/m,
		},
	],
	elasticsearch: [
		{
			in: CONFIG,
			looksLike: /\bELASTICSEARCH_NODE\b/,
		},
		{
			in: COMPOSE,
			looksLike: /^\s*image:\s*\S*elasticsearch\S*/m,
		},
		{
			in: SOURCE,
			looksLike: /\badapter\s*:\s*['"]elasticsearch['"]/,
		},
	],
	opensearch: [
		{
			in: CONFIG,
			looksLike: /\bOPENSEARCH_NODE\b/,
		},
		{
			in: COMPOSE,
			looksLike: /^\s*image:\s*\S*opensearch\S*/m,
		},
		{
			in: SOURCE,
			looksLike: /\badapter\s*:\s*['"]opensearch['"]/,
		},
	],
	push: [
		{
			in: CONFIG,
			looksLike: /\b(?:PUSH_DELIVERY|APNS_KEY_ID|FCM_SERVICE_ACCOUNT)\b/,
		},
		{
			in: SOURCE,
			looksLike: importOf('@turystack/nestjs-notifications/push'),
		},
	],
	realtime: [
		{
			in: INFRA,
			looksLike: /\brealtime\s*\(/,
		},
		{
			in: CONFIG,
			looksLike: /\bREALTIME_EVENTS_ENDPOINT\b/,
		},
		{
			in: SOURCE,
			looksLike: importOf('@turystack/nestjs-notifications/realtime'),
		},
	],
	redis: [
		{
			in: CONFIG,
			looksLike: /\bREDIS_URL\b/,
		},
		{
			in: INFRA,
			looksLike: /\bredis\s*\(/,
		},
		{
			in: PIPELINE,
			looksLike: /\bredis\s*:/,
		},
		{
			in: COMPOSE,
			looksLike: /^\s*image:\s*\S*(?:redis|valkey)\S*/m,
		},
		{
			in: MANIFEST,
			looksLike: /"(?:ioredis|redis)"\s*:/,
		},
		{
			in: SOURCE,
			looksLike: /\badapter\s*:\s*['"]redis['"]/,
		},
	],
	whatsapp: [
		{
			in: CONFIG,
			looksLike: /\bWHATSAPP_ACCESS_TOKEN\b/,
		},
		{
			in: SOURCE,
			looksLike: importOf('@turystack/nestjs-notifications/whatsapp'),
		},
	],
}

const NOT_THE_PRODUCT =
	/\.(?:test|spec|d)\.tsx?$|(?:^|\/)(?:e2e|fixtures|testing|test|~sdk)\//

/**
 * A file as the signs read it: TypeScript with its comments blanked and its
 * strings kept, YAML without its `#` lines, JSON as it is.
 */
function readable(file: string, source: string): string {
	const isYaml = /\.ya?ml$/.test(file)

	if (isYaml) {
		return source.replace(/^\s*#.*$/gm, (line) => ' '.repeat(line.length))
	}

	const isTypeScript = /\.tsx?$/.test(file)

	if (!isTypeScript) {
		return source
	}

	const out = codeOf(source).split('')

	for (const literal of scan(source).literals) {
		for (let at = literal.start; at < literal.end; at += 1) {
			out[at] = source[at] ?? ' '
		}
	}

	return out.join('')
}

/** Where the project keeps the decisions a person took, one `## D-n — …` each. */
const DECISION_HEADING = /^##\s+D-\d+\b.*$/m
const APPROVED_LINE = /^\*\*Infraestrutura:\*\*\s*(.+)$/m
const NOT_IN_FORCE = /^\*\*Status:\*\*\s*(?:proposta|substitu[ií]da)/im

/**
 * The infrastructures the decisions page approves: the names on the
 * `**Infraestrutura:**` line of each decision in force. A decision still
 * proposed, or replaced by another, approves nothing.
 */
export function approvedInfrastructure(page: string): Set<Infrastructure> {
	const approved = new Set<Infrastructure>()
	const sections = page.split(/(?=^##\s)/m).filter((section) => {
		const isDecision = DECISION_HEADING.test(section)
		const isOut = NOT_IN_FORCE.test(section)

		return isDecision && !isOut
	})

	for (const section of sections) {
		const names = APPROVED_LINE.exec(section)?.[1] ?? ''

		for (const [infrastructure, name] of Object.entries(
			APPROVED_INFRASTRUCTURE,
		)) {
			const listed = names
				.split(',')
				.map((item) => item.trim().replace(/\.$/, '').toLowerCase())
				.includes(name.toLowerCase())

			if (listed) {
				approved.add(infrastructure as Infrastructure)
			}
		}
	}

	return approved
}

/**
 * `HRN-54` — an infrastructure that needs a person's ok has it written down.
 *
 * Redis, OpenSearch, Elasticsearch, WhatsApp, push, realtime, translation by an
 * AI and publishing on AWS each bring a service, an account or a bill. The project may have them;
 * what it may not have is one of them with nobody who said yes.
 */
export const infrastructureApproved: Check = {
	id: 'infrastructure-approved',
	rules: [
		'HRN-54',
	],
	async run(context: CheckContext) {
		const isProduct = context.files.some((file) => file.startsWith('apps/'))
		const page = `${blueprintOf(context).content}/overview/decisions.mdx`
		const approved = approvedInfrastructure(
			context.files.includes(page) ? await context.read(page) : '',
		)
		const violations: Violation[] = []
		const reported = new Set<Infrastructure>()
		const signs = Object.entries(SIGNS).flatMap(([infrastructure, list]) =>
			list.map((sign) => ({
				...sign,
				infrastructure: infrastructure as Infrastructure,
			})),
		)
		let inspected = 0

		for (const file of isProduct ? context.files : []) {
			const isAside = NOT_THE_PRODUCT.test(file)
			const mine = isAside ? [] : signs.filter((sign) => sign.in.test(file))

			if (mine.length === 0) {
				continue
			}

			inspected += 1

			const source = readable(file, await context.read(file))

			for (const { infrastructure, looksLike } of mine) {
				const found = looksLike.exec(source)

				if (
					!found ||
					approved.has(infrastructure) ||
					reported.has(infrastructure)
				) {
					continue
				}

				const name = APPROVED_INFRASTRUCTURE[infrastructure]

				reported.add(infrastructure)
				violations.push({
					file,
					line: lineOf(
						source,
						found.index + found[0].length - found[0].trimStart().length,
					),
					message: `the project has ${name} and no decision in force approves it — ask the person, with the alternative and a recommendation; the yes is a \`## D-n\` of ${page} with the line \`**Infraestrutura:** ${name}\``,
					rule: 'HRN-54',
				})
			}
		}

		return conclude(
			'infrastructure-approved',
			violations,
			inspected,
			'file(s) that name infrastructure',
		)
	},
}

export const LIBRARY_CATALOG_CHECKS: Check[] = [
	infrastructureApproved,
	libraryCard,
]
