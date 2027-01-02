import type { Rung } from '@/types.js'

/**
 * The eight rungs, in the order `turystack-proof-mode` › `02-build.md` defines.
 *
 * The order is not taste: each rung is cheaper than the next and, when it
 * fails, makes the ones below it meaningless. The tests are one run — every
 * `<file>.test.ts` holds its unit cases and its database cases — and Coverage
 * holds the floor on that run. Each rung reads what changed and what depends on
 * it (`change-scope.ts`), Structure aside: it is one process, and a rule across
 * two files needs both. Running everything regardless produces a wall
 * of failures whose only real cause is the first one.
 */
export const LADDER: Rung[] = [
	{
		command: 'biome format --write <changed files>',
		id: 'format',
		name: 'Format',
		proves: 'the gate is reading code someone formatted',
	},
	{
		command: 'biome check <changed files>',
		id: 'lint',
		name: 'Lint',
		proves: 'layer direction, the stack lints, the GritQL rules',
	},
	{
		command: 'tsc --noEmit, in each package the change reaches',
		id: 'typecheck',
		name: 'Typecheck',
		proves: 'the contract holds at the type level',
	},
	{
		command: 'turystack-proof structure',
		id: 'structure',
		name: 'Structure',
		proves: 'placement, barrels, route shape, generated artifacts untouched',
	},
	{
		command: 'vitest run <the tests of the change>',
		id: 'test',
		name: 'Unit Tests',
		proves:
			'behavior: the unit cases with everything mocked, the database cases on the real repositories, each rolled back',
	},
	{
		command: 'vitest related --run --coverage <changed files>',
		id: 'coverage',
		name: 'Coverage',
		proves:
			'the floor of each changed business file, on its unit and database cases',
	},
	{
		command: 'test:e2e <the E2E tied to the change>',
		id: 'e2e',
		name: 'E2E',
		proves: 'the wiring, against real infrastructure',
	},
	{
		command: 'test:visual <the @evidence E2E of the touched screens>',
		id: 'visual',
		name: 'Visual Evidence',
		proves: 'the screens exist, in every required state',
	},
]

/** A rung that is red makes every rung below it meaningless, so they are skipped. */
export function shortCircuit<
	T extends {
		state: string
	},
>(
	results: T[],
): {
	results: T[]
	stoppedAt?: string
} {
	const index = results.findIndex((result) => result.state === 'fail')

	if (index === -1) {
		return {
			results,
		}
	}

	return {
		results: results.slice(0, index + 1),
		stoppedAt: LADDER[index]?.id,
	}
}
