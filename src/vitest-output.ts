/** What the output of a Vitest run says for certain; `undefined` where it does not. */

const COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')
const NO_TESTS = /No test files found/
const SUMMARY = /^\s*Test Files\s+(.+)\((\d+)\)\s*$/gm
const FAILED_FILE =
	/^\s*FAIL\s+(?:\|[^|]*\|\s+)?(\S.*?\.(?:test|spec)\.[cm]?[jt]sx?)(?=\s|$)/gm
const SKIPPED = /^\s*(?:Test Files|Tests)\s.*?\b(\d+) skipped\b.*\(\d+\)\s*$/gm
/** An error of no test: of the run, so of every file in it. */
const STRAY = /unhandled (?:error|rejection)|^\s*Errors\s+\d+ error/im

export type VitestReading = {
	/** The test files that failed, as written: from the root of the run. */
	failed?: string[]
	/** The run counted a failure, whatever the command made of it. */
	hasFailed: boolean
	isEmpty: boolean
	/** How many test files ran. */
	ran?: number
	/** How many tests were left out by the code itself, as with no database to run on. */
	skipped: number
}

export function readVitest(output: string): VitestReading {
	const text = output.replace(COLOR, '')
	const summaries = [
		...text.matchAll(SUMMARY),
	]
	const summary = summaries.at(-1)
	const failed = [
		...new Set(
			[
				...text.matchAll(FAILED_FILE),
			].map(([, file = '']) => file),
		),
	]
	const counted = Number(/(\d+) failed/.exec(summary?.[1] ?? '')?.[1] ?? 0)
	const isCertain =
		summaries.length === 1 &&
		counted > 0 &&
		counted === failed.length &&
		!STRAY.test(text)

	return {
		...(isCertain
			? {
					failed,
				}
			: {}),
		hasFailed: summaries.length === 1 && counted > 0,
		isEmpty: NO_TESTS.test(text) && summaries.length === 0,
		...(summaries.length === 1
			? {
					ran: Number(summary?.[2]),
				}
			: {}),
		skipped: Math.max(
			0,
			...[
				...text.matchAll(SKIPPED),
			].map(([, skipped]) => Number(skipped)),
		),
	}
}
