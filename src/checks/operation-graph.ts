import type { CheckContext } from '@/types.js'

import { dependenciesOf } from '@/checks/backend-structure.js'
import { type OperationKind, operationKind } from '@/checks/operation-files.js'
import { isTestFile } from '@/checks/project-source.js'
import { classesOf } from '@/checks/source.js'

/** One operation of the project, and the classes it receives. */
export type OperationNode = {
	file: string
	kind: OperationKind
	name: string
	/** The names it injects, an import's alias undone. */
	receives: string[]
	source: string
}

const NODES = new WeakMap<CheckContext, Promise<OperationNode[]>>()
/** What an operation's class is called; another class of its file is a helper. */
const OPERATION_CLASS_NAME = /(?:UseCase|Orchestrator|Flow|Step)$/

async function readNodes(context: CheckContext): Promise<OperationNode[]> {
	const nodes: OperationNode[] = []

	for (const file of context.files) {
		const kind = operationKind(file)

		if (!kind || isTestFile(file)) {
			continue
		}

		const source = await context.read(file)
		const receives = dependenciesOf(source).flatMap(({ name }) => name ?? [])

		for (const { name } of classesOf(source)) {
			if (!OPERATION_CLASS_NAME.test(name)) {
				continue
			}

			nodes.push({
				file,
				kind,
				name,
				receives,
				source,
			})
		}
	}

	return nodes
}

/** Every operation of the project, two of one name included, read once per context. */
export function operationNodes(
	context: CheckContext,
): Promise<OperationNode[]> {
	const known = NODES.get(context) ?? readNodes(context)

	NODES.set(context, known)

	return known
}

/** Every operation of the project by class name. */
export async function operationGraph(
	context: CheckContext,
): Promise<Map<string, OperationNode>> {
	const nodes = await operationNodes(context)

	return new Map(
		nodes.map((node) => [
			node.name,
			node,
		]),
	)
}

/** The operations reached from these classes, through any number of others. */
export function operationsReachedFrom(
	graph: ReadonlyMap<string, OperationNode>,
	names: string[],
): OperationNode[] {
	const reached = new Map<string, OperationNode>()
	const queue = [
		...names,
	]

	while (queue.length > 0) {
		const node = graph.get(queue.pop() ?? '')

		if (node && !reached.has(node.name)) {
			reached.set(node.name, node)
			queue.push(...node.receives)
		}
	}

	return [
		...reached.values(),
	]
}
