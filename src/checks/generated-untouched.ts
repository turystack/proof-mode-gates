import type { Check, CheckContext, Violation } from '@/types.js'

/**
 * `ARC-CTR-4` — a generated artifact is never edited by hand. The finding names
 * the layer's own law where one exists: the route tree is `RTE-2`'s, the SDK
 * under `~sdk/` is `API-2`'s, anything else generated is the constitution's.
 *
 * The check is on the **diff**, not on the file's content: a generated file is
 * allowed to change, it is just not allowed to change by hand. Each generated
 * file answers to its own source, and only that source in the change set is
 * evidence its generator ran:
 *
 * | Generated | Its source |
 * |---|---|
 * | `src/routeTree.gen.ts` | `src/routes/` of the same app |
 * | `drizzle/` | the TypeScript of the same package |
 * | `apps/<audience>/src/~sdk/` | `apps/api/openapi/<audience>.json`, or that app's generator config or `package.json` |
 * | `apps/api/e2e/~sdk/<audience>/` | the same document, or the API's generator config or `package.json` |
 *
 * That is the evidence a diff can give, not proof: a hand edit made in the same
 * change passes here, and `API-2` stays the law against it. The other direction
 * is proof: a changed OpenAPI document whose app has a committed `~sdk` and left
 * it alone is an SDK that no longer matches the wire. Outside git the change set
 * is empty, and the check says so.
 */

const GENERATED = [
	/(^|\/)~sdk\//,
	/(^|\/)routeTree\.gen\.ts$/,
	/\.gen\.ts$/,
	/(^|\/)drizzle\//,
]

const OPENAPI_DOCUMENT = /(?:^|\/)apps\/api\/openapi\/([^/]+)\.json$/
const SDK_ROOT = /^(.*?)src\/~sdk\//
/** The API's own suite keeps one client per audience: `apps/api/e2e/~sdk/console/`. */
const E2E_SDK_ROOT = /^(.*?)e2e\/~sdk\/([^/]+)\//
const GENERATOR_CONFIG =
	/^(?:kubb|openapi-sdk|react-query-sdk)\.config\.[cm]?[jt]s$|^package\.json$/

export function isGenerated(file: string): boolean {
	return GENERATED.some((pattern) => pattern.test(file))
}

/** The law a generated file at `file` answers to. */
export function generatedLaw(file: string): 'API-2' | 'ARC-CTR-4' | 'RTE-2' {
	const isRouteTree = /(^|\/)routeTree\.gen\.ts$/.test(file)

	if (isRouteTree) {
		return 'RTE-2'
	}

	const isSdk = /(^|\/)~sdk\//.test(file)

	return isSdk ? 'API-2' : 'ARC-CTR-4'
}

/** Whether the change set holds the source this generated file comes from. */
function sourceChanged(file: string, changed: readonly string[]): boolean {
	const tree = /^(.*?)src\/routeTree\.gen\.ts$/.exec(file)

	if (tree) {
		return changed.some((path) =>
			path.startsWith(`${tree[1] ?? ''}src/routes/`),
		)
	}

	const migrations = /^(.*?)drizzle\//.exec(file)

	if (migrations) {
		const root = migrations[1] ?? ''

		return changed.some((path) => {
			const underRoot = path.startsWith(root)

			if (!underRoot) {
				return false
			}

			const isTypeScript = /\.ts$/.test(path)

			if (!isTypeScript) {
				return false
			}

			const generated = isGenerated(path)

			return !generated
		})
	}

	const e2eSdk = E2E_SDK_ROOT.exec(file)
	const sdk = e2eSdk ?? SDK_ROOT.exec(file)

	if (sdk) {
		const root = sdk[1] ?? ''
		const audience = e2eSdk ? e2eSdk[2] : root.split('/').filter(Boolean).pop()

		return changed.some((path) => {
			if (audience !== undefined) {
				const documentAudience = OPENAPI_DOCUMENT.exec(path)?.[1]

				if (documentAudience === audience) {
					return true
				}
			}

			const underRoot = path.startsWith(root)

			if (!underRoot) {
				return false
			}

			return GENERATOR_CONFIG.test(path.slice(root.length))
		})
	}

	return false
}

export const generatedUntouched: Check = {
	id: 'generated-untouched',
	rules: [
		'ARC-CTR-4',
		'RTE-2',
		'API-2',
	],
	run(context: CheckContext) {
		// An empty change set is not a clean one. It is usually a baseline that
		// did not resolve — no git, a missing ref — and reporting `pass` there is
		// this check answering a question it was never asked.
		if (context.changed.length === 0) {
			return {
				id: generatedUntouched.id,
				state: 'skipped',
				summary:
					'the change set is empty — nothing to compare against the baseline',
				violations: [],
			}
		}

		const violations: Violation[] = context.changed
			.filter(isGenerated)
			.filter((file) => !sourceChanged(file, context.changed))
			.map((file) => ({
				file,
				message:
					'generated artifact changed in this task without its own source — regenerate it instead of editing it, or the next generation reverts the edit',
				rule: generatedLaw(file),
			}))

		for (const file of context.changed) {
			const audience = OPENAPI_DOCUMENT.exec(file)?.[1]
			const sdk = `apps/${audience}/src/~sdk/`

			let sdkStale = false

			if (audience) {
				const sdkExists = context.files.some((path) => path.startsWith(sdk))

				if (sdkExists) {
					const sdkRegenerated = context.changed.some((path) =>
						path.startsWith(sdk),
					)

					sdkStale = !sdkRegenerated
				}
			}

			if (sdkStale) {
				violations.push({
					file,
					message: `this OpenAPI document changed and ${sdk} was not regenerated — the SDK no longer matches the wire; run api:generate`,
					rule: 'API-2',
				})
			}
		}

		return {
			id: generatedUntouched.id,
			onlyRead: context.changed,
			state: violations.length > 0 ? 'fail' : 'pass',
			summary:
				violations.length > 0
					? `${violations.length} generated file(s) out of step with their source`
					: `${context.changed.length} changed file(s), no generated artifact hand-edited`,
			violations,
		}
	},
}
