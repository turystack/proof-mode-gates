import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	controllerDeclarations,
	controllerTag,
} from '@/checks/controller-tag.js'

function run(files: Record<string, string>) {
	const context: CheckContext = {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}

	return controllerTag.run(context)
}

function controller(prefix: string | undefined, tag: string): string {
	const options = [
		...(prefix === undefined
			? []
			: [
					`  prefix: '${prefix}',`,
				]),
		`  tag: '${tag}',`,
	].join('\n')

	return `import { Controller } from '@turystack/nestjs-server'\n\n@Controller({\n${options}\n})\nexport class C {}\n`
}

/**
 * CTL-2: the audience is the prefix — the OpenAPI document; the tag is the
 * resource. These are the shapes a per-audience controller takes, and the
 * shapes the law asks for instead.
 */
describe('CTL-2 · controller tag and place', () => {
	describe('reads the decorator', () => {
		it('finds prefix and tag in any order, and ignores a commented one', () => {
			expect(
				controllerDeclarations(
					"// @Controller({ prefix: 'x', tag: 'X' })\n@Controller({ tag: 'Order', path: 'orders', prefix: 'console' })\nclass A {}",
				),
			).toEqual([
				{
					offset: 42,
					prefix: 'console',
					tag: 'Order',
				},
			])
		})

		it('reports a tag it cannot read as null, and an absent prefix as undefined', () => {
			expect(controllerDeclarations('@Controller({ tag: TAG })')).toEqual([
				{
					offset: 0,
					prefix: undefined,
					tag: null,
				},
			])
		})
	})

	describe('refuses', () => {
		it('a tag that repeats the prefix', async () => {
			const result = await run({
				'apps/api/src/controllers/console/iam/profile.controller.ts':
					controller('console', 'Console'),
			})

			expect(result.state).toBe('fail')
			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining("tag 'Console' repeats the prefix 'console'"),
			])
		})

		it('a tag that repeats the prefix in another spelling', async () => {
			const result = await run({
				'apps/api/src/controllers/partner-portal/iam/profile.controller.ts':
					controller('partner-portal', 'PartnerPortal'),
			})

			expect(result.violations).toHaveLength(1)
		})

		it('a tag that repeats the audience folder when the prefix differs', async () => {
			const result = await run({
				'apps/api/src/controllers/backoffice/iam/profile.controller.ts':
					controller('bko', 'Backoffice'),
			})

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining("repeats the audience folder 'backoffice'"),
			])
		})

		it('a controller directly under its audience folder', async () => {
			const result = await run({
				'apps/api/src/controllers/console/profile.controller.ts': controller(
					'console',
					'Profile',
				),
			})

			expect(result.violations).toEqual([
				expect.objectContaining({
					line: 3,
					message: expect.stringContaining(
						'directly under apps/api/src/controllers/console/',
					),
					rule: 'CTL-2',
				}),
			])
		})

		it('a prefixless controller of an API that has audiences, out of place', async () => {
			const result = await run({
				'apps/api/src/controllers/console/iam/profile.controller.ts':
					controller('console', 'Profile'),
				'apps/api/src/controllers/health.controller.ts': controller(
					undefined,
					'Health',
				),
			})

			expect(result.violations).toEqual([
				expect.objectContaining({
					file: 'apps/api/src/controllers/health.controller.ts',
				}),
			])
		})

		it('a tag that is not a literal', async () => {
			const result = await run({
				'apps/api/src/controllers/console/iam/profile.controller.ts':
					"@Controller({ prefix: 'console', tag: TAG })\nclass C {}",
			})

			expect(result.violations.map((violation) => violation.message)).toEqual([
				expect.stringContaining('not a string literal'),
			])
		})
	})

	describe('accepts', () => {
		it('one controller per resource, under its audience and domain', async () => {
			const result = await run({
				'apps/api/src/controllers/auth/iam/account.controller.ts': controller(
					'auth',
					'Account',
				),
				'apps/api/src/controllers/auth/iam/session.controller.ts': controller(
					'auth',
					'Session',
				),
				'apps/api/src/controllers/console/iam/profile.controller.ts':
					controller('console', 'Profile'),
			})

			expect(result.violations).toEqual([])
			expect(result.state).toBe('pass')
		})

		/**
		 * One audience, no prefix: the folder is a domain, so a tag that matches
		 * it is the resource, and `controllers/{domain}/` is the place.
		 */
		it('a single-audience API, whose folder is the domain', async () => {
			const result = await run({
				'src/controllers/order/order.controller.ts': controller(
					undefined,
					'Order',
				),
			})

			expect(result.violations).toEqual([])
			expect(result.state).toBe('pass')
		})

		it('nothing to read is skipped, not passed', async () => {
			expect((await run({})).state).toBe('skipped')
		})
	})
})
