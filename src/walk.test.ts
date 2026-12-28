import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { isUnwalked, walk } from '@/walk.js'

let root: string | undefined

async function project(files: string[]): Promise<string> {
	root = await mkdtemp(join(tmpdir(), 'proof-walk-'))

	for (const file of files) {
		await mkdir(dirname(join(root, file)), {
			recursive: true,
		})
		await writeFile(join(root, file), '')
	}

	return root
}

afterEach(async () => {
	if (root) {
		await rm(root, {
			force: true,
			recursive: true,
		})
		root = undefined
	}
})

describe('walk', () => {
	it('never descends into build output, at any depth', async () => {
		const workingDirectory = await project([
			'apps/api/dist-functions/console-iam/index.mjs',
			'apps/blueprint/.next/server/app/page.html',
			'apps/blueprint/.turbo/turbo-build.log',
			'apps/blueprint/content/index.mdx',
			'apps/blueprint/public/_pagefind/pagefind-ui.css',
			'apps/web/coverage/index.html',
			'apps/web/src/main.tsx',
			'.pnpm-store/v10/files/00/abc-index.js',
			'node_modules/x/index.js',
			'packages/web-ui/dist/index.js',
		])

		expect((await walk(workingDirectory)).sort()).toEqual([
			'apps/blueprint/content/index.mdx',
			'apps/web/src/main.tsx',
		])
	})

	it("leaves out a machine's own .env the project ignores, at any depth", async () => {
		const workingDirectory = await project([
			'.env',
			'.env.example',
			'apps/api/.env',
			'apps/api/.env.local',
			'src/index.ts',
		])
		await writeFile(
			join(workingDirectory, '.gitignore'),
			'# local\n.env\n.env.*\n!.env.example\nindex.ts\n',
		)

		expect((await walk(workingDirectory)).sort()).toEqual([
			'.env.example',
			'.gitignore',
			'src/index.ts',
		])
	})

	it("reads each folder's own .gitignore, for that folder alone", async () => {
		const workingDirectory = await project([
			'apps/.env.local',
			'blueprint/.env.local',
		])
		await writeFile(
			join(workingDirectory, 'blueprint/.gitignore'),
			'.env*.local\n',
		)

		expect((await walk(workingDirectory)).sort()).toEqual([
			'apps/.env.local',
			'blueprint/.gitignore',
		])
	})

	it('still hands over a .env nobody ignores', async () => {
		expect(
			await walk(
				await project([
					'.env',
				]),
			),
		).toEqual([
			'.env',
		])
	})
})

describe('isUnwalked', () => {
	it('sets aside a listed path inside an output directory', () => {
		expect(isUnwalked('apps/blueprint/.next/server/app/page.html')).toBe(true)
		expect(isUnwalked('.turbo/cache/x')).toBe(true)
		expect(isUnwalked('packages/web-ui/dist/index.js')).toBe(true)
	})

	it('keeps a source file whose name only resembles one', () => {
		expect(isUnwalked('src/checks/coverage.ts')).toBe(false)
		expect(isUnwalked('apps/web/src/next/page.tsx')).toBe(false)
		expect(isUnwalked('apps/blueprint/content/index.mdx')).toBe(false)
	})
})
