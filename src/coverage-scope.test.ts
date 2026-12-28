import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { coverageScopeOf } from '@/business-scope.js'
import { coverageScopeIn } from '@/coverage-scope.js'

const DECLARATION = `import { defineStorageContexts } from '@turystack/nestjs-storage/contract'
import { PERMISSION } from '@acme/iam'

const { console: consoleKey } = PERMISSION

export const storageContexts = defineStorageContexts({
  partner_logo: {
    accept: 'image',
    upload: {
      console: consoleKey.partner.update,
    },
  },
})
`

const WITH_HELPER = `${DECLARATION}
export function keyOf(id: string) {
  return \`partners/\${id}\`
}
`

let roots: string[] = []

/** A package folder holding `files` (path → source). */
function packageWith(files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), 'coverage-scope-'))
	roots.push(root)

	for (const [path, source] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), {
			recursive: true,
		})
		writeFileSync(join(root, path), source)
	}

	return root
}

afterEach(() => {
	for (const root of roots) {
		rmSync(root, {
			force: true,
			recursive: true,
		})
	}

	roots = []
})

describe('coverageScopeIn · the floor leaves out what TST-19 exempts', () => {
	it('excludes a backend file whose code is declaration-only, by path, whatever its name', () => {
		const root = packageWith({
			'src/storage/storage.contexts.ts': DECLARATION,
			'src/storage/storage.registry.ts': DECLARATION,
		})

		const scope = coverageScopeIn(root, 'apps/api')

		expect(scope.include).toEqual(coverageScopeOf('apps/api').include)
		expect(scope.exclude).toEqual([
			...coverageScopeOf('apps/api').exclude,
			'src/storage/storage.contexts.ts',
			'src/storage/storage.registry.ts',
		])
	})

	it('keeps measuring the same file once it holds a function of its own', () => {
		const root = packageWith({
			'src/storage/storage.contexts.ts': WITH_HELPER,
		})

		expect(coverageScopeIn(root, 'apps/api').exclude).not.toContain(
			'src/storage/storage.contexts.ts',
		)
	})

	it('keeps measuring a declaration-only file that has its own test, as the gate does not exempt it', () => {
		const root = packageWith({
			'src/storage/storage.contexts.test.ts': '',
			'src/storage/storage.contexts.ts': DECLARATION,
		})

		expect(coverageScopeIn(root, 'apps/api').exclude).not.toContain(
			'src/storage/storage.contexts.ts',
		)
	})

	it('reads nothing outside the business scope or under build output', () => {
		const root = packageWith({
			'dist/storage.contexts.ts': DECLARATION,
			'scripts/storage.contexts.ts': DECLARATION,
			'src/controllers/storage.contexts.ts': DECLARATION,
		})

		expect(coverageScopeIn(root, 'apps/api')).toEqual(
			coverageScopeOf('apps/api'),
		)
	})

	it('leaves a frontend package to the globs, as TST-19 is the backend law', () => {
		const root = packageWith({
			'src/features/app.tsx': '',
			'src/features/contexts.ts': DECLARATION,
		})

		expect(coverageScopeIn(root, 'apps/console')).toEqual(
			coverageScopeOf('apps/console'),
		)
	})

	it('reads a domain as backend even when it renders', () => {
		const root = packageWith({
			'src/support/contexts.ts': DECLARATION,
			'src/templates/welcome.tsx': '',
		})

		expect(coverageScopeIn(root, 'domains/iam').exclude).toContain(
			'src/support/contexts.ts',
		)
	})

	it('answers the globs unchanged for a folder that does not exist', () => {
		expect(coverageScopeIn('/nowhere/at/all', 'apps/api')).toEqual(
			coverageScopeOf('apps/api'),
		)
	})
})
