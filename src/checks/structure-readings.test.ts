import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import { aclCoverage } from '@/checks/acl-coverage.js'
import { schemaMetadata } from '@/checks/backend-structure.js'
import { barrelShape } from '@/checks/barrel-shape.js'
import { mutationInvalidates } from '@/checks/contracts.js'
import { contextRecorded, noBypass } from '@/checks/delivery.js'
import {
	bundleBudget,
	isRouteFileName,
	kebabCase,
	noDuplicatePrimitive,
	routeSplitting,
} from '@/checks/frontend-structure.js'
import { correlation } from '@/checks/observability.js'
import { reactUiFolder } from '@/checks/project-root.js'
import { CHECKS } from '@/checks/registry.js'
import { noParallelContract } from '@/checks/scoped.js'
import { resolvedMembers, typeDeclarations } from '@/checks/source.js'
import { testBindings } from '@/checks/test-bindings.js'
import { sharedHarness, sharedSetup, testLevels } from '@/checks/testing.js'

// turystack-proof:pattern-data — the projects below hold deliberate violations, so each reading can be proved on both sides.

/**
 * Each check here once misread a freshly generated project: it flagged what
 * the skills prescribe. The fixture pairs in `fixtures.test.ts` prove each
 * still fires; these pin the exact reading — which file, which law, which
 * state — so a fix that went too far (a blanket exemption) fails here.
 */

type Project = Record<string, string>

function contextOf(files: Project): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

async function run(check: Check, files: Project) {
	return check.run(contextOf(files))
}

const REACT_UI_TYPES: Project = {
	'node_modules/@turystack/react-ui/dist/components/alert/alert.types.d.ts':
		'export type AlertProps = {\n    /** Tone. */\n    tone?: AlertTone;\n    title?: string;\n    children?: React.ReactNode;\n};',
	'node_modules/@turystack/react-ui/dist/components/button/button.types.d.ts':
		'export type ButtonProps = {\n    children?: React.ReactNode;\n    disabled?: boolean;\n    loading?: boolean;\n    onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;\n    variant?: ButtonVariant;\n};',
	'node_modules/@turystack/react-ui/dist/components/card/card.types.d.ts':
		'export type CardProps = {\n    children: React.ReactNode;\n    padding?: CardPadding;\n};',
	'node_modules/@turystack/react-ui/dist/components/empty-state/empty-state.types.d.ts':
		'export type EmptyStateProps = {\n    action?: React.ReactNode;\n    bordered?: EmptyStateBordered;\n    description?: string;\n    title: string;\n};',
	'node_modules/@turystack/react-ui/dist/components/form/form.types.d.ts':
		'export type FormProps = {\n    children: React.ReactNode;\n    onSubmit: (event: React.FormEvent) => void;\n};',
	'node_modules/@turystack/react-ui/dist/components/input/input.types.d.ts':
		'export type InputProps = {\n    disabled?: boolean;\n    onChange?: (value: string) => void;\n    placeholder?: string;\n    value?: string;\n};',
	'node_modules/@turystack/react-ui/dist/components/typography/typography.types.d.ts':
		'export type TypographyProps = {\n    children: React.ReactNode;\n    variant?: TypographyVariant;\n};',
}

const CATALOGUE =
	"export * from './components/button';\nexport * from './components/card';\nexport * from './components/empty-state';\n"

describe('barrel-shape · TXT-1 dictionaries are not barrels', () => {
	it('reads nothing under src/i18n/ and still reads a components barrel', async () => {
		const result = await run(barrelShape, {
			'apps/web/src/components/index.ts':
				"export * from './button'\nexport const SIZE = 'md'\n",
			'apps/web/src/i18n/en/index.ts':
				"import users from './users'\nexport default { users } as const\n",
			'apps/web/src/i18n/en/users/index.ts':
				"export default { title: 'Users' } as const\n",
		})

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'apps/web/src/components/index.ts',
		])
	})

	it('does not spare an i18n-looking folder outside src/', async () => {
		const result = await run(barrelShape, {
			'packages/i18n/index.ts': 'export const locales = []\n',
		})

		expect(result.state).toBe('fail')
	})
})

describe('kebab-case · the file-route grammar under routes/', () => {
	it.each([
		'__root.tsx',
		'index.tsx',
		'route.tsx',
		'_app.tsx',
		'_auth-shell.tsx',
		'$.tsx',
		'$orderId.tsx',
		'orders.$orderId.edit.tsx',
		'(marketing).tsx',
		'(public-site).about.tsx',
		'-profile.test.tsx',
		'-user-session-list.test.tsx',
		'-$orderId.test.tsx',
	])('accepts %s', (name) => {
		expect(isRouteFileName(name)).toBe(true)
	})

	it.each([
		'UserList.tsx',
		'orders.$OrderId.tsx',
		'(Marketing).tsx',
		'_App.tsx',
		'___root.tsx',
		'user_list.tsx',
		'-Profile.test.tsx',
		'--profile.test.tsx',
		'-$OrderId.test.tsx',
		'-order_id.test.tsx',
	])('refuses %s', (name) => {
		expect(isRouteFileName(name)).toBe(false)
	})

	it('applies the grammar only under routes/', async () => {
		const result = await run(kebabCase, {
			'apps/web/src/components/__root.tsx': 'export {}',
			'apps/web/src/routes/__root.tsx': 'export {}',
			'apps/web/src/routes/UserList.tsx': 'export {}',
		})

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'apps/web/src/components/__root.tsx',
			'apps/web/src/routes/UserList.tsx',
		])
	})
})

describe('no-bypass · generated files carry the generator’s pragmas', () => {
	it('skips a generated file that carries its generator’s header, and counts it', async () => {
		const result = await run(noBypass, {
			'apps/web/src/~sdk/users.ts':
				'// Generated by @turystack/openapi-sdk from openapi.json. Do not edit.\n// @ts-nocheck\n',
			'apps/web/src/api/http-client.ts':
				'// biome-ignore lint/suspicious/noExplicitAny: x\nconst a: any = 1',
			'apps/web/src/routeTree.gen.ts':
				'/* eslint-disable */\n// @ts-nocheck\n// This file was automatically generated by TanStack Router.\n',
		})

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'apps/web/src/api/http-client.ts',
		])
		expect(result.summary).toContain('2 generated')
	})

	it('reads a generated-looking file without the header as a hand file', async () => {
		const result = await run(noBypass, {
			'apps/web/src/~sdk/users.ts': '// @ts-nocheck\n',
			'apps/web/src/hand.gen.ts': '// @ts-nocheck\nexport {}\n',
			'apps/web/src/routeTree.gen.ts': '/* eslint-disable */\n// @ts-nocheck\n',
		})

		expect(result.violations.map((violation) => violation.file).sort()).toEqual(
			[
				'apps/web/src/hand.gen.ts',
				'apps/web/src/routeTree.gen.ts',
				'apps/web/src/routeTree.gen.ts',
				'apps/web/src/~sdk/users.ts',
			],
		)
	})
})

describe('no-duplicate-primitive · USO-5 against the installed catalogue', () => {
	it('reads the catalogue from the component’s own package first', async () => {
		const result = await run(noDuplicatePrimitive, {
			'apps/web/node_modules/@turystack/react-ui/dist/index.d.ts': CATALOGUE,
			'apps/web/package.json': '{"name":"@acme/web"}',
			'apps/web/src/features/orders/components/order-card/order-card.tsx':
				"import { Card } from '@turystack/react-ui'",
			'apps/web/src/ui/card/card.tsx': 'export function Card() {}',
			'package.json': '{"name":"acme"}',
		})

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'apps/web/src/ui/card/card.tsx',
		])
		expect(result.state).toBe('fail')
	})

	it('flags packages/web-ui duplicates through the root catalogue, its whole tree read', async () => {
		const result = await run(noDuplicatePrimitive, {
			'node_modules/@turystack/react-ui/dist/index.d.ts': CATALOGUE,
			'package.json': '{"name":"acme"}',
			'packages/web-ui/src/features/account/components/empty-state/empty-state.tsx':
				'export {}',
			'packages/web-ui/src/layouts/empty-state/empty-state.tsx': 'export {}',
			'packages/web-ui/src/ui/empty-state/empty-state.tsx': 'export {}',
			'packages/web-ui/src/ui/unavailable/unavailable.tsx': 'export {}',
		})

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'packages/web-ui/src/features/account/components/empty-state/empty-state.tsx',
			'packages/web-ui/src/layouts/empty-state/empty-state.tsx',
			'packages/web-ui/src/ui/empty-state/empty-state.tsx',
		])
	})

	it('judges packages/web-ui through any workspace package that has react-ui installed', async () => {
		const result = await run(noDuplicatePrimitive, {
			'apps/web/node_modules/@turystack/react-ui/dist/index.d.ts': CATALOGUE,
			'apps/web/package.json': '{"name":"@acme/web"}',
			'package.json': '{"name":"acme"}',
			'packages/web-ui/package.json': '{"name":"@acme/web-ui"}',
			'packages/web-ui/src/ui/button/button.tsx': 'export function Button() {}',
		})

		expect(result.state).toBe('fail')
		expect(result.violations.map((violation) => violation.file)).toEqual([
			'packages/web-ui/src/ui/button/button.tsx',
		])
	})

	it('is skipped — never pass — when no catalogue is installed', async () => {
		const result = await run(noDuplicatePrimitive, {
			'package.json': '{"name":"acme"}',
			'src/ui/button/button.tsx': 'export {}',
		})

		expect(result.state).toBe('skipped')
		expect(result.summary).toContain('catalogue is not installed')
	})

	it('is skipped inside @turystack/react-ui itself', async () => {
		const result = await run(noDuplicatePrimitive, {
			'package.json': '{"name":"@turystack/react-ui"}',
			'src/components/button/button.tsx': 'export {}',
		})

		expect(result.state).toBe('skipped')
	})
})

describe('typeDeclarations · the members a Props type writes itself', () => {
	it.each([
		[
			'type AProps = {\n  value?: string\n  onChange(value: string): void\n  tone:\n    | "a"\n    | "b"\n  "aria-label": string\n  nested: { inner: string }\n}',
			[
				'value',
				'onChange',
				'tone',
				'aria-label',
				'nested',
			],
		],
		[
			'export type TuryProviderProps = PropsWithChildren<{\n    locale?: string;\n    theme?: Theme;\n}>;',
			[
				'locale',
				'theme',
			],
		],
		[
			"type BProps = Omit<InputProps, 'x'> & { extra: number }",
			[
				'extra',
			],
		],
		[
			'interface CProps extends Base {\n  label: string;\n  render: (props: { open: boolean }) => void;\n}',
			[
				'label',
				'render',
			],
		],
		[
			'type DProps = (props: { open: boolean }) => void',
			[],
		],
	])('%s', (source, names) => {
		expect(
			typeDeclarations(source)[0].members.map((member) => member.name),
		).toEqual(names)
	})
})

describe('no-parallel-contract · a member the primitive declares, retyped by hand', () => {
	const scenario6 =
		"import { Input, Typography } from '@turystack/react-ui'\n\nexport function ProductNameInput({ value, onChange }: ProductNameInputProps) {\n  return <><Input value={value} onChange={onChange} /><Typography /></>\n}"
	const tsx =
		'src/features/products/components/product-name-input/product-name-input.tsx'
	const types =
		'src/features/products/components/product-name-input/product-name-input.types.ts'

	it('fails Scenario 6 with value/onChange typed by hand beside Input', async () => {
		const result = await run(noParallelContract, {
			...REACT_UI_TYPES,
			[tsx]: `type ProductNameInputProps = {\n  value: string\n  onChange: (value: string) => void\n  excludeProductId?: string\n}\n${scenario6}`,
		})

		expect(result.violations.map((violation) => violation.line)).toEqual([
			2,
			3,
		])
		expect(result.violations[0].message).toContain(
			'ProductNameInputProps.value',
		)
	})

	it('leaves a prop the component translates, or types with a name of the product', async () => {
		const result = await run(noParallelContract, {
			...REACT_UI_TYPES,
			[tsx]: `import { Input } from '@turystack/react-ui'\n\ntype ProductNameInputProps = {\n  value: ProductName\n  onChange: (value: string) => void\n}\nexport function ProductNameInput({ value, onChange }: ProductNameInputProps) {\n  return <Input value={value} onChange={(next) => onChange(next.trim())} />\n}`,
		})

		expect(result.violations).toEqual([])
	})

	it('passes the same contract derived with Omit, in the sibling .types.ts', async () => {
		const result = await run(noParallelContract, {
			...REACT_UI_TYPES,
			[tsx]: scenario6,
			[types]:
				"import type { InputProps } from '@turystack/react-ui'\nexport type ProductNameInputProps = Omit<InputProps, 'placeholder'> & {\n  excludeProductId?: string\n}",
		})

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('reads the hand-typed member from the sibling .types.ts', async () => {
		const result = await run(noParallelContract, {
			...REACT_UI_TYPES,
			[tsx]: scenario6,
			[types]: 'export type ProductNameInputProps = {\n  value?: string\n}',
		})

		expect(result.violations.map((violation) => violation.file)).toEqual([
			types,
		])
	})

	it('accepts an indexed access of the primitive’s Props', async () => {
		const result = await run(noParallelContract, {
			...REACT_UI_TYPES,
			[tsx]: `type ProductNameInputProps = {\n  value: InputProps['value']\n}\n${scenario6}`,
		})

		expect(result.violations).toEqual([])
	})

	it('fails a *-screen that types disabled by hand beside Button', async () => {
		const result = await run(noParallelContract, {
			...REACT_UI_TYPES,
			'src/features/profile/components/profile-screen/profile-screen.tsx':
				"import { Button, Card } from '@turystack/react-ui'\ntype ProfileScreenProps = {\n  onSave: () => void\n  disabled?: boolean\n}",
		})

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining('ProfileScreenProps.disabled'),
		])
	})

	it('passes a screen whose own contract retypes nothing, and children', async () => {
		const result = await run(noParallelContract, {
			...REACT_UI_TYPES,
			'src/features/sign-in/components/sign-in-screen/sign-in-screen.tsx':
				"import { Alert, Button, Card, Form } from '@turystack/react-ui'\ntype SignInScreenProps = { onSignedIn: () => void; tx: string }",
			'src/layouts/root-layout/root-layout.tsx':
				"import { Card } from '@turystack/react-ui'\ntype RootLayoutProps = { children: ReactNode }",
		})

		expect(result.violations).toEqual([])
	})

	it('fails Unavailable { title, reason } beside EmptyState', async () => {
		const result = await run(noParallelContract, {
			...REACT_UI_TYPES,
			'apps/web/src/ui/unavailable/unavailable.tsx':
				"import { EmptyState } from '@turystack/react-ui'\ntype UnavailableProps = { title: string; reason: string }",
		})

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining('UnavailableProps.title'),
		])
	})

	it('fails — never passes — when the primitive’s types cannot be read', async () => {
		const result = await run(noParallelContract, {
			'src/features/sign-in/components/sign-in-screen/sign-in-screen.tsx':
				"import { Card } from '@turystack/react-ui'\ntype SignInScreenProps = { onSignedIn: () => void }",
		})

		expect(result.state).toBe('fail')
		expect(result.violations[0].message).toContain('cannot be read')
	})

	it('reads the types installed in any workspace package', async () => {
		const result = await run(noParallelContract, {
			'apps/web/node_modules/@turystack/react-ui/dist/components/empty-state/empty-state.types.d.ts':
				REACT_UI_TYPES[
					'node_modules/@turystack/react-ui/dist/components/empty-state/empty-state.types.d.ts'
				],
			'apps/web/package.json': '{}',
			'packages/web-ui/package.json': '{}',
			'packages/web-ui/src/ui/notice/notice.tsx':
				"import { EmptyState } from '@turystack/react-ui'\ntype NoticeProps = { description: string }",
		})

		expect(result.violations).toHaveLength(1)
	})
})

describe('route-splitting · judged per app', () => {
	const routes = (app: string) => ({
		[`${app}/src/routes/__root.tsx`]: 'export const Route = {}',
		[`${app}/src/routes/callback.tsx`]: 'export const Route = {}',
		[`${app}/src/routes/index.tsx`]: 'export const Route = {}',
	})

	it('fails the app without the flag even when another has it', async () => {
		const result = await run(routeSplitting, {
			...routes('apps/console'),
			...routes('apps/backoffice'),
			'apps/backoffice/vite.config.ts': 'tanstackRouter({ target: "react" })',
			'apps/console/vite.config.ts':
				'tanstackRouter({ target: "react", autoCodeSplitting: true })',
		})

		expect(result.state).toBe('fail')
		expect(result.violations.map((violation) => violation.file)).toEqual([
			'apps/backoffice/src/routes/__root.tsx',
		])
	})

	it('passes when every app splits', async () => {
		const result = await run(routeSplitting, {
			...routes('apps/console'),
			'apps/console/vite.config.ts':
				'tanstackRouter({ autoCodeSplitting: true })',
		})

		expect(result.state).toBe('pass')
	})
})

describe('bundle-budget · PRF-4 per bundled app', () => {
	it('fails the vite app without its own budget', async () => {
		const result = await run(bundleBudget, {
			'apps/backoffice/vite.config.ts': 'export default {}',
			'apps/console/.size-limit.json': '[]',
			'apps/console/vite.config.ts': 'export default {}',
		})

		expect(result.state).toBe('fail')
		expect(result.violations.map((violation) => violation.file)).toEqual([
			'apps/backoffice/package.json',
		])
		expect(result.violations[0].rule).toBe('PRF-4')
	})
})

describe('bundle-budget · a "size-limit" key in the app’s package.json', () => {
	it('counts the key, and an empty one does not', async () => {
		const result = await run(bundleBudget, {
			'apps/backoffice/package.json': '{"size-limit":[]}',
			'apps/backoffice/vite.config.ts': 'export default {}',
			'apps/console/package.json':
				'{"size-limit":[{"path":"dist/assets/*.js","limit":"250 kB"}]}',
			'apps/console/vite.config.ts': 'export default {}',
		})

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'apps/backoffice/package.json',
		])
	})
})

describe('route-splitting · the nearest vite.config owns the route, read from code', () => {
	const routes = (prefix: string) => ({
		[`${prefix}/a.tsx`]: 'export const Route = {}',
		[`${prefix}/b.tsx`]: 'export const Route = {}',
		[`${prefix}/c.tsx`]: 'export const Route = {}',
	})

	it('maps apps/w/src/app/routes to apps/w', async () => {
		const result = await run(routeSplitting, {
			...routes('apps/w/src/app/routes'),
			'apps/w/vite.config.ts': 'tanstackRouter({ autoCodeSplitting: true })',
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('apps/w:')
	})

	it('does not read a commented-out flag', async () => {
		const result = await run(routeSplitting, {
			...routes('apps/w/src/routes'),
			'apps/w/vite.config.ts':
				'tanstackRouter({\n  // autoCodeSplitting: true,\n  target: "react",\n})',
		})

		expect(result.state).toBe('fail')
	})
})

describe('correlation · Server.create establishes the id when context resolves', () => {
	const main =
		"import { Server } from '@turystack/nestjs-server'\nawait Server.create(AppModule, () => ({}))"

	it('fails when the app does not depend on @turystack/nestjs-context', async () => {
		const result = await run(correlation, {
			'apps/api/package.json':
				'{"devDependencies":{"@turystack/nestjs-context":"1"}}',
			'apps/api/src/main.ts': main,
		})

		expect(result.state).toBe('fail')
	})

	it('fails when the Server.create call is commented out', async () => {
		const result = await run(correlation, {
			'apps/api/package.json':
				'{"dependencies":{"@turystack/nestjs-context":"1"}}',
			'apps/api/src/main.ts':
				"import { Server } from '@turystack/nestjs-server'\n// await Server.create(AppModule, () => ({}))\n/* correlationId */\nawait NestFactory.create(AppModule)",
		})

		expect(result.state).toBe('fail')
	})

	it('fails when Server is not the nestjs-server one', async () => {
		const result = await run(correlation, {
			'apps/api/package.json':
				'{"dependencies":{"@turystack/nestjs-context":"1"}}',
			'apps/api/src/main.ts':
				"import { Server } from './server'\nawait Server.create(AppModule)",
		})

		expect(result.state).toBe('fail')
	})
})

describe('schema-metadata · per top-level field', () => {
	it('names the one field without metadata', async () => {
		const result = await run(schemaMetadata, {
			'src/orders/order.schema.ts':
				"export const orderSchema = z.object({\n  order_id: PrefixedIdSchema('ord').meta({ description: 'Order id' }),\n  status: orderStatusSchema,\n  items: z.array(orderItemSchema),\n  parent: orderIdentitySchema.nullable().optional(),\n  total: z.number(),\n  note: z.string().nullish(),\n})",
		})

		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining('orderSchema.total'),
			expect.stringContaining('orderSchema.note'),
		])
		expect(result.violations.map((violation) => violation.line)).toEqual([
			6,
			7,
		])
	})

	it('reads only the field’s own chain, and the description inside .meta()', async () => {
		const result = await run(schemaMetadata, {
			'src/orders/order.schema.ts':
				"export const orderSchema = z.object({\n  order_id: PrefixedIdSchema('ord').meta({ description: 'Order id', example: 'x' }),\n  tags: z.array(z.string().meta({ description: 'Tag' })),\n  address: z.object({ city: z.string().meta({ description: 'City' }) }),\n  code: z.string().transform((value) => value.trim().meta({ description: 'x' })),\n  empty: z.string().meta({}),\n  example_only: z.string().meta({ example: 'x' }),\n  legacy: z.string().describe('Legacy'),\n})",
		})

		expect(
			result.violations.map((violation) => [
				violation.message.split(' ')[0],
				violation.rule,
			]),
		).toEqual([
			[
				'orderSchema.tags',
				'SCH-4',
			],
			[
				'orderSchema.address',
				'SCH-4',
			],
			[
				'orderSchema.code',
				'SCH-4',
			],
			[
				'orderSchema.empty',
				'SCH-4',
			],
			[
				'orderSchema.example_only',
				'SCH-4',
			],
			[
				'orderSchema.legacy',
				'SCH-L4',
			],
		])
	})

	it('declares SCH-L4 among its laws', () => {
		expect(schemaMetadata.rules).toEqual([
			'SCH-4',
			'SCH-L4',
		])
	})
})

describe('acl-coverage · the whole decorator run of each route', () => {
	it('accepts @ACL written below @Route', async () => {
		const result = await run(aclCoverage, {
			'src/a.controller.ts':
				"class A {\n  @Route({ method: 'POST', path: '' })\n  @ACL('x')\n  async m() {}\n}",
		})

		expect(result.violations).toEqual([])
	})

	it('accepts a multi-line @ACL whose argument holds braces, above @Route', async () => {
		const result = await run(aclCoverage, {
			'src/a.controller.ts':
				"class A {\n  @ACL('x', (request) => ({\n    id: request.params.id,\n  }))\n  @Route({ method: 'POST', path: '' })\n  async m() {}\n}",
		})

		expect(result.violations).toEqual([])
	})

	it('does not borrow the next method’s @ACL', async () => {
		const result = await run(aclCoverage, {
			'src/a.controller.ts':
				"class A {\n  @Route({ method: 'POST', path: '' })\n  async open() {}\n\n  @ACL('x')\n  @Route({ method: 'DELETE', path: ':id' })\n  async guarded() {}\n}",
		})

		expect(result.violations.map((violation) => violation.line)).toEqual([
			2,
		])
	})

	it('refuses @Auth() alone on a mutating route', async () => {
		const result = await run(aclCoverage, {
			'src/a.controller.ts':
				"@Controller({ path: 'a' })\n@Auth()\nexport class A {\n  @Route({ method: 'PATCH', path: 'profile' })\n  @Auth()\n  async m() {}\n}",
		})

		expect(result.violations).toHaveLength(1)
	})

	it('does not accept a class-level @Public() for an unguarded route', async () => {
		const result = await run(aclCoverage, {
			'src/a.controller.ts':
				"@Controller({ path: 'a' })\n@Public()\nexport class A {\n  @Route({ method: 'DELETE', path: ':id' })\n  async remove() {}\n}",
		})

		expect(result.violations.map((violation) => violation.line)).toEqual([
			4,
		])
	})

	it('reads a per-route @Public() below @Route', async () => {
		const result = await run(aclCoverage, {
			'src/a.controller.ts':
				"export class A {\n  @Route({ method: 'POST', path: 'sign-in' })\n  @Public()\n  async signIn() {}\n}",
		})

		expect(result.violations).toEqual([])
	})
})

describe('test-bindings · the suite, the declared laws, and where primitives live', () => {
	it('reports the finding on the project, not on an unrelated test file', async () => {
		const result = await run(testBindings, {
			'apps/api/src/config.schema.test.ts': "it('x', () => {})",
			'apps/web/src/features/x/x-screen.tsx': 'export {}',
		})

		expect(
			new Set(result.violations.map((violation) => violation.file)),
		).toEqual(
			new Set([
				'.',
			]),
		)
	})

	it('does not owe primitive tests for a product’s feature components', async () => {
		const result = await run(testBindings, {
			'apps/web/src/features/x/components/x-screen/x-screen.tsx': 'export {}',
			'package.json': '{"name":"acme"}',
		})
		const tags = result.violations.map((violation) => violation.message)

		expect(tags.some((tag) => tag.includes('@compound-state'))).toBe(false)
		expect(tags.some((tag) => tag.includes('@state-exposed'))).toBe(false)
	})

	it('does not owe them for a primitive deriving from a stateless react-ui type', async () => {
		const empty =
			'node_modules/@turystack/react-ui/dist/components/empty-state/empty-state.types.d.ts'
		const projects: Project[] = [
			{
				[`apps/console/${empty}`]:
					'export type EmptyStateProps = { action?: React.ReactNode; bordered?: EmptyStateBordered; title: string; };',
				'apps/console/package.json': '{}',
				'apps/console/src/ui/unavailable/unavailable.tsx':
					"import { EmptyState, type EmptyStateProps } from '@turystack/react-ui'\nexport type UnavailableProps = Omit<EmptyStateProps, 'bordered'>",
			},
			{
				'apps/web/src/ui/badge-row/badge-row.types.ts':
					"import type { ButtonProps } from '@turystack/react-ui'\nexport type BadgeRowProps = Pick<ButtonProps, 'label' | 'tone'>",
			},
		]

		for (const files of projects) {
			const result = await run(testBindings, files)

			expect(
				result.violations.map((violation) => violation.rule),
			).not.toContain('PROP-4')
		}
	})

	it('does not owe them for a primitive that only mentions a react-ui Props type', async () => {
		const result = await run(testBindings, {
			'apps/web/src/ui/stat/stat.types.ts':
				"import type { CardProps } from '@turystack/react-ui'\nexport type StatProps = { value: string; tone: CardProps['tone'] }",
		})

		expect(result.violations.map((violation) => violation.rule)).not.toContain(
			'PROP-4',
		)
	})

	it("does not owe them for a feature component or a layout of packages/web-ui, the apps' tree", async () => {
		const result = await run(testBindings, {
			'packages/web-ui/src/features/account/components/user-session-list/user-session-list.types.ts':
				'export type UserSessionListProps = { loading: boolean }',
			'packages/web-ui/src/layouts/application-shell/application-shell.types.ts':
				'export type ApplicationShellProps = { open: boolean }',
		})

		expect(result.violations.map((violation) => violation.rule)).not.toContain(
			'PROP-4',
		)
	})

	it('does not owe them for a primitive with no state boolean', async () => {
		const result = await run(testBindings, {
			'apps/web/src/ui/unavailable/unavailable.tsx':
				'export type UnavailableProps = { title: string; reason: string }',
		})
		const rules = result.violations.map((violation) => violation.rule)

		expect(rules).not.toContain('PROP-4')
		expect(rules).not.toContain('AXS-2')
	})

	it('owes them for a stateful project primitive and inside react-ui', async () => {
		const projects: Project[] = [
			{
				'apps/web/src/ui/toggle/toggle.tsx':
					'export type ToggleProps = { disabled?: boolean }',
			},
			{
				'packages/web-ui/src/ui/stat/stat.types.ts':
					'export type StatProps = { loading: boolean }',
			},
			{
				'package.json': '{"name":"@turystack/react-ui"}',
				'src/components/button/button.types.ts':
					'export type ButtonProps = { loading?: boolean }',
			},
			{
				'apps/web/src/ui/drawer/drawer.types.ts':
					'export type DrawerProps = { open: boolean }',
			},
			{
				'apps/web/src/ui/agree/agree.types.ts':
					'export type AgreeProps = { checked?: boolean }',
			},
			{
				// The library is not installed: unread, it counts as stateful.
				'apps/web/src/ui/money-input/money-input.types.ts':
					"import type { InputProps } from '@turystack/react-ui'\nexport type MoneyInputProps = Omit<InputProps, 'type'>",
			},
			{
				'apps/web/node_modules/@turystack/react-ui/dist/components/input/input.types.d.ts':
					'export type InputProps = { value?: string; disabled?: boolean; };',
				'apps/web/package.json': '{}',
				'apps/web/src/ui/money-input/money-input.types.ts':
					"import type { InputProps } from '@turystack/react-ui'\nexport type MoneyInputProps = Omit<InputProps, 'type'>",
			},
			{
				'apps/web/src/ui/toggle-row/toggle-row.types.ts':
					"import type { SwitchProps } from '@turystack/react-ui'\nexport type ToggleRowProps = Pick<SwitchProps, 'checked' | 'label'>",
			},
			{
				'packages/web-ui/src/ui/user-select/user-select.types.ts':
					"import type { SelectProps as Base } from '@turystack/react-ui'\nexport type UserSelectProps = Base & { orgId: string }",
			},
		]

		for (const files of projects) {
			const result = await run(testBindings, files)
			const rules = result.violations.map((violation) => violation.rule)

			expect(rules).toContain('PROP-4')
			expect(rules).toContain('AXS-2')
		}
	})

	it('reports the laws the skills bind to each tag', async () => {
		const result = await run(testBindings, {
			'src/orders/order.handler.ts': 'export {}',
			'src/orders/upload.tsx': 'export {}',
		})

		expect(result.violations.map((violation) => violation.rule).sort()).toEqual(
			[
				'ARC-ERR-8',
				'ARC-ERR-9',
				'ARC-IDM-1',
				'ARC-IDM-3',
				'TST-6',
				'UPL-4',
			],
		)
	})
})

describe('shared-setup / shared-harness · per package', () => {
	it('fails the package without its own setup module', async () => {
		const result = await run(sharedSetup, {
			'apps/api/package.json': '{}',
			'apps/api/src/a.test.ts': 'beforeEach(() => x())',
			'apps/api/src/b.test.ts': 'beforeEach(() => x())',
			'apps/api/vitest.setup.ts': "import 'reflect-metadata'",
			'apps/worker/package.json': '{}',
			'apps/worker/src/a.test.ts': 'beforeEach(() => y())',
			'apps/worker/src/b.test.ts': 'beforeEach(() => y())',
		})

		expect(result.state).toBe('fail')
		expect(result.violations.map((violation) => violation.file)).toEqual([
			'apps/worker/src/a.test.ts',
		])
		expect(result.violations[0].rule).toBe('TST-3')
	})

	it('fails the app whose harness is missing even when another has src/support/test/', async () => {
		const result = await run(sharedHarness, {
			'apps/admin/package.json': '{}',
			'apps/admin/src/a.test.tsx': 'render(<A />)',
			'apps/admin/src/b.test.tsx': 'render(<B />)',
			'apps/web/package.json': '{}',
			'apps/web/src/a.test.tsx': 'render(<A />)',
			'apps/web/src/b.test.tsx': 'render(<B />)',
			'apps/web/src/support/test/render.tsx': 'export {}',
		})

		expect(result.state).toBe('fail')
		expect(result.violations.map((violation) => violation.file)).toEqual([
			'apps/admin/src/a.test.tsx',
		])
		expect(result.violations[0].rule).toBe('TST-8')
	})

	it.each([
		'apps/api/src/support/test/orders.e2e.ts',
		'apps/api/src/support/test/orders.e2e.test.ts',
		'apps/api/src/support/test/orders.spec.ts',
		'apps/api/src/support/test/orders.int.ts',
	])('does not take %s for the shared module', async (module) => {
		const result = await run(sharedSetup, {
			'apps/api/package.json': '{}',
			'apps/api/src/a.test.ts': 'beforeEach(() => x())',
			'apps/api/src/b.test.ts': 'beforeEach(() => x())',
			[module]: 'beforeAll(() => boot())',
		})

		expect(result.state).toBe('fail')
	})

	it('takes a plain module under src/support/test/ for the shared one', async () => {
		const result = await run(sharedSetup, {
			'apps/api/package.json': '{}',
			'apps/api/src/a.test.ts': 'beforeEach(() => x())',
			'apps/api/src/b.test.ts': 'beforeEach(() => x())',
			'apps/api/src/support/test/app.ts': 'export function bootApp() {}',
		})

		expect(result.state).toBe('pass')
	})

	it('does not take a test file under src/support/test/ for the harness', async () => {
		const result = await run(sharedHarness, {
			'apps/web/package.json': '{}',
			'apps/web/src/a.test.tsx': 'render(<A />)',
			'apps/web/src/support/test/b.test.tsx': 'render(<B />)',
		})

		expect(result.state).toBe('fail')
	})
})

describe('the law each check reports is the one the skill binds to its gate', () => {
	const expected: Record<string, string[]> = {
		'bundle-budget': [
			'PRF-4',
		],
		'controller-e2e': [
			'TST-7',
		],
		'database-case-no-io': [
			'TST-5',
		],
		'e2e-no-mocks': [
			'TST-6',
		],
		'e2e-real-infra': [
			'ARC-TST-4',
		],
		'handler-e2e': [
			'TST-8',
		],
		'mock-boundary': [
			'TST-7',
		],
		'render-smoke': [
			'TST-2',
		],
		'shared-harness': [
			'TST-8',
		],
		'shared-setup': [
			'TST-3',
		],
		'test-config-split': [
			'ARC-TST-6',
		],
		'test-levels': [
			'ARC-TST-1',
			'TST-1',
		],
		'unit-no-infra': [
			'ARC-TST-2',
		],
	}

	for (const [id, rules] of Object.entries(expected)) {
		it(id, () => {
			expect(CHECKS.find((check) => check.id === id)?.rules).toEqual(rules)
		})
	}
})

describe('test-levels reads a seam’s colocated spec, or a test file with database cases, as the database level', () => {
	const seam = 'packages/auth/src/session/auth.client.ts'

	it('passes when the seam has its spec beside it', async () => {
		const result = await run(testLevels, {
			[seam]: 'export const client = {}',
			'packages/auth/src/session/auth.client.test.ts': "it('x', () => {})",
			'packages/auth/src/support/math.test.ts': "it('y', () => {})",
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toBe(
			'1 test file(s) · 1 with database cases · 0 e2e',
		)
	})

	it('still fails when no seam has a spec of its own', async () => {
		const result = await run(testLevels, {
			[seam]: 'export const client = {}',
			'packages/auth/src/support/math.test.ts': "it('y', () => {})",
		})

		expect(result.state).toBe('fail')
		expect(result.violations.map((violation) => violation.message)).toEqual([
			'no database test in the project — the failures that tier would catch are found by users instead',
		])
	})
})

describe('context-recorded reads only a task’s report', () => {
	it('skips the report a plain gate run wrote at the root', async () => {
		const result = await run(contextRecorded, {
			'gate-report.json': JSON.stringify({
				task: {
					finishedAt: '2026-10-26T06:51:39.322Z',
				},
			}),
		})

		expect(result.state).toBe('skipped')
	})

	it('still fails a task’s report that recorded no input', async () => {
		const result = await run(contextRecorded, {
			'gate-report.json': JSON.stringify({
				task: {
					id: 'T-1',
				},
			}),
		})

		expect(result.state).toBe('fail')
		expect(result.violations).toHaveLength(3)
	})
})

// The shape react-ui's select.types.d.ts publishes (trimmed): `SelectProps`
// is a conditional over two intersections of named types, with no literal.
const SELECT_TYPES = [
	"import { DataOutcome } from '@turystack/react-hooks';",
	"export type SelectMode = 'single' | 'multiple';",
	'export type SelectInfiniteProps = {\n    hasMore?: boolean;\n    onLoadMore?: () => void;\n};',
	'export type SelectStaticProps<T> = {\n    options: T[];\n    outcome?: never;\n};',
	'export type SelectOutcomeProps<T> = {\n    options?: never;\n    outcome: DataOutcome<T[]>;\n};',
	'export type SelectDataProps<T> = SelectStaticProps<T> | SelectOutcomeProps<T>;',
	'export type BaseSelectProps<T, O> = {\n    optionLabel: keyof T | ((option: T) => string);\n    optionValue: keyof T | ((option: T) => O);\n    placeholder?: string;\n    infinite?: SelectInfiniteProps;\n    disabled?: boolean;\n    ariaLabel?: string;\n};',
	"export type SelectSingleProps<T, I = string, O = I> = BaseSelectProps<T, O> & SelectDataProps<T> & {\n    mode: 'single';\n    value?: I | null;\n    onChange?: (value: O | null) => void;\n};",
	"export type SelectMultipleProps<T, I = string, O = I> = BaseSelectProps<T, O> & SelectDataProps<T> & {\n    mode: 'multiple';\n    value?: I[];\n    onChange?: (value: O[]) => void;\n};",
	"export type SelectProps<T, I = string, O = I, K extends SelectMode = SelectMode> = K extends 'single' ? SelectSingleProps<T, I, O> : K extends 'multiple' ? SelectMultipleProps<T, I, O> : never;",
].join('\n')
const SELECT_PATH =
	'node_modules/@turystack/react-ui/dist/components/select/select.types.d.ts'

describe('resolvedMembers · a Props type followed through its .d.ts', () => {
	it('unions the members behind a conditional of intersections', () => {
		expect(
			[
				...(resolvedMembers(SELECT_TYPES, 'SelectProps') ?? []),
			].sort(),
		).toEqual([
			'ariaLabel',
			'disabled',
			'infinite',
			'mode',
			'onChange',
			'optionLabel',
			'optionValue',
			'options',
			'outcome',
			'placeholder',
			'value',
		])
	})

	it('does not follow a member’s own type or a generic argument', () => {
		const members = resolvedMembers(SELECT_TYPES, 'BaseSelectProps') ?? []

		expect(members).not.toContain('hasMore')
		expect(members).not.toContain('onLoadMore')
	})

	it('takes Omit and Pick of a base declared beside it', () => {
		const source =
			"type BaseProps = { a: string; b: number; c?: string }\ntype XProps = Omit<BaseProps, 'b'> & { d: string }\ntype YProps = Pick<BaseProps, 'a' | 'c'>"

		expect(
			[
				...(resolvedMembers(source, 'XProps') ?? []),
			].sort(),
		).toEqual([
			'a',
			'c',
			'd',
		])
		expect(
			[
				...(resolvedMembers(source, 'YProps') ?? []),
			].sort(),
		).toEqual([
			'a',
			'c',
		])
	})

	it('is undefined for a type the file does not declare', () => {
		expect(resolvedMembers(SELECT_TYPES, 'InputProps')).toBeUndefined()
	})
})

describe('no-parallel-contract · Select, read through the real .d.ts shape', () => {
	const switcher =
		'src/features/locale/components/locale-switcher/locale-switcher.tsx'

	it('fails onChange typed by hand beside Select', async () => {
		const result = await run(noParallelContract, {
			[SELECT_PATH]: SELECT_TYPES,
			[switcher]:
				"import { Select, type SelectSingleProps } from '@turystack/react-ui'\nexport type LocaleSwitcherProps = Omit<SelectSingleProps<LocaleOption, Locale>, 'onChange' | 'options'> & {\n  onChange?: (locale: Locale | null) => void\n}",
		})

		expect(result.state).toBe('fail')
		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining('LocaleSwitcherProps.onChange'),
		])
	})

	it('passes onChange kept inherited, as COM-5’s derived select does', async () => {
		const result = await run(noParallelContract, {
			[SELECT_PATH]: SELECT_TYPES,
			[switcher]:
				"import { Select, type SelectSingleProps } from '@turystack/react-ui'\nexport type LocaleSwitcherProps = Omit<SelectSingleProps<LocaleOption, Locale>, 'mode' | 'options' | 'value'>",
		})

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})
})

describe('mutation-invalidates · the call’s own parentheses, wherever it sits', () => {
	const hook = (body: string) =>
		`export function useProfileLocale() {\n  const queryClient = useQueryClient()\n\n  const { mutate } = useMutation({\n    mutationFn: (next: Locale) => updateProfile({ locale: next }),\n${body}  })\n\n  return mutate\n}\n`

	it('passes a nested mutation that writes the cache and invalidates on error', async () => {
		const result = await run(mutationInvalidates, {
			'apps/console/src/i18n/use-profile-locale.ts': hook(
				'    onError: () => {\n      queryClient.invalidateQueries({ queryKey: profileQuery.queryKey })\n    },\n    onSuccess: (profile: Profile) => {\n      queryClient.setQueryData(profileQuery.queryKey, profile)\n    },\n',
			),
		})

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('fails a nested mutation that invalidates nothing — a comment saying so is not code', async () => {
		const result = await run(mutationInvalidates, {
			'apps/console/src/i18n/use-other.ts':
				'export function useOther() {\n  return useMutation({ mutationFn: save })\n}\n\nexport function later() {\n  client.invalidateQueries()\n}\n',
			'apps/console/src/i18n/use-profile-locale.ts': hook(
				'    // TODO: queryClient.invalidateQueries()\n',
			),
		})

		expect(result.violations.map((violation) => violation.file).sort()).toEqual(
			[
				'apps/console/src/i18n/use-other.ts',
				'apps/console/src/i18n/use-profile-locale.ts',
			],
		)
	})
})

/**
 * `useMutation(options)` with the options built elsewhere. Read as the call's
 * own parentheses, every one of these failed: the parentheses hold a name, and
 * the invalidation is wherever that name is declared.
 */
describe('mutation-invalidates · options built elsewhere are followed to their declaration', () => {
	const HOOK = 'apps/console/src/features/orders/hooks/use-cancel-order.ts'

	it('passes options declared above the call', async () => {
		const result = await run(mutationInvalidates, {
			[HOOK]:
				'export function useCancelOrder() {\n  const queryClient = useQueryClient()\n  const options = {\n    mutationFn: cancel,\n    onSuccess: () => queryClient.invalidateQueries({ queryKey }),\n  }\n  return useMutation(options)\n}\n',
		})

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('passes options imported from a sibling file, relative or through @/', async () => {
		const OPTIONS = 'apps/console/src/features/orders/hooks/cancel-options.ts'
		const declared =
			'export const cancelOptions = (queryClient: QueryClient) => ({\n  mutationFn: cancel,\n  onSuccess: () => queryClient.invalidateQueries({ queryKey }),\n})\n'

		for (const specifier of [
			'./cancel-options.js',
			'@/features/orders/hooks/cancel-options',
		]) {
			const result = await run(mutationInvalidates, {
				[HOOK]: `import { cancelOptions } from '${specifier}'\nexport function useCancelOrder() {\n  return useMutation(cancelOptions(useQueryClient()))\n}\n`,
				[OPTIONS]: declared,
			})

			expect(result.violations).toEqual([])
			expect(result.state).toBe('pass')
		}
	})

	it('passes generated options spread with an onSuccess beside them', async () => {
		const result = await run(mutationInvalidates, {
			[HOOK]:
				"import { cancelOrderMutationOptions } from '@/~sdk/hooks/cancel-order'\nexport function useCancelOrder() {\n  const queryClient = useQueryClient()\n  return useMutation({\n    ...cancelOrderMutationOptions(),\n    onSuccess: () => queryClient.invalidateQueries({ queryKey }),\n  })\n}\n",
			'apps/console/src/~sdk/hooks/cancel-order.ts':
				'export function cancelOrderMutationOptions() {\n  return { mutationFn: cancelOrder }\n}\n',
		})

		expect(result.violations).toEqual([])
	})

	it('fails options that are followed and invalidate nothing — generated options included', async () => {
		const result = await run(mutationInvalidates, {
			[HOOK]:
				"import { cancelOrderMutationOptions } from '@/~sdk/hooks/cancel-order'\nexport function useCancelOrder() {\n  return useMutation(cancelOrderMutationOptions())\n}\n",
			'apps/console/src/~sdk/hooks/cancel-order.ts':
				'export function cancelOrderMutationOptions() {\n  return { mutationFn: cancelOrder }\n}\n',
			'apps/console/src/features/orders/hooks/use-save.ts':
				'export function useSave() {\n  const options = { mutationFn: save }\n  // queryClient.invalidateQueries() — a comment is not code\n  return useMutation(options)\n}\n',
		})

		expect(result.violations.map((violation) => violation.file).sort()).toEqual(
			[
				'apps/console/src/features/orders/hooks/use-cancel-order.ts',
				'apps/console/src/features/orders/hooks/use-save.ts',
			],
		)
		expect(result.violations[0].rule).toBe('ARC-CON-9')
	})

	it('counts, and does not judge, options it cannot follow: a parameter or a package export', async () => {
		const result = await run(mutationInvalidates, {
			[HOOK]:
				"import { cancelOptions } from '@acme/orders-client'\nexport function useWrapped(options: Options) {\n  return useMutation(options)\n}\nexport function useCancel() {\n  return useMutation(cancelOptions)\n}\n",
		})

		expect(result.violations).toEqual([])
		expect(result.state).toBe('skipped')
		expect(result.summary).toContain(
			'2 whose options are a parameter or a package export',
		)
	})
})

describe('a finding names the law of the layer it sits in', () => {
	const byId = (id: string) => {
		const check = CHECKS.find((candidate) => candidate.id === id)

		if (!check) {
			throw new Error(`no gate ${id}`)
		}

		return check
	}

	it('barrel-shape: a primitive, a feature and a domain answer to different laws', async () => {
		const result = await run(byId('barrel-shape'), {
			'apps/console/src/features/orders/components/order-card/index.ts':
				'export const x = 1',
			'apps/console/src/features/orders/index.ts': 'export const x = 1',
			'apps/console/src/ui/money-input/index.ts': 'export const x = 1',
			'domains/sales/src/index.ts': 'export const x = 1',
		})

		expect(
			Object.fromEntries(
				result.violations.map((violation) => [
					violation.file,
					violation.rule,
				]),
			),
		).toEqual({
			'apps/console/src/features/orders/components/order-card/index.ts':
				'STR-3',
			'apps/console/src/features/orders/index.ts': 'STR-3',
			'apps/console/src/ui/money-input/index.ts': 'CMP-2',
			'domains/sales/src/index.ts': 'ARC-LAY-5',
		})
	})

	it('barrel-shape: packages/web-ui answers like an app, not as a primitive library', async () => {
		const result = await run(byId('barrel-shape'), {
			'packages/web-ui/src/client/index.ts': 'export const x = 1',
			'packages/web-ui/src/features/account/components/user-name-setting/index.ts':
				'export const x = 1',
			'packages/web-ui/src/features/account/index.ts': 'export const x = 1',
			'packages/web-ui/src/index.ts': 'export const x = 1',
			'packages/web-ui/src/layouts/application-shell/index.ts':
				'export const x = 1',
			'packages/web-ui/src/ui/money-input/index.ts': 'export const x = 1',
		})

		expect(
			Object.fromEntries(
				result.violations.map((violation) => [
					violation.file,
					violation.rule,
				]),
			),
		).toEqual({
			'packages/web-ui/src/client/index.ts': 'ARC-LAY-5',
			'packages/web-ui/src/features/account/components/user-name-setting/index.ts':
				'STR-3',
			'packages/web-ui/src/features/account/index.ts': 'STR-3',
			'packages/web-ui/src/index.ts': 'ARC-LAY-5',
			'packages/web-ui/src/layouts/application-shell/index.ts': 'ARC-LAY-5',
			'packages/web-ui/src/ui/money-input/index.ts': 'CMP-2',
		})
	})

	it('config-extends: a frontend package answers to STR-L1, any other to PRJ-L1', async () => {
		const result = await run(byId('config-extends'), {
			'apps/api/biome.json': '{}',
			'apps/api/package.json':
				'{ "devDependencies": { "@turystack/backend-config": "1" } }',
			'apps/console/biome.json': '{}',
			'apps/console/package.json':
				'{ "devDependencies": { "@turystack/frontend-config": "1" } }',
		})

		expect(
			Object.fromEntries(
				result.violations.map((violation) => [
					violation.file,
					violation.rule,
				]),
			),
		).toEqual({
			'apps/api/biome.json': 'PRJ-L1',
			'apps/console/biome.json': 'STR-L1',
		})
	})

	it('folder-shape reads a monorepo, where no source sits at the root', async () => {
		const result = await run(byId('folder-shape'), {
			'apps/console/src/features/orders/order-card.tsx': 'export {}',
			'domains/iam/src/helpers/hash.ts': 'export {}',
		})

		expect(result.violations).toEqual([
			expect.objectContaining({
				file: 'domains/iam/src/helpers/',
				rule: 'ARC-LAY-7',
			}),
		])
	})
})

/**
 * The review's cases: a name resolved by scope, not by first occurrence; the
 * shapes a module graph really has; and the calls the old reading missed.
 */
describe('mutation-invalidates · names resolve by scope and through the module graph', () => {
	const HOOK = 'apps/console/src/features/orders/hooks/use-orders.ts'

	it('reads each hook its own `options`, not the first one in the file', async () => {
		const result = await run(mutationInvalidates, {
			[HOOK]:
				'export function useA() {\n  const options = { mutationFn: a, onSuccess: () => qc.invalidateQueries() }\n  return useMutation(options)\n}\nexport function useB() {\n  const options = { mutationFn: b }\n  return useMutation(options)\n}\n',
		})

		expect(result.violations.map((violation) => violation.line)).toEqual([
			7,
		])
	})

	it('does not lend a module constant to a parameter of the same name', async () => {
		const result = await run(mutationInvalidates, {
			[HOOK]:
				'const options = { mutationFn: a, onSuccess: () => qc.invalidateQueries() }\nexport function useWrapped(options: Options) {\n  return useMutation(options)\n}\n',
		})

		expect(result.state).toBe('skipped')
		expect(result.summary).toContain('1 whose options are a parameter')
	})

	it('reads past a type annotation holding `=>`', async () => {
		const result = await run(mutationInvalidates, {
			[HOOK]:
				'export function useA() {\n  const options: { onError: (e: Error) => void } = { onError: log, onSuccess: () => qc.invalidateQueries() }\n  return useMutation(options)\n}\n',
		})

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('follows a barrel, an `as` export and a default export', async () => {
		const OPTIONS = 'apps/console/src/features/orders/support/cancel.ts'
		const declared =
			'const cancel = { mutationFn: c, onSuccess: () => qc.invalidateQueries() }\n'

		for (const [importer, files] of [
			[
				"import { cancelOptions } from '@/features/orders'",
				{
					'apps/console/src/features/orders/index.ts':
						"export { cancelOptions } from './support/cancel.js'\n",
					[OPTIONS]: `${declared}export { cancel as cancelOptions }\n`,
				},
			],
			[
				"import cancelOptions from '../support/cancel.js'",
				{
					[OPTIONS]: `${declared}export default cancel\n`,
				},
			],
		] as const) {
			const result = await run(mutationInvalidates, {
				[HOOK]: `${importer}\nexport function useCancel() {\n  return useMutation(cancelOptions)\n}\n`,
				...files,
			})

			expect(result.violations).toEqual([])
			expect(result.state).toBe('pass')
		}
	})

	it("reads TanStack's mutationOptions through, a property, and both branches", async () => {
		const passing = await run(mutationInvalidates, {
			[HOOK]:
				"import { mutationOptions } from '@tanstack/react-query'\nconst mutations = { pay: { mutationFn: p }, cancel: { mutationFn: c, onSuccess: () => qc.invalidateQueries() } }\nexport function useA() {\n  return useMutation(mutationOptions({ mutationFn: a, onSuccess: () => qc.refetchQueries() }))\n}\nexport function useB() {\n  return useMutation(mutations.cancel)\n}\n",
		})

		expect(passing.violations).toEqual([])
		expect(passing.state).toBe('pass')

		const failing = await run(mutationInvalidates, {
			[HOOK]:
				'const mutations = { pay: { mutationFn: p }, cancel: { mutationFn: c, onSuccess: () => qc.invalidateQueries() } }\nexport function useA(flag: boolean) {\n  return useMutation(mutations.pay)\n}\nexport function useB() {\n  return useMutation(ready ? mutations.cancel : mutations.pay)\n}\n',
		})

		expect(failing.violations.map((violation) => violation.line)).toEqual([
			3,
			6,
		])
	})

	it('reads a call whose type arguments hold parentheses', async () => {
		const result = await run(mutationInvalidates, {
			[HOOK]:
				'export function useA() {\n  return useMutation<void, Error, (id: string) => void>({ mutationFn: a })\n}\n',
		})

		expect(result.state).toBe('fail')
	})
})

describe('mutation-invalidates · a write hook of the generated SDK', () => {
	const DIALOG =
		'apps/console/src/features/organization/components/organization-image-dialog/organization-image-dialog.tsx'
	const UPDATE = 'apps/console/src/~sdk/organization/update-organization.ts'
	const LAYOUT = 'apps/console/src/layouts/root-layout/root-layout.tsx'
	const write = (invalidates: string) =>
		`// Generated by @turystack/react-query-sdk. Do not edit.
import { createWriteHook, defineWrite } from '@turystack/react-query-sdk/runtime'

export const updateOrganization = /* @__PURE__ */ defineWrite<Params, Data, Code>({
	id: 'updateOrganization',${invalidates}
	method: 'PATCH',
	path: '/api/v1/console/organizations/{organization_id}',
	tag: 'Organization',
})

export const useUpdateOrganization = /* @__PURE__ */ createWriteHook(updateOrganization)
`
	const project = (invalidates = "\n\tinvalidates: ['AuditEvent'],") => ({
		[DIALOG]: `import { useUpdateOrganization } from '@/~sdk/organization/update-organization'

export function OrganizationImageDialog() {
  const update = useUpdateOrganization()

  return <Dialog onSave={() => update.mutateAsync({ body })} />
}`,
		[UPDATE]: write(invalidates),
	})
	const connected = {
		[LAYOUT]:
			"import { createQueryClient } from '@turystack/react-query-sdk/runtime'\n\nconst queryClient = createQueryClient()\n",
	}

	it('counts the write, whose definition says what it makes stale', async () => {
		const result = await run(mutationInvalidates, {
			...project(),
			...connected,
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toContain('1 mutation(s)')
	})

	it('fails when no QueryClient of the app runs what the write declares', async () => {
		const result = await run(mutationInvalidates, {
			...project(),
			'apps/auth/src/query-client.ts': connected[LAYOUT],
			[LAYOUT]:
				"import { QueryClient } from '@tanstack/react-query'\n\nconst queryClient = new QueryClient()\n",
		})

		expect(result.violations).toMatchObject([
			{
				file: DIALOG,
				line: 1,
				message: expect.stringContaining(
					'useUpdateOrganization declares what it makes stale, and no QueryClient of apps/console/ runs it',
				),
				rule: 'ARC-CON-9',
			},
		])
	})

	it('names, apart, a write the config declares to change no read', async () => {
		const result = await run(mutationInvalidates, {
			...project('\n\tinvalidates: false,'),
			...connected,
		})

		expect(result.state).toBe('pass')
		expect(result.summary).toContain(
			'1 write(s) declared to change no read (useUpdateOrganization)',
		)
	})

	it('still fails a useMutation by hand beside it', async () => {
		const result = await run(mutationInvalidates, {
			...project(),
			...connected,
			'apps/console/src/hooks/use-save.ts':
				'export const useSave = () => useMutation({ mutationFn: save })\n',
		})

		expect(result.violations).toMatchObject([
			{
				file: 'apps/console/src/hooks/use-save.ts',
			},
		])
	})
})

describe('folder-shape reads organization, not the workspace', () => {
	it('leaves a package named after a forbidden word alone, and still reads inside it', async () => {
		const check = CHECKS.find((candidate) => candidate.id === 'folder-shape')

		if (!check) {
			throw new Error('no folder-shape')
		}

		const result = await run(check, {
			'packages/common/src/index.ts': 'export {}',
			'packages/common/src/utils/x.ts': 'export {}',
		})

		expect(result.violations.map((violation) => violation.file)).toEqual([
			'packages/common/src/utils/',
		])
	})
})

describe('no-parallel-contract · OTPInput, an acronym in the component name', () => {
	const OTP_TYPES: Project = {
		...REACT_UI_TYPES,
		'node_modules/@turystack/react-ui/dist/components/otp-input/otp-input.types.d.ts':
			"export type OTPInputSize = 'sm' | 'md' | 'lg';\nexport type OTPInputProps = {\n    ariaLabel?: string;\n    id?: string;\n    pattern?: number[];\n    size?: OTPInputSize;\n    value?: string | null;\n    defaultValue?: string | null;\n    onChange?: (value: string | null) => void;\n};",
	}
	const verification =
		'src/features/security/components/contact-verification/contact-verification.tsx'

	it.each([
		[
			'OTPInput',
			'otp-input',
		],
		[
			'OTPInputProps',
			'otp-input',
		],
		[
			'EmptyState',
			'empty-state',
		],
		[
			'Button',
			'button',
		],
	])('folds %s into react-ui’s folder %s', (name, folder) => {
		expect(reactUiFolder(name)).toBe(folder)
	})

	it('passes a screen beside OTPInput whose own contract retypes nothing — no Pick needed to look derived', async () => {
		const result = await run(noParallelContract, {
			...OTP_TYPES,
			[verification]:
				"import { Button, Form, OTPInput } from '@turystack/react-ui'\n\ntype VerifyStepsProps = {\n  contact: Contact\n  onVerified: (profile: Profile) => void\n}\n\nfunction VerifySteps({ contact, onVerified }: VerifyStepsProps) {\n  return <Form><OTPInput pattern={CODE_PATTERN} /><Button>{contact.target}</Button></Form>\n}",
		})

		expect(result.violations).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('still fails a member OTPInput declares, retyped by hand — named by member, not by the coarse fallback', async () => {
		const result = await run(noParallelContract, {
			...OTP_TYPES,
			[verification]:
				"import { OTPInput } from '@turystack/react-ui'\n\ntype CodeFieldProps = {\n  value: string\n  onVerified: () => void\n}",
		})

		expect(result.state).toBe('fail')
		expect(result.violations.map((violation) => violation.message)).toEqual([
			expect.stringContaining(
				'CodeFieldProps.value is retyped by hand beside OTPInput',
			),
		])
		expect(result.violations[0].line).toBe(4)
	})
})
