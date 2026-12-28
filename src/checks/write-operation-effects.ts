import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { blueprintOf, isDocsPage } from '@/checks/project-root.js'
import { closeOf, type Literal, scan } from '@/checks/source.js'
import { stripFences } from '@/checks/unfilled.js'

const ID = 'write-operation-effects'
const RULE = 'DOC-15'

/** What the API writes: `apps/<api>/openapi/<audience>.json`. */
const API_SPEC = /^apps\/([^/]+)\/openapi\/([a-z][a-z0-9-]*)\.json$/
const WRITE_METHODS = [
	'post',
	'put',
	'patch',
	'delete',
]

/** The two header rows, cells trimmed, exactly as a page writes them. */
const COVERED_HEADER = [
	'Operação',
	'Audiences',
	'Auditoria',
	'Evento',
]
const OUT_HEADER = [
	'Operação',
	'Audiences',
	'Motivo',
	'Evento',
]
const COVERED_TABLE = `| ${COVERED_HEADER.join(' | ')} |`
const OUT_TABLE = `| ${OUT_HEADER.join(' | ')} |`

const NONE = '—'
const SEPARATOR_ROW = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/
const LINK = /\[([^\]]*)\]\([^)]*\)/g
const BACKTICKED = /^`([^`]+)`$/

const SOURCE_FILE = /\.[cm]?tsx?$/
const NOT_SOURCE =
	/\.(?:test|spec|e2e\.test|fixture)\.[cm]?tsx?$|\.d\.[cm]?ts$|(?:^|\/)(?:node_modules|dist|build|coverage)\//
const ACTIONS_ARRAY = /\bexport\s+const\s+AUDIT_EVENT_ACTIONS\b[^=;]*=\s*\[/g
const DEFINE_AUDIT_ACTION = /\bdefineAuditAction\s*\(/g

type Json = Record<string, unknown>

type Operation = {
	audience: string
	file: string
	line: number
	method: string
	operationId: string
	path: string
}

type Row = {
	audiences: string[]
	/** Audit actions; empty in an out row. */
	auditActions: string[]
	events: string[]
	file: string
	kind: 'covered' | 'out'
	line: number
	operationId: string
}

function isObject(value: unknown): value is Json {
	if (typeof value !== 'object' || value === null) {
		return false
	}

	const isArray = Array.isArray(value)

	return !isArray
}

function parse(source: string): Json | undefined {
	try {
		const parsed: unknown = JSON.parse(source)
		const parsedIsObject = isObject(parsed)

		return parsedIsObject ? parsed : undefined
	} catch {
		return undefined
	}
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Every POST/PUT/PATCH/DELETE of one OpenAPI document. */
function writeOperationsOf(
	audience: string,
	file: string,
	source: string,
	document: Json,
): Operation[] {
	const paths = isObject(document.paths) ? document.paths : {}
	const operations: Operation[] = []

	for (const [path, item] of Object.entries(paths)) {
		const itemIsObject = isObject(item)

		if (!itemIsObject) {
			continue
		}

		for (const method of WRITE_METHODS) {
			const operation = item[method]
			const operationIsObject = isObject(operation)

			if (!operationIsObject || typeof operation.operationId !== 'string') {
				continue
			}

			const at = new RegExp(
				`"operationId"\\s*:\\s*"${escapeRegExp(operation.operationId)}"`,
			).exec(source)

			operations.push({
				audience,
				file,
				line: at ? lineOf(source, at.index) : 1,
				method,
				operationId: operation.operationId,
				path,
			})
		}
	}

	return operations
}

function cellsOf(line: string): string[] {
	const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')

	return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim())
}

function headerKind(cells: string[]): Row['kind'] | undefined {
	const same = (expected: string[]) =>
		cells.length === expected.length &&
		cells.every((cell, index) => cell === expected[index])

	if (same(COVERED_HEADER)) {
		return 'covered'
	}

	if (same(OUT_HEADER)) {
		return 'out'
	}

	return undefined
}

/**
 * The names a cell lists: backticked, separated by ` · `, each one possibly
 * wrapped in a markdown link. `undefined` when the cell holds anything else.
 */
function namesOf(cell: string): string[] | undefined {
	const unlinked = cell.replace(LINK, '$1').trim()

	if (unlinked === '') {
		return []
	}

	const names: string[] = []

	for (const part of unlinked.split(/\s*·\s*/)) {
		const match = BACKTICKED.exec(part.trim())

		if (!match) {
			return undefined
		}

		names.push(match[1].trim())
	}

	return names
}

/** The coverage tables of one page, every malformed cell reported. */
function rowsOf(
	file: string,
	source: string,
	flag: (file: string, line: number, message: string) => void,
): Row[] {
	const lines = stripFences(source).split('\n')
	const rows: Row[] = []

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index]
		const isTableLine = line.trim().startsWith('|')

		if (!isTableLine) {
			continue
		}

		const kind = headerKind(cellsOf(line))
		const separated = SEPARATOR_ROW.test(lines[index + 1]?.trim() ?? '')

		if (!kind || !separated) {
			continue
		}

		const table = kind === 'covered' ? COVERED_TABLE : OUT_TABLE
		let at = index + 2

		for (; at < lines.length && lines[at].trim().startsWith('|'); at += 1) {
			const number = at + 1
			const cells = cellsOf(lines[at])

			if (cells.length !== 4) {
				flag(
					file,
					number,
					`a row of the ${table} table has ${cells.length} cell(s), not 4 — the gate cannot read which operation it declares`,
				)
				continue
			}

			const [operationCell, audienceCell, thirdCell, eventCell] = cells
			const operation = namesOf(operationCell)

			if (operation?.length !== 1) {
				flag(
					file,
					number,
					`the Operação cell ${JSON.stringify(operationCell)} is not one backticked operationId (\`deleteAccount\`)`,
				)
				continue
			}

			const operationId = operation[0]
			const audiences = namesOf(audienceCell)

			if (!audiences || audiences.length === 0) {
				flag(
					file,
					number,
					`\`${operationId}\` — the Audiences cell ${JSON.stringify(audienceCell)} is not backticked audiences separated by \` · \` (\`checkout\` · \`member\`)`,
				)
				continue
			}

			let auditActions: string[] = []

			if (kind === 'covered') {
				const actions = thirdCell === NONE ? [] : namesOf(thirdCell)

				if (!actions) {
					flag(
						file,
						number,
						`\`${operationId}\` — the Auditoria cell ${JSON.stringify(thirdCell)} is not backticked audit actions separated by \` · \``,
					)
				} else if (actions.length === 0) {
					flag(
						file,
						number,
						`\`${operationId}\` is covered with no audit action — name the action of the audit catalogue it records, or move the row to the ${OUT_TABLE} table with the reason it is not audited`,
					)
				} else {
					auditActions = actions
				}
			} else {
				const reason = thirdCell.trim()

				if (reason === '' || reason === NONE || reason === '-') {
					flag(
						file,
						number,
						`\`${operationId}\` is out with no reason — an exception is written with its reason (authentication, a POST that only reads, a provider webhook), never left blank`,
					)
				}
			}

			let events: string[] = []

			if (eventCell === NONE) {
				if (kind === 'covered') {
					flag(
						file,
						number,
						`\`${operationId}\` is covered with \`—\` as its event — every audited write publishes a domain event of the catalogue; name it, or move the row to the ${OUT_TABLE} table with its reason`,
					)
				}
			} else {
				const named = namesOf(eventCell)

				if (!named) {
					flag(
						file,
						number,
						`\`${operationId}\` — the Evento cell ${JSON.stringify(eventCell)} is not backticked event names separated by \` · \`${kind === 'out' ? ', nor `—`' : ''}`,
					)
				} else if (named.length === 0) {
					flag(
						file,
						number,
						kind === 'covered'
							? `\`${operationId}\` is covered with no event — name the domain event it publishes`
							: `\`${operationId}\` has an empty Evento cell — name the event it publishes, or write \`—\` when it publishes none`,
					)
				} else {
					events = named
				}
			}

			rows.push({
				audiences,
				auditActions,
				events,
				file,
				kind,
				line: number,
				operationId,
			})
		}

		index = at - 1
	}

	return rows
}

function isSource(file: string): boolean {
	return SOURCE_FILE.test(file) && !NOT_SOURCE.test(file)
}

function stringLiteralAt(
	literals: Literal[],
	start: number,
): string | undefined {
	const literal = literals.find((item) => item.start === start)

	if (literal?.kind !== 'string') {
		return undefined
	}

	return literal.text.slice(1, -1)
}

/**
 * The audit catalogue in code: the string literals of every
 * `export const AUDIT_EVENT_ACTIONS = [ … ]`, and the name of every
 * `defineAuditAction('name', …)` — or `defineAuditAction({ action: 'name' })`.
 * `undefined` when the project declares neither.
 */
async function auditCatalogue(
	context: CheckContext,
): Promise<Set<string> | undefined> {
	let found = false
	const actions = new Set<string>()

	for (const file of context.files.filter(isSource).sort()) {
		const source = await context.read(file)
		const mayDeclare =
			source.includes('AUDIT_EVENT_ACTIONS') ||
			source.includes('defineAuditAction')

		if (!mayDeclare) {
			continue
		}

		const { code, literals } = scan(source)

		for (const match of code.matchAll(ACTIONS_ARRAY)) {
			const open = match.index + match[0].length - 1
			const close = closeOf(code, open)

			if (close === -1) {
				continue
			}

			found = true

			for (const literal of literals) {
				const inside = literal.start > open && literal.end <= close

				if (inside && literal.kind === 'string') {
					actions.add(literal.text.slice(1, -1))
				}
			}
		}

		for (const match of code.matchAll(DEFINE_AUDIT_ACTION)) {
			const open = match.index + match[0].length - 1
			let at = open + 1

			while (at < code.length && /\s/.test(code[at])) {
				at += 1
			}

			const direct = stringLiteralAt(literals, at)

			if (direct !== undefined) {
				found = true
				actions.add(direct)
				continue
			}

			if (code[at] !== '{') {
				continue
			}

			const close = closeOf(code, at)
			const key = /\baction\s*:\s*/.exec(
				code.slice(at, close === -1 ? undefined : close),
			)
			const named = key
				? stringLiteralAt(literals, at + key.index + key[0].length)
				: undefined

			if (named !== undefined) {
				found = true
				actions.add(named)
			}
		}
	}

	return found ? actions : undefined
}

/** Whether `turystack create` was answered with no audit: the one way a project has none. */
async function choseNoAudit(context: CheckContext): Promise<boolean> {
	const file = '.turystack/create.json'

	if (!context.files.includes(file)) {
		return false
	}

	return parse(await context.read(file))?.audit === 'no'
}

/**
 * `DOC-15` — every write a person performs is audited and publishes its
 * event, or is listed as the exception it is, with its reason.
 *
 * The owner's decision (2026-12-10): every POST, PUT, PATCH and DELETE of
 * every audience has an action in the project's audit catalogue and
 * publishes a domain event declared in the event catalogue — even one no
 * consumer reads. The exceptions (authentication, a POST that only reads, a
 * provider webhook) are written down with their reason, never left out.
 *
 * The declaration lives in two tables, on any docs page (the project keeps
 * them in the audit domain, on its "Cobertura por operação" page), found by
 * their exact header row:
 *
 * - covered — `| Operação | Audiences | Auditoria | Evento |`: one
 *   backticked operationId, its backticked audiences separated by ` · `, one
 *   or more backticked audit actions, one or more backticked events;
 * - out — `| Operação | Audiences | Motivo | Evento |`: the same, with the
 *   reason in prose and the event, or `—` when it publishes none.
 *
 * A name may be wrapped in a markdown link; fenced code is not read. Read
 * against the OpenAPI documents (`apps/<api>/openapi/<audience>.json`), the
 * audit catalogue in code (`AUDIT_EVENT_ACTIONS` and `defineAuditAction`)
 * and the generated AsyncAPI document. A write operation with no row, a row
 * of an operation or audience that is not a write, a pair declared twice, an
 * action or event outside its catalogue, a covered row with no action or no
 * event, and an out row with no reason are findings.
 */
export const writeOperationEffects: Check = {
	id: 'write-operation-effects',
	rules: [
		RULE,
	],
	async run(context: CheckContext) {
		const asyncApiFile = `${blueprintOf(context).public}/asyncapi/events.json`
		const violations: Violation[] = []
		const flag = (file: string, line: number | undefined, message: string) =>
			violations.push({
				file,
				...(line === undefined
					? {}
					: {
							line,
						}),
				message,
				rule: RULE,
			})

		const operations = new Map<string, Operation>()
		const writesById = new Map<string, Set<string>>()
		let documents = 0

		for (const file of [
			...context.files,
		].sort()) {
			const api = API_SPEC.exec(file)

			if (!api || api[1] === 'blueprint') {
				continue
			}

			documents += 1

			const audience = api[2]
			const source = await context.read(file)
			const document = parse(source)

			if (!document) {
				flag(
					file,
					undefined,
					'is not a JSON object — its write operations cannot be read; run `pnpm api:generate`',
				)
				continue
			}

			for (const operation of writeOperationsOf(
				audience,
				file,
				source,
				document,
			)) {
				const key = `${audience}\u0000${operation.operationId}`

				if (operations.has(key)) {
					continue
				}

				operations.set(key, operation)
				writesById.set(
					operation.operationId,
					new Set([
						...(writesById.get(operation.operationId) ?? []),
						audience,
					]),
				)
			}
		}

		if (operations.size === 0) {
			// No write to judge passes vacuously — unless a document could not be
			// read, which is not the same as having no writes.
			return violations.length > 0
				? conclude(ID, violations, documents, 'OpenAPI document(s)')
				: conclude(ID, violations, 0, 'write operation(s)')
		}

		const catalogue = await auditCatalogue(context)

		if (!catalogue && (await choseNoAudit(context))) {
			return conclude(
				ID,
				violations,
				0,
				'write operation(s)',
				' · the project was created without audit',
			)
		}

		if (!catalogue) {
			flag(
				'.',
				undefined,
				`the project has ${operations.size} write operation(s) and no audit catalogue — declare the actions in code (\`export const AUDIT_EVENT_ACTIONS = [ … ]\` or \`defineAuditAction('…')\`), one for every write a person performs`,
			)
		}

		let events: Set<string> | undefined
		const hasAsyncApi = context.files.includes(asyncApiFile)

		if (hasAsyncApi) {
			const document = parse(await context.read(asyncApiFile))

			if (document) {
				events = new Set<string>()

				const channels = isObject(document.channels) ? document.channels : {}

				for (const channel of Object.values(channels)) {
					const channelIsObject = isObject(channel)

					if (!channelIsObject) {
						continue
					}

					const name =
						typeof channel.address === 'string' && channel.address
							? channel.address
							: typeof channel.title === 'string' && channel.title
								? channel.title
								: undefined

					if (name) {
						events.add(name)
					}
				}
			} else {
				flag(
					asyncApiFile,
					undefined,
					'is not a JSON object — the events the write operations publish cannot be checked; run `pnpm api:generate`',
				)
			}
		} else {
			flag(
				asyncApiFile,
				undefined,
				`is missing — the project has ${operations.size} write operation(s) and no event catalogue to check the events they publish against; \`packages/events\` writes it, \`pnpm api:generate\` runs it`,
			)
		}

		const rows: Row[] = []

		for (const page of context.files
			.filter((file) => isDocsPage(context, file))
			.sort()) {
			const source = await context.read(page)
			const mayHoldTable = source.includes('Operação')

			if (!mayHoldTable) {
				continue
			}

			rows.push(...rowsOf(page, source, flag))
		}

		const declared = new Map<string, Row>()

		for (const row of rows) {
			const writes = writesById.get(row.operationId)

			if (!writes) {
				flag(
					row.file,
					row.line,
					`\`${row.operationId}\` is no write operation (POST, PUT, PATCH or DELETE) of any OpenAPI document — a stale row; remove it, or fix the operationId`,
				)
			}

			for (const audience of row.audiences) {
				if (writes && !writes.has(audience)) {
					flag(
						row.file,
						row.line,
						`\`${row.operationId}\` is no write operation of the \`${audience}\` audience (it is one of ${[
							...writes,
						]
							.sort()
							.map((name) => `\`${name}\``)
							.join(' · ')}) — drop the audience from the row`,
					)
				}

				const key = `${audience}\u0000${row.operationId}`
				const first = declared.get(key)

				if (first) {
					flag(
						row.file,
						row.line,
						`\`${audience}\` \`${row.operationId}\` is declared twice — first at ${first.file}:${first.line}; one operation has one row`,
					)
				} else {
					declared.set(key, row)
				}
			}

			if (catalogue) {
				for (const action of row.auditActions) {
					if (!catalogue.has(action)) {
						flag(
							row.file,
							row.line,
							`\`${row.operationId}\` names audit action \`${action}\`, which the audit catalogue does not declare — add it to the catalogue, or name the action the operation records`,
						)
					}
				}
			}

			if (events) {
				for (const event of row.events) {
					if (!events.has(event)) {
						flag(
							row.file,
							row.line,
							`\`${row.operationId}\` names event \`${event}\`, which ${asyncApiFile} does not declare — declare the event in \`packages/events\` and run \`pnpm api:generate\`, or name the event the operation publishes`,
						)
					}
				}
			}
		}

		for (const [key, operation] of [
			...operations,
		].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
			const hasRow = declared.has(key)

			if (hasRow) {
				continue
			}

			flag(
				operation.file,
				operation.line,
				`\`${operation.audience}\` ${operation.method.toUpperCase()} ${operation.path} (\`${operation.operationId}\`) is a write operation with no row — declare its audit action and event in the coverage table (${COVERED_TABLE}), or list it in the out table (${OUT_TABLE}) with the reason`,
			)
		}

		return conclude(ID, violations, operations.size, 'write operation(s)')
	},
}
