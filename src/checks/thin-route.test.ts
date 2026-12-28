import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { thinRoute } from '@/checks/thin-route.js'

function contextOf(files: Record<string, string>): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

async function messages(source: string): Promise<string[]> {
	const result = await thinRoute.run(
		contextOf({
			'apps/auth/src/routes/index.tsx': source,
		}),
	)

	return result.violations.map((violation) => violation.message)
}

describe('thin-route', () => {
	it('names each way a screen moved into the route', async () => {
		const found = await messages(
			"function Page() {\n  const t = useTranslations('app')\n  const [open, setOpen] = useState<boolean>(false)\n  try { run() } catch {}\n  return <section><Form /></section>\n}",
		)

		expect(found).toEqual([
			expect.stringContaining('calls useState'),
			expect.stringContaining('renders <section>'),
			expect.stringContaining('handles a failure with try'),
		])
	})

	it('lets the route read its copy: the page header and tab labels are composed there', async () => {
		expect(
			await messages(
				"function Page() {\n  const t = useTranslations('app.pages.rental')\n  return <ApplicationPage><ApplicationPageHeader title={t('title')} /></ApplicationPage>\n}",
			),
		).toEqual([])
	})

	it("reads the router's hooks, bare or through Route, as the route's own", async () => {
		expect(
			await messages(
				"function Page() {\n  const search = Route.useSearch()\n  const navigate = useNavigate()\n  const { tx } = useSearch({ from: '/' })\n  return <Screen tx={tx} onDone={() => navigate({ to: '/' })} value={search} />\n}",
			),
		).toEqual([])
	})

	it('ignores words in comments and strings, and generics on components', async () => {
		expect(
			await messages(
				'// useState belongs to the toolbar, not here\nfunction Page() {\n  return <Page.Header title="<div> try { }" items={list as Array<string>} />\n}',
			),
		).toEqual([])
	})

	it('leaves tests and the generated tree to their own gates', async () => {
		const result = await thinRoute.run(
			contextOf({
				'src/routes/index.test.tsx': 'const [a] = useState()',
				'src/routeTree.gen.ts': 'useState()',
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('keeps the line of a finding below a block comment that names a hook', async () => {
		const result = await thinRoute.run(
			contextOf({
				'apps/auth/src/routes/index.tsx':
					'/*\n * useState() lived here\n */\nconst [open] = useState()',
			}),
		)

		expect(result.violations.map(({ line }) => line)).toEqual([
			4,
		])
	})
})
