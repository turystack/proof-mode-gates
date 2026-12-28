import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { rowOpensDetails } from '@/checks/row-opens-details.js'

function contextOf(files: Record<string, string>): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

const TABLE =
	'apps/console/src/features/members/components/member-table/member-table.tsx'
const MENU =
	'apps/console/src/features/members/components/member-actions/member-actions.tsx'

async function messages(files: Record<string, string>): Promise<string[]> {
	const result = await rowOpensDetails.run(contextOf(files))

	return result.violations.map((violation) => violation.message)
}

describe('row-opens-details', () => {
	it('passes a list whose row click is the menu’s View details, and a menu that opens with it', async () => {
		const result = await rowOpensDetails.run(
			contextOf({
				[MENU]:
					"<ActionMenu actions={[\n  {\n    id: 'view',\n    leftSection: <EyeIcon size={16} />,\n    onSelect: () => onView(member),\n  },\n  { id: 'edit', onSelect: changing.on },\n]} />",
				[TABLE]:
					'const actionsColumn = useRowActionsColumn<Member>((row) => (\n  <MemberActions member={row} onView={handleView} />\n))\nreturn <Table onRowClick={handleView} outcome={outcome} />',
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toBe('2 list, row menu or details file(s) inspected')
	})

	it('names a row that opens the edit instead of the details', async () => {
		expect(
			await messages({
				[TABLE]:
					'const actionsColumn = useRowActionsColumn<Member>((row) => <MemberActions onEdit={handleEdit} onView={handleView} />)\nreturn <Table onRowClick={handleEdit} />',
			}),
		).toEqual([
			expect.stringContaining('onRowClick={handleEdit} is not what'),
		])
	})

	it('names a list whose row opens nothing and that offers no row menu', async () => {
		expect(
			await messages({
				[TABLE]: 'return <Table outcome={outcome} />',
			}),
		).toEqual([
			expect.stringContaining('whose row opens nothing'),
			expect.stringContaining('without the row menu column'),
		])
	})

	it('names a row menu that does not open with View details', async () => {
		expect(
			await messages({
				[MENU]:
					"<ActionMenu actions={[\n  { id: 'manage', onSelect: () => onOpen(member) },\n]} />",
			}),
		).toEqual([
			expect.stringContaining("opens with 'manage'"),
		])
	})

	it('reads no comment and no test, and skips a tree with no list', async () => {
		const result = await rowOpensDetails.run(
			contextOf({
				'apps/console/src/features/home/components/home-overview/home-overview.tsx':
					'// a <Table would go here\nreturn <EmptyState />',
				'apps/console/src/features/members/components/member-table/member-table.test.tsx':
					'render(<Table />)',
				'packages/web-ui/src/features/account/components/user-session-list/user-session-list.tsx':
					"<ActionMenu actions={[{ id: 'end' }]} />",
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('passes a menu written in the table itself, whose first action is the row click', async () => {
		const table = (action: string) =>
			`function handleView(row) {\n  onView(row.member_id)\n}\nconst actionsColumn = useRowActionsColumn<Member>((row) => (\n  <ActionMenu actions={[\n    ${action},\n    ...actionsOf(row),\n  ]} />\n))\nreturn <Table onRowClick={handleView} />`

		expect(
			await messages({
				[TABLE]: table(
					"{ id: 'view', leftSection: <EyeIcon size={16} />, onSelect: () => handleView(row) }",
				),
			}),
		).toEqual([])
		expect(
			await messages({
				[TABLE]: table("{ id: 'view', onSelect: handleView }").replace(
					/actions=\{(\[[\s\S]*?\])\}/,
					'actions={offeredActions($1)}',
				),
			}),
		).toEqual([])

		// The menu starts with another action, or its View details does something else.
		for (const action of [
			"{ id: 'edit', onSelect: () => handleView(row) }",
			"{ id: 'view', onSelect: () => handleEdit(row) }",
		]) {
			expect(
				await messages({
					[TABLE]: table(action),
				}),
			).toEqual([
				expect.stringContaining('onRowClick={handleView} is not what'),
			])
		}
	})

	it('passes a menu component handed the callback the row click calls', async () => {
		const table = (menu: string) =>
			`function handleRowClick(row) {\n  onOpen(row.member_id)\n}\nconst actionsColumn = useRowActionsColumn<Member>((row) => ${menu})\nreturn <Table onRowClick={handleRowClick} />`

		expect(
			await messages({
				[TABLE]: table(
					'<MemberActions member={row} onEdit={onEdit} onOpen={onOpen} />',
				),
			}),
		).toEqual([])
		expect(
			await messages({
				[TABLE]: table('<MemberActions member={row} onEdit={onOpen} />'),
			}),
		).toHaveLength(1)
	})

	it('reads the first action through the function that filters the list', async () => {
		const menu = (id: string) =>
			`<ActionMenu actions={offeredActions([\n  { id: '${id}', onSelect: () => onView(member) },\n])} />`

		expect(
			await messages({
				[MENU]: menu('view'),
			}),
		).toEqual([])
		expect(
			await messages({
				[MENU]: menu('edit'),
			}),
		).toEqual([
			expect.stringContaining("opens with 'edit'"),
		])
	})
})

describe('row-opens-details, in the details', () => {
	const SHEET =
		'apps/console/src/features/members/components/membership-sheet/membership-sheet.tsx'
	const DETAILS =
		'apps/console/src/features/roles/components/role-details/role-details.tsx'

	it('names an action outside the footer', async () => {
		expect(
			await messages({
				[DETAILS]:
					'return <Identity action={<Protected permissionIds={[KEY]}>{() => <Button onClick={handleEdit}>Edit</Button>}</Protected>} />',
				[SHEET]:
					'return <Sheet><Sheet.Header><ActionMenu actions={actions} /></Sheet.Header><Sheet.Footer><Button onClick={pay}>Pay</Button></Sheet.Footer></Sheet>',
			}),
		).toEqual([
			expect.stringContaining('the details render <Button outside the footer'),
			expect.stringContaining(
				'the details render <ActionMenu outside the footer',
			),
		])
	})

	it('passes up to two actions in the footer, written there or handed as a prop', async () => {
		const TWO =
			'<Button onClick={pay}>Pay</Button><Button onClick={send} variant="outline">Send</Button>'

		const result = await rowOpensDetails.run(
			contextOf({
				[DETAILS]: `return <RecordSheet footer={<>${TWO}</>} outcome={outcome} />`,
				[SHEET]: `const { reason } = useProtected([KEY])\nreturn <Sheet><MemberDetails member={member} /><Sheet.Footer bordered>${TWO}</Sheet.Footer></Sheet>`,
			}),
		)

		expect(result.state).toBe('pass')
	})

	it('names a third action and a menu in the footer, and counts no ternary', async () => {
		const footer = (content: string) =>
			`return <Sheet><Sheet.Footer>${content}</Sheet.Footer></Sheet>`
		const button = '<Button onClick={act}>Act</Button>'

		expect(
			await messages({
				[SHEET]: footer(button.repeat(3)),
			}),
		).toEqual([
			expect.stringContaining('holds 3 actions'),
		])
		expect(
			await messages({
				[SHEET]: footer(`${button}<ActionMenu actions={rest} />`),
			}),
		).toEqual([
			expect.stringContaining('renders <ActionMenu'),
		])
		expect(
			await messages({
				[SHEET]: footer(`${button}{paid ? ${button} : ${button}}`),
			}),
		).toEqual([])
	})

	it('takes neither a way out of an outcome nor a link for an action', async () => {
		expect(
			await messages({
				[DETAILS]:
					'return <Loaded errorSection={<Button onClick={retry}>Again</Button>} notFoundAction={<Button onClick={onBack}>Back</Button>} outcome={outcome}>{(role) => <><Button href="/roles">All</Button><Button variant="link">Open</Button></>}</Loaded>',
			}),
		).toEqual([])
	})

	it('reads no table in a comment, and keeps the line of the one below it', async () => {
		const result = await rowOpensDetails.run(
			contextOf({
				[TABLE]:
					'/*\n * <Table />\n */\nconst column = useRowActionsColumn(row)\nreturn <Table outcome={outcome} />',
			}),
		)

		expect(result.violations.map(({ line }) => line)).toEqual([
			5,
		])
	})

	it('names a row menu whose list it cannot read, or that never closes', async () => {
		for (const source of [
			'<ActionMenu actions={actions} />',
			"<ActionMenu actions={[{ id: 'view'",
		]) {
			expect(
				await messages({
					[MENU]: source,
				}),
			).toEqual([
				expect.stringContaining('the row menu opens with no action'),
			])
		}
	})

	it('follows the row click into the handler that opens the details', async () => {
		const withHandler = (body: string) => ({
			[TABLE]: `function handleRowClick(member: Member) ${body}\nconst column = useRowActionsColumn((row) => <MemberActions onView={onOpen} />)\nreturn <Table onRowClick={handleRowClick} />`,
		})

		expect(await messages(withHandler('{\n  onOpen(member)\n}'))).toEqual([])
		expect(await messages(withHandler('{\n  onEdit(member)\n}'))).toEqual([
			expect.stringContaining('onRowClick={handleRowClick} is not what'),
		])
		expect(
			await messages({
				[TABLE]:
					'useRowActionsColumn(row)\n<Table onRowClick={handleRowClick} />\nfunction handleRowClick(member',
			}),
		).toHaveLength(1)
	})

	it('reads an action outside a footer that never closes', async () => {
		const details =
			'apps/console/src/features/members/components/member-details/member-details.tsx'

		expect(
			await messages({
				[details]: '<Sheet.Footer><Button>Save</Button>',
			}),
		).toEqual([
			expect.stringContaining('outside the footer'),
		])
		expect(
			await messages({
				[details]: '<Sheet footer={<Button>Save</Button>} />',
			}),
		).toEqual([])
		expect(
			await messages({
				[details]: '<Sheet footer={<Button>Save</Button>',
			}),
		).toEqual([
			expect.stringContaining('outside the footer'),
		])
	})
})
