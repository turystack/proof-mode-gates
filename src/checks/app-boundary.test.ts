import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { noCrossAppImport } from '@/checks/app-boundary.js'

// turystack-proof:pattern-data — the dirty projects below are deliberate violations, held as data so the check can be proved to fire on them.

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

const APPS = {
	'apps/api/package.json': '{"name":"@acme/api"}',
	'apps/auth/package.json': '{"name":"@acme/auth"}',
	'apps/auth/vite.config.ts': 'export default {}',
	'apps/console/package.json': '{"name":"@acme/console"}',
	'apps/console/vite.config.ts': 'export default {}',
}

describe('STR-11 · a web app imports no other app', () => {
	it('refuses a relative path into another app and another app by its package name, in src, e2e and a config, each with its line', async () => {
		const result = await noCrossAppImport.run(
			contextOf({
				...APPS,
				'apps/console/e2e/e2e.sign-in.ts':
					"import type { Page } from '@playwright/test'\nimport signInMessages from '../../auth/src/i18n/en/iam/index'",
				'apps/console/playwright.config.ts':
					"export { routes } from '@acme/auth/e2e'",
				'apps/console/src/features/a/a.ts':
					"const load = () => import('../../../../auth/src/a')\nconst api = require('@acme/api')",
			}),
		)

		expect(
			result.violations.map(
				(violation) => `${violation.rule} ${violation.file}:${violation.line}`,
			),
		).toEqual([
			'STR-11 apps/console/e2e/e2e.sign-in.ts:2',
			'STR-11 apps/console/playwright.config.ts:1',
			'STR-11 apps/console/src/features/a/a.ts:1',
			'STR-11 apps/console/src/features/a/a.ts:2',
		])
		expect(result.violations[0]?.message).toContain(
			'console imports ../../auth/src/i18n/en/iam/index, a module of apps/auth',
		)
	})

	it('leaves alone a package of the project, the own app by path or alias, a comment, and the API', async () => {
		const result = await noCrossAppImport.run(
			contextOf({
				...APPS,
				'apps/api/src/a.ts': "import { x } from '../../console/src/x'",
				'apps/console/e2e/profile.e2e.test.ts':
					"import { signIn } from '@acme/oauth-clients/e2e'\nimport messages from '@/i18n/en/index'\nimport { signInOperator } from './e2e.operator'",
				'apps/console/src/a.ts':
					"import { b } from '../src/b'\n// import x from '../../auth/src/a'",
			}),
		)

		expect(result.state).toBe('pass')
	})

	it('refuses another app in the manifest, a tsconfig path or reference into it and a Vite alias into it, each with its line', async () => {
		const result = await noCrossAppImport.run(
			contextOf({
				...APPS,
				'apps/console/package.json':
					'{\n  "name": "@acme/console",\n  "dependencies": {\n    "@acme/auth": "workspace:*"\n  },\n  "devDependencies": {\n    "auth-copy": "link:../auth"\n  }\n}',
				'apps/console/tsconfig.json':
					'{\n  // the editor\'s config\n  "compilerOptions": {\n    "baseUrl": ".",\n    "paths": {\n      "@/*": ["./src/*"],\n      "@sign-in/*": ["../auth/src/*"]\n    }\n  },\n  "references": [{ "path": "../auth" }]\n}',
				'apps/console/vite.config.ts':
					"export default defineConfig({\n  resolve: {\n    alias: {\n      '@': fileURLToPath(new URL('./src', import.meta.url)),\n      '@sign-in': path.resolve(__dirname, '../auth/src'),\n    },\n  },\n})",
			}),
		)

		expect(
			result.violations.map(
				(violation) => `${violation.rule} ${violation.file}:${violation.line}`,
			),
		).toEqual([
			'STR-11 apps/console/package.json:4',
			'STR-11 apps/console/package.json:7',
			'STR-11 apps/console/vite.config.ts:5',
			'STR-11 apps/console/tsconfig.json:7',
			'STR-11 apps/console/tsconfig.json:10',
		])
		expect(result.violations[0]?.message).toContain(
			'console depends on @acme/auth, a module of apps/auth',
		)
		expect(result.violations[2]?.message).toContain(
			'console aliases a module to ../auth/src, a module of apps/auth',
		)
	})

	it('leaves alone a package of the project in the manifest, the own paths and aliases, and the API document Kubb reads', async () => {
		const result = await noCrossAppImport.run(
			contextOf({
				...APPS,
				'apps/console/kubb.config.ts':
					"export default defineConfig({ input: { path: '../api/openapi/console.json' } })",
				'apps/console/package.json':
					'{"name":"@acme/console","dependencies":{"@acme/oauth-clients":"workspace:*","@acme/web-ui":"workspace:../../packages/web-ui"},"scripts":{"alias":"tsc-alias"}}',
				'apps/console/tsconfig.json':
					'{"compilerOptions":{"paths":{"@/*":["./src/*"],"@ui/*":["../../packages/web-ui/src/*"]}},"include":["src","e2e"]}',
				'apps/console/vite.config.ts':
					"export default defineConfig({ resolve: { alias: { '@': './src' }, tsconfigPaths: true } })",
			}),
		)

		expect(result.state).toBe('pass')
	})
})
