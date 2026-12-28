import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { dynamoTables } from '@/checks/env-names.js'
import { operationKind } from '@/checks/operation-files.js'
import {
	isProjectSource,
	isTestFile,
	isTestSupport,
} from '@/checks/project-source.js'
import { classesOf, closeOf, importsOf, scan } from '@/checks/source.js'
import { writesOf } from '@/checks/webhook-queue.js'

/**
 * `UC-11` — a use-case writes and publishes in one transaction.
 *
 * `publisherService.publish` keeps the event in the outbox only inside a
 * transaction; outside one it is sent at once, and a crash between the write
 * and the send loses the event for good. So a publish of a use-case that
 * writes runs under a `@Transactional()` method that also reaches a write:
 * its own method, or the one that calls it through `this.`. That leaves the
 * provider's call where it belongs, in an `execute` with no transaction.
 *
 * `@Transactional()` joins a transaction in flight, so a use-case without one
 * of its own passes when **every** call to it — an orchestrator's, a flow's, a
 * handler's — already runs in a transaction. One caller that opens none, or no
 * caller at all, and the use-case owes its own. Tests and the factories of
 * `testing/` are no callers.
 *
 * What runs in `outsideTransaction(…)` or `onAfterCommit(…)` left the
 * transaction. A DynamoDB table is not read: that engine has no outbox and
 * refuses `update(entity)` inside a transaction.
 *
 * A publish in a branch of `execute` that ends before any write — a refusal, a
 * replay — announces no write, and is not read.
 *
 * What stays `manual`: a second write left outside the transaction of the one
 * that is announced, and a publish a base class does.
 */

const PUBLISH = /\bpublisherService\s*\.\s*publish\s*\(/g
/** `this.save(…)`, and `this.save` handed over: `rows.forEach(this.announce, this)`. */
const OWN_MEMBER = /\bthis\s*\.\s*(#?[A-Za-z_$][\w$]*)(?![\w$])(?!\s*=[^=>])/g
const OPERATION_CALL = /\bthis\s*\.\s*(#?\w+)\s*\.\s*execute\s*\(/g
const LOCATED = /\.\s*(?:get|resolve)\s*(?:<[^>]*>)?\s*\(\s*(\w+)/g
const LEAVES_TRANSACTION =
	/\b(?:outsideTransaction|onAfterCommit)\s*(?:<[^>]*>)?\s*\(/g
const TRANSACTIONAL = /^@Transactional\b/
/** An app's factories of test data: what they lose, nobody reacts to. */
const TEST_FACTORY = /(?:^|\/)testing\//

/** The transaction a caller of the use-case opened. */
const CALLER = Symbol('caller')

type Range = [
	number,
	number,
]

/** A transaction by the method that opens it; `undefined` where none is open. */
type Transaction = string | typeof CALLER | undefined

type Method = {
	isTransactional: boolean
	name: string
	range: Range
}

type Unit = {
	code: string
	file: string
	/** What left the transaction: the arguments of `outsideTransaction(…)`. */
	left: Range[]
	methods: Method[]
	name: string
	source: string
}

const isWithin = (index: number, [from, to]: Range) =>
	from <= index && index < to

const hasLeft = (unit: Unit, index: number) =>
	unit.left.some((range) => isWithin(index, range))

const methodAt = (unit: Unit, index: number) =>
	unit.methods.find(({ range }) => isWithin(index, range))

/** The classes of a file, each method with the stretch of code it holds. */
function unitsOf(file: string, source: string): Unit[] {
	const scanned = scan(source)
	const { code } = scanned
	const left = [
		...code.matchAll(LEAVES_TRANSACTION),
	].map((match): Range => {
		const open = match.index + match[0].length - 1

		return [
			open,
			closeOf(code, open),
		]
	})

	return classesOf(source, scanned).map(({ members, name, offset }) => {
		const end = closeOf(code, code.indexOf('{', offset))

		return {
			code,
			file,
			left,
			methods: members.map((member, index) => ({
				isTransactional: member.decorators.some((decorator) =>
					TRANSACTIONAL.test(decorator),
				),
				name: member.name,
				range: [
					member.offset,
					members[index + 1]?.offset ?? end,
				],
			})),
			name,
			source,
		}
	})
}

/** The calls of a class to its own methods: who calls, and whether the call left the transaction. */
function ownCallsOf(unit: Unit) {
	return [
		...unit.code.matchAll(OWN_MEMBER),
	].flatMap((match) => {
		const [, called = ''] = match
		const caller = methodAt(unit, match.index)
		const isOwn = unit.methods.some(({ name }) => name === called)

		return caller && isOwn
			? [
					{
						called,
						caller: caller.name,
						hasLeft: hasLeft(unit, match.index),
						index: match.index,
					},
				]
			: []
	})
}

/**
 * The outermost transactions a method runs in, one per path that reaches it.
 * `outer` is what `execute` runs in when it is called.
 */
function transactionsOf(
	unit: Unit,
	name: string,
	outer: Transaction,
	path: ReadonlySet<string> = new Set(),
): Transaction[] {
	const method = unit.methods.find((candidate) => candidate.name === name)
	const reached = new Set([
		...path,
		name,
	])
	const callers = ownCallsOf(unit).filter(({ called }) => called === name)
	const entered = callers
		.filter(({ caller }) => !reached.has(caller))
		.flatMap((call) =>
			call.hasLeft
				? [
						undefined,
					]
				: transactionsOf(unit, call.caller, outer, reached),
		)

	if (name === 'execute' || callers.length === 0) {
		entered.push(name === 'execute' ? outer : undefined)
	}

	return entered.map(
		(transaction) =>
			transaction ?? (method?.isTransactional ? name : undefined),
	)
}

/** The methods a transaction covers, from the one that opened it down. */
function coveredBy(unit: Unit, transaction: Transaction): Set<string> {
	const covered = new Set<string>()
	const calls = ownCallsOf(unit)
	const queue = [
		transaction === CALLER ? 'execute' : String(transaction),
	]

	while (queue.length > 0) {
		const name = queue.pop() ?? ''

		if (!covered.has(name)) {
			covered.add(name)
			queue.push(
				...calls
					.filter((call) => call.caller === name && !call.hasLeft)
					.map(({ called }) => called),
			)
		}
	}

	return covered
}

/** The classes this code calls through a property, `this.<property>.execute(`, with where. */
function operationCallsOf(unit: Unit) {
	const imported = new Map(
		importsOf(unit.source).map((binding) => [
			binding.local,
			binding.imported,
		]),
	)

	return [
		...unit.code.matchAll(OPERATION_CALL),
	].flatMap((match) => {
		const type = new RegExp(
			`(?<![\\w$])${match[1]}\\s*[!?]?\\s*:\\s*(\\w+)`,
		).exec(unit.code)?.[1]

		return type
			? [
					{
						index: match.index,
						name: imported.get(type) ?? type,
					},
				]
			: []
	})
}

type Project = {
	/** The classes something takes from the container: a call nobody can follow. */
	located: Set<string>
	units: Unit[]
}

/** Every production class of the project, and what its scripts locate, read once. */
async function readProject(context: CheckContext): Promise<Project> {
	const located = new Set<string>()
	const units: Unit[] = []

	for (const file of context.files) {
		const isProduction =
			isProjectSource(context, file) &&
			!isTestFile(file) &&
			!isTestSupport(file) &&
			!TEST_FACTORY.test(file)

		if (isProduction) {
			const source = await context.read(file)

			units.push(...unitsOf(file, source))

			for (const [, name = ''] of scan(source).code.matchAll(LOCATED)) {
				located.add(name)
			}
		}
	}

	return {
		located,
		units,
	}
}

/** Whether every call to a class already runs in a transaction, through any number of compositions. */
function isCalledInTransaction(
	name: string,
	project: Project,
	path: ReadonlySet<string> = new Set(),
): boolean {
	if (path.has(name) || project.located.has(name)) {
		return false
	}

	const reached = new Set([
		...path,
		name,
	])
	const calls = project.units.flatMap((unit) =>
		operationCallsOf(unit)
			.filter((call) => call.name === name)
			.flatMap(({ index }) => {
				const method = methodAt(unit, index)

				return method
					? [
							{
								index,
								method,
								unit,
							},
						]
					: []
			}),
	)

	return (
		calls.length > 0 &&
		calls.every(({ index, method, unit }) => {
			const left = hasLeft(unit, index)
			const own = transactionsOf(unit, method.name, undefined)

			return (
				!left &&
				(!own.includes(undefined) ||
					(!transactionsOf(unit, method.name, CALLER).includes(undefined) &&
						isCalledInTransaction(unit.name, project, reached)))
			)
		})
	)
}

/** The project's DynamoDB tables, where no transaction carries an event. */
async function dynamoTablesOf(context: CheckContext): Promise<Set<string>> {
	const tables = new Set<string>()

	for (const file of context.files) {
		const isProduction = isProjectSource(context, file) && !isTestFile(file)

		if (isProduction) {
			for (const table of dynamoTables(await context.read(file))) {
				tables.add(table)
			}
		}
	}

	return tables
}

/** The `if`/`else` blocks around an offset, up to where its method starts. */
function branchesAround(code: string, index: number, from: number): Range[] {
	const branches: Range[] = []
	let depth = 0

	for (let at = index - 1; at >= from; at -= 1) {
		const character = code[at] ?? ''

		if (')]}'.includes(character)) {
			depth += 1
		} else if ('([{'.includes(character)) {
			depth -= 1
		}

		if (depth >= 0) {
			continue
		}

		depth = 0

		const before = code.slice(from, at).trimEnd()
		const condition = [
			...before.matchAll(/\bif\s*\(/g),
		].at(-1)
		const isCondition =
			condition !== undefined &&
			closeOf(before, condition.index + condition[0].length - 1) ===
				before.length - 1

		if (character === '{' && (isCondition || /\belse$/.test(before))) {
			branches.push([
				at,
				closeOf(code, at),
			])
		}
	}

	return branches
}

/** Whether a block returns or throws after `index`, with no condition of its own. */
function endsAfter(code: string, index: number, [, close]: Range): boolean {
	let at = index

	while (at < close) {
		const isWordStart = !/[\w$.]/.test(code[at - 1] ?? '')

		if (isWordStart && /^(?:return|throw)\b/.test(code.slice(at, at + 7))) {
			return true
		}

		at = '([{'.includes(code[at] ?? '') ? closeOf(code, at) + 1 : at + 1
	}

	return false
}

/** Whether a publish of `execute` sits in a branch that ends with nothing written before it. */
function isWithoutWrite(unit: Unit, writes: number[], index: number): boolean {
	const method = methodAt(unit, index)

	if (method?.name !== 'execute') {
		return false
	}

	const reaching = ownCallsOf(unit)
		.filter(({ called }) =>
			writes.some((write) =>
				coveredBy(unit, called).has(methodAt(unit, write)?.name ?? ''),
			),
		)
		.map((call) => call.index)
	const sites = [
		...writes,
		...reaching,
	].filter((site) => isWithin(site, method.range))

	return branchesAround(unit.code, index, method.range[0]).some(
		(branch) =>
			endsAfter(unit.code, index, branch) &&
			sites.every((site) => site >= branch[1]),
	)
}

/** The first publish of a use-case that is not in the transaction of a write. */
function strayPublish(
	unit: Unit,
	writes: number[],
	outer: Transaction,
):
	| {
			index: number
			isOpen: boolean
	  }
	| undefined {
	for (const { index } of unit.code.matchAll(PUBLISH)) {
		const method = methodAt(unit, index)

		if (!method || isWithoutWrite(unit, writes, index)) {
			continue
		}

		const transactions = hasLeft(unit, index)
			? [
					undefined,
				]
			: transactionsOf(unit, method.name, outer)
		const isOpen = !transactions.includes(undefined)
		const isAnnounced = transactions.every((transaction) => {
			const covered = coveredBy(unit, transaction)

			return writes.some(
				(write) =>
					!hasLeft(unit, write) &&
					covered.has(methodAt(unit, write)?.name ?? ''),
			)
		})

		if (!isOpen || !isAnnounced) {
			return {
				index,
				isOpen,
			}
		}
	}

	return undefined
}

export const publishInTransaction: Check = {
	id: 'publish-in-transaction',
	rules: [
		'UC-11',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let inspected = 0
		let project: Project | undefined
		const dynamo = await dynamoTablesOf(context)

		for (const file of context.files) {
			const isUseCase = operationKind(file) === 'use-case' && !isTestFile(file)

			if (!isUseCase) {
				continue
			}

			const source = await context.read(file)

			for (const unit of unitsOf(file, source)) {
				const writes = writesOf(source, unit.code)
					.filter(({ index, table }) => {
						const isOwn = methodAt(unit, index) !== undefined

						return isOwn && !dynamo.has(table)
					})
					.map(({ index }) => index)
				const publishes = [
					...unit.code.matchAll(PUBLISH),
				].some(({ index }) => methodAt(unit, index) !== undefined)

				if (writes.length === 0 || !publishes) {
					continue
				}

				inspected += 1

				let stray = strayPublish(unit, writes, undefined)

				if (stray && !stray.isOpen) {
					project ??= await readProject(context)

					const isCalled = isCalledInTransaction(unit.name, project)

					stray = isCalled ? strayPublish(unit, writes, CALLER) : stray
				}

				if (!stray) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, stray.index),
					message: stray.isOpen
						? 'the event is published in a transaction that holds no write — a crash after the write commits loses the event; write and publish in the same `@Transactional()` method'
						: "the event is published outside a transaction — it skips the outbox, and a crash between the write and the send loses it; write and publish in one `@Transactional()` method (a private `save` that `execute` calls through `this.` when a provider answers first, so the provider's call stays outside)",
					rule: 'UC-11',
				})
			}
		}

		return conclude(
			'publish-in-transaction',
			violations,
			inspected,
			'use-case(s) that write and publish',
		)
	},
}
