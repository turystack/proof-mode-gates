import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude } from '@/checks/conclude.js'

/**
 * `ARC-DEL-1` — a route is a delivery boundary: it reads the router, wires
 * callbacks to navigation and renders feature components. It holds no logic
 * and no markup of its own.
 *
 * Three shapes are caught, each one a screen that moved into the route:
 * - a hook that is not the router's (`useState`, `useForm`, `useQuery`,
 *   `useMemo`…) — state and data belong to a component under `features/`
 *   or `layouts/`. Translation is the exception: the route composes the
 *   page header (`ApplicationPageHeader`, tab labels), so it may read its
 *   copy through the i18n hooks in `TRANSLATION_HOOKS`;
 * - an intrinsic element (`<div>`, `<span>`, `<form>`) — markup is a
 *   component's;
 * - a `try` — deciding what a failure means is a component's.
 *
 * What a route may render is not counted: the canonical list page composes
 * `Page`, `Page.Header`, `Page.Toolbar` and `Page.Content` around the
 * feature's components, and that is aggregation, not presentation.
 */

const ROUTE_FILE = /(?:^|\/)src\/routes\/.+\.tsx$/

/** The router's own hooks: reading it is the route's whole job (RTE-1). */
const ROUTER_HOOKS = new Set([
	'useLocation',
	'useMatch',
	'useMatches',
	'useNavigate',
	'useParams',
	'useRouter',
	'useRouterState',
	'useSearch',
])

/**
 * The translation hooks: the page's title, description and tab labels are
 * composed in the route (RTE-10), so reading copy is allowed there.
 */
const TRANSLATION_HOOKS = new Set([
	'useTranslations',
])

/** A hook called bare — `Route.useSearch()` is preceded by a dot and is the router's. */
const HOOK_CALL = /(?<![\w.$])(use[A-Z]\w*)\s*(?:<[^>]*>)?\s*\(/g
const INTRINSIC = /(?<![\w.$])<([a-z][a-z0-9]*)(?=[\s/>])/g
const TRY = /(?<![\w.$])try\s*\{/g

/** Comments and strings carry words, not code: `// useState here` is not a hook. */
function code(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
		.replace(/\/\/[^\n]*/g, (match) => ' '.repeat(match.length))
		.replace(/(['"`])(?:\\.|(?!\1)[^\\\n])*\1/g, (match) =>
			' '.repeat(match.length),
		)
}

function lineOf(source: string, index: number): number {
	return source.slice(0, index).split('\n').length
}

export const thinRoute: Check = {
	id: 'thin-route',
	rules: [
		'ARC-DEL-1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const routes = context.files.filter((file) => {
			const routeFile = ROUTE_FILE.test(file)

			if (!routeFile) {
				return false
			}

			const isTest = /\.test\.tsx$/.test(file)

			return !isTest
		})

		for (const file of routes) {
			const source = code(await context.read(file))

			for (const match of source.matchAll(HOOK_CALL)) {
				const hook = match[1]

				const allowedHook =
					ROUTER_HOOKS.has(hook) || TRANSLATION_HOOKS.has(hook)

				if (allowedHook) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, match.index),
					message: `calls ${hook} — a route reads the router and renders components; state and data live in a component under features/ or layouts/ (only the router and translation hooks are allowed)`,
					rule: 'ARC-DEL-1',
				})
			}

			for (const match of source.matchAll(INTRINSIC)) {
				violations.push({
					file,
					line: lineOf(source, match.index),
					message: `renders <${match[1]}> — markup belongs to a component; the route only aggregates components`,
					rule: 'ARC-DEL-1',
				})
			}

			for (const match of source.matchAll(TRY)) {
				violations.push({
					file,
					line: lineOf(source, match.index),
					message:
						'handles a failure with try — what a failure means is a component’s decision, not the route’s',
					rule: 'ARC-DEL-1',
				})
			}
		}

		return conclude('thin-route', violations, routes.length, 'route file(s)')
	},
}
