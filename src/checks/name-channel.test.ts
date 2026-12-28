import { describe, expect, it } from 'vitest'

import { nameChannel } from '@/checks/primitives.js'

// turystack-proof:pattern-data — the controls below are deliberate violations, held as data so the check can be proved to fire on them.

const run = (source: string) =>
	nameChannel.run({
		changed: [],
		files: [
			'src/features/roles/components/role-actions/role-actions.tsx',
		],
		read: async () => source,
		workingDirectory: '/virtual',
	})

describe('AXS-1 · gate:name-channel', () => {
	it('passes a react-ui Button named by ariaLabel, its icon the only child', async () => {
		const result = await run(
			'<Button\n  ariaLabel={t(\'actionsOf\', {\n    name: role.name,\n  })}\n  size="icon-sm"\n  variant="ghost"\n>\n  <MoreIcon size={16} />\n</Button>',
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('passes an icon-sized Button named by ariaLabel, its icon in leftSection', async () => {
		const result = await run(
			'<Button\n  ariaLabel={t(\'actionsOf\', { name: role.name })}\n  leftSection={<MoreIcon size={16} />}\n  size="icon-sm"\n  variant="ghost"\n/>',
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('still fails an icon-only Button with no name, an arrow in its props', async () => {
		const result = await run(
			'<p>Roles</p>\n<Button onClick={() => remove(role)} variant="ghost">\n  <TrashIcon />\n</Button>',
		)

		expect(result.state).toBe('fail')
		expect(result.violations.map((violation) => violation.line)).toEqual([
			2,
		])
	})

	it('still fails an icon-sized Button with no name', async () => {
		const result = await run(
			'<Button leftSection={<MoreIcon size={16} />} size="icon-sm" />',
		)

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.rule).toBe('AXS-1')
	})

	it('does not count a Button whose icon sits beside its text', async () => {
		const result = await run(
			"<Button>\n  <PlusIcon />\n  {t('add')}\n</Button>",
		)

		expect(result.state).toBe('skipped')
	})

	it('reads no tag that never ends, and no file but a component', async () => {
		const unnamed = '<Button><TrashIcon /></Button>'
		const files: Record<string, string> = {
			'src/icon.test.tsx': unnamed,
			'src/icon.ts': unnamed,
			'src/open.tsx': '<Button size="icon-sm" title="never closed',
		}
		const result = await nameChannel.run({
			changed: [],
			files: Object.keys(files),
			read: async (file) => files[file] ?? '',
			workingDirectory: '/virtual',
		})

		expect(result.state).toBe('skipped')
	})
})
