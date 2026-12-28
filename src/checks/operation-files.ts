/**
 * What is an operation, by path — the one place that says it.
 *
 * A domain's operations are its use-cases and orchestrators. What crosses
 * domains is an operation too, of the package `domains/~orchestration`: a
 * `flow`, the whole action a controller or a worker calls, and a `step`, the
 * piece two flows share. `flows/` and `steps/` mean that only there: a
 * frontend feature may well have a folder named `steps`.
 */

/** Where what crosses domains lives; not a domain — it owns no table and no rule. */
export const ORCHESTRATION_ROOT = 'domains/~orchestration/'

export type OperationKind = 'flow' | 'orchestrator' | 'step' | 'use-case'

/** The class suffix of each kind (`UC-13`). */
export const OPERATION_SUFFIX: Readonly<Record<OperationKind, string>> = {
	flow: 'Flow',
	orchestrator: 'Orchestrator',
	step: 'Step',
	'use-case': 'UseCase',
}

const KIND_OF_FOLDER: Readonly<Record<string, OperationKind>> = {
	flows: 'flow',
	orchestrators: 'orchestrator',
	steps: 'step',
	'use-cases': 'use-case',
}

const IN_DOMAIN = /(?:^|\/)(use-cases|orchestrators)\/(.+)$/
const IN_ORCHESTRATION = /^domains\/~orchestration\/src\/(flows|steps)\/(.+)$/

const OPERATION_SUFFIX_FILE = /\.(?:use-case|orchestrator|flow|step)$/

/** Whether a file is `domains/~orchestration`'s. */
export const isOrchestration = (file: string) =>
	file.startsWith(ORCHESTRATION_ROOT)

/** The tree of operations a file sits in, and its path inside it. */
export function operationTreeOf(file: string):
	| {
			inner: string
			kind: OperationKind
	  }
	| undefined {
	const [, folder, inner] =
		IN_ORCHESTRATION.exec(file) ?? IN_DOMAIN.exec(file) ?? []
	const kind = folder ? KIND_OF_FOLDER[folder] : undefined

	return kind && inner
		? {
				inner,
				kind,
			}
		: undefined
}

/** Whether a file sits in a tree of operations: the operation, its types, its test, its barrel. */
export const isUnderOperations = (file: string) =>
	operationTreeOf(file) !== undefined

/**
 * The kind of operation a file declares:
 * `use-cases/<context>/<op>/<op>.use-case.ts` and its counterparts (`UC-13`),
 * undefined for any other file. The flat `use-cases/<op>/…` is still read, so
 * a project not yet moved to contexts is judged rather than skipped
 * (`gate:use-case-folder-context` reports the layout), and so is a file
 * without the layer's suffix (`<op>/<op>.ts`), whose name
 * `gate:operation-naming` reports.
 */
export function operationKind(file: string): OperationKind | undefined {
	const tree = operationTreeOf(file)
	const segments = tree?.inner.split('/') ?? []
	const [name, folder] = segments.slice().reverse()
	const isNested = segments.length === 2 || segments.length === 3

	if (!tree || !isNested || !name?.endsWith('.ts')) {
		return undefined
	}

	const stem = name.slice(0, -'.ts'.length)
	const operation = stem.replace(OPERATION_SUFFIX_FILE, '')
	const isNamed = stem === operation || stem === `${operation}.${tree.kind}`

	return isNamed && operation === folder ? tree.kind : undefined
}

/** The operation's own folder name, whatever file of it is asked about. */
export function operationNameOf(file: string): string | undefined {
	return operationTreeOf(file)?.inner.split('/').at(-2)
}

/** Whether a file is an operation by its suffix: `<op>.use-case.ts`, `<op>.flow.ts`. */
export const isSuffixedOperation = (file: string) =>
	isUnderOperations(file) &&
	/\.(?:use-case|orchestrator|flow|step)\.ts$/.test(file)

/** Whether an operation composes others: everything but a use-case. */
export const composes = (file: string) => {
	const kind = operationTreeOf(file)?.kind

	return kind !== undefined && kind !== 'use-case'
}
