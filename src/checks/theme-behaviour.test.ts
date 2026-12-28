import { describe, expect, it } from 'vitest'

import {
	structuralSelectors,
	themeBehaviour,
} from '@/checks/theme-behaviour.js'

const run = (files: Record<string, string>) =>
	themeBehaviour.run({
		changed: [],
		files: Object.keys(files),
		read: async (file: string) => files[file] ?? '',
		workingDirectory: '/virtual',
	})

describe('STY-11 · gate:theme-behaviour', () => {
	it('refuses a floating label faked from sibling components', async () => {
		const result = await run({
			'packages/theme/themes/jade/theme.css':
				'@layer x { .form-field:has(> .label-root + .input-root) { position: relative; } }',
		})

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.message).toContain(
			'declare it in themes/jade/defaults.json',
		)
	})

	it('refuses a :has() naming another component’s root and a sibling combinator between classes', () => {
		expect(
			structuralSelectors(
				'.form-field:has(.select-root) { x: y }\n.label-root + .input-root .input-field { x: y }',
			),
		).toEqual([
			'.form-field:has(.select-root)',
			'.label-root + .input-root .input-field',
		])
	})

	it('passes look: own content, states, values and attribute operators', () => {
		expect(
			structuralSelectors(
				[
					'.button:has(> svg) { padding: 1rem }',
					'.card-root:not(:has(> .card-footer)) { padding: 1rem }',
					':is(.currency-input-root, .phone-input-root):has(.input-field[aria-invalid="true"]) { x: y }',
					'.form-floating-label[data-resting][data-multiline] { top: 2rem }',
					'.x { width: calc(1px + 2px) }',
					'[class~="a"] { x: y }',
					'li:nth-child(2n+1) { x: y }',
					'/* .a + .b { } */ .c { content: ".a + .b" }',
				].join('\n'),
			),
		).toEqual([])
	})

	it('refuses an app TuryProvider that drops the theme defaults', async () => {
		const result = await run({
			'apps/console/src/layouts/root-layout/root-layout.tsx':
				'<TuryProvider\n  format={format}\n  messages={messages}\n>{children}</TuryProvider>',
		})

		expect(result.state).toBe('fail')
		expect(result.violations[0]).toMatchObject({
			line: 1,
			rule: 'STY-11',
		})
	})

	it('passes an app that hands the defaults on', async () => {
		const result = await run({
			'apps/console/src/layouts/root-layout/root-layout.tsx':
				'<TuryProvider\n  defaults={themeDefaults}\n  onChange={() => go()}\n>{children}</TuryProvider>',
		})

		expect(result.state).toBe('pass')
	})

	it('skips a project with no theme and no provider', async () => {
		const result = await run({
			'apps/api/src/main.ts': 'bootstrap()',
		})

		expect(result.state).toBe('skipped')
	})
})
