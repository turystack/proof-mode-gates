import { describe, expect, it } from 'vitest'

import {
	coloured,
	formatDuration,
	oneLine,
	padVisible,
	plain,
	printed,
	progressBar,
	ruledTitle,
	shorten,
	visibleWidth,
} from '@/panel-text.js'

describe('the text of the panel', () => {
	it('writes durations a person reads', () => {
		expect(formatDuration(30_000)).toBe('<1m')
		expect(formatDuration(42 * 60_000)).toBe('42m')
		expect(formatDuration(72 * 60_000)).toBe('1h12m')
	})

	it('reads a duration that is not a number as less than a minute', () => {
		expect(formatDuration(Number.NaN)).toBe('<1m')
	})

	it('measures what is seen: an emoji is two columns, a colour none', () => {
		expect(visibleWidth('🔨 Framer')).toBe(9)
		expect(visibleWidth('✅⚪⏳❓')).toBe(8)
		expect(visibleWidth('👩‍🔧')).toBe(2)
		expect(visibleWidth('entrega\u0303o · 3/5 █░ ├─')).toBe(20)
		expect(visibleWidth('日本')).toBe(4)
		expect(visibleWidth(coloured('done', 32))).toBe(4)
		expect(padVisible('🔨', 4)).toBe('🔨  ')
	})

	it('keeps a text on one line and cuts it between whole characters', () => {
		expect(oneLine(' a\n\u001B[2J\tb ')).toBe('a [2J b')
		expect(shorten('short', 5)).toBe('short')
		expect(shorten('too long', 5)).toBe('too…')
		expect(shorten('🛒🛒🛒', 5)).toBe('🛒🛒…')
	})

	it('fills the bar only when everything is done, and shows the first one', () => {
		const bar = (done: number, total: number) =>
			progressBar(done, total, 10, plain)

		expect(bar(0, 13)).toBe('░░░░░░░░░░')
		expect(bar(1, 100)).toBe('█░░░░░░░░░')
		expect(bar(3, 5)).toBe('██████░░░░')
		expect(bar(99, 100)).toBe('█████████░')
		expect(bar(13, 13)).toBe('██████████')
		expect(bar(0, 0)).toBe('░░░░░░░░░░')
	})

	it('rules the title no wider than the terminal', () => {
		expect(visibleWidth(ruledTitle('🏗  acme', undefined, plain))).toBe(67)
		expect(visibleWidth(ruledTitle('🏗  acme', 50, coloured))).toBe(50)
	})

	it('folds by the visible width, under the text', () => {
		const line = '✅'.repeat(15)

		expect(
			printed(
				[
					`${line} ${line}`,
				],
				40,
			),
		).toBe(`${line}\n      ${line}\n`)
	})
})
