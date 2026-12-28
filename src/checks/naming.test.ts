import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import {
	callInCondition,
	componentSubject,
	conditionRanges,
	declaredNames,
	dependencyName,
	fullNames,
	namesDependency,
	nameWords,
	openOf,
	projectNameCase,
	writesSlugInLowercase,
} from '@/checks/naming.js'

// turystack-proof:pattern-data — the dirty sources below are deliberate violations, held as data so the checks can be proved to fire on them.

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

async function messagesOf(check: Check, files: Record<string, string>) {
	const result = await check.run(contextOf(files))

	return result.violations.map((violation) => violation.message)
}

async function linesOf(check: Check, source: string, file = 'src/a.ts') {
	const result = await check.run(
		contextOf({
			[file]: source,
		}),
	)

	return result.violations.map((violation) => violation.line)
}

describe('PRJ-7 / STR-5 · no awaited call inside a condition', () => {
	it.each([
		[
			'an if',
			'if (!(await otp.verifyCode(input.code))) {\n  stop()\n}',
		],
		[
			'a while',
			'while (await queue.next()) {\n  work()\n}',
		],
		[
			"a ternary's test",
			"const label = (await isOpen()) ? 'open' : 'closed'",
		],
		[
			"the first operand of a ternary's test",
			"const label = (await isOpen()) && ready ? 'open' : 'closed'",
		],
		[
			'the middle of a chain',
			'if (loaded && (await isFresh(cache)) && enabled) {\n  go()\n}',
		],
	])('refuses %s', async (_, source) => {
		expect(await linesOf(callInCondition, source, 'src/a.tsx')).toEqual([
			1,
		])
	})

	it.each([
		[
			'a question asked in place',
			'if (!user.isActive() && seats.has(id)) {\n  stop()\n}',
		],
		[
			'a question asked in place in JSX',
			"export const A = () => <div>{can('x') && <B />}</div>",
		],
		[
			'a call spared by an operator whose result has a name',
			'const paid = open && (await charge())',
		],
		[
			'a named result',
			'const active = await user.isActive()\nif (!active) {\n  stop()\n}',
		],
		[
			'a call in the branch, not the test',
			"const label = open ? format('open') : format('closed')",
		],
		[
			'an element wrapped in parentheses past a comment',
			"export const A = () => (\n  open && ( // a long comment that runs well past forty characters\n    <Dialog title={t('title')} />\n  )\n)",
		],
		[
			'an object literal on the right of &&',
			'const search = query.search && { ...query.search, fields: query.search.fields.map(toColumn) }',
		],
		[
			'an element rendered on the right of &&',
			"export const A = () => <div>{open && <Dialog title={t('title')} />}</div>",
		],
		[
			'optional chaining and nullish coalescing',
			'const name = user?.name ?? fallbackName()',
		],
		[
			'an optional parameter and an optional property',
			'function f(value?: string) {}\ntype T = { value?: string }',
		],
		[
			'typeof and instanceof',
			"if (typeof value === 'string' || value instanceof Date) {\n  go()\n}",
		],
		[
			'a call inside a comment or a string',
			"// if (await check()) {}\nconst text = 'if (await check()) ok ? yes() : no'",
		],
		[
			'a constructor type in a conditional type',
			'type E<T> = T extends { entity: new (...parameters: never[]) => infer R } ? R : never',
		],
		[
			'a conditional type',
			'type R<T> = T extends string ? Text : Other',
		],
		[
			'a parenthesised array type in a conditional type',
			'type C<T> = { [K in keyof T]: T[K] extends readonly (infer Code)[] ? Code : never }',
		],
		[
			'a parenthesised type right after extends',
			'type U<T> = T extends (infer Item)[] ? Item : never',
		],
		[
			'an assignment operator',
			'state.ready ||= compute()',
		],
		[
			"a for loop's condition — not on the law's list",
			'for (let index = 0; index < (await size()) && open; index += 1) {}',
		],
		[
			"a for-of's iterable behind a ternary",
			'for (const item of (await isReady()) ? items : []) {}',
		],
		[
			'a switch discriminant',
			'switch ((await kind()) || fallback) {\n  default:\n}',
		],
	])('allows %s', async (_, source) => {
		expect(await linesOf(callInCondition, source)).toEqual([])
	})

	it("still reads an if inside a for loop's body", async () => {
		expect(
			await linesOf(
				callInCondition,
				'for (const item of items) {\n  if (await item.isOpen()) {\n    go()\n  }\n}',
			),
		).toEqual([
			2,
		])
	})

	it('reads an awaited call in an if after a regex opened inside a template interpolation', async () => {
		const source = [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal held as text — the input under test
			'const a = `/${/_[a-z_]+/.exec(path)?.[0]} by hand — @turystack/nestjs-search`',
			'',
			'async function run(context: Context) {',
			'  if (await isTheLibrary(context)) {',
			'    return',
			'  }',
			'}',
		].join('\n')

		expect(await linesOf(callInCondition, source)).toEqual([
			4,
		])
	})

	it('reports one finding per call, even when two conditions hold it', async () => {
		expect(
			await linesOf(callInCondition, 'if ((await isA()) && b) {\n  go()\n}'),
		).toEqual([
			1,
		])
	})

	it('files a backend finding under PRJ-7 and a frontend one under STR-5', async () => {
		const result = await callInCondition.run(
			contextOf({
				'apps/api/package.json': '{}',
				'apps/api/src/a.ts': 'if (await a()) {\n  go()\n}',
				'apps/web/package.json': '{}',
				'apps/web/src/a.ts': 'if (await a()) {\n  go()\n}',
				'apps/web/src/main.tsx': 'export {}',
			}),
		)

		expect(result.violations.map((violation) => violation.rule)).toEqual([
			'PRJ-7',
			'STR-5',
		])
	})

	it('does not read generated code or the blueprint app', async () => {
		const result = await callInCondition.run(
			contextOf({
				'apps/blueprint/src/a.ts': 'if (a()) {}',
				'apps/web/src/~sdk/hooks.ts': 'if (a()) {}',
				'apps/web/src/routeTree.gen.ts': 'if (a()) {}',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('PRJ-8 / STR-6 · names are never abbreviated', () => {
	it.each([
		[
			'a const',
			'const ctx = build()',
		],
		[
			'a let in a for loop',
			'for (let i = 0; i < 3; i += 1) {}',
		],
		[
			'a destructured alias',
			'const { data: res } = load()',
		],
		[
			'a catch binding',
			'try {\n  run()\n} catch (err) {}',
		],
		[
			'an arrow parameter',
			'list.forEach((e) => e)',
		],
		[
			'a bare arrow parameter',
			'list.forEach(e => e)',
		],
		[
			'a function parameter',
			'function send(opts) {}',
		],
		[
			'a method parameter',
			'class C {\n  handle(req: Request) {}\n}',
		],
		[
			'a function name',
			'function fn() {}',
		],
		[
			'a word of a compound name',
			'const reqId = 1',
		],
		[
			'a type name',
			'type Ctx = { user: User }',
		],
		[
			'a destructured parameter',
			'export const handle = ({ req }: Input) => req',
		],
		[
			'a class field',
			'class C {\n  private ctx = 1\n}',
		],
		[
			'a parameter of a function type',
			'type Handler = (evt: Event) => void',
		],
		[
			'db',
			'const db = connect()',
		],
		[
			'the Ms suffix',
			'const timeoutMs = 30',
		],
		[
			'deps',
			'type CliDeps = { output: Output }',
		],
		[
			'cwd',
			'function load(cwd: string) {}',
		],
		[
			'char',
			'const char = text[0]',
		],
		[
			'ttl',
			'const ttl = 60',
		],
		[
			'incr',
			'function incr(key: string) {}',
		],
		[
			'decr',
			'function decr(key: string) {}',
		],
		[
			'del',
			'type CacheDelKeyResolver = string',
		],
	])('refuses %s', async (_, source) => {
		const messages = await messagesOf(fullNames, {
			'src/a.ts': source,
		})

		expect(messages).toHaveLength(1)
		expect(messages[0]).toContain('carries the abbreviation')
	})

	it.each([
		[
			'an interface',
			'export interface IPublisherAdapter {\n  publish(): void\n}',
		],
		[
			'a type',
			'type IHandler = () => void',
		],
		[
			'a class',
			'class ICache {}',
		],
	])('refuses the interface prefix I on %s', async (_, source) => {
		expect(
			await messagesOf(fullNames, {
				'src/a.ts': source,
			}),
		).toEqual([
			expect.stringContaining('carries the interface prefix `I`'),
		])
	})

	it('reads no prefix in an imported type, a protocol or a word that starts with I', async () => {
		expect(
			await messagesOf(fullNames, {
				'src/a.ts':
					"import { type INestApplication, Module } from '@nestjs/common'\nimport type { IncomingMessage } from 'node:http'\nexport { type IFromElsewhere } from './elsewhere.js'\ntype IPv4Address = string\ntype Identity = { id: string }\ninterface IO {}\nlet application: INestApplication",
			}),
		).toEqual([])
	})

	it.each([
		'type ParamStyle = string',
		'export type FieldIssueParams = { path: string }',
		'interface QueryParam {}',
	])('refuses Param/Params in a type name: %s', async (source) => {
		expect(
			await messagesOf(fullNames, {
				'src/a.ts': source,
			}),
		).toEqual([
			expect.stringMatching(/carries the abbreviation `Params?`/),
		])
	})

	it('reads Param only in a type name, never in a parameter or a Kubb key', async () => {
		expect(
			await messagesOf(fullNames, {
				'src/a.ts':
					'type QueryParameters = { page: number }\nfunction read(parameters: QueryParameters) {}\nclient.get(url, { params: query })',
			}),
		).toEqual([])
	})

	it.each([
		[
			'an object literal',
			'const carousel = { opts: { loop: true } }',
			'opts',
		],
		[
			'an object type',
			'export type CarouselProps = {\n  title: string\n  opts?: EmblaOptions\n}',
			'opts',
		],
		[
			'an interface member',
			'interface Slots {\n  pageBtn: string\n}',
			'btn',
		],
		[
			'a type literal annotating a parameter',
			'function f(input: { cfg: Configuration }) {}',
			'cfg',
		],
		[
			'a returned literal',
			'function f() {\n  return { timeoutMs: 1 }\n}',
			'ms',
		],
	])('refuses an abbreviated key in %s', async (_, source, abbreviation) => {
		expect(
			await messagesOf(fullNames, {
				'src/a.ts': source,
			}),
		).toEqual([
			expect.stringContaining(`carries the abbreviation \`${abbreviation}\``),
		])
	})

	it('reads no key handed to a call, destructured, in a ternary, a switch or a string', async () => {
		expect(
			await messagesOf(fullNames, {
				'src/a.ts': [
					"spawn('pnpm', ['build'], { cwd: directory })",
					'export default defineConfig({ test: { env: { db: url } } })',
					'const { opts: emblaOptions } = props',
					'const label = ready ? value : fallback',
					"switch (kind) {\n  case 'a':\n    break\n  default:\n    break\n}",
					"const text = '{ opts: 1 }'",
				].join('\n'),
			}),
		).toEqual([])
	})

	it.each([
		"const styles = { pageButton: 'pagination-page-btn inline-flex size-9' }",
		'const classes = `number-input-btn rounded-lg`',
		'export const A = () => <button className="number-input-btn" />',
		"export const A = () => <div className={cn('pagination-page-btn', open)} />",
	])('refuses an abbreviated CSS class: %s', async (source) => {
		expect(
			await messagesOf(fullNames, {
				'src/a.tsx': source,
			}),
		).toEqual([
			expect.stringContaining('the class'),
		])
	})

	it('reads no abbreviation in a Tailwind logical side, a single word or a whole-word class', async () => {
		expect(
			await messagesOf(fullNames, {
				'src/a.tsx':
					"const styles = { pageButton: 'pagination-page-button ms-2 border-e rounded-e-lg' }\nconst flag = 'opts'\nconst header = 'x-request-id'\nconst requestId = 'req-1'\nconst cached = 'value-from-db'\nconst sentence = 'a msg-1 sent by the queue'",
			}),
		).toEqual([])
	})

	it('reads a product name as written (DynamoDB, an S3 eTag), and still the abbreviation beside it', async () => {
		expect(
			await messagesOf(fullNames, {
				'src/a.ts':
					'const DynamoDBClient = core.DynamoDBClient\ntype DynamoDBStreamRecord = { eTag: string }\nconst MongoDBUri = 1',
			}),
		).toEqual([])
		expect(
			await messagesOf(fullNames, {
				'src/a.ts': 'const dynamoDbClient = 1\nconst userDb = 2',
			}),
		).toHaveLength(2)
	})

	it('reads a single capital letter inside a name as a letter (stemEndsWithE)', async () => {
		expect(
			await messagesOf(fullNames, {
				'src/a.ts':
					'function stemEndsWithE(stem: string) {}\nconst endsWithI = true',
			}),
		).toEqual([])
		expect(
			await messagesOf(fullNames, {
				'src/a.ts': 'const E = 1\nconst handleE = (e: Event) => e',
			}),
		).toHaveLength(2)
	})

	it('refuses an abbreviation in a file or folder name', async () => {
		expect(
			await messagesOf(fullNames, {
				'src/cfg/user.repo.ts': 'export const user = 1',
			}),
		).toEqual([
			expect.stringContaining('the path carries the abbreviation `cfg`'),
		])
	})

	it('does not split a word that only contains an abbreviation', async () => {
		expect(
			await messagesOf(fullNames, {
				'src/a.ts':
					'const response = resolve(value)\nconst element = numberOf(string)\nconst valueOf = 1',
			}),
		).toEqual([])
	})

	it('reads no ttl, del, incr or decr in a third-party call, an import or a string', async () => {
		expect(
			await messagesOf(fullNames, {
				'src/a.ts': [
					"import { ttl } from 'redis-helpers'",
					'await client.incr(key)',
					'await client.decr(key)',
					'await client.del(...keys)',
					'const remaining = await client.pttl(key)',
					'const left = await client.ttl(key)',
					"const label = 'Configuración del usuario'",
				].join('\n'),
			}),
		).toEqual([])
	})

	it('keeps the library idioms t, _ and z', async () => {
		expect(
			await messagesOf(fullNames, {
				'src/a.ts':
					"const t = useTranslations()\nconst [_, second] = pair\nimport { z } from 'zod'\nlist.map((_) => 1)",
			}),
		).toEqual([])
	})

	it('reads every name a declaration binds', () => {
		expect(
			declaredNames(
				'const { a, b: c, ...d } = x\nconst [e, f] = y\nfunction g(h, i = 1) {}',
			).map((declaration) => declaration.name),
		).toEqual(
			expect.arrayContaining([
				'a',
				'c',
				'd',
				'e',
				'f',
				'g',
				'h',
				'i',
			]),
		)
	})

	describe('an injected dependency carries its type name', () => {
		it.each([
			[
				"Repository<'user'>",
				'userRepository',
			],
			[
				"Repository<'user_session'>",
				'userSessionRepository',
			],
			[
				"Mocked<Repository<'user'>>",
				'userRepository',
			],
			[
				'ClockService',
				'clockService',
			],
			[
				'ConfigService<Environment, true>',
				'configService',
			],
			[
				'IPaymentAdapter',
				'paymentAdapter',
			],
		])('%s → %s', (type, name) => {
			expect(dependencyName(type)?.exact).toBe(name)
			expect(namesDependency(name, type)).toBe(true)
		})

		it('reads the table from @InjectRepository when the type does not carry it', async () => {
			const messages = await messagesOf(fullNames, {
				'src/a.ts':
					"export class A {\n  constructor(\n    @InjectRepository('user') readonly user: TableRepository,\n    @InjectRepository('post') readonly postRepository: TableRepository,\n  ) {}\n}",
			})

			expect(messages).toEqual([
				expect.stringContaining('call it `userRepository`'),
			])
		})

		it('names a prefixed table’s repository with or without its domain prefix', () => {
			expect(
				namesDependency('iamUserRepository', "Repository<'iam_user'>"),
			).toBe(true)
			expect(namesDependency('userRepository', "Repository<'iam_user'>")).toBe(
				true,
			)
			expect(
				namesDependency('actorUserRepository', "Repository<'iam_user'>"),
			).toBe(true)
			expect(namesDependency('user', "Repository<'iam_user'>")).toBe(false)
			expect(namesDependency('iamRepository', "Repository<'iam_user'>")).toBe(
				false,
			)
			expect(dependencyName("Repository<'user'>")?.short).toBe(undefined)
		})

		it('accepts a name that qualifies the type', () => {
			expect(namesDependency('auditLogger', 'Logger')).toBe(true)
		})

		it.each([
			[
				'clock',
				'ClockService',
			],
			[
				'user',
				"Repository<'user'>",
			],
			[
				'otp',
				'OtpService',
			],
		])('refuses %s: %s', (name, type) => {
			expect(namesDependency(name, type)).toBe(false)
		})

		it('does not judge a type that is not a dependency', () => {
			expect(dependencyName("Record<'stripe', IPaymentAdapter>")).toBe(
				undefined,
			)
			expect(dependencyName('string')).toBe(undefined)
			expect(dependencyName('ConfigType<typeof clientConfig>')).toBe(undefined)
			expect(dependencyName('NodePgDatabase<Schema>')).toBe(undefined)
		})

		it('reads a dependency injected as a field', async () => {
			const messages = await messagesOf(fullNames, {
				'src/a.ts':
					"export class A {\n  @Inject(CLOCK) private readonly clock!: ClockService\n  @InjectRepository('post') readonly post!: TableRepository\n}",
			})

			expect(messages).toEqual([
				expect.stringContaining('call it `clockService`'),
				expect.stringContaining('call it `postRepository`'),
			])
		})

		it('reads constructor parameters with a modifier and typed mocks', async () => {
			const messages = await messagesOf(fullNames, {
				'src/a.ts':
					"export class A {\n  constructor(\n    @Inject(CLOCK) private readonly clock: ClockService,\n    @InjectRepository('user') private readonly userRepository: Repository<'user'>,\n    plain: ClockService,\n  ) {}\n}\nlet user: Mocked<Repository<'user'>>",
			})

			expect(messages).toEqual([
				expect.stringContaining('call it `clockService`'),
				expect.stringContaining('call it `userRepository`'),
			])
		})
	})
})

const USER_SCHEMA = {
	'domains/iam/src/user.schema.ts':
		"export const userSchema = z.object({ user_id: PrefixedIdSchema('usr') })\nexport const timeZoneSchema = z.enum([])",
}

describe('COM-11 · a component name carries its subject', () => {
	it.each([
		'name-setting',
		'time-zone-setting',
		'account-menu',
		'locale-switcher',
		'list',
	])('refuses %s', async (folder) => {
		const messages = await messagesOf(componentSubject, {
			...USER_SCHEMA,
			[`apps/console/src/ui/${folder}/${folder}.tsx`]: 'export {}',
		})

		expect(messages).toHaveLength(1)
	})

	it.each([
		'user-name-setting',
		'user-time-zone-setting',
		'users-table',
		'application-locale-switcher',
		'unavailable',
	])('accepts %s', async (folder) => {
		const messages = await messagesOf(componentSubject, {
			...USER_SCHEMA,
			[`packages/web-ui/src/features/account/components/${folder}/${folder}.tsx`]:
				'export {}',
		})

		expect(messages).toEqual([])
	})

	it.each([
		'packages/web-ui/src/features/account/components/name-setting/name-setting.tsx',
		'packages/web-ui/src/ui/locale-switcher/locale-switcher.tsx',
		'packages/web-ui/src/layouts/account-menu/account-menu.tsx',
	])('reads packages/web-ui like an app: refuses %s', async (file) => {
		const messages = await messagesOf(componentSubject, {
			...USER_SCHEMA,
			[file]: 'export {}',
		})

		expect(messages).toHaveLength(1)
	})

	it('reads only object schemas as entities: an enum is not a subject', async () => {
		const messages = await messagesOf(componentSubject, {
			...USER_SCHEMA,
			'apps/console/src/ui/time-zone-picker/time-zone-picker.tsx': 'export {}',
		})

		expect(messages).toHaveLength(1)
	})

	it('skips, rather than passes, a project with no contract to judge against', async () => {
		const result = await componentSubject.run(
			contextOf({
				'apps/console/src/ui/name-setting/name-setting.tsx': 'export {}',
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('does not judge the react-ui library', async () => {
		const result = await componentSubject.run(
			contextOf({
				...USER_SCHEMA,
				'package.json': '{"name":"@turystack/react-ui"}',
				'src/ui/list/list.tsx': 'export {}',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('PRJ-10 / TXT-7 · the project is Title Case in human text', () => {
	it('reads a one-word page title as human text', async () => {
		expect(
			await messagesOf(projectNameCase, {
				'apps/web/index.html': '<title>acme</title>',
				'package.json': '{"name":"acme"}',
			}),
		).toHaveLength(1)
	})

	it.each([
		'acme is healthy',
		'acme · Console',
		'Welcome to acme.',
	])('refuses %j', (text) => {
		expect(writesSlugInLowercase(text, 'acme')).toBe(true)
	})

	it.each([
		'Acme is healthy',
		'acme',
		'@acme/contract',
		'http://auth.acme.localhost:1355',
		'ana@acme.test',
		'postgres://acme:acme@localhost:5432/acme',
		'acme_test database',
		'see acme.com.br for more',
		'the acme-console app',
	])('allows %j', (text) => {
		expect(writesSlugInLowercase(text, 'acme')).toBe(false)
	})

	it('skips a project whose root manifest names no slug', async () => {
		const result = await projectNameCase.run(
			contextOf({
				'src/a.ts': "const message = 'acme is healthy'",
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('reads the scoped name without its scope', async () => {
		const messages = await messagesOf(projectNameCase, {
			'package.json': '{"name":"@acme/root"}',
			'src/a.ts': "const message = 'root is healthy'",
		})

		expect(messages).toHaveLength(1)
	})
})

describe('a statement ends at a newline without a semicolon', () => {
	it('does not read the next statement into an operand', async () => {
		expect(
			await linesOf(
				callInCondition,
				'const ready = loaded || cached\n\nif (!ready) {\n  load()\n}\nawait run()\nconst shown = visible && open',
			),
		).toEqual([])
	})

	it('follows an operand onto the next line when an operator carries it', async () => {
		expect(
			await linesOf(
				callInCondition,
				'const ready =\n  loaded &&\n  (await isFresh(cache))\n    ? 1\n    : 2\nconst other = value\n  .trim()',
			),
		).toEqual([
			3,
		])
	})
})

describe('where a condition starts and what is a ternary', () => {
	const conditionsOf = (code: string) =>
		conditionRanges(code).map(([from, to]) => code.slice(from, to).trim())

	it.each([
		[
			'an optional chain inside the test',
			'const a = order.get(id)?.open ? 1 : 2',
			'order.get(id)?.open',
		],
		[
			'a comparison',
			"const a = order.status === 'open' ? 1 : 2",
			"order.status === 'open'",
		],
		[
			'every operand of an || chain',
			'const a = isOpen || isLate ? 1 : 2',
			'isOpen || isLate',
		],
		[
			'the body of an arrow',
			'const a = (order) => order.open ? 1 : 2',
			'order.open',
		],
		[
			'what a return gives back',
			'return isOpen ? 1 : 2',
			'isOpen',
		],
		[
			'the start of the code',
			'isOpen ? 1 : 2',
			'isOpen',
		],
		[
			'a bracket that never opened',
			'} isOpen) ? 1 : 2',
			'',
		],
	])('reads a ternary from %s', (_, code, condition) => {
		expect(conditionsOf(code)).toEqual([
			condition,
		])
	})

	it('reads each ternary of a nested one', () => {
		expect(conditionsOf('const a = one ? two ? 1 : 2 : 3')).toHaveLength(2)
	})

	it.each([
		[
			'an optional parameter',
			'function a(order?: Order) {}',
		],
		[
			'an optional last parameter of an arrow type',
			'type A = (order?) => void',
		],
		[
			'an optional member without a type',
			'class A { order?; other: string }',
		],
		[
			'an optional chain and a fallback',
			'const a = order?.name ?? other',
		],
		[
			'a ? the code ends on',
			'const a = order ?',
		],
		[
			'an if that never closes',
			'if (order.open',
		],
		[
			'a for that never closes',
			'for (const a of order',
		],
	])('reads no condition in %s', (_, code) => {
		expect(conditionsOf(code)).toEqual([])
	})

	it('reads a ternary whose branches hold an arrow and an object', () => {
		expect(
			conditionsOf('const a = isOpen ? (b) => ({ c: b }) : undefined'),
		).toEqual([
			'isOpen',
		])
	})

	it('finds the bracket that opens another, and none for what is no bracket', () => {
		expect(openOf('a(b[0], {})', 10)).toBe(1)
		expect(openOf('a)', 1)).toBe(-1)
		expect(openOf('ab', 1)).toBe(-1)
	})
})

describe('the names of code that is cut short', () => {
	it.each([
		[
			'a pattern',
			'const { order',
			[],
		],
		[
			'a parameter list',
			'function read(order',
			[
				'read',
			],
		],
		[
			'an import',
			'import { type Order',
			[
				'Order',
			],
		],
	])('reads what %s still declares', (_, source, names) => {
		expect(declaredNames(source).map(({ name }) => name)).toEqual(names)
	})

	it('reads no name in a nested or a computed entry of a pattern', () => {
		expect(
			declaredNames('const { [key]: value, order } = input').map(
				({ name }) => name,
			),
		).toEqual([
			'order',
		])
	})
})

describe('the words of a name', () => {
	it.each([
		[
			'orderId',
			[
				'order',
				'id',
			],
		],
		[
			'_HTTPClient$name',
			[
				'http',
				'client',
				'name',
			],
		],
		[
			'order-list_item',
			[
				'order',
				'list',
				'item',
			],
		],
	])('of %s', (name, words) => {
		expect(nameWords(name)).toEqual(words)
	})
})
