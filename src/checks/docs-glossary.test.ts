import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	avoidedWordPattern,
	docsGlossary,
	glossaryPage,
	proseOf,
	readGlossary,
} from '@/checks/docs-glossary.js'

const GLOSSARY_PAGE = 'apps/blueprint/content/overview/index.mdx'

function contextOf(files: Record<string, string>): CheckContext {
	return {
		changed: [],
		files: Object.keys(files),
		read: async (file) => files[file] ?? '',
		workingDirectory: '/project',
	}
}

const GLOSSARY = [
	'---',
	'title: Overview',
	'description: O que a loja é',
	'---',
	'',
	'## Glossário',
	'',
	'**Organização** — quem contrata a loja.',
	'',
	'Evitar: empresa, pedido de compra.',
	'',
	'**Membro** — uma pessoa dentro de uma organização.',
	'',
	'Evitar: —',
	'',
	'## Fontes',
	'',
	'Evitar: cliente.',
].join('\n')

describe('the glossary', () => {
	it('reads the Evitar lines of its own section only, each under its term', () => {
		const reading = readGlossary(GLOSSARY)

		expect(reading.avoided).toEqual([
			{
				line: 10,
				term: 'Organização',
				word: 'empresa',
			},
			{
				line: 10,
				term: 'Organização',
				word: 'pedido de compra',
			},
		])
		expect([
			...reading.avoidLines,
		]).toEqual([
			10,
			14,
		])
		expect(reading.misspelled).toEqual([])
	})

	it('names a line that tries to be an Evitar line and is not', () => {
		const reading = readGlossary(
			[
				'## Glossário',
				'',
				'_Evitar_: cliente.',
				'**Evitar:** conta.',
				'  Evitar: loja.',
				'- Evitar: venda.',
				'> Evitar: carrinho.',
				'**Pedido** — o que se compra, para evitar: nada.',
			].join('\n'),
		)

		expect(reading.misspelled).toEqual([
			3,
			4,
			5,
			6,
			7,
		])
		expect(reading.avoided).toEqual([])
	})

	it('names an Evitar list joined by anything but commas', () => {
		const reading = readGlossary(
			[
				'## Glossário',
				'',
				'**Organização** — quem contrata a loja.',
				'',
				'Evitar: empresa; tenant.',
				'Evitar: empresa ou tenant.',
				'Evitar: empresa e tenant.',
				'Evitar: empresa. Ver também: membro.',
				'Evitar: empresa, pedido de compra, tenant.',
				'Evitar: —',
			].join('\n'),
		)

		expect(reading.malformedLists).toEqual([
			5,
			6,
			7,
			8,
		])
	})

	it('names a heading that looks like the glossary and is not exactly "## Glossário"', () => {
		const reading = readGlossary(
			[
				'## Glossário {#glossario}',
				'Evitar: empresa.',
				'## Glossario',
				'### Glossário',
				'# glossário',
				'```md',
				'## Glossario',
				'```',
				'## Glossário',
				'Evitar: tenant.',
				'## Fontes',
			].join('\n'),
		)

		expect(reading.misnamedHeadings).toEqual([
			1,
			3,
			4,
			5,
		])
		expect(reading.avoided.map((avoided) => avoided.word)).toEqual([
			'tenant',
		])
	})

	it('matches whole words, case-insensitive, accents as written', () => {
		const pattern = () => avoidedWordPattern('conta')

		expect('A Conta fecha.'.match(pattern())).toEqual([
			'Conta',
		])
		expect('Contabilidade, descontar, conta_id.'.match(pattern())).toBeNull()
		expect('contá'.match(pattern())).toBeNull()
		expect(
			'um pedido\nde  compra'.match(avoidedWordPattern('pedido de compra')),
		).toHaveLength(1)
		expect('ORGANIZAÇÃO'.match(avoidedWordPattern('organização'))).toEqual([
			'ORGANIZAÇÃO',
		])
	})

	it('reads prose, never code, comments, imports or link targets', () => {
		const prose = proseOf(
			[
				"import { X } from 'y'",
				'`empresa` e [a empresa](/empresa)',
				'{/* empresa */}',
				'```',
				'empresa',
				'```',
				'  ```',
				'  empresa',
				'  ```',
			].join('\n'),
		)

		expect(prose.match(avoidedWordPattern('empresa'))).toHaveLength(1)
		expect(prose.split('\n')).toHaveLength(9)
	})
})

describe('gate:docs-glossary', () => {
	it('fails on every avoided word in the docs, frontmatter included, with its line', async () => {
		const result = await docsGlossary.run(
			contextOf({
				[GLOSSARY_PAGE]: GLOSSARY.replace(
					'description: O que a loja é',
					'description: O que a Empresa é',
				),
				'apps/blueprint/content/domains/sales/refund.mdx':
					'---\ntitle: Refund\ndescription: x\n---\n\nUm pedido\nde compra volta para a EMPRESA.\n',
			}),
		)

		expect(result.state).toBe('fail')
		expect(
			result.violations.map(
				(violation) => `${violation.file}:${violation.line}`,
			),
		).toEqual([
			'apps/blueprint/content/domains/sales/refund.mdx:7',
			'apps/blueprint/content/domains/sales/refund.mdx:6',
			`${GLOSSARY_PAGE}:3`,
		])
		expect(result.violations[0]?.message).toContain(
			'the glossary says "Organização"',
		)
	})

	it('passes a docs that uses only the glossary’s words', async () => {
		const result = await docsGlossary.run(
			contextOf({
				[GLOSSARY_PAGE]: GLOSSARY,
			}),
		)

		expect(result.state).toBe('pass')
	})

	it.each([
		[
			'a list joined by a semicolon',
			'## Glossário\n\n**Organização** — quem contrata.\n\nEvitar: empresa; tenant.\n',
		],
		[
			'a list joined by ou',
			'## Glossário\n\n**Organização** — quem contrata.\n\nEvitar: empresa ou tenant.\n',
		],
		[
			'a sentence after the list',
			'## Glossário\n\n**Organização** — quem contrata.\n\nEvitar: empresa. Ver também: membro.\n',
		],
		[
			'a heading with an anchor',
			'## Glossário {#glossario}\n\n**Organização** — quem contrata.\n\nEvitar: empresa.\n',
		],
		[
			'a heading without the accent',
			'## Glossario\n\n**Organização** — quem contrata.\n\nEvitar: empresa.\n',
		],
		[
			'a heading one level down',
			'### Glossário\n\n**Organização** — quem contrata.\n\nEvitar: empresa.\n',
		],
	])('fails, never skips, on %s', async (_name, glossary) => {
		const result = await docsGlossary.run(
			contextOf({
				[GLOSSARY_PAGE]: `---\ntitle: Overview\ndescription: x\n---\n\n${glossary}`,
			}),
		)

		expect(result.state, result.summary).toBe('fail')
		expect(result.violations[0]?.file).toBe(GLOSSARY_PAGE)
	})

	it('is skipped, never passed, when the glossary avoids no word', async () => {
		const result = await docsGlossary.run(
			contextOf({
				[GLOSSARY_PAGE]:
					'---\ntitle: Overview\ndescription: x\n---\n\n## Glossário\n\n**Membro** — uma pessoa.\n\nEvitar: —\n',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('where the glossary is', () => {
	it('is the overview of the blueprint the project keeps', () => {
		expect(
			glossaryPage(
				contextOf({
					[GLOSSARY_PAGE]: '',
				}),
			),
		).toBe(GLOSSARY_PAGE)
		expect(
			glossaryPage(
				contextOf({
					'blueprint/content/index.mdx': '',
				}),
			),
		).toBe('blueprint/content/overview/index.mdx')
	})
})
