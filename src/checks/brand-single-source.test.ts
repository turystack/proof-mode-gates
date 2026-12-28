import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { brandSingleSource } from '@/checks/brand-single-source.js'

const BRAND =
	'{ "colors": { "card": "#FFFFFF", "primary": "#14161B" }, "name": "Tury" }\n'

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

describe('gate:brand-single-source', () => {
	it('skips a project without a brand package', async () => {
		const result = await brandSingleSource.run(
			contextOf({
				'apps/auth/src/main.tsx': "export const name = 'Tury'\n",
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('names each kind of second spelling: the name, a colour, a copied file', async () => {
		const result = await brandSingleSource.run(
			contextOf({
				'apps/api/src/app.module.ts': "\nexport const primary = '#14161b'\n",
				'apps/auth/public/favicon.svg': '<svg />\n',
				'apps/auth/src/layouts/auth-layout.tsx': "export const name = 'Tury'\n",
				'packages/brand/src/brand.json': BRAND,
			}),
		)

		expect(result.state).toBe('fail')
		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.line,
				violation.rule,
			]),
		).toEqual([
			[
				'apps/api/src/app.module.ts',
				2,
				'ARC-TOP-11',
			],
			[
				'apps/auth/public/favicon.svg',
				undefined,
				'ARC-TOP-11',
			],
			[
				'apps/auth/src/layouts/auth-layout.tsx',
				1,
				'ARC-TOP-11',
			],
		])
	})

	it('lets a component library’s Tury-prefixed names, neutral colours, a sentence that says {brand}, the blueprint and the gates’ report through', async () => {
		const result = await brandSingleSource.run(
			contextOf({
				'apps/auth/index.html':
					'<meta name="theme-color" content="#ffffff" />\n',
				'apps/auth/src/i18n/en/iam/index.ts':
					"export default { title: 'Sign in to {brand}' } as const\n",
				'apps/auth/src/main.tsx':
					"import { TuryProvider } from '@turystack/react-ui'\nexport { TuryProvider }\n",
				'apps/blueprint/public/logo.svg': '<svg />\n',
				'gate-report.html':
					"<p>spells the brand's name ('Tury') — read `brand.name`</p>\n",
				'packages/brand/public/mark.svg': '<svg />\n',
				'packages/brand/src/brand.json': BRAND,
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toBe('3 file(s) outside the brand package inspected')
	})

	it('refuses the name spelled in a translated sentence, in any locale and any package', async () => {
		const result = await brandSingleSource.run(
			contextOf({
				'apps/api/src/i18n/pt-br/email/index.ts':
					"export default { layout: { signature: 'Equipe {brand}' } }\n",
				'apps/auth/src/i18n/pt-br/iam/index.ts':
					"export default {\n  signUp: { title: 'Crie sua conta em Tury' },\n}\n",
				'packages/brand/src/brand.json': BRAND,
				'packages/oauth-clients/src/i18n/en/sign-in/index.ts':
					"export default { title: 'Sign in to Tury' } as const\n",
			}),
		)

		expect(result.state).toBe('fail')
		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.line,
			]),
		).toEqual([
			[
				'apps/auth/src/i18n/pt-br/iam/index.ts',
				2,
			],
			[
				'packages/oauth-clients/src/i18n/en/sign-in/index.ts',
				1,
			],
		])
		expect(result.violations[0]?.message).toContain('say `{brand}`')
	})

	it('fails a brand data file without a name', async () => {
		const result = await brandSingleSource.run(
			contextOf({
				'packages/brand/src/brand.json': '{ "colors": {} }\n',
			}),
		)

		expect(result.state).toBe('fail')
	})
})
