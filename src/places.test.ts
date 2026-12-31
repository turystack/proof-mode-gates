import { describe, expect, it } from 'vitest'

import { isInside, isPlace, placeLabel, sharedPlace } from '@/places.js'

describe('the places of a piece', () => {
	it('are folders from the root, with no wildcard and no way out', () => {
		for (const place of [
			'apps/console',
			'domains/sales/',
			'packages/mobile-ui/ios',
		]) {
			expect(isPlace(place)).toBe(true)
		}

		for (const place of [
			'',
			'/apps',
			'./apps',
			'apps/**',
			'apps/../..',
			'apps//console',
			7,
		]) {
			expect(isPlace(place)).toBe(false)
		}
	})

	it('hold what is in the folder, not what only starts like it', () => {
		expect(isInside('apps/console/src/a.ts', 'apps/console/')).toBe(true)
		expect(isInside('apps/console', 'apps/console')).toBe(true)
		expect(isInside('apps/console-two/a.ts', 'apps/console')).toBe(false)
	})

	it('cross when one holds the other, whichever way', () => {
		expect(
			sharedPlace(
				[
					'domains/sales',
					'apps/api/src/orders',
				],
				[
					'apps/api',
				],
			),
		).toBe('apps/api/src/orders')
		expect(
			sharedPlace(
				[
					'apps/console',
				],
				[
					'apps/console-two',
				],
			),
		).toBeUndefined()
	})

	it.each([
		[
			[
				'domains/sales',
				'apps/api/src/controllers/order',
			],
			'API',
		],
		[
			[
				'apps/console',
			],
			'console',
		],
		[
			[
				'apps/team/ios',
			],
			'iPhone',
		],
		[
			[
				'packages/mobile-ui/android',
			],
			'Android',
		],
		[
			[
				'apps/workers',
				'domains/sales',
			],
			'workers + API',
		],
		[
			[
				'infra',
			],
			'infra',
		],
	])('%j is called %s', (places, label) => {
		expect(placeLabel(places)).toBe(label)
	})
})
