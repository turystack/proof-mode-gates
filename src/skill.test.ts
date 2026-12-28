import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
	bindingProblems,
	columnsOf,
	inspectSkill,
	lawRows,
	skillCommand,
	tableProblems,
} from '@/skill.js'

/**
 * The separator check earns its own tests because it caught a real defect: a
 * script that rewrote law tables left several separators one column short, and
 * every renderer quietly merged cells from that row down. Nothing failed. The
 * laws were simply not on the page any more.
 */
describe('a law table renders as a table @skill-tables', () => {
	const header = '| ID | Law | Class | Gate |'

	it('counts the columns a row declares', () => {
		expect(columnsOf(header)).toBe(4)
		expect(columnsOf('|---|---|---|---|')).toBe(4)
	})

	it('accepts a header whose separator agrees with it', () => {
		expect(
			tableProblems(
				`${header}\n|---|---|---|---|\n| ARC-A-1 | x | constitutional | \`manual\` |`,
			),
		).toEqual([])
	})

	it('refuses a separator that is one column short', () => {
		const problems = tableProblems(`${header}\n|---|---|---|`)

		expect(problems).toHaveLength(1)
		expect(problems[0].message).toContain('3 columns')
	})

	it('refuses a header with no separator under it', () => {
		const problems = tableProblems(
			`${header}\n| ARC-A-1 | x | constitutional | \`manual\` |`,
		)

		expect(problems).toHaveLength(1)
		expect(problems[0].message).toContain('not a separator')
	})

	it('ignores tables that are not law tables', () => {
		expect(tableProblems('| Input | Answers |\n|---|---|')).toEqual([])
	})
})

/**
 * Reading rows without reading their header is the mistake this replaced, and
 * it was not theoretical: it reported sixty three violations against a skill
 * whose law tables have no Class column, and demanded a gate of a migration
 * table whose rows merely start with an id.
 */
describe('a law row belongs to a law table @skill-rows', () => {
	const lawTable = [
		'| ID | Law | Class | Gate |',
		'|---|---|---|---|',
		'| ARC-CON-1 | one | constitutional | `manual` |',
	].join('\n')

	it('reads the rows of a law table', () => {
		const rows = lawRows(lawTable)

		expect(rows).toHaveLength(1)
		expect(rows[0].id).toBe('ARC-CON-1')
		expect(rows[0].hasClassColumn).toBe(true)
	})

	it('does not require a class the table never declared', () => {
		const rows = lawRows(
			[
				'| ID | Law (one line) | Gate |',
				'|---|---|---|',
				'| AXS-L1 | one | `manual` |',
			].join('\n'),
		)

		expect(rows).toHaveLength(1)
		expect(rows[0].hasClassColumn).toBe(false)
	})

	it('ignores a migration table whose rows open with an id', () => {
		const migration = [
			'| Old | New | Why |',
			'|---|---|---|',
			'| BE-10 | `PRJ-L1` | stack lint, so it stayed here |',
		].join('\n')

		expect(lawRows(migration)).toEqual([])
	})

	it('stops reading at the end of the table', () => {
		const after = `${lawTable}\n\nSome prose.\n\n| ARC-CON-9 | loose | row |`

		expect(lawRows(after).map((row) => row.id)).toEqual([
			'ARC-CON-1',
		])
	})
})

/**
 * A law that belongs to a sibling skill.
 *
 * Three of these lived in the repository as prose — "`CTL-8` in the backend
 * skill" — and read to this check exactly like a citation of nothing. The fix
 * is not silence: naming the owner is what lets the monorepo's validator go and
 * confirm that skill really defines it.
 */
describe("citing a sibling skill's law @skill-foreign", () => {
	const directories: string[] = []

	async function skillWith(citation: string): Promise<string> {
		const directory = await mkdtemp(join(tmpdir(), 'turystack-skill-'))
		directories.push(directory)

		await writeFile(
			join(directory, 'SKILL.md'),
			'---\nname: "turystack-example"\ndescription: "x"\n---\n',
			'utf8',
		)
		await writeFile(
			join(directory, '00-overview.md'),
			[
				'# Example',
				'',
				'| ID | Law | Class | Gate |',
				'|---|---|---|---|',
				'| EXA-1 | a law of this skill | constitutional | `manual` |',
				'',
				`Prose citing ${citation}, and \`EXA-1\` of its own.`,
			].join('\n'),
			'utf8',
		)

		return directory
	}

	afterEach(async () => {
		await Promise.all(
			directories.splice(0).map((directory) =>
				rm(directory, {
					force: true,
					recursive: true,
				}),
			),
		)
	})

	it('accepts an id whose owner is named', async () => {
		const report = await inspectSkill(
			await skillWith('`turystack-backend-pattern` › `CTL-8`'),
		)

		expect(report.violations).toEqual([])
	})

	it('still refuses one that names nobody', async () => {
		const report = await inspectSkill(await skillWith('`CTL-8`'))

		expect(report.violations).toHaveLength(1)
		expect(report.violations[0].message).toContain('defined nowhere')
	})
})

/**
 * The canonical model is where every schema, entity and migration is copied
 * from, and a skill's own CI is the only place it is read before a project
 * inherits it — so the order law is checked here, on the markdown itself.
 */
describe('a canonical model is written in the order @skill-model-order', () => {
	const directories: string[] = []

	async function skillWithModel(file: string, model: string): Promise<string> {
		const directory = await mkdtemp(join(tmpdir(), 'turystack-skill-'))
		directories.push(directory)

		await writeFile(
			join(directory, 'SKILL.md'),
			'---\nname: "turystack-example"\ndescription: "x"\n---\n',
			'utf8',
		)
		await writeFile(join(directory, file), model, 'utf8')

		return directory
	}

	afterEach(async () => {
		await Promise.all(
			directories.splice(0).map((directory) =>
				rm(directory, {
					force: true,
					recursive: true,
				}),
			),
		)
	})

	const model = (columns: string[], example: string[]) =>
		[
			'# Model',
			'',
			'### `order`',
			'',
			'| Column | Type | Null | Meaning |',
			'| --- | --- | --- | --- |',
			...columns.map((column) => `| \`${column}\` | text | no | |`),
			'',
			'```json',
			`{ ${example.map((key) => `"${key}": null`).join(', ')} }`,
			'```',
		].join('\n')

	it('passes a model whose table and example agree', async () => {
		const report = await inspectSkill(
			await skillWithModel(
				'10-model-shop.md',
				model(
					[
						'order_id',
						'total',
						'created_at',
					],
					[
						'order_id',
						'total',
						'created_at',
					],
				),
			),
		)

		expect(report.violations).toEqual([])
	})

	it('refuses a column out of order and an example that disagrees', async () => {
		const report = await inspectSkill(
			await skillWithModel(
				'10-model-shop.md',
				model(
					[
						'order_id',
						'created_at',
						'total',
					],
					[
						'order_id',
						'total',
					],
				),
			),
		)

		expect(
			report.violations.map(
				(violation) => `${violation.rule} ${violation.file}:${violation.line}`,
			),
		).toEqual([
			'ENT-5 10-model-shop.md:9',
			'MODEL 10-model-shop.md:12',
		])
	})

	it('reads only the model sections', async () => {
		const report = await inspectSkill(
			await skillWithModel(
				'01-entities.md',
				model(
					[
						'created_at',
						'order_id',
					],
					[],
				),
			),
		)

		expect(report.violations).toEqual([])
	})
})

/**
 * A law bound to a gate is a law that gate reports. Twenty-odd bindings had
 * drifted before this was read — `secret-scan` reporting the webhook law and
 * `webhook-signature` the secrets law among them — and nothing failed.
 */
describe('a law is bound to a gate that reports it @skill-bindings', () => {
	const row = (id: string, gate: string) =>
		`| ${id} | a law | constitutional | \`${gate}\` |`

	it('accepts a binding the gate reports', () => {
		expect(
			bindingProblems(row('ARC-SEC-7', 'gate:secret-scan'), 'ARC-SEC-7'),
		).toEqual([])
		expect(
			bindingProblems(row('ARC-SEC-8', 'gate:webhook-signature'), 'ARC-SEC-8'),
		).toEqual([])
	})

	it('refuses a binding the gate would never name', () => {
		const [problem] = bindingProblems(
			row('ARC-SEC-8', 'gate:secret-scan'),
			'ARC-SEC-8',
		)

		expect(problem).toContain('gate:secret-scan, which reports ARC-SEC-7')
	})

	it('leaves a gate this runner does not implement to the pending list', () => {
		expect(
			bindingProblems(row('ABC-1', 'gate:not-built-yet'), 'ABC-1'),
		).toEqual([])
	})

	it('holds a test: binding to the laws its tag answers for', () => {
		expect(
			bindingProblems(row('ARC-ERR-9', 'test:denial-visible'), 'ARC-ERR-9'),
		).toEqual([])
		expect(
			bindingProblems(row('ABC-1', 'test:denial-visible'), 'ABC-1')[0],
		).toContain('which answers for')
		// A tag a project is never asked for belongs to another suite.
		expect(bindingProblems(row('DLV-8', 'test:ladder-order'), 'DLV-8')).toEqual(
			[],
		)
	})
})

/**
 * `turystack-proof skill <dir>` ran out of memory from a checkout's root: the
 * command was answered only after the gate context was built, which walks the
 * whole working directory and runs every check over it. The command reads the
 * skill's directory and nothing else, so a working directory it cannot even
 * list does not change what it says.
 */
describe('the skill command reads only the skill', () => {
	const directories: string[] = []

	afterEach(async () => {
		await Promise.all(
			directories.splice(0).map((directory) =>
				rm(directory, {
					force: true,
					recursive: true,
				}),
			),
		)
	})

	it('checks the skill it names, never listing the working directory', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'turystack-skill-'))
		directories.push(directory)

		await writeFile(
			join(directory, 'SKILL.md'),
			'---\nname: "turystack-example"\ndescription: "x"\n---\n',
			'utf8',
		)
		await writeFile(
			join(directory, '01-laws.md'),
			[
				'| ID | Law | Class | Gate |',
				'|---|---|---|---|',
				'| EXM-1 | A law | constitutional | `manual` |',
				'',
			].join('\n'),
			'utf8',
		)

		const written: string[] = []
		const code = await skillCommand(
			[
				'skill',
				directory,
			],
			{
				standardOutput: (text) => written.push(text),
				workingDirectory: join(directory, 'no-such-checkout'),
			},
		)

		expect(code).toBe(0)
		expect(written.join('')).toContain(
			'✓ turystack-example: 1 law(s) across 1 section(s)',
		)
	})

	it('answers for no other command, so the gates still get their context', async () => {
		const code = await skillCommand(
			[
				'structure',
			],
			{
				standardOutput: () => undefined,
				workingDirectory: tmpdir(),
			},
		)

		expect(code).toBeUndefined()
	})
})

/**
 * The verdict a published skill's own CI reads. Each defect below shipped once
 * or would read as fine on the page.
 */
describe('what a skill package must be true about itself @skill-package', () => {
	const directories: string[] = []

	async function skill(files: Record<string, string>): Promise<string> {
		const directory = await mkdtemp(join(tmpdir(), 'proof-skill-'))
		directories.push(directory)

		for (const [file, contents] of Object.entries(files)) {
			await writeFile(join(directory, file), contents)
		}

		return directory
	}

	const messagesOf = async (files: Record<string, string>) =>
		(await inspectSkill(await skill(files))).violations.map(
			({ file, message, rule }) => `${rule} ${file}: ${message}`,
		)

	const SKILL =
		'---\nname: orders\ndescription: How an order is written.\n---\n'
	const table = (...rows: string[]) =>
		[
			'| ID | Law | Class | Gate |',
			'|---|---|---|---|',
			...rows,
			'',
		].join('\n')
	const LAW = '| ORD-1 | one | constitutional | `manual` |'

	afterEach(async () => {
		for (const directory of directories.splice(0)) {
			await rm(directory, {
				force: true,
				recursive: true,
			})
		}
	})

	it('passes a whole one, and the command exits 0', async () => {
		const directory = await skill({
			'00-overview.md': table(LAW),
			'example.md': 'an example',
			'README.md':
				'[overview](00-overview.md) [example](example.md) [skill](SKILL.md)',
			'SKILL.md': SKILL,
		})
		let printed = ''

		await expect(
			skillCommand(
				[
					'skill',
				],
				{
					standardOutput: (text) => {
						printed += text
					},
					workingDirectory: directory,
				},
			),
		).resolves.toBe(0)
		expect(printed).toContain('✓ orders: 1 law(s) across 1 section(s)')
	})

	it('refuses one an agent could not find: no manifest, no frontmatter, no name, no description', async () => {
		const sections = {
			'00-overview.md': table(LAW),
		}

		expect(await messagesOf(sections)).toEqual([
			expect.stringContaining('no SKILL.md'),
		])
		expect(
			await messagesOf({
				...sections,
				'SKILL.md': '# Orders',
			}),
		).toEqual([
			expect.stringContaining('no frontmatter'),
		])
		expect(
			await messagesOf({
				...sections,
				'SKILL.md': '---\nversion: 1\n---\n',
			}),
		).toEqual([
			expect.stringContaining('declares no name'),
			expect.stringContaining('declares no description'),
		])
	})

	it('refuses one with no section', async () => {
		expect(
			await messagesOf({
				'SKILL.md': SKILL,
			}),
		).toEqual([
			expect.stringContaining('no section'),
		])
	})

	it('refuses a README that misses a section or links one that does not ship', async () => {
		expect(
			await messagesOf({
				'00-overview.md': table(LAW),
				'README.md': '[old](01-old.md)',
				'SKILL.md': SKILL,
			}),
		).toEqual([
			expect.stringContaining('00-overview.md ships and the README does not'),
			expect.stringContaining(
				'links 01-old.md, which this skill does not ship',
			),
		])
	})

	it('refuses a law defined twice, one with no gate, one with no class and one bound to the wrong gate', async () => {
		const directory = await skill({
			'00-overview.md': table(LAW),
			'01-rules.md': table(
				LAW,
				'| ORD-2 | two | constitutional | |',
				'| ORD-3 | three | | `manual` |',
				'| ORD-4 | four | constitutional | `gate:secret-scan` |',
			),
			'SKILL.md': SKILL,
		})
		let printed = ''

		await expect(
			skillCommand(
				[
					'skill',
					directory,
				],
				{
					standardOutput: (text) => {
						printed += text
					},
					workingDirectory: '/nowhere',
				},
			),
		).resolves.toBe(1)
		expect(printed).toContain(
			'ORD-1 is defined twice — first in 00-overview.md',
		)
		expect(printed).toContain('ORD-2 names no gate')
		expect(printed).toContain('ORD-3 declares no class')
		expect(printed).toContain('ORD-4 is bound to gate:secret-scan')
		expect(printed).toContain('GATE   01-rules.md:4')
		expect(printed).toContain('✖ orders: 4 problem(s) across 2 section(s)')
	})
})
