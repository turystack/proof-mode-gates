import type { CheckContext, CheckResult, Violation } from '@/types.js'

import { advise, conclude } from '@/checks/conclude.js'
import { isProjectSource, isTestFile } from '@/checks/project-source.js'

/**
 * What a product decided about its own interface, recorded in the root
 * `package.json` under `turystack.interface`, for the gates that read it:
 *
 * - `buttonIcon: true` — every button carries an icon before its text;
 * - `forbiddenCopy: ["…"]` — words no text of the product shows (the payment
 *   processor's name, a word the owner banned);
 * - `wrappedPrimitives: [{ "name", "use", "owner" }]` — a react-ui component
 *   the product only reaches through a piece of its own: `name` is the
 *   component, `use` what the screens render instead, `owner` the folder of
 *   that piece, the one place that imports `name`;
 * - `exceptions: [{ "gates", "path", "reason" }]` — a file or a folder the
 *   named gates leave as it is, because someone decided so. It holds for the
 *   gates of this family, declared or not.
 *
 * Without a declaration the gate of that decision has nothing to read and is
 * `skipped`: a taste is one product's, never the platform's. An entry that
 * cannot be read, or an exception whose path no file answers to, is reported
 * on `package.json`, never honoured in silence.
 */

const DECISIONS_FILE = 'package.json'

export type WrappedPrimitive = {
	name: string
	owner: string
	use: string
}

type Exception = {
	gates: string[]
	path: string
}

export type InterfaceDecisions = {
	buttonIcon: boolean
	exceptions: Exception[]
	forbiddenCopy: string[]
	problems: {
		/** The gates the entry concerns, or undefined when it names none. */
		gates: string[] | undefined
		message: string
	}[]
	wrappedPrimitives: WrappedPrimitive[]
}

const READ = new WeakMap<CheckContext, Promise<InterfaceDecisions>>()

function recordOf(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object'
		? (value as Record<string, unknown>)
		: {}
}

function textOf(value: unknown): string {
	return typeof value === 'string' ? value.trim() : ''
}

function pathOf(value: unknown): string {
	return textOf(value).replace(/^\.?\/+|\/+$/g, '')
}

function manifestOf(text: string): Record<string, unknown> {
	try {
		return recordOf(JSON.parse(text))
	} catch {
		return {}
	}
}

/** Whether `file` is the path itself or sits beneath it. */
function isUnder(file: string, path: string): boolean {
	return file === path || file.startsWith(`${path}/`)
}

async function readDecisions(
	context: CheckContext,
): Promise<InterfaceDecisions> {
	const decisions: InterfaceDecisions = {
		buttonIcon: false,
		exceptions: [],
		forbiddenCopy: [],
		problems: [],
		wrappedPrimitives: [],
	}
	const manifest = context.files.includes(DECISIONS_FILE)
		? manifestOf(await context.read(DECISIONS_FILE))
		: {}
	const declared = recordOf(recordOf(manifest.turystack).interface)

	/** The entries of a list, or a problem when what is declared is not one. */
	function listOf(key: string, gates: string[] | undefined): unknown[] {
		const value = declared[key]

		if (value !== undefined && !Array.isArray(value)) {
			decisions.problems.push({
				gates,
				message: `turystack.interface.${key} is not a list`,
			})
		}

		return Array.isArray(value) ? value : []
	}

	decisions.buttonIcon = declared.buttonIcon === true

	for (const entry of listOf('forbiddenCopy', [
		'forbidden-copy',
	])) {
		const word = textOf(entry)

		if (word === '') {
			decisions.problems.push({
				gates: [
					'forbidden-copy',
				],
				message: `turystack.interface.forbiddenCopy: ${JSON.stringify(entry)} is no word`,
			})
			continue
		}

		decisions.forbiddenCopy.push(word)
	}

	for (const entry of listOf('wrappedPrimitives', [
		'wrapped-primitive',
	])) {
		const record = recordOf(entry)
		const wrapped = {
			name: textOf(record.name),
			owner: pathOf(record.owner),
			use: textOf(record.use),
		}

		if (Object.values(wrapped).includes('')) {
			decisions.problems.push({
				gates: [
					'wrapped-primitive',
				],
				message: `turystack.interface.wrappedPrimitives: ${JSON.stringify(entry)} is not honoured — it names the react-ui component (name), what the screens render instead (use) and the folder of that piece (owner)`,
			})
			continue
		}

		decisions.wrappedPrimitives.push(wrapped)
	}

	for (const entry of listOf('exceptions', undefined)) {
		const record = recordOf(entry)
		const gates = Array.isArray(record.gates)
			? record.gates.map(textOf).filter((gate) => gate !== '')
			: []
		const path = pathOf(record.path)
		const complete =
			gates.length > 0 && path !== '' && textOf(record.reason) !== ''

		if (!complete) {
			decisions.problems.push({
				gates: gates.length > 0 ? gates : undefined,
				message: `turystack.interface.exceptions: ${JSON.stringify(entry)} is not honoured — an exception names its gates, the path and the reason`,
			})
			continue
		}

		const answered = context.files.some((file) => isUnder(file, path))

		if (!answered) {
			decisions.problems.push({
				gates,
				message: `turystack.interface.exceptions: no file answers to "${path}" — the exception outlived what it kept`,
			})
			continue
		}

		decisions.exceptions.push({
			gates,
			path,
		})
	}

	return decisions
}

/** The product's interface decisions, read once per context. */
export function interfaceDecisions(
	context: CheckContext,
): Promise<InterfaceDecisions> {
	let read = READ.get(context)

	if (!read) {
		read = readDecisions(context)
		READ.set(context, read)
	}

	return read
}

const FRONTEND_SOURCE = /(?:^|\/)(?:apps|packages)\/[^/]+\/src\/.+\.tsx?$/

/** The code of an app or a frontend package that somebody wrote: no test, no generated file. */
export function interfaceSources(context: CheckContext): string[] {
	return context.files.filter(
		(file) =>
			FRONTEND_SOURCE.test(file) &&
			isProjectSource(context, file) &&
			!isTestFile(file),
	)
}

/** The interface's text: every catalogue of an app or a package. */
export function catalogueSources(context: CheckContext): string[] {
	return interfaceSources(context).filter((file) => /\/src\/i18n\//.test(file))
}

/**
 * The result of a gate of this family: what the product kept is set aside and
 * counted, what its declaration got wrong is a finding, and the whole is a
 * **warning** — these gates are new and read products written before them.
 */
export async function concludeInterface(
	context: CheckContext,
	gate: {
		id: string
		rule: string
	},
	violations: Violation[],
	inspected: number,
	unit: string,
): Promise<CheckResult> {
	const decisions = await interfaceDecisions(context)
	const found = violations.filter(
		({ file }) =>
			!decisions.exceptions.some(
				({ gates, path }) => gates.includes(gate.id) && isUnder(file, path),
			),
	)
	const kept = violations.length - found.length
	const problems = decisions.problems
		.filter(({ gates }) => gates === undefined || gates.includes(gate.id))
		.map(({ message }) => ({
			file: DECISIONS_FILE,
			message,
			rule: gate.rule,
		}))

	return advise(
		conclude(
			gate.id,
			[
				...problems,
				...found,
			],
			inspected + problems.length,
			unit,
			kept > 0 ? ` · ${kept} kept by turystack.interface.exceptions` : '',
		),
	)
}
