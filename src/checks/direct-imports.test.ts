import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { barrelInternals } from '@/checks/barrel-internals.js'
import { barrelShape } from '@/checks/barrel-shape.js'
import { directImports } from '@/checks/direct-imports.js'

const VITE = {
	'apps/console/vite.config.ts': 'export default {}',
}

function contextOf(files: Record<string, string>): CheckContext {
	return {
		changed: [],
		files: Object.keys(files),
		read: (file: string) => Promise.resolve(files[file] ?? ''),
		workingDirectory: '/project',
	} as unknown as CheckContext
}

async function findings(files: Record<string, string>) {
	const { violations } = await directImports.run(
		contextOf({
			...VITE,
			...files,
		}),
	)

	return violations.map(({ file, line, rule }) => ({
		file,
		line,
		rule,
	}))
}

const MEMBERS = 'apps/console/src/features/members'
const ORDERS = 'apps/console/src/features/orders'
const FORM = `${ORDERS}/components/order-form/order-form.tsx`

describe('direct-imports · STR-3, an app keeps no index', () => {
	it.each([
		'apps/console/src/index.ts',
		'apps/console/src/ui/entity-card/index.ts',
		`${MEMBERS}/index.ts`,
		`${MEMBERS}/components/member-table/index.tsx`,
	])('refuses %s, re-export or code', async (file) => {
		expect(
			await findings({
				[file]: "export * from './entity-card'",
			}),
		).toEqual([
			{
				file,
				line: undefined,
				rule: 'STR-3',
			},
		])
		expect(
			await findings({
				[file]: 'export const LIMIT = 10',
			}),
		).toHaveLength(1)
	})

	it('refuses a re-export hidden in a file with a name, over several lines too', async () => {
		expect(
			await findings({
				'apps/console/src/support/period/period.ts':
					"export const DAY = 1\n\nexport {\n  monthOf,\n} from './month'\n",
			}),
		).toEqual([
			{
				file: 'apps/console/src/support/period/period.ts',
				line: 3,
				rule: 'STR-3',
			},
		])
	})

	it("leaves a list of the file's own names, a comment and an API alone", async () => {
		expect(
			await findings({
				'apps/api/src/index.ts': "export * from './app.module.js'",
				'apps/console/src/support/period/period.ts':
					"// export * from './month'\nconst DAY = 1\nexport { DAY }\n",
			}),
		).toEqual([])
	})
})

describe('direct-imports · STR-2, an import names the file', () => {
	it.each([
		[
			'an import',
			"import { Card } from '@/ui/card'",
		],
		[
			'a relative import',
			"import { Card } from '../../../../ui/card'",
		],
		[
			'a dynamic import',
			"const load = () => import('@/ui/card')",
		],
		[
			'a mock, which would silently replace nothing',
			"vi.mock('@/ui/card', () => ({}))",
		],
		[
			'the catalogue by its folder',
			"import { locales } from '@/i18n'",
		],
		[
			'the generated SDK by its folder',
			"import { useListMembers } from '@/~sdk/hooks'",
		],
	])('refuses %s', async (_, source) => {
		expect(
			await findings({
				[FORM]: source,
				'apps/console/src/~sdk/hooks/useListMembers.ts': 'export {}',
				'apps/console/src/i18n/index.ts': 'export const locales = []',
				'apps/console/src/ui/card/card.tsx': 'export {}',
			}),
		).toEqual([
			{
				file: FORM,
				line: 1,
				rule: 'STR-2',
			},
		])
	})

	it('accepts a file that shares its name with a folder beside it', async () => {
		expect(
			await findings({
				'apps/console/src/routes/_app.tsx': "import { a } from './_app/a'",
				'apps/console/src/routes/_app/a.tsx': "import { b } from '../_app'",
			}),
		).toEqual([])
	})
})

describe('direct-imports · STR-2, the border between features', () => {
	const OFFER = {
		[`${MEMBERS}/components/member-table/member-name.tsx`]: 'export {}',
		[`${MEMBERS}/components/member-table/member-table.tsx`]: 'export {}',
		[`${MEMBERS}/hooks/use-member-text/use-member-text.ts`]: 'export {}',
		[`${MEMBERS}/support/members/members.query.ts`]: 'export {}',
	}

	it.each([
		'support/members/members.query',
		'components/member-table/member-name',
	])('refuses %s to another feature', async (path) => {
		expect(
			await findings({
				...OFFER,
				[FORM]: `import { x } from '@/features/members/${path}'`,
			}),
		).toEqual([
			{
				file: FORM,
				line: 1,
				rule: 'STR-2',
			},
		])
	})

	it.each([
		`${MEMBERS}/components/member-sheet/member-sheet.tsx`,
		'apps/console/src/routes/members.tsx',
		'apps/console/src/layouts/app-layout/app-layout.tsx',
		`${ORDERS}/components/order-form/order-form.test.tsx`,
	])('lets %s read the support of members', async (file) => {
		expect(
			await findings({
				...OFFER,
				[file]:
					"import { x } from '@/features/members/support/members/members.query'",
			}),
		).toEqual([])
	})
})

describe('the barrel gates read packages, not web apps', () => {
	it('leaves an app to direct-imports and still reads a package', async () => {
		const files = contextOf({
			...VITE,
			'apps/console/src/ui/card/index.ts':
				"export * from './card.shared'\nexport const SIZE = 1\n",
			'packages/web-ui/src/ui/card/index.ts':
				"export * from './card.shared'\nexport const SIZE = 1\n",
		})
		const shape = await barrelShape.run(files)
		const internals = await barrelInternals.run(files)

		expect(shape.violations.map(({ file }) => file)).toEqual([
			'packages/web-ui/src/ui/card/index.ts',
		])
		expect(internals.violations.map(({ file }) => file)).toEqual([
			'packages/web-ui/src/ui/card/index.ts',
		])
	})
})
