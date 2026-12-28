import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	axesPublished,
	contractsOf,
	entries,
	slotsNamed,
	withoutComments,
} from '@/checks/slots.js'

function project(files: Record<string, string>): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

const INPUT_TYPES =
	"export type InputSize = 'sm' | 'md'\n\nexport type InputProps = {\n  size?: InputSize\n  value?: string\n}"
const INPUT = {
	'src/components/input/input.tsx':
		'export const Input = ({ size }) => <div className="input-root" {...axes(inputShared, { size })} />',
	'src/components/input/input.types.ts': INPUT_TYPES,
}

async function findings(files: Record<string, string>) {
	const result = await axesPublished.run(project(files))

	return result.violations.map((violation) => violation.file)
}

describe('STY-L5 · axes-published', () => {
	it('refuses an attribute that only appears in a comment', async () => {
		expect(
			await findings({
				'src/components/tag/tag.tsx':
					'// TODO data-size={size}\nexport const Tag = ({ size }) => <span className="tag" />',
				'src/components/tag/tag.types.ts':
					"export type TagProps = {\n  size?: 'sm' | 'md'\n}",
			}),
		).toEqual([
			'src/components/tag/tag.types.ts',
		])
	})

	it('refuses an icon given a number under the same name as handing the axis on', async () => {
		expect(
			await findings({
				'src/components/tag/tag.tsx':
					'export const Tag = ({ size }) => <span className="tag"><Icon size={12} /></span>',
				'src/components/tag/tag.types.ts':
					"export type TagProps = {\n  size?: 'sm' | 'md'\n}",
			}),
		).toEqual([
			'src/components/tag/tag.types.ts',
		])
	})

	it('reads an axis inherited through Omit and holds the extending component to it', async () => {
		expect(
			await findings({
				...INPUT,
				'src/components/tags-input/tags-input.tsx':
					'export const TagsInput = ({ size, value }) => <div className="tags-input-root" />',
				'src/components/tags-input/tags-input.types.ts':
					"export type TagsInputProps = Omit<InputProps, 'value'> & {\n  value?: string[]\n}",
			}),
		).toEqual([
			'src/components/tags-input/tags-input.types.ts',
		])
	})

	it('does not inherit an axis the contract omits', async () => {
		expect(
			await findings({
				...INPUT,
				'src/components/pin/pin.tsx':
					'export const Pin = () => <div className="pin" />',
				'src/components/pin/pin.types.ts':
					"export type PinProps = Omit<InputProps, 'size' | 'value'> & {\n  length: number\n}",
			}),
		).toEqual([])
	})

	it('counts a required axis', async () => {
		expect(
			await findings({
				'src/components/tag/tag.tsx':
					'export const Tag = () => <span className="tag" />',
				'src/components/tag/tag.types.ts':
					"export type TagProps = {\n  variant: 'info' | 'warning'\n}",
			}),
		).toEqual([
			'src/components/tag/tag.types.ts',
		])
	})

	it('accepts the whole props spread onto the component that publishes them', async () => {
		expect(
			await findings({
				...INPUT,
				'src/components/password-input/password-input.tsx':
					'export const PasswordInput = (props) => <Input {...props} type="password" />',
				'src/components/password-input/password-input.types.ts':
					'export type PasswordInputProps = InputProps & {\n  reveal?: boolean\n}',
			}),
		).toEqual([])
	})

	it('accepts the axis handed on by name, with its own value', async () => {
		expect(
			await findings({
				'src/components/member-table/member-table.tsx':
					"export const MemberTable = ({ density = 'default' }) => <Table<Row> onRowClick={(row) => row} density={density} />",
				'src/components/member-table/member-table.types.ts':
					"export type MemberTableProps = {\n  density?: 'compact' | 'default'\n}",
			}),
		).toEqual([])
	})
})

describe('STY-L5 · the axis named inside another word', () => {
	it('does not read `file-size-text` as taking `size` out of the props', async () => {
		expect(
			await findings({
				...INPUT,
				'src/components/file-size-text/file-size-text.tsx':
					"import type { FileSizeTextProps } from './file-size-text.types'\nexport const FileSizeText = (props) => <Input {...props} />",
				'src/components/file-size-text/file-size-text.types.ts':
					'export type FileSizeTextProps = InputProps & {\n  bytes: number\n}',
			}),
		).toEqual([])
	})
})

describe('contractsOf', () => {
	it('splits a contract into its own members and its parents', () => {
		const contracts = contractsOf(
			"export type AProps = Omit<BProps, 'x'> & Pick<CProps, 'size'> & DProps & {\n  own?: string\n}\n\ninterface EProps extends FProps {\n  mine: boolean\n}",
		)

		expect(contracts.get('AProps')?.parents).toEqual([
			{
				name: 'BProps',
				omit: [
					'x',
				],
			},
			{
				name: 'CProps',
				pick: [
					'size',
				],
			},
			{
				name: 'DProps',
			},
		])
		expect(contracts.get('AProps')?.own).toContain('own?: string')
		expect(contracts.get('EProps')?.parents).toEqual([
			{
				name: 'FProps',
			},
		])
	})
})

describe('withoutComments', () => {
	it('blanks comments and keeps strings that look like them', () => {
		const out = withoutComments(
			"const a = 'http://x' // data-size=\n/* data-variant= */ const b = 1",
		)

		expect(out).toContain("'http://x'")
		expect(out).not.toContain('data-size=')
		expect(out).not.toContain('data-variant=')
	})
})

describe('STY-L4 · slots-named', () => {
	const STYLES = 'src/components/table/table.styles.ts'
	const messagesOf = async (files: Record<string, string>) => {
		const result = await slotsNamed.run(project(files))

		return result.violations.map(({ message }) => message)
	}

	it('passes a base, a root and a slot that carry their derived class', async () => {
		const result = await slotsNamed.run(
			project({
				[STYLES]:
					"const table = tv({\n  // the root's own name, { not a slot }\n  slots: {\n    root: 'table w-full',\n    /* the cell */\n    cellContent: ['flex', 'table-cell-content'],\n  },\n  variants: { size: { base: 'text-base' } },\n})\nconst row = tv({ base: \"table-row flex\" })",
				'src/components/table/table.tsx':
					'<div className="table"><span className="table-cell flex" /></div>',
			}),
		)

		expect(result.violations).toEqual([])
		expect(result.summary).toBe('5 painted element(s) inspected')
	})

	it('names a base, a slot and an element no theme can reach', async () => {
		expect(
			await messagesOf({
				[STYLES]:
					"tv({ base: 'flex' })\ntv({ slots: { cellContent: 'flex' /* later */ } })",
				'src/components/table/table.tsx': '<div className="flex w-full" />',
			}),
		).toEqual([
			'a tv() base carries no `table-…` class — the element renders and no theme can reach it',
			'slot `cellContent` does not carry `table-cell-content`',
			'className="flex w-full" carries no `table-…` slot',
		])
	})

	it('names an element painted outside a component folder, shadcn’s own aside', async () => {
		const painted = '<div className="flex" />'
		const result = await slotsNamed.run(
			project({
				'README.md': painted,
				'src/components/table/table.test.tsx': painted,
				'src/internal/classes.ts': 'const text = "className="',
				'src/internal/picker.tsx': painted,
				'src/internal/provider.tsx': '<Context value={value} />',
				'src/shadcn/button.tsx': painted,
			}),
		)

		expect(result.state).toBe('skipped')
		expect(
			(
				await slotsNamed.run(
					project({
						[STYLES]: "tv({ base: 'table-root' })",
						'src/internal/picker.tsx': painted,
						'src/shadcn/button.tsx': painted,
					}),
				)
			).violations.map(({ file }) => file),
		).toEqual([
			'src/internal/picker.tsx',
		])
	})

	it('reads only the first level of an object, past strings, comments and calls', () => {
		expect(
			entries(
				"...shared, [key]: 'computed', call({ hidden: 1 }), 'quoted-text', // note: one\n base: 'it\\'s, here', /* size: 2 */ size: { base: '1' } /* a, b */, last: cn('a', `b`)",
			),
		).toEqual([
			{
				key: 'base',
				value: "'it\\'s, here'",
			},
			{
				key: 'size',
				value: "{ base: '1' } /* a, b */",
			},
			{
				key: 'last',
				value: "cn('a', `b`)",
			},
		])
	})

	it('reads a config that is cut short to its end', () => {
		expect(entries('// only a comment')).toEqual([])
		expect(entries('/* never closed, base: 1')).toEqual([])
		expect(entries('size: 1 // the end')).toEqual([
			{
				key: 'size',
				value: '1 // the end',
			},
		])
		expect(entries('size: 1 } , base: 2')[0]).toEqual({
			key: 'size',
			value: '1 ',
		})
	})
})

describe('STY-L5 · what a contract offers and a root publishes', () => {
	const tag = (types: string, component = '<span className="tag" />') => ({
		'src/components/tag/tag.tsx': `export const Tag = () => ${component}`,
		'src/components/tag/tag.types.ts': types,
	})
	const TAG = 'src/components/tag/tag.types.ts'

	it.each([
		[
			'an axis it picks from another contract',
			"export type TagProps = Pick<InputProps, 'size'> & { label: string }",
		],
		[
			'an axis its interface inherits',
			'export interface TagProps extends InputProps {\n  label: string\n}',
		],
		[
			'an axis whose union another package declares',
			'export type TagProps = {\n  size?: SharedSize\n}',
		],
	])('refuses %s and never publishes', async (_, types) => {
		expect(
			await findings({
				...INPUT,
				...tag(types),
			}),
		).toEqual([
			TAG,
		])
	})

	it.each([
		[
			'an axis it does not pick',
			"export type TagProps = Pick<InputProps, 'value'> & { label: string }",
		],
		[
			'a measurement',
			'export type TagProps = {\n  size?: number\n}',
		],
		[
			'an alias of a measurement',
			'export type TagSize = number\n\nexport type TagProps = {\n  size?: TagSize\n}',
		],
		[
			'a type that is no name and no literal',
			'export type TagProps = {\n  size?: (typeof sizes)[number]\n}',
		],
		[
			'contracts that extend each other',
			'export type TagProps = ChipProps & { label: string }\n\nexport type ChipProps = TagProps & { label: string }',
		],
	])('asks nothing of %s', async (_, types) => {
		expect(
			await findings({
				...INPUT,
				...tag(types),
			}),
		).toEqual([])
	})

	it.each([
		[
			'an attribute',
			'<span className="tag" data-size={size} />',
		],
		[
			'an attribute by its quoted name',
			"<Slot attributes={{ 'data-size': size }} />",
		],
		[
			'an object it spreads on a component',
			'{\n  const shared = {\n    size,\n  }\n  return <Input {...shared} />\n}',
		],
	])('accepts the axis published through %s', async (_, component) => {
		expect(
			await findings(
				tag("export type TagProps = {\n  size?: 'sm' | 'md'\n}", component),
			),
		).toEqual([])
	})

	it('refuses an object with the axis that no component is given', async () => {
		expect(
			await findings(
				tag(
					"export type TagProps = {\n  size?: 'sm' | 'md'\n}",
					'{\n  const other = {\n    label,\n  }\n  const shared = {\n    size,\n  }\n  return <span className="tag">{shared.label}</span>\n}',
				),
			),
		).toEqual([
			TAG,
		])
	})

	it('blanks a comment that never closes', () => {
		expect(withoutComments("a /* data-size='x'")).toBe('a                 ')
	})
})
