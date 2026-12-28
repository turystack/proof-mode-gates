import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import { runChecks } from '@/checks/registry.js'
import {
	buttonIcon,
	forbiddenCopy,
	impactKindNamed,
	noneIsASwitch,
	rowActionInMenu,
	wrappedPrimitive,
} from '@/checks/screen-composition.js'
import { noReadPerItem, noSelfRefetch } from '@/checks/screen-reads.js'

type Project = Record<string, string>

const CARD =
	'apps/console/src/features/order/components/order-card/order-card.tsx'
const LIST =
	'apps/console/src/features/order/components/order-list/order-list.tsx'
const PT = 'apps/console/src/i18n/pt-br/app/index.ts'

function contextOf(files: Project): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		read: async (file) => files[file] ?? '',
		workingDirectory: '/virtual',
	}
}

const interfaceOf = (declared: unknown): Project => ({
	'package.json': JSON.stringify({
		turystack: {
			interface: declared,
		},
	}),
})

async function found(check: Check, files: Project): Promise<string[]> {
	const result = await check.run(contextOf(files))

	expect([
		'pass',
		'skipped',
		'warn',
	]).toContain(result.state)

	return result.violations.map(({ file, message }) => `${file}: ${message}`)
}

describe('no-read-per-item', () => {
	const ITEMS = `return (
  <Flex>
    {orders.map((order) => (
      <OrderCard id={order.order_id} key={order.order_id} />
    ))}
  </Flex>
)`
	const reading = `import { getOrderQueryOptions } from '@/~sdk/hooks'
export function OrderCard({ id }: OrderCardProps) {
  const { data } = useQuery(getOrderQueryOptions(id))
  return <Card>{data?.name}</Card>
}`

	it('warns on one query per row', async () => {
		const result = await noReadPerItem.run(
			contextOf({
				[LIST]: `import { getOrderQueryOptions } from '@/~sdk/hooks'
const lines = useQueries({ queries: rows.map(({ id }) => ({ ...getOrderQueryOptions(id) })) })`,
			}),
		)

		expect(result.state).toBe('warn')
		expect(result.violations).toHaveLength(1)
		expect(result.violations[0]).toMatchObject({
			line: 2,
			rule: 'API-12',
		})
	})

	it('names a request of the client inside a map, and leaves options and constants alone', async () => {
		expect(
			await found(noReadPerItem, {
				[LIST]: `import { getOrder, getOrderQueryKey } from '@/~sdk/clients'
const all = await Promise.all(ids.map((id) => getOrder(id)))
const keys = ids.map((id) => getOrderQueryKey(id))
const fixed = await Promise.all(KINDS.map((kind) => getOrder(kind)))
const parallel = useQueries({ queries: [first, second] })`,
			}),
		).toEqual([
			expect.stringContaining('getOrder() runs once per row'),
		])
	})

	it.each([
		[
			'a map',
			ITEMS,
		],
		[
			'renderItem',
			'return <List renderItem={(order) => <OrderCard id={order.order_id} />} />',
		],
		[
			'a named renderer',
			'function renderOrder(order: Order) {\n  return <OrderCard id={order.order_id} />\n}\nreturn <List renderItem={renderOrder} />',
		],
		[
			'a column',
			"const columns = [{ key: 'name', selector: (order) => <OrderCard id={order.order_id} />, width: 80 }]",
		],
	])('names the component that reads by itself in %s', async (_, body) => {
		expect(
			await found(noReadPerItem, {
				[CARD]: reading,
				[LIST]: body,
			}),
		).toEqual([
			expect.stringContaining('getOrderQueryOptions in'),
		])
	})

	it.each([
		[
			'waits to be opened',
			reading.replace(
				'useQuery(getOrderQueryOptions(id))',
				'useQuery({ ...getOrderQueryOptions(id), enabled: open })',
			),
		],
		[
			'asks the same for every row',
			"import { useGetProfile, useListPlans } from '@/~sdk/hooks'\nuseGetProfile()\nuseListPlans(PLANS_QUERY)",
		],
		[
			'reads nothing',
			'export const OrderCard = ({ order }: OrderCardProps) => <Card>{order.name}</Card>',
		],
	])('passes an item that %s', async (_, card) => {
		expect(
			await found(noReadPerItem, {
				[CARD]: card,
				[LIST]: ITEMS,
			}),
		).toEqual([])
	})

	it('passes a set the code fixes, and a component it cannot place', async () => {
		expect(
			await found(noReadPerItem, {
				[CARD]: reading,
				[LIST]: `return (
  <Flex>
    {STATUSES.map((status) => (
      <OrderCard id={status} />
    ))}
    {rows.map((row) => (
      <Unknown id={row.id} />
    ))}
  </Flex>
)`,
			}),
		).toEqual([])
	})

	it('honours a declared exception, counts it, and reports one it cannot honour', async () => {
		const files = {
			[LIST]:
				'const lines = useQueries({ queries: rows.map((row) => optionsOf(row)) })',
		}
		const kept = await noReadPerItem.run(
			contextOf({
				...files,
				...interfaceOf({
					exceptions: [
						{
							gates: [
								'no-read-per-item',
							],
							path: 'apps/console/src/features/order',
							reason: 'a signed address, asked when the photo opens',
						},
					],
				}),
			}),
		)

		expect(kept.state).toBe('pass')
		expect(kept.summary).toContain('1 kept by turystack.interface.exceptions')

		expect(
			await found(noReadPerItem, {
				...files,
				...interfaceOf({
					exceptions: [
						{
							gates: [
								'no-read-per-item',
							],
							path: 'apps/console/src/features/order',
						},
						{
							gates: [
								'no-read-per-item',
							],
							path: 'apps/console/src/features/ord',
							reason: 'moved',
						},
					],
				}),
			}),
		).toEqual([
			expect.stringContaining('is not honoured'),
			expect.stringContaining('no file answers to'),
			expect.stringContaining('useQueries asks once per row'),
		])
	})
})

describe('no-self-refetch', () => {
	it('names a timer with no end and a refetch on focus or on reconnect, never a poll that ends', async () => {
		expect(
			await found(noSelfRefetch, {
				[LIST]: `const a = { refetchInterval: 30_000 }
const b = { refetchOnWindowFocus: 'always' }
const c = { refetchInterval: ({ state }) => isRunning(state.data) ? 2000 : false }
const d = { refetchOnReconnect: false, refetchOnWindowFocus: false }
const e = { refetchOnReconnect: true }
type Options = { refetchInterval: number }`,
			}),
		).toEqual([
			expect.stringContaining('refetchInterval with no end'),
			expect.stringContaining('refetchOnWindowFocus at a call site'),
			expect.stringContaining('refetchOnReconnect at a call site'),
		])
	})
})

describe('row-action-in-menu', () => {
	it('names a control in a data column, written there or in the component it draws', async () => {
		expect(
			await found(rowActionInMenu, {
				[CARD]:
					'export const OrderCard = () => <Flex><Switch checked={on} /></Flex>',
				[LIST]: `const columns: TableColumns<Order> = [
  { key: 'pay', selector: (row) => <Button onClick={() => pay(row)}>{t('pay')}</Button> },
  { key: 'shown', selector: (row) => <OrderCard order={row} /> },
]`,
			}),
		).toEqual([
			expect.stringContaining('<Button> in a data column'),
			expect.stringContaining('<OrderCard> draws a <Switch>'),
		])
	})

	it('passes a link, the menu column, a surface’s own buttons and a list that is no table', async () => {
		expect(
			await found(rowActionInMenu, {
				[CARD]:
					'return <Popover><Button onClick={go}>{t("go")}</Button></Popover>',
				[LIST]: `const actions = useRowActionsColumn<Order>((row) => <ActionMenu actions={actionsOf(row)} />)
const columns: TableColumns<Order> = [
  { key: 'a', selector: (row) => <Button href={row.url} leftSection={<Icon />}>{row.name}</Button> },
  { key: 'b', selector: (row) => <Button variant="link">{row.name}</Button> },
  { key: 'c', selector: (row) => <OrderCard order={row} /> },
  actions,
]
return <Flex><Button onClick={add}>{t('add')}</Button></Flex>`,
				'apps/console/src/features/order/components/order-picker/order-picker.tsx':
					'const options = { selector: (row) => <Button onClick={pick}>x</Button> }',
			}),
		).toEqual([])
	})
})

describe('impact-kind-named', () => {
	it('names an impact with no words for its kinds, or whose last answer is none', async () => {
		expect(
			await found(impactKindNamed, {
				[CARD]: 'return <ActionImpact action="delete" impact={impact} />',
				[LIST]: `function kindLabel(kind: string, count: number) {
  switch (kind) {
    case 'team':
      return t('kinds.team', { count })
    default:
      return undefined
  }
}
return <ActionImpact action="delete" impact={impact} kindLabel={kindLabel} />`,
			}),
		).toEqual([
			expect.stringContaining('with no kindLabel'),
			expect.stringContaining('kindLabel answers no words'),
		])
	})

	it('passes a general word, a label handed down and a spread', async () => {
		expect(
			await found(impactKindNamed, {
				[LIST]: `function kindLabel(kind: string, count: number) {
  return isKind(kind) ? t(kind, { count }) : t('records', { count })
}
return <><ActionImpact kindLabel={kindLabel} /><ActionImpact kindLabel={labels.kindOf} /><ActionImpact {...props} /></>`,
			}),
		).toEqual([])
	})

	it('has nothing to read in react-ui itself', async () => {
		const result = await impactKindNamed.run(
			contextOf({
				'package.json': '{"name":"@turystack/react-ui"}',
				[LIST]: 'return <ActionImpact impact={impact} />',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('none-is-a-switch', () => {
	it.each([
		'Deixe em branco para não ter limite.',
		'Leave it blank for no limit',
		'Déjalo vacío si no hay límite',
		'Laissez ce champ vide pour aucune limite',
		'Leer lassen für kein Limit',
	])('names %s', async (text) => {
		expect(
			await found(noneIsASwitch, {
				[PT]: `export default { hint: '${text}' } as const`,
			}),
		).toHaveLength(1)
	})

	it.each([
		'Não deixe o nome em branco',
		'Nenhum pedido ainda',
		'Do not leave the name empty',
		'Leave the organization',
		'O carrinho está vazio',
		'Informe os dois, ou deixe os dois vazios.',
		'Enter both, or leave both empty.',
		'Geben Sie beides an oder lassen Sie beides leer.',
	])('passes %s', async (text) => {
		expect(
			await found(noneIsASwitch, {
				[PT]: `export default { text: '${text}' } as const`,
			}),
		).toEqual([])
	})
})

describe('what one product decided', () => {
	const files = {
		[LIST]: `import { ActionImpact, Button, type ActionImpactData } from '@turystack/react-ui'
return <><Button onClick={save}>{t('save')}</Button><Button leftSection={<PlusIcon />}>{t('add')}</Button><Button size="icon-sm" ariaLabel={t('more')}><Icon /></Button><Button {...props} /></>`,
		[PT]: "import type en from 'stripe'\nexport default { 'stripe': 'Pago pela Stripe', other: 'Listras stripes', atStripe: 'Em processamento' } as const",
	}

	it('reads nothing without the declaration', async () => {
		for (const check of [
			buttonIcon,
			forbiddenCopy,
			wrappedPrimitive,
		]) {
			expect((await check.run(contextOf(files))).state).toBe('skipped')
		}
	})

	it('holds the screens to what was declared', async () => {
		const project = {
			...files,
			...interfaceOf({
				buttonIcon: true,
				forbiddenCopy: [
					'Stripe',
				],
				wrappedPrimitives: [
					{
						name: 'ActionImpact',
						owner: 'apps/console/src/ui/action-confirm',
						use: 'ActionConfirm',
					},
					{
						name: 'ActionImpact',
						owner: 'apps/backoffice/src/ui/action-confirm',
						use: 'ActionConfirm',
					},
				],
			}),
			'apps/backoffice/src/ui/action-confirm/action-confirm.tsx':
				"import { ActionImpact } from '@turystack/react-ui'",
			'apps/console/src/ui/action-confirm/action-confirm.tsx':
				"import { ActionImpact } from '@turystack/react-ui'",
		}

		expect(await found(buttonIcon, project)).toEqual([
			expect.stringContaining('<Button> with no leftSection'),
		])
		expect(await found(forbiddenCopy, project)).toEqual([
			expect.stringContaining('the text says "Stripe"'),
		])
		expect(await found(wrappedPrimitive, project)).toEqual([
			expect.stringContaining('this product renders ActionConfirm'),
		])
	})

	it('reports a declaration it cannot honour, to the gate it concerns', async () => {
		const project = {
			...files,
			...interfaceOf({
				exceptions: 'none',
				forbiddenCopy: [
					'',
				],
				wrappedPrimitives: [
					{
						name: 'ActionImpact',
					},
				],
			}),
		}

		expect(await found(forbiddenCopy, project)).toEqual([
			expect.stringContaining('is no word'),
			expect.stringContaining('exceptions is not a list'),
		])
		expect(await found(wrappedPrimitive, project)).toEqual([
			expect.stringContaining('is not honoured'),
			expect.stringContaining('exceptions is not a list'),
		])
	})

	it('reads no declaration from a manifest it cannot parse', async () => {
		expect(
			await found(forbiddenCopy, {
				...files,
				'package.json': '{ not json',
			}),
		).toEqual([])
	})
})

describe('the registry', () => {
	it('answers to every gate of this family', async () => {
		const ids = [
			'button-icon',
			'forbidden-copy',
			'impact-kind-named',
			'no-read-per-item',
			'no-self-refetch',
			'none-is-a-switch',
			'row-action-in-menu',
			'wrapped-primitive',
		]
		const results = await runChecks(contextOf({}), ids)

		expect(results.map(({ id }) => id)).toEqual(ids)
		expect(results.every(({ state }) => state === 'skipped')).toBe(true)
	})
})
