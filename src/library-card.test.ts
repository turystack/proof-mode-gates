import { describe, expect, it } from 'vitest'

import {
	cardProblems,
	type LibraryCard,
	manifestCardProblems,
} from '@/library-card.js'

const CARD: LibraryCard = {
	area: 'State shared between processes',
	instead: 'Start with an index, then a table a routine refreshes',
	level: 'when-needed',
	purpose: 'Keeps an answer ready for every process',
	requires: 'DynamoDB',
	useWhen: 'A read is measured slow with its index in place',
}

const manifest = (over: Record<string, unknown> = {}) => ({
	name: '@turystack/nestjs-cache',
	turystack: {
		catalog: CARD,
	},
	...over,
})

describe('HRN-53 · the card of a library', () => {
	it('accepts a whole card, with and without an infrastructure to approve', () => {
		expect(cardProblems(CARD)).toEqual([])
		expect(
			cardProblems({
				...CARD,
				approval: {
					redis: 'The Redis adapter',
				},
			}),
		).toEqual([])
	})

	it('names the card that is not there', () => {
		for (const card of [
			undefined,
			null,
			'always',
			[],
		]) {
			expect(cardProblems(card)).toEqual([
				expect.stringContaining('the card is missing'),
			])
		}
	})

	it('names each field that is missing, unknown or out of its set', () => {
		expect(
			cardProblems({
				area: 'Backend',
				level: 'maybe',
				note: 'x',
			}),
		).toEqual([
			'`note` is no field of a card',
			expect.stringContaining('`level` is one of always'),
			expect.stringContaining('`area` is one of API and data'),
			'`purpose` is missing',
			'`useWhen` is missing',
			'`instead` is missing',
			'`requires` is missing',
		])
	})

	it('refuses a text that breaks the table or turns into documentation', () => {
		expect(
			cardProblems({
				...CARD,
				instead: 'a | b',
				purpose: 'x'.repeat(181),
			}),
		).toEqual([
			'`purpose` has 181 characters, at most 180',
			expect.stringContaining('`instead` holds a `|`'),
		])
	})

	it('refuses a need somebody imagines', () => {
		for (const useWhen of [
			'It might help one day',
			'Useful when the list grows',
			'For future providers',
		]) {
			expect(
				cardProblems({
					...CARD,
					useWhen,
				}),
			).toEqual([
				expect.stringContaining('a need somebody imagines'),
			])
		}
	})

	it('asks a library that needs an ok to say what for, among what is known', () => {
		expect(
			cardProblems({
				...CARD,
				level: 'with-approval',
			}),
		).toEqual([
			expect.stringContaining('`approval` names no infrastructure'),
		])
		expect(
			cardProblems({
				...CARD,
				approval: {},
			}),
		).toEqual([
			expect.stringContaining('leave it out'),
		])
		expect(
			cardProblems({
				...CARD,
				approval: {
					kafka: 'The Kafka adapter',
					redis: '',
				},
			}),
		).toEqual([
			expect.stringContaining('`approval.kafka` is no infrastructure'),
			'`approval.redis` is missing',
		])
	})

	it('reads libraries only: not a product, a private package or a skill', () => {
		expect(manifestCardProblems(manifest(), false)).toEqual([])
		expect(
			manifestCardProblems(
				manifest({
					name: 'acme',
				}),
				false,
			),
		).toBeUndefined()
		expect(
			manifestCardProblems(
				manifest({
					private: true,
				}),
				false,
			),
		).toBeUndefined()
		expect(manifestCardProblems(manifest(), true)).toBeUndefined()
		expect(manifestCardProblems(undefined, false)).toBeUndefined()
	})

	it('keeps the internal pieces out of the catalogue', () => {
		const internal = {
			name: '@turystack/config',
		}

		expect(manifestCardProblems(internal, false)).toEqual([])
		expect(manifestCardProblems(manifest(internal), false)).toEqual([
			expect.stringContaining('an internal library carries no card'),
		])
	})
})
