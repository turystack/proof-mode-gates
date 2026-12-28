import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { isContractFile } from '@/checks/project-root.js'
import { scan } from '@/checks/source.js'

/** What a route contract writes when it keeps the Design's state itself. */
const DESIGN_STATE: readonly {
	pattern: RegExp
	what: string
}[] = [
	{
		pattern: /\bContractRows\b/g,
		what: 'ContractRows, the rows of a hand-kept store',
	},
	{
		pattern: /\bstore\s*(?:\.|\[|\?\.|,|\}|\)|=(?!=))/g,
		what: 'the Design store, read or written by a mock',
	},
	{
		pattern: /\bfunction\s+(?:stored|found|shown)\w*\s*\(/g,
		what: 'a stored/found/shown helper over the Design store',
	},
	{
		pattern: /\bseed\s*:\s*\(/g,
		what: 'a seed of the Design store',
	},
]

/**
 * Architecture `ARC-CTR-15` — the Design's state is the mock runtime's, never
 * a route's.
 *
 * `serveContract` keeps what a page created, changed and deleted — one store
 * per collection, laid over what each list's scenario answers — so a route
 * contract writes what the schema cannot derive and nothing else: a mock
 * reading or writing `store`, a `ContractRows`, a `stored()`/`found()`
 * helper or a `seed` is that state copied per resource, and drifts on the
 * first route that forgets to update it.
 */
export const contractNoDesignState: Check = {
	id: 'contract-no-design-state',
	rules: [
		'ARC-CTR-15',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const contracts = context.files.filter(
			(file) => isContractFile(file) && !/\.(?:test|spec|d)\.ts$/.test(file),
		)

		for (const file of contracts) {
			const source = await context.read(file)
			const { code } = scan(source)

			for (const { pattern, what } of DESIGN_STATE) {
				for (const match of code.matchAll(pattern)) {
					violations.push({
						file,
						line: lineOf(source, match.index),
						message: `${what} — the Design's state is serveContract's: delete it and let the runtime keep what a page creates, changes and deletes; write only what the schema cannot derive`,
						rule: 'ARC-CTR-15',
					})
				}
			}
		}

		return conclude(
			'contract-no-design-state',
			violations,
			contracts.length,
			'contract file(s)',
		)
	},
}
