import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	appEnvKeys,
	dotenvKeys,
	dynamoTables,
	envNames,
	infraNames,
	loadEnvCatalog,
	mask,
	schemaKeys,
	workflowNames,
} from '@/checks/env-names.js'

// turystack-proof:pattern-data — the projects below hold deliberate violations, as data.

/**
 * A stand-in for `@turystack/nestjs-config/env`, written into a temp project's
 * `node_modules`, so these tests prove the gate against the catalog's contract
 * without waiting on the real package to be built.
 */
const ENTRIES = `
const entry = { owner: 'project', secret: false, where: ['api'], description: '', schema: {} }
export const ENV = {
  NODE_ENV: entry, PORT: entry, DATABASE_URL: entry, ACCESS_SECRET: entry,
  BUCKET_NAME: entry, REDIS_URL: entry, EVENT_BUS_NAME: entry, STAGE: entry,
  AWS_ACCOUNT: entry, MICROSOFT_TENANT_ID: entry,
  BLUEPRINT_PASSWORD: entry, BLUEPRINT_SESSION_SECRET: entry, VITE_API_BASE_URL: entry,
}
export const ENV_ALIASES = {
  JWT_SECRET: 'ACCESS_SECRET', STORAGE_BUCKET: 'BUCKET_NAME', AUTH_SECRET: 'BLUEPRINT_SESSION_SECRET',
  REDIS_HOST: 'REDIS_URL', POSTGRES_URL: 'DATABASE_URL', EVENTBUS_NAME: 'EVENT_BUS_NAME',
  API_BASE_URL: 'VITE_API_BASE_URL', VITE_API_URL: 'VITE_API_BASE_URL',
  AZURE_TENANT_ID: 'MICROSOFT_TENANT_ID',
}
`
const FUNCTIONS = `
export function isCatalogued(name) {
  return Object.hasOwn(ENV, name) || /^[A-Z][A-Z0-9_]*_ORIGIN$/.test(name) || /^STREAM_[A-Z][A-Z0-9_]*$/.test(name)
}
export const originEnvName = (audience) => audience.replaceAll('-', '_').toUpperCase() + '_ORIGIN'
export const streamEnvName = (table) => 'STREAM_' + table.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replaceAll('-', '_').toUpperCase()
`

const temps: string[] = []

type Install = 'none' | 'no-subpath' | 'full' | 'data-only'

function project(install: Install = 'full'): string {
	const root = mkdtempSync(join(tmpdir(), 'env-names-'))

	temps.push(root)

	if (install === 'none') {
		return root
	}

	const pkg = join(root, 'node_modules', '@turystack', 'nestjs-config')
	const subpath = install !== 'no-subpath'

	mkdirSync(join(pkg, 'dist', 'env'), {
		recursive: true,
	})
	writeFileSync(
		join(pkg, 'package.json'),
		JSON.stringify({
			exports: {
				'.': {
					default: './dist/index.js',
				},
				...(subpath
					? {
							'./env': {
								default: './dist/env/index.js',
								import: './dist/env/index.js',
							},
						}
					: {}),
			},
			name: '@turystack/nestjs-config',
			type: 'module',
		}),
	)
	writeFileSync(join(pkg, 'dist', 'index.js'), 'export {}\n')

	if (subpath) {
		writeFileSync(
			join(pkg, 'dist', 'env', 'index.js'),
			install === 'full' ? ENTRIES + FUNCTIONS : ENTRIES,
		)
	}

	return root
}

afterAll(() => {
	for (const root of temps) {
		rmSync(root, {
			force: true,
			recursive: true,
		})
	}
})

function contextOf(
	workingDirectory: string,
	files: Record<string, string>,
): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory,
	}
}

async function findings(files: Record<string, string>, install?: Install) {
	const result = await envNames.run(contextOf(project(install), files))

	return result.violations.map((v) => `${v.file}:${v.line} ${v.message}`)
}

/** A workflow `\${{ … }}` expression, built so it is not read as a template slot. */
const expression = (inner: string) =>
	[
		'$',
		'{{ ',
		inner,
		' }}',
	].join('')

const SCHEMA = 'apps/api/src/config.schema.ts'
const CONSOLE = 'apps/console/package.json'
const CLEAN_SCHEMA = [
	"import { envSchema, ORIGIN_SCHEMA } from '@turystack/nestjs-config/env'",
	'',
	'export const configSchema = defineConfigSchema({',
	"  ...envSchema('NODE_ENV', 'PORT', 'DATABASE_URL'),",
	'  // STORAGE_BUCKET: z.string() — a comment is not a key',
	'  CONSOLE_ORIGIN: ORIGIN_SCHEMA,',
	"  PARTNER_WEBHOOK: z.string().url().default('https://example.com/x'),",
	'})',
].join('\n')

describe('gate:env-names · catalog loading', () => {
	it('skips with a note when the project has no catalog', async () => {
		const result = await envNames.run(
			contextOf(project('none'), {
				[SCHEMA]: CLEAN_SCHEMA,
			}),
		)

		expect(result.state).toBe('skipped')
		expect(result.summary).toContain(
			'skipped: nestjs-config without the env catalog',
		)
		expect(result.violations).toEqual([])
	})

	it('skips when nestjs-config is installed without the env subpath', async () => {
		const result = await envNames.run(
			contextOf(project('no-subpath'), {
				[SCHEMA]: CLEAN_SCHEMA,
			}),
		)

		expect(result.state).toBe('skipped')
		expect(result.summary).toContain('without the env catalog')
	})

	it('loads the catalog from the project node_modules', async () => {
		const loaded = await loadEnvCatalog(project())

		expect('catalog' in loaded && loaded.catalog.aliases.STORAGE_BUCKET).toBe(
			'BUCKET_NAME',
		)
	})

	it('falls back to both patterns when the catalog exports no isCatalogued', async () => {
		const loaded = await loadEnvCatalog(project('data-only'))

		if (!('catalog' in loaded)) {
			throw new Error(loaded.reason)
		}

		expect(loaded.catalog.isCatalogued('STREAM_ORDER')).toBe(true)
		expect(loaded.catalog.isCatalogued('CONSOLE_ORIGIN')).toBe(true)
		expect(loaded.catalog.isCatalogued('STREAM_')).toBe(false)
		expect(loaded.catalog.isCatalogued('STRIPE_KEY')).toBe(false)
		expect(loaded.catalog.naming.stream('orderItem')).toBe('STREAM_ORDER_ITEM')
	})

	it('reads nothing to inspect as skipped, not pass', async () => {
		const result = await envNames.run(
			contextOf(project(), {
				'src/index.ts': 'export {}',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('gate:env-names · ARC-TOP-8 findings', () => {
	it('passes a schema built from envSchema plus its own declared key', async () => {
		const result = await envNames.run(
			contextOf(project(), {
				'.env.example':
					'# comment\nNODE_ENV=development\nPORT=3000\nPARTNER_WEBHOOK=\nCONSOLE_ORIGIN=http://localhost:5173\n',
				[CONSOLE]: '{}',
				[SCHEMA]: CLEAN_SCHEMA,
			}),
		)

		expect(result.violations.map((v) => v.message)).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('1 · names an alias with its fix, file and line', async () => {
		expect(
			await findings({
				'.github/workflows/deploy.yml': `jobs:\n  deploy:\n    env:\n      POSTGRES_URL: ${expression('secrets.POSTGRES_URL')}\n`,
				'apps/blueprint/.env.example': 'BLUEPRINT_PASSWORD=\nAUTH_SECRET=\n',
				'infra/infra.ts': "const bucket = 'STORAGE_BUCKET'\n",
				[SCHEMA]: CLEAN_SCHEMA,
				[CONSOLE]: '{}',
			}),
		).toEqual([
			expect.stringMatching(
				/^apps\/blueprint\/\.env\.example:2 AUTH_SECRET → use BLUEPRINT_SESSION_SECRET — the catalog/,
			),
			expect.stringMatching(
				/^infra\/infra\.ts:1 STORAGE_BUCKET → use BUCKET_NAME/,
			),
			expect.stringMatching(
				/^\.github\/workflows\/deploy\.yml:4 POSTGRES_URL → use DATABASE_URL/,
			),
		])
	})

	it('2 · refuses an undeclared, uncatalogued .env.example key', async () => {
		expect(
			await findings({
				'.env': 'LOCAL_ONLY_THING=1\n',
				'.env.example': 'PORT=3000\nSTRIPE_KEY=\n',
				'infra/.env.example': 'STAGE=dev\nINFRA_ONLY=1\n',
				'packages/mailer/.env.example': 'SMTP_HOST=\n',
				[CONSOLE]: '{}',
				[SCHEMA]: CLEAN_SCHEMA,
			}),
		).toEqual([
			".env.example:2 STRIPE_KEY is not in @turystack/nestjs-config/env and nothing in the project declares it (a config.schema.ts, or this app's ImportMetaEnv / src/env.ts) → use the catalog's name, or declare it where the app reads its env",
			'infra/.env.example:2 INFRA_ONLY is not in @turystack/nestjs-config/env — infra and pipeline only use catalogued names',
			expect.stringMatching(
				/^packages\/mailer\/\.env\.example:1 SMTP_HOST is not in/,
			),
		])
	})

	it("2 · accepts an app's own declared keys — ImportMetaEnv and its zod env file", async () => {
		const files = {
			'apps/blueprint/.env.example': 'NEXT_PUBLIC_SITE=\nBLUEPRINT_PASSWORD=\n',
			'apps/blueprint/src/lib/env.ts':
				"export const env = z.object({ NEXT_PUBLIC_SITE: z.string(), 'NEXT_PUBLIC_X': z.string() }).parse(process.env)",
			'apps/web/.env.example': 'VITE_SENTRY_DSN=\nVITE_API_BASE_URL=\n',
			'apps/web/src/vite-env.d.ts':
				'interface ImportMetaEnv {\n  readonly VITE_SENTRY_DSN?: string\n}',
		}

		expect(await findings(files)).toEqual([])
		// The declaration is the app's own: another app listing the key is refused.
		expect(
			await findings({
				...files,
				'apps/site/.env.example': 'VITE_SENTRY_DSN=\n',
			}),
		).toEqual([
			expect.stringMatching(
				/^apps\/site\/\.env\.example:1 VITE_SENTRY_DSN is not in/,
			),
		])
	})

	it('2 · accepts a key of the root that a root script reads, and only the root one', async () => {
		const files = {
			'.env.example': 'MOBILE_TEAM=\nMOBILE_KEYSTORE=\nMOBILE_ALIAS=\n',
			'scripts/mobile/generate.ts':
				"const { MOBILE_TEAM } = process.env\nconst keystore = process.env['MOBILE_KEYSTORE']",
			'scripts/mobile/sign.sh': '# signs\necho "$MOBILE_ALIAS"\n',
			[CONSOLE]: '{}',
			[SCHEMA]: CLEAN_SCHEMA,
		}

		expect(await findings(files)).toEqual([])
		expect(
			await findings({
				...files,
				'.env.example': 'MOBILE_OTHER=\n',
				'packages/mailer/.env.example': 'MOBILE_TEAM=\n',
				'scripts/mobile/sign.sh': '# MOBILE_OTHER, $MOBILE_OTHER\n',
			}),
		).toEqual([
			expect.stringMatching(/^\.env\.example:1 MOBILE_OTHER is not in/),
			expect.stringMatching(
				/^packages\/mailer\/\.env\.example:1 MOBILE_TEAM is not in/,
			),
		])
	})

	it('2 · accepts a key of the root that native.config.ts lists, for the project or one app', async () => {
		const files = {
			'.env.example': 'API_URL=\nMAPS_KEY=\n',
			'native.config.ts': `export default defineNativeConfig({
				apis: { e2e: { port: 1, variables: { API_MOCK: 'x' } } },
				apps: {
					customer: {
						variables: [{ name: 'MAPS_KEY', setting: 'ACME_MAPS_KEY', purpose: 'the map' }],
					},
				},
				variables: [
					// { name: 'OLD_KEY' }
					{ address: true, name: "API_URL", purpose: 'the API, name: it', setting: 'ACME_API_URL' },
				],
			})`,
			[CONSOLE]: '{}',
			[SCHEMA]: CLEAN_SCHEMA,
		}

		expect(await findings(files)).toEqual([])
		expect(
			await findings({
				...files,
				'.env.example': 'ACME_API_URL=\nOLD_KEY=\n',
				'packages/mailer/.env.example': 'MAPS_KEY=\n',
			}),
		).toEqual([
			expect.stringMatching(/^\.env\.example:1 ACME_API_URL is not in/),
			expect.stringMatching(/^\.env\.example:2 OLD_KEY is not in/),
			expect.stringMatching(
				/^packages\/mailer\/\.env\.example:1 MAPS_KEY is not in/,
			),
		])
	})

	it('2 · accepts a key whose name a root script keeps in a property another one takes', async () => {
		const apps =
			"export const APPS = { console: { variable: 'MOBILE_CLIENT' } }"
		const files = {
			'.env.example': 'MOBILE_CLIENT=\n',
			'scripts/mobile/apps.ts': apps,
			'scripts/mobile/environment.ts': 'read(APPS[target.app].variable)',
			[CONSOLE]: '{}',
			[SCHEMA]: CLEAN_SCHEMA,
		}
		const refused = [
			expect.stringMatching(/^\.env\.example:1 MOBILE_CLIENT is not in/),
		]

		expect(await findings(files)).toEqual([])

		for (const [file, source] of [
			// Nobody takes the property: the name is written and never read.
			[
				'scripts/mobile/environment.ts',
				'// APPS[target.app].variable\nread(APPS.variables)',
			],
			[
				'scripts/mobile/environment.ts',
				"app.variable = 'x'",
			],
			// Another name in the same property.
			[
				'scripts/mobile/apps.ts',
				"export const APPS = { console: { variable: 'MOBILE_CLIENT_OLD' } }",
			],
		]) {
			expect(
				await findings({
					...files,
					[file]: source,
				}),
			).toEqual(refused)
		}

		// A test names it, and a test is not the program that reads it.
		const { 'scripts/mobile/apps.ts': table, ...others } = files

		expect(
			await findings({
				...others,
				'scripts/mobile/apps.test.ts': table,
			}),
		).toEqual(refused)
	})

	it('4 · workflows: `NOTICE_*` is what the pipeline hands its own command, never a secret', async () => {
		expect(
			(
				await findings({
					'.github/workflows/main.yml':
						'jobs:\n  notify:\n    steps:\n      - env:\n          NOTICE_AUTHOR: ${{ github.actor }}\n          OTHER: ${{ secrets.NOTICE_AUTHOR }}\n',
				})
			).map((finding) => finding.split(' is ')[0]),
		).toEqual([
			'.github/workflows/main.yml:6 OTHER',
			'.github/workflows/main.yml:6 NOTICE_AUTHOR',
		])
	})

	it('2 · accepts a key a site of the infra serves on /config.json', async () => {
		const files = {
			'apps/console/.env.example': 'MAPS_BROWSER_KEY=\n',
			'infra/infra.ts':
				"site({ app: 'console', publicKeys: { mapsKey: 'MAPS_BROWSER_KEY' } })",
		}

		expect(await findings(files)).toEqual([])
		expect(
			await findings({
				...files,
				'infra/infra.ts': "site({ app: 'console' })",
			}),
		).toEqual([
			expect.stringMatching(/MAPS_BROWSER_KEY is not in/),
		])
	})

	it('3 · refuses a catalogued key written by hand, plain or computed', async () => {
		const schema = [
			'export const configSchema = defineConfigSchema({',
			"  ...envSchema('NODE_ENV'),",
			'  PORT: IntSchema({ min: 1 }),',
			'  CONSOLE_ORIGIN: z.string().url(),',
			'  JWT_SECRET: z.string().min(32),',
			"  ['DATABASE_URL']: z.string().url(),",
			"  [originEnvName('console')]: ORIGIN_SCHEMA,",
			'})',
		].join('\n')

		expect(
			(
				await findings({
					[CONSOLE]: '{}',
					[SCHEMA]: schema,
				})
			).map((f) => f.split(' → ')[0]),
		).toEqual([
			`${SCHEMA}:3 PORT is catalogued but its validator is written by hand`,
			`${SCHEMA}:4 CONSOLE_ORIGIN is a catalogued origin but its validator is written by hand`,
			`${SCHEMA}:5 JWT_SECRET`,
			`${SCHEMA}:6 DATABASE_URL is catalogued but its validator is written by hand`,
		])
	})

	it('3 · reads defineConfigSchema(shape) through the const in the same file', async () => {
		const schema = [
			'const shape = {',
			"  ...envSchema('NODE_ENV'),",
			'  PORT: z.coerce.number().refine((v) => /\\d+\\/\\//.test(String(v))),',
			'  REDIS_URL: z.string(),',
			'}',
			'export const configSchema = defineConfigSchema(shape)',
		].join('\n')

		expect(
			(
				await findings({
					[SCHEMA]: schema,
				})
			).map((f) => f.split(' is ')[0]),
		).toEqual([
			`${SCHEMA}:3 PORT`,
			`${SCHEMA}:4 REDIS_URL`,
		])
	})

	it('4 · infra and pipeline name only catalogued variables, in env positions', async () => {
		const infra = [
			"const table = new aws.dynamodb.Table('order', { streamViewType: 'NEW_AND_OLD_IMAGES' })",
			'new sst.aws.Function("workers", {',
			'  environment: {',
			'    STAGE: $app.stage,',
			`    STREAM_ORDER: aws.ssm.getParameterOutput({ name: \`${'$'}{ssm}/STREAM_ORDER\` }).value,`,
			"    'PAYMENTS_KEY': secret.value,",
			'  },',
			'})',
			"const key = new sst.Secret('MY_TOKEN')",
			'const region = process.env.AWS_REGION_NAME',
		].join('\n')

		expect(
			await findings({
				'infra/stacks/workers.ts': infra,
				'pipeline/pipeline.ts':
					"export const secrets = ['DATABASE_URL', 'SLACK_WEBHOOK']\nconst stage = env('STAGE')",
			}),
		).toEqual([
			'infra/stacks/workers.ts:6 PAYMENTS_KEY is not in @turystack/nestjs-config/env — infra and pipeline only use catalogued names',
			expect.stringMatching(/^infra\/stacks\/workers\.ts:9 MY_TOKEN is not in/),
			expect.stringMatching(
				/^infra\/stacks\/workers\.ts:10 AWS_REGION_NAME is not in/,
			),
			expect.stringMatching(
				/^pipeline\/pipeline\.ts:1 SLACK_WEBHOOK is not in/,
			),
		])
	})

	it('4 · workflows: env keys, vars and secrets catalogued; GitHub own names allowed', async () => {
		const workflow = [
			'env:',
			'  CI: true',
			'  STAGE: dev',
			'  DEPLOY_REGION: us-east-1',
			'jobs:',
			'  publish:',
			'    steps:',
			`      - run: npm publish --token ${expression('secrets.NPM_TOKEN')} ${expression('secrets.GITHUB_TOKEN')}`,
			`      - run: echo ${expression('vars.AWS_ACCOUNT')} ${expression('vars.TEAM_CHANNEL')} ${expression('github.ref')}`,
			'      - run: |',
			'          export REDIS_HOST=x',
			'          JWT_SECRET=abc pnpm deploy',
			'        env:',
			`          GITHUB_SHA_SHORT: ${expression('github.sha')}`,
			'          RUNNER_TEMP_DIR: /tmp',
			`          NODE_AUTH_TOKEN: ${expression('secrets.NPM_TOKEN')}`,
		].join('\n')

		expect(
			await findings({
				'.github/workflows/publish.yml': workflow,
			}),
		).toEqual([
			'.github/workflows/publish.yml:4 DEPLOY_REGION is not in @turystack/nestjs-config/env — infra and pipeline only use catalogued names',
			expect.stringMatching(
				/^\.github\/workflows\/publish\.yml:9 TEAM_CHANNEL is not in/,
			),
			expect.stringMatching(
				/^\.github\/workflows\/publish\.yml:11 REDIS_HOST → use REDIS_URL/,
			),
			expect.stringMatching(
				/^\.github\/workflows\/publish\.yml:12 JWT_SECRET → use ACCESS_SECRET/,
			),
		])
	})

	it('4 · workflows: `GH_TOKEN` is what the gh command reads, never a secret of the project', async () => {
		expect(
			await findings({
				'.github/workflows/release.yml': [
					'jobs:',
					'  release:',
					'    steps:',
					'      - run: gh release create v1',
					'        env:',
					`          GH_TOKEN: ${expression('github.token')}`,
					'      - run: gh release create v1',
					'        env:',
					`          GH_TOKEN: ${expression('secrets.GH_TOKEN')}`,
				].join('\n'),
			}),
		).toEqual([
			expect.stringMatching(
				/^\.github\/workflows\/release\.yml:9 GH_TOKEN is not in/,
			),
		])
	})

	it('5 · an origin names an app — a typo or a generic name is refused', async () => {
		expect(
			await findings({
				'.env.example':
					'CONSOLE_ORIGIN=\nBACK_OFFICE_ORIGIN=\nCONSOL_ORIGIN=\nCORS_ORIGIN=\n',
				'apps/back-office/package.json': '{}',
				[CONSOLE]: '{}',
			}),
		).toEqual([
			'.env.example:3 CONSOL_ORIGIN names no app — an origin is originEnvName(<app>) for a folder in apps/ (BACK_OFFICE_ORIGIN, CONSOLE_ORIGIN) → fix the spelling, or add the app',
			expect.stringMatching(/^\.env\.example:4 CORS_ORIGIN names no app/),
		])
	})

	it('6 · a stream names a DynamoDB table when the tables are readable', async () => {
		const tables =
			"// DynamoDB tables\nexport const order = schema.table({ key: { partition: 'id' } })\nexport const tables = { order_item: schema.table({ key: { partition: 'id' } }) }"

		expect(
			await findings({
				'domains/sales/src/dynamo.tables.ts': tables,
				'infra/.env.example':
					'STREAM_ORDER=\nSTREAM_ORDER_ITEM=\nSTREAM_ORDR=\n',
			}),
		).toEqual([
			'infra/.env.example:3 STREAM_ORDR names no DynamoDB table — a stream variable is streamEnvName(<table>) (STREAM_ORDER, STREAM_ORDER_ITEM) → fix the spelling',
		])
		// No table to read: any STREAM_* is accepted.
		expect(
			await findings({
				'infra/.env.example': 'STREAM_ORDR=\n',
			}),
		).toEqual([])
	})
})

describe('env-names readers', () => {
	it('splits schema keys by where their validator comes from', () => {
		const keys = schemaKeys(
			"defineConfigSchema({\n  ...envSchema('A_B', \"C\"),\n  D: z.enum(['x', 'y']).default('x'),\n  e: z.string(),\n  [originEnvName('back-office')]: ORIGIN_SCHEMA,\n  [streamEnvName('orderItem')]: z.string(),\n})",
		)

		expect(keys.fromCatalog.map((key) => key.name)).toEqual([
			'A_B',
			'C',
		])
		expect(keys.byHand.map((key) => `${key.line}:${key.name}`)).toEqual([
			'3:D',
			'5:BACK_OFFICE_ORIGIN',
			'6:STREAM_ORDER_ITEM',
		])
	})

	it('does not blank a line after a regex holding //, nor read brackets in it', () => {
		const source = "const a = /^https?:[//]+[(]/.test(x); const b = 'KEEP'"

		expect(mask(source)).toContain("'KEEP'")
		expect(mask(source)).toHaveLength(source.length)
		expect(mask('const c = 4 / 2 // half')).toBe('const c = 4 / 2        ')
	})

	it('reads dotenv keys, with or without export', () => {
		expect(
			dotenvKeys('# X=1\nA=1\nexport B=2\n\n').map((key) => key.name),
		).toEqual([
			'A',
			'B',
		])
	})

	it('reads ImportMetaEnv keys and zod env file keys', () => {
		expect(
			appEnvKeys(
				'interface ImportMeta { env: X }\ninterface ImportMetaEnv {\n  readonly VITE_A: string\n  VITE_B?: string\n}',
				true,
			),
		).toEqual([
			'VITE_A',
			'VITE_B',
		])
		expect(
			appEnvKeys("z.object({ NEXT_PUBLIC_A: z.string(), 'B_C': x })", false),
		).toEqual([
			'NEXT_PUBLIC_A',
			'B_C',
		])
	})

	it('reads infra names only in env positions', () => {
		expect(
			infraNames(
				"const mode = 'PAY_PER_REQUEST'\nconst env: Record<string, string> = { STAGE: 'dev' }\nssm.get('/app/dev/DATABASE_URL')",
			).map((found) => `${found.line}:${found.name}`),
		).toEqual([
			'2:STAGE',
			'3:DATABASE_URL',
		])
	})

	it('reads workflow references and env keys, not comments', () => {
		expect(
			workflowNames(
				`# REDIS_HOST: no\nenv:\n  EVENTBUS_NAME: x\nrun: echo ${expression('vars.API_BASE_URL')} ${expression('env.STAGE')}\n`,
			).map((found) => `${found.line}:${found.kind}:${found.name}`),
		).toEqual([
			'3:env:EVENTBUS_NAME',
			'4:vars:API_BASE_URL',
			'4:alias:STAGE',
		])
	})

	it('reads a service container env for aliases only: those are the image names', () => {
		expect(
			workflowNames(
				[
					'jobs:',
					'  integration:',
					'    services:',
					'      postgres:',
					'        image: postgres:16-alpine',
					'        env:',
					'          POSTGRES_PASSWORD: postgres',
					'          POSTGRES_URL: x',
					'    env:',
					'      DATABASE_URL: x',
					'      SERVICE_TOKEN: y',
				].join('\n'),
			).map((found) => `${found.line}:${found.kind}:${found.name}`),
		).toEqual([
			'7:alias:POSTGRES_PASSWORD',
			'8:alias:POSTGRES_URL',
			'10:env:DATABASE_URL',
			'11:env:SERVICE_TOKEN',
		])
	})

	it('reads DynamoDB tables only from a file that mentions DynamoDB', () => {
		expect(dynamoTables('const order = s.table({})')).toEqual([])
		expect(dynamoTables('// dynamo\nconst order = s.table({})')).toEqual([
			'order',
		])
	})
})
