/** `ADV-1..ADV-24`: every id from one to the other, both included. */
const RANGE = /^([A-Z][A-Z0-9]*-(?:AC-)?)([1-9]\d*)\.\.\1([1-9]\d*)$/
const NUMBERED = /^([A-Z][A-Z0-9]*-(?:AC-)?)([1-9]\d*)$/

/** A range longer than this is a typo, not a list of decisions. */
const LONGEST_RANGE = 10_000

/**
 * The ids a task covers, one by one. A range is written with its two ends, so
 * what it holds is fixed the day it is written: a rule declared later is
 * outside it and asks for a task of its own. Whatever is not a well-formed
 * range is left as it came, for `task-shape` to refuse.
 */
export function expandCovers(covers: unknown[]): unknown[] {
	return covers.flatMap((entry) => {
		const range = typeof entry === 'string' ? RANGE.exec(entry) : null

		if (!range) {
			return [
				entry,
			]
		}

		const [, prefix, from, to] = range
		const first = Number(from)
		const length = Number(to) - first + 1

		if (length < 2 || length > LONGEST_RANGE) {
			return [
				entry,
			]
		}

		return Array.from(
			{
				length,
			},
			(_, index) => `${prefix}${first + index}`,
		)
	})
}

/** The same ids in the fewest entries: consecutive numbers become a range. */
export function compactCovers(ids: Iterable<string>): string[] {
	const numbers = new Map<string, number[]>()
	const other: string[] = []

	for (const id of new Set(ids)) {
		const match = NUMBERED.exec(id)

		if (match) {
			const [, prefix, number] = match

			numbers.set(prefix, [
				...(numbers.get(prefix) ?? []),
				Number(number),
			])
		} else {
			other.push(id)
		}
	}

	const compacted: string[] = []
	const prefixes = [
		...numbers.keys(),
	].sort()

	for (const prefix of prefixes) {
		const sorted = (numbers.get(prefix) ?? []).sort(
			(left, right) => left - right,
		)
		let start = 0

		for (let at = 1; at <= sorted.length; at += 1) {
			if (sorted[at] === sorted[at - 1] + 1) {
				continue
			}

			const first = `${prefix}${sorted[start]}`
			const last = `${prefix}${sorted[at - 1]}`

			compacted.push(first === last ? first : `${first}..${last}`)
			start = at
		}
	}

	return [
		...compacted,
		...other.sort(),
	]
}
