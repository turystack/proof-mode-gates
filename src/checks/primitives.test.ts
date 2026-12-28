import { describe, expect, it } from 'vitest'

import type { Check } from '@/types.js'

import {
	controlledPair,
	defaultsDeclared,
	reducedMotion,
	stylesExport,
	variantKeys,
	variantUnionParity,
} from '@/checks/primitives.js'

function run(check: Check, files: Record<string, string>) {
	return check.run({
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	})
}

describe('the variants a style declares', () => {
	it('reads the axis of tv() and of cva(), whose variants are the second argument', () => {
		expect(
			variantKeys("tv({ variants: { size: { sm: '', lg: '' } } })", 'size'),
		).toEqual([
			'sm',
			'lg',
		])
		expect(
			variantKeys(
				"cva('button', { variants: { variant: { solid: '', 'soft-red': '' } } })",
				'variant',
			),
		).toEqual([
			'solid',
			'soft-red',
		])
	})

	it.each([
		[
			'declares no variants',
			"cva('button')",
		],
		[
			'takes its variants from elsewhere',
			'tv({ variants: SHARED_VARIANTS })',
		],
		[
			'has other axes only',
			"tv({ variants: { tone: { info: '' } } })",
		],
		[
			'takes the axis from elsewhere',
			'tv({ variants: { size: SIZES } })',
		],
		[
			'only spreads into the axis',
			'tv({ variants: { size: { ...SIZES } } })',
		],
		[
			'never closes',
			"tv({ variants: { size: { sm: ''",
		],
	])('reads none of a style that %s', (_, source) => {
		expect(variantKeys(source, 'size')).toEqual([])
	})
})

describe('STY-3 · gate:variant-union-parity', () => {
	const STYLES = 'src/components/tag/tag.styles.ts'
	const TYPES = 'src/components/tag/tag.types.ts'
	const styles = "tv({ variants: { size: { sm: '', md: '', lg: '' } } })"

	it('names the keys the union does not list', async () => {
		const result = await run(variantUnionParity, {
			[STYLES]: styles,
			[TYPES]: "export type TagSize = 'sm' | 'md'",
		})

		expect(result.violations).toEqual([
			{
				file: TYPES,
				message: expect.stringContaining('size: lg exist in the styles'),
				rule: 'STY-3',
			},
		])
	})

	it('passes a union that lists them all, and a style with no types beside it', async () => {
		const result = await run(variantUnionParity, {
			'src/components/card/card.styles.ts': styles,
			[STYLES]: styles,
			[TYPES]: "export type TagSize = 'sm' | 'md' | 'lg'",
		})

		expect(result.state).toBe('pass')
	})
})

describe('AXS-6 · gate:reduced-motion', () => {
	it('refuses a stylesheet whose only animation is its keyframes', async () => {
		const result = await run(reducedMotion, {
			...ANIMATED,
			[Object.keys(ANIMATED)[0] ?? '']:
				'@keyframes fade { from { opacity: 0 } }',
		})

		expect(result.state).toBe('fail')
	})

	const ANIMATED = {
		'src/ui/card.tsx': '<div className="transition-colors" />',
		'src/ui/title.tsx': '<h1>Title</h1>',
	}

	it('refuses a product that moves and never asks', async () => {
		expect((await run(reducedMotion, ANIMATED)).state).toBe('fail')
	})

	it.each([
		[
			'one media query for the whole product',
			'src/theme.css',
			'@media (prefers-reduced-motion: reduce) { * { animation: none } }',
		],
		[
			'a component that opts in',
			'src/ui/sheet.tsx',
			'<div className="motion-safe:animate-in transition-all" />',
		],
	])('passes with %s', async (_, file, source) => {
		const result = await run(reducedMotion, {
			...ANIMATED,
			[file]: source,
		})

		expect(result.state).toBe('pass')
	})
})

describe('STY-4 · gate:defaults-declared', () => {
	it('names variants with no default, on their line, and passes a style with none', async () => {
		const result = await run(defaultsDeclared, {
			'src/components/card/card.styles.ts': "tv({ base: 'card' })",
			'src/components/chip/chip.styles.ts':
				"tv({\n  variants: { size: { sm: '' } },\n  defaultVariants: { size: 'sm' },\n})",
			'src/components/tag/tag.styles.ts':
				"tv({\n  variants: { size: { sm: '' } },\n})",
		})

		expect(
			result.violations.map(({ file, line }) => `${file}:${line}`),
		).toEqual([
			'src/components/tag/tag.styles.ts:2',
		])
	})
})

describe('STY-L1 · gate:styles-export', () => {
	it('names a primitive that writes its variants inline', async () => {
		const result = await run(stylesExport, {
			'src/components/card/card.styles.ts': "tv({ base: 'card' })",
			'src/components/card/card.tsx': "<div className={cn('card')} />",
			'src/components/tag/tag.tsx': "const tag = tv({ base: 'tag' })",
			'src/components/title/title.tsx': '<h1 className="title" />',
		})

		expect(result.violations.map(({ file }) => file)).toEqual([
			'src/components/tag/tag.tsx',
		])
	})
})

describe('PROP-6 · gate:controlled-pair', () => {
	it.each([
		[
			'the callback of its own name',
			'open: boolean\n  onOpenChange?: (open: boolean) => void',
		],
		[
			'a setter',
			'open: boolean\n  setOpen: (value: boolean) => void',
		],
		[
			'one onChange',
			'checked?: boolean\n  onChange?: (checked: boolean) => void',
		],
	])('passes a controlled prop with %s', async (_, members) => {
		const result = await run(controlledPair, {
			'src/components/sheet/sheet.types.ts': `export type SheetProps = {\n  ${members}\n}`,
		})

		expect(result.state).toBe('pass')
	})

	it('names one with no way to tell the change, and reads only the props', async () => {
		const result = await run(controlledPair, {
			'src/components/sheet/sheet.types.ts':
				'export type SheetProps = {\n  open: boolean\n  // onOpenChange comes later\n}',
			'src/internal/state.types.ts':
				'export type PanelState = {\n  open: boolean\n}',
		})

		expect(
			result.violations.map(({ file, message }) => [
				file,
				message.slice(0, 16),
			]),
		).toEqual([
			[
				'src/components/sheet/sheet.types.ts',
				'`open` is declar',
			],
		])
	})
})
