import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	componentFile,
	expressionEnd,
	hasAttribute,
	openingTags,
	textAttribute,
} from '@/checks/jsx-tags.js'

const namesIn = (code: string) => openingTags(code).map(({ name }) => name)

describe('the opening tags of a component', () => {
	it('reads each component with its attributes, and never a type argument or an HTML element', () => {
		const code =
			'const [order] = useState<Order>()\nreturn <Card.Header title={a > b}><div><Icon /></div></Card.Header>'

		expect(namesIn(code)).toEqual([
			'Card.Header',
			'Icon',
		])
		expect(openingTags(code)[0]?.attributes).toBe('<Card.Header title={a > b}')
	})

	it('goes past the type arguments of a generic component, nested and with an arrow', () => {
		const code =
			'<Select<Map<string, Order>, (order: Order) => string> value={order} />'
		const [tag] = openingTags(code)

		expect(tag?.attributes).toBe('<Select value={order} /')
		expect(tag?.end).toBe(code.length - 1)
	})

	it('reads no tag that never ends', () => {
		expect(namesIn('<Select<Order value={order}')).toEqual([])
		expect(namesIn('<Select value={order')).toEqual([])
	})

	it('keeps to the names and to the range asked for', () => {
		const code = '<Card /><Button /><Card />'

		expect(
			openingTags(
				code,
				new Set([
					'Card',
				]),
			).map(({ open }) => open),
		).toEqual([
			0,
			18,
		])
		expect(openingTags(code, undefined, 1, 18).map(({ name }) => name)).toEqual(
			[
				'Button',
			],
		)
	})

	it('tells a spread of props, where an absent attribute proves nothing', () => {
		expect(
			openingTags('<Card {...props} /><Card id={id} />').map(
				({ spread }) => spread,
			),
		).toEqual([
			true,
			false,
		])
	})
})

describe('the attributes of a tag', () => {
	const source =
		'<Button leftSection={<Icon size="sm" />} disabled variant="link" />'
	const [tag] = openingTags(source)

	it('reads its own, never one of an element inside a prop', () => {
		expect(tag && hasAttribute(tag, 'disabled')).toBe(true)
		expect(tag && hasAttribute(tag, 'variant')).toBe(true)
		expect(tag && hasAttribute(tag, 'size')).toBe(false)
	})

	it('reads one written as plain text, and none that is absent', () => {
		expect(tag && textAttribute(source, tag, 'variant')).toBe('link')
		expect(tag && textAttribute(source, tag, 'href')).toBeUndefined()
	})
})

describe('where an expression ends', () => {
	it.each([
		[
			'a top-level comma, past the brackets',
			'call(a, b), next',
			'call(a, b)',
		],
		[
			'the bracket around it',
			'order.name)',
			'order.name',
		],
		[
			'the end of the code',
			'order.name',
			'order.name',
		],
		[
			'the end of the code, when a bracket never closes',
			'call(a, b',
			'call(a, b',
		],
	])('at %s', (_, code, expression) => {
		expect(code.slice(0, expressionEnd(code, 0))).toBe(expression)
	})
})

describe('the file a component is written in', () => {
	const SCREEN = 'apps/console/src/features/order/order-list.tsx'
	const find = (files: string[], file = SCREEN, name = 'OrderCard') => {
		const context: CheckContext = {
			changed: [],
			files,
			read: async () => '',
			workingDirectory: '/virtual',
		}

		return componentFile(context, file, name)
	}

	it('is the one of the same app, before a package', () => {
		expect(
			find([
				'apps/portal/src/order-card.tsx',
				'packages/web-ui/src/order-card.tsx',
				'apps/console/src/features/order/order-card.tsx',
			]),
		).toBe('apps/console/src/features/order/order-card.tsx')
	})

	it('is the one of a package when the app has none, never another app’s', () => {
		expect(
			find([
				'apps/portal/src/order-card.tsx',
				'packages/web-ui/src/order-card.tsx',
			]),
		).toBe('packages/web-ui/src/order-card.tsx')
		expect(
			find([
				'apps/portal/src/order-card.tsx',
			]),
		).toBeUndefined()
	})

	it('is unknown when two files answer to the name', () => {
		expect(
			find([
				'apps/console/src/a/order-card.tsx',
				'apps/console/src/b/order-card.tsx',
			]),
		).toBeUndefined()
	})

	it('is looked for in the whole tree from a file outside apps and packages', () => {
		expect(
			find(
				[
					'src/ui/order-card.tsx',
				],
				'src/routes/orders.tsx',
			),
		).toBe('src/ui/order-card.tsx')
	})
})
