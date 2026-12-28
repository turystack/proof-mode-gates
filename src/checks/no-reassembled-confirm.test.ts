import { describe, expect, it } from 'vitest'

import {
	namesDestructiveAction,
	noReassembledConfirm,
} from '@/checks/scoped.js'

const run = (source: string) =>
	noReassembledConfirm.run({
		changed: [],
		files: [
			'src/orders/archive.tsx',
		],
		read: async () => source,
		workingDirectory: '/virtual',
	})

describe('COM-8 · gate:no-reassembled-confirm', () => {
	it('passes a destructive dialog that renders ActionImpact, the composed confirmation', async () => {
		const result = await run(
			'import { ActionImpact } from \'@turystack/react-ui\'\n<Modal open={open}>…</Modal>\n<ActionImpact action="delete" impact={impact} onConfirm={remove} />',
		)

		expect(result.state).toBe('pass')
	})

	it('still refuses a dialog reassembled by hand', async () => {
		const result = await run(
			'<Modal>\n  <h2>Delete project</h2>\n  <button>delete</button>\n</Modal>',
		)

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.rule).toBe('COM-8')
	})

	it('passes a form dialog whose only way out is a Cancel button (the password-setting shape)', async () => {
		const result = await run(
			"import { Button, Form, Modal } from '@turystack/react-ui'\n\nfunction PasswordForm({ onCancel, onChanged }: PasswordFormProps) {\n  return (\n    <Form onSubmit={onChanged}>\n      <Button onClick={onCancel} variant=\"ghost\">\n        {t('cancel')}\n      </Button>\n      <Button type=\"submit\">{t('submit')}</Button>\n    </Form>\n  )\n}\n\nexport function PasswordSetting() {\n  return (\n    <Modal onChange={dialog.set} open={dialog.on}>\n      <Modal.Body>\n        <PasswordForm onCancel={dialog.off} onChanged={handleChanged} />\n      </Modal.Body>\n    </Modal>\n  )\n}",
		)

		expect(result.violations).toEqual([])
		expect(result.state).toBe('skipped')
	})

	it('does not read the destructive word in a comment', async () => {
		const result = await run(
			"// Renaming never deletes: delete lives on the row's own menu.\n/* remove is not offered here */\n<Modal open={open}>\n  <RenameForm />\n</Modal>",
		)

		expect(result.state).toBe('skipped')
	})

	it('still refuses a hand-built dialog that cancels something', async () => {
		const result = await run(
			'<Modal open={open}>\n  <h2>Cancel subscription</h2>\n  <Button onClick={close}>Keep it</Button>\n  <Button onClick={cancelSubscription} variant="destructive">Confirm</Button>\n</Modal>',
		)

		expect(result.state).toBe('fail')
		expect(result.violations[0]?.rule).toBe('COM-8')
	})

	it.each([
		[
			"{t('cancel')}",
			false,
		],
		[
			'onCancel={dialog.off}',
			false,
		],
		[
			'<Button>Cancel</Button>',
			false,
		],
		[
			'<Button>Cancelar</Button>',
			false,
		],
		[
			'cancel: CANCEL,',
			false,
		],
		[
			"status === 'cancelled'",
			false,
		],
		[
			'Cancel order',
			true,
		],
		[
			'Cancelar pedido',
			true,
		],
		[
			'cancelSubscription()',
			true,
		],
		[
			"t('cancel-plan')",
			true,
		],
		[
			"t('delete')",
			true,
		],
		[
			'<Button>Remove</Button>',
			true,
		],
		[
			'revoke(session)',
			true,
		],
	])('%s names a destructive action: %s', (text, expected) => {
		expect(namesDestructiveAction(text)).toBe(expected)
	})
})
