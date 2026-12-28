import { posix } from 'node:path'

import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { isGenerated } from '@/checks/generated-untouched.js'
import {
	isBlueprintApp,
	isReactUiProject,
	packageOf,
	projectName,
} from '@/checks/project-root.js'
import {
	isProjectSource,
	isTestFile,
	layerOf,
	ruleFor,
} from '@/checks/project-source.js'
import {
	importsOf,
	moduleReferences,
	scan,
	typeDeclarations,
} from '@/checks/source.js'
import { LIBRARY_DOMAIN_CODES } from '@/checks/workers-naming.js'

/**
 * Where a file of the acme review's laws (owner, 2026-11-08) may live.
 *
 * Every check here is a claim about a path, and each one replaces a sentence a
 * skill bound to `manual` that the first generated project broke anyway: a
 * `vitest.setup.ts` under `src/test/`, controllers flat beside their unit
 * tests, a `src/api/` of wrappers copied into four apps.
 */

const CONFIGURATION_FILE =
	/(?:^|\/)[^/]+\.(?:config|setup|global)\.[cm]?[jt]sx?$/
const TEST_FOLDER = /^(.*?(?:^|\/)src\/tests?)\//
const GRADLE_TEST_FOLDER = /^(.*?)src\/(?:test|androidTest)$/

/**
 * Whether the folder is a Gradle module's own test source set: `src/test/` or
 * `src/androidTest/` right beside the module's build script. Gradle fixes those
 * paths, so they are not the drawer `PRJ-9` refuses.
 */
function isGradleTestFolder(context: CheckContext, folder: string) {
	const module = GRADLE_TEST_FOLDER.exec(folder)?.[1]

	if (module === undefined) {
		return false
	}

	return (
		context.files.includes(`${module}build.gradle.kts`) ||
		context.files.includes(`${module}build.gradle`)
	)
}

/**
 * `PRJ-9` (backend) / `STR-7` (frontend) — configuration lives at the package
 * root, and there is no `src/test/`.
 *
 * A tool reads its configuration from the root; a `setupFiles` that points
 * into `src/test/` is a second place to look for it, and the folder it lives
 * in becomes the drawer every helper ends up in. The helpers have a home of
 * their own, `src/support/test/`. A Gradle module's test source set is the one
 * exception: its path is Gradle's, not the project's.
 */
export const configAtRoot: Check = {
	id: 'config-at-root',
	rules: [
		'PRJ-9',
		'STR-7',
	],
	run(context: CheckContext) {
		const violations: Violation[] = []
		const configurations = context.files.filter((file) => {
			const configuration = CONFIGURATION_FILE.test(file)
			const outside = /(?:^|\/)node_modules\//.test(file)
			const blueprint = isBlueprintApp(context, file)

			return configuration && !outside && !blueprint
		})

		for (const file of configurations) {
			const root = packageOf(context, file) ?? ''
			const folder = file.slice(0, Math.max(0, file.lastIndexOf('/')))

			if (folder === root) {
				continue
			}

			violations.push({
				file,
				message: `a configuration file under ${folder}/ — it lives at the package root (${root === '' ? '.' : root}/), where the tool reads it`,
				rule: ruleFor(context, file, {
					backend: 'PRJ-9',
					frontend: 'STR-7',
				}),
			})
		}

		const testFolders = new Map<string, string>()

		for (const file of context.files) {
			const folder = TEST_FOLDER.exec(file)?.[1]
			const known = testFolders.has(folder ?? '')
			const blueprint = isBlueprintApp(context, file)
			const skip = folder === undefined || known || blueprint

			if (skip || isGradleTestFolder(context, folder)) {
				continue
			}

			testFolders.set(folder, file)
		}

		for (const [folder, file] of testFolders) {
			violations.push({
				file: `${folder}/`,
				message:
					'a src/test/ folder — configuration goes to the package root and test helpers to src/support/test/',
				rule: ruleFor(context, file, {
					backend: 'PRJ-9',
					frontend: 'STR-7',
				}),
			})
		}

		return conclude(
			'config-at-root',
			violations,
			configurations.length + testFolders.size,
			'configuration file(s) and test folder(s)',
		)
	},
}

const CONTROLLER = /(?:^|\/)([^/]+)\.controller\.ts$/
const CONTROLLER_UNIT_TEST = /\.controller\.(?:[\w-]+\.)?(?:test|spec)\.tsx?$/
const APP_CONTROLLERS_TREE = /^apps\/[^/]+\/src\/controllers\//

/**
 * `CTL-10` / `TST-9` — one folder per controller, holding only the controller
 * and its route contract, and a controller is tested end to end only.
 *
 * Flat, an audience folder holds three files per resource and the unit test
 * proves, with the module mocked, what only the e2e can: that the route is
 * public, that the custom method parses, that the body is refused. The folder
 * is `<resource>/<resource>.controller.ts` beside its
 * `<resource>.controller.contract.ts`, and nothing else: the E2E is the app's
 * (`e2e/<audience>/<domain>/<resource>.e2e.test.ts`), and a helper of the
 * audience (`auth.rate-limit.ts`, `sign-in.completion.ts`) is the domain's or
 * an adapter's, never a file of the `controllers/` tree.
 */
export const controllerFolder: Check = {
	id: 'controller-folder',
	rules: [
		'CTL-10',
		'TST-9',
	],
	run(context: CheckContext) {
		const violations: Violation[] = []
		// Judged under a `controllers/` tree: an app's root `app.controller.ts`
		// is not a resource of an audience.
		const controllers = context.files.filter((file) => {
			const controller = CONTROLLER.test(file)
			const underControllers = /(?:^|\/)controllers\//.test(file)
			const blueprint = isBlueprintApp(context, file)

			return controller && underControllers && !blueprint
		})
		const unitTests = context.files.filter((file) => {
			const unitTest = CONTROLLER_UNIT_TEST.test(file)
			const endToEnd = /\.e2e\.(?:test|spec)\.tsx?$/.test(file)
			const blueprint = isBlueprintApp(context, file)

			return unitTest && !endToEnd && !blueprint
		})
		const strays = context.files.filter((file) => {
			const underTree = APP_CONTROLLERS_TREE.test(file)
			const name = file.split('/').pop() ?? ''
			const hidden = name.startsWith('.')
			const endToEnd = /\.e2e\.(?:test|spec)\.tsx?$/.test(file)
			const unitTest = CONTROLLER_UNIT_TEST.test(file) && !endToEnd
			const parts = file.split('/')
			const folder = parts.at(-2) ?? ''
			const controllerFile = name === `${folder}.controller.ts`
			const contractFile = name === `${folder}.controller.contract.ts`

			return (
				underTree && !hidden && !unitTest && !controllerFile && !contractFile
			)
		})

		for (const file of controllers) {
			const resource = CONTROLLER.exec(file)?.[1] ?? ''
			const parts = file.split('/')
			const folder = parts.at(-2)

			if (folder === resource) {
				continue
			}

			violations.push({
				file,
				message: `the controller sits in ${folder ?? '.'}/ — it is one folder per resource: ${parts
					.slice(0, -1)
					.join(
						'/',
					)}/${resource}/${resource}.controller.ts, its route contract beside it`,
				rule: 'CTL-10',
			})
		}

		const misplaced = new Set(
			controllers.filter((file) => {
				const resource = CONTROLLER.exec(file)?.[1] ?? ''

				return file.split('/').at(-2) !== resource
			}),
		)

		for (const file of strays) {
			const reported = misplaced.has(file)

			if (reported) {
				continue
			}

			const endToEnd = /\.e2e\.(?:test|spec)\.tsx?$/.test(file)
			const contract = file.endsWith('.controller.contract.ts')

			violations.push({
				file,
				message: endToEnd
					? "an E2E inside the controllers/ tree — the app's e2e/ holds it, mirroring the folder: e2e/<audience>/<domain>/<resource>.e2e.test.ts"
					: contract
						? 'a route contract outside its resource folder — it sits beside its controller: <resource>/<resource>.controller.contract.ts'
						: "a file of the controllers/ tree that is not a controller or its route contract — a controller folder holds only <resource>.controller.ts and <resource>.controller.contract.ts; the logic is the domain's, a provider binding an adapter's",
				rule: 'CTL-10',
			})
		}

		for (const file of unitTests) {
			violations.push({
				file,
				message:
					"a controller unit test — a controller is proved end to end (the app's e2e/<audience>/<domain>/<resource>.e2e.test.ts), which reaches what a mocked module cannot: the guard, the parse, the envelope",
				rule: 'TST-9',
			})
		}

		return conclude(
			'controller-folder',
			violations,
			controllers.length + unitTests.length + strays.length,
			'controller file(s)',
		)
	},
}

const API_CONTROLLER = /^apps\/[^/]+\/src\/controllers\/(.+)\.controller\.ts$/
const ROUTE_CONTRACT =
	/^apps\/[^/]+\/src\/controllers\/(.+)\.controller\.contract\.ts$/

/** `console/iam/member/member` → `console/iam/member`: the controller's mirror path. */
export function mirrorOfController(relative: string): string {
	const parts = relative.split('/')
	const resource = parts.at(-1) ?? ''
	const inOwnFolder = parts.at(-2) === resource
	const folders = parts.slice(0, inOwnFolder ? -2 : -1)

	return [
		...folders,
		resource,
	].join('/')
}

/**
 * `CTL-11` / `CTL-12` — a controller declares no schema, and its routes live
 * in the route contract beside it.
 *
 * `apps/api/src/controllers/<audience>/<domain>/<resource>/<resource>.controller.ts`
 * ↔ `<resource>.controller.contract.ts` in the same folder: each route's
 * `defineRoute`, its request and response and its mocks. With the two files
 * side by side, the schema of a route is found by its address, and a contract
 * with no controller (or the reverse) is an endpoint documented and not
 * served, or served and not documented.
 */
export const controllerContractMirror: Check = {
	id: 'controller-contract-mirror',
	rules: [
		'CTL-11',
		'CTL-12',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const controllers = context.files.filter((file) =>
			API_CONTROLLER.test(file),
		)
		const contracts = context.files.filter((file) => ROUTE_CONTRACT.test(file))
		const contractFiles = new Set(contracts)
		const controllerFiles = new Set(controllers)

		for (const file of controllers) {
			const source = await context.read(file)
			const { code } = scan(source)
			const zodUse = /\bz\s*\.\s*[a-zA-Z]/.exec(code)
			const zodImport = /\bfrom\s*['"]zod(?:\/[\w]+)?['"]/.exec(source)
			const declares = zodUse ?? zodImport

			if (declares) {
				violations.push({
					file,
					line: lineOf(source, declares.index),
					message:
						'the controller declares a schema — it imports its routes and their schemas from the .controller.contract.ts beside it',
					rule: 'CTL-11',
				})
			}

			const beside = file.replace(
				/\.controller\.ts$/,
				'.controller.contract.ts',
			)
			const mirrored = contractFiles.has(beside)
			const contractExists = contracts.length > 0

			if (mirrored || !contractExists) {
				continue
			}

			violations.push({
				file,
				message: `no route contract beside it — its routes, their schemas and mocks belong in ${beside}`,
				rule: 'CTL-12',
			})
		}

		for (const file of contracts) {
			const beside = file.replace(
				/\.controller\.contract\.ts$/,
				'.controller.ts',
			)
			const served = controllerFiles.has(beside)

			if (served || controllers.length === 0) {
				continue
			}

			violations.push({
				file,
				message: `no controller beside this route contract — expected ${beside}`,
				rule: 'CTL-12',
			})
		}

		return conclude(
			'controller-contract-mirror',
			violations,
			controllers.length + contracts.length,
			'controller and contract file(s)',
		)
	},
}

const AUDIENCE_FILE = /^(apps\/[^/]+)\/src\/controllers\/([^/]+)\//

/**
 * The audience a specifier written in `file` lands in, under the same app's
 * `src/controllers/`: by the `@/` alias (`@/controllers/console/…`) or by a
 * relative path. A package, or a module outside the tree, lands in none.
 */
export function audienceReached(
	file: string,
	module: string,
): string | undefined {
	const app = AUDIENCE_FILE.exec(file)?.[1]

	if (app === undefined) {
		return undefined
	}

	let target: string | undefined

	if (module.startsWith('@/')) {
		target = `${app}/src/${module.slice(2)}`
	} else if (module.startsWith('./') || module.startsWith('../')) {
		target = posix.join(posix.dirname(file), module)
	}

	if (target === undefined) {
		return undefined
	}

	const reached = AUDIENCE_FILE.exec(`${posix.normalize(target)}/`)

	return reached?.[1] === app ? reached[2] : undefined
}

/**
 * `CTL-16` — an audience declares its own contract.
 *
 * A controller and its route contract read their requests, responses and
 * mocks from their own audience: picked from the domain's entity schemas in
 * `apps/<app>/src/controllers/<audience>/`, never imported from another
 * audience's folder. The backoffice importing the console's
 * `changePasswordBody` ties one surface's document to another's: a change
 * the console needs reaches the backoffice unasked. Each audience writes its
 * own, even when it repeats another's word for word. Every door counts —
 * `import … from`, `export … from`, `import()`, `require()` — through the
 * `@/` alias or a relative path, read from code, so a comment or a string
 * naming another audience is not an import.
 */
export const audienceImports: Check = {
	id: 'audience-imports',
	rules: [
		'CTL-16',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const underTree = AUDIENCE_FILE.test(file)
			const script = /\.[cm]?[jt]sx?$/.test(file)

			return underTree && script
		})

		for (const file of files) {
			const audience = AUDIENCE_FILE.exec(file)?.[2]
			const source = await context.read(file)

			for (const reference of moduleReferences(source)) {
				const reached = audienceReached(file, reference.module)
				const crosses = reached !== undefined && reached !== audience

				if (!crosses) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, reference.offset),
					message: `imports \`${reference.module}\`, a file of the ${reached} audience — the ${audience} audience declares its own schemas in its own <resource>.controller.contract.ts, picked from the domain's entity schemas, even when they repeat the ${reached} ones`,
					rule: 'CTL-16',
				})
			}
		}

		return conclude(
			'audience-imports',
			violations,
			files.length,
			'controller and contract file(s)',
		)
	},
}

const APP_API_FOLDER = /^(apps\/[^/]+)\/src\/api\//

/**
 * `API-9` — an app has no `src/api/`.
 *
 * The folder was a transport copied byte for byte into four apps and a layer
 * of wrappers that renamed a type and forwarded options. The client is Kubb's
 * own, configured once from `main.tsx` with `configureSdkClient` of
 * `@<scope>/web-ui/client`; a component imports the SDK's hooks directly.
 */
export const noApiFolder: Check = {
	id: 'no-api-folder',
	rules: [
		'API-9',
	],
	run(context: CheckContext) {
		const apps = new Set(
			context.files
				.map((file) => /^(apps\/[^/]+)\//.exec(file)?.[1])
				.filter((app): app is string => app !== undefined)
				.filter((app) => !isBlueprintApp(context, `${app}/`)),
		)
		const offending = new Map<string, number>()

		for (const file of context.files) {
			const app = APP_API_FOLDER.exec(file)?.[1]
			const frontend = layerOf(context, file) === 'frontend'

			// `API-9` is the frontend's law: a backend app's `src/api/` is not it.
			if (app === undefined || !frontend) {
				continue
			}

			offending.set(app, (offending.get(app) ?? 0) + 1)
		}

		const violations: Violation[] = [
			...offending,
		].map(([app, count]) => ({
			file: `${app}/src/api/`,
			message: `${count} file(s) in src/api/ — the client is Kubb's own, configured once from main.tsx with configureSdkClient of @<scope>/web-ui/client; components import ~sdk hooks and types directly, and a helper that is not the API goes to src/support/`,
			rule: 'API-9',
		}))

		return conclude('no-api-folder', violations, apps.size, 'app(s)')
	},
}

const STAGE_CONFIG_SOURCE = /^apps\/[^/]+\/src\/.+\.tsx?$/

/** Vite's own flags: what the build is, never what the stage holds. */
const BUILD_FLAG =
	/\bimport\.meta\.env\.(?!(?:DEV|PROD|MODE|SSR|BASE_URL)\b)(\w+)/g

/**
 * `API-11` — what differs by stage is read at boot from `/config.json`,
 * never compiled in.
 *
 * The build is the same bytes in every stage: the infra writes each site's
 * `/config.json` (the API's address, the other sites, the sign-in app's
 * social providers) and the app reads it with `siteConfig()`. A value read
 * from `import.meta.env` is frozen into the bundle of the stage it was built
 * for, and the next stage ships the last one's.
 */
export const stageConfigAtBoot: Check = {
	id: 'stage-config-at-boot',
	rules: [
		'API-11',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter(
			(file) =>
				STAGE_CONFIG_SOURCE.test(file) &&
				!isBlueprintApp(context, file) &&
				!isTestFile(file) &&
				!isGenerated(file),
		)

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)

			for (const match of code.matchAll(BUILD_FLAG)) {
				violations.push({
					file,
					line: lineOf(source, match.index),
					message: `reads import.meta.env.${match[1]} — the build serves every stage, so a stage's value is read at boot from /config.json with siteConfig() (the infra writes it; the Vite server answers it from .env in development)`,
					rule: 'API-11',
				})
			}
		}

		return conclude(
			'stage-config-at-boot',
			violations,
			files.length,
			'app source file(s)',
		)
	},
}

const FEATURE_SCREEN =
	/^((?:.*?\/)?src\/(?:features|ui)\/(?:[^/]+\/)*?(?!use-)[^/]*-screen)(?:\/|\.tsx$)/

/**
 * `RTE-10` — a page is composed in its route file, never a `*-screen`
 * component.
 *
 * A route whose whole body is `component: ProfileScreen` moves the page one
 * folder away from the address it answers to, and the feature folder fills
 * with pieces nothing reuses. `features/` keeps what is reused; the route
 * composes it. `packages/web-ui/src` is read like an app's `src`: its
 * `features/` and `ui/` are the same folders.
 */
export const noFeatureScreen: Check = {
	id: 'no-feature-screen',
	rules: [
		'RTE-10',
	],
	run(context: CheckContext) {
		const features = context.files.filter((file) =>
			/\/src\/(?:features|ui)\//.test(file),
		)
		const screens = new Set<string>()

		for (const file of features) {
			const screen = FEATURE_SCREEN.exec(file)?.[1]

			if (screen !== undefined) {
				screens.add(screen)
			}
		}

		const violations: Violation[] = [
			...screens,
		].map((screen) => ({
			file: screen,
			message:
				'a screen inside features/ — the page is composed in its route file from the feature pieces; features/ holds only what is reused',
			rule: 'RTE-10',
		}))

		return conclude(
			'no-feature-screen',
			violations,
			features.length,
			'feature file(s)',
		)
	},
}

/** A file directly inside a feature's folder: `<…>/src/features/<feature>/<file>`. */
const FEATURE_ROOT_FILE = /(?:^|\/)src\/features\/[^/]+\/([^/]+)$/

/** What a feature's root may hold besides its folders: in a package, its barrel too. */
const FEATURE_ROOT_ALLOWED = /^\.gitkeep$/
const PACKAGE_FEATURE_ROOT_ALLOWED = /^(?:index\.tsx?|\.gitkeep)$/
const IN_APP = /^apps\//

/**
 * `STR-14` — a feature's root holds its folders, and in a package its barrel.
 *
 * A list shape, a constant or a route's search type left beside
 * `components/` and `support/` is a helper nobody gave an owner, and the next
 * one lands beside it; it goes to `support/<concern>/`. Read in every app and in
 * `packages/web-ui`, whose `features/` is the apps' tree.
 */
export const featureRootShape: Check = {
	id: 'feature-root-shape',
	rules: [
		'STR-14',
	],
	run(context: CheckContext) {
		const features = context.files.filter((file) =>
			/(?:^|\/)src\/features\/[^/]+\//.test(file),
		)
		const violations: Violation[] = []

		for (const file of features) {
			const name = FEATURE_ROOT_FILE.exec(file)?.[1]

			if (name === undefined) {
				continue
			}

			const inApp = IN_APP.test(file)
			const allowed = inApp
				? FEATURE_ROOT_ALLOWED.test(name)
				: PACKAGE_FEATURE_ROOT_ALLOWED.test(name)

			if (allowed) {
				continue
			}

			violations.push({
				file,
				message:
					"a file loose at the feature's root — a feature holds only its folders (components/, hooks/, support/), and index.ts in a package; move it to support/<concern>/",
				rule: 'STR-14',
			})
		}

		return conclude(
			'feature-root-shape',
			violations,
			features.length,
			'feature file(s)',
		)
	},
}

const APP_SOURCE = /^(apps\/[^/]+)\/src\//
const MINIMUM_LINES = 3
/**
 * One `export … from '…'` statement at the start of the text, spread over as
 * many lines as it takes (`export {\n  a,\n} from './a'`).
 */
const RE_EXPORT =
	/^\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+(['"])[^'"]+\1\s*;?/

/**
 * A barrel — every statement an \`export … from\` — is a reference to its
 * feature, not a decision: two apps that both have the same feature have the
 * same barrel, and what it points to is judged file by file. Read statement by
 * statement, so a re-export written over several lines is one.
 */
export function isBarrel(source: string): boolean {
	let rest = source
	let statements = 0

	while (rest.trim() !== '') {
		const statement = RE_EXPORT.exec(rest)

		if (!statement) {
			return false
		}

		rest = rest.slice(statement[0].length)
		statements += 1
	}

	return statements > 0
}

/**
 * The files each app owns by nature — its entry, its router, its stylesheet,
 * every file under `routes/` (the page of that app, composed there) and its
 * message catalogue under `i18n/`: the barrel, each locale's index and
 * every file of a namespace folder,
 * `i18n/<locale>/<namespace>/` — its barrel and its messages. They may read
 * the same in two apps and still have no other place to live: moving them out
 * would leave the app without its own page or catalogue. `turystack add
 * domain` writes the same namespace into every web app on purpose; each app
 * then translates it as its own.
 *
 * A file that reads the app's own generated SDK (`@/~sdk/…`) is the app's
 * too: no package may import it, and two apps' bindings read the same once
 * the operations share their names (`CTL-15`).
 *
 * The CLI's law test (`web-laws.test.ts`) mirrors this list.
 */
/** An import or a mock of the app's own generated SDK. */
const OWN_SDK = /['"]@\/~sdk(?:\/[^'"]*)?['"]/

const APP_ENTRYPOINT =
	/^apps\/[^/]+\/src\/(?:main\.tsx|router\.tsx|styles\.css|routes\/.+|i18n\/index\.ts|i18n\/[^/]+\/index\.ts|i18n\/[^/]+\/[^/]+\/.+\.ts)$/

/**
 * `STR-8` — a file identical in two apps belongs to its owner, not to both.
 *
 * Copied, the two drift on the first fix applied to one of them. What has
 * nothing of the project goes to a Turystack library; what depends on the
 * project goes to a package of it (`packages/web-ui`, `packages/oauth-clients`).
 * Generated files, declarations, a file of fewer than three non-blank lines
 * (a one-line reference or re-export) and a barrel of re-exports alone are
 * not judged.
 */
export const noDuplicateAcrossApps: Check = {
	id: 'no-duplicate-across-apps',
	rules: [
		'STR-8',
	],
	async run(context: CheckContext) {
		const byContent = new Map<string, string[]>()
		let judged = 0

		for (const file of context.files) {
			const app = APP_SOURCE.exec(file)?.[1]
			const blueprint = isBlueprintApp(context, file)
			const generated = isGenerated(file)
			const declaration = file.endsWith('.d.ts')
			const excluded =
				app === undefined || blueprint || generated || declaration

			if (excluded) {
				continue
			}

			const entrypoint = APP_ENTRYPOINT.test(file)

			if (entrypoint) {
				continue
			}

			const written = await context.read(file)
			const source = `${written.replace(/\r\n/g, '\n').trimEnd()}\n`
			const bindsOwnSdk = OWN_SDK.test(source)

			if (bindsOwnSdk) {
				continue
			}

			const lines = source.split('\n').filter((line) => line.trim() !== '')
			const barrel = isBarrel(source)
			const substantial = lines.length >= MINIMUM_LINES && !barrel

			if (!substantial) {
				continue
			}

			judged += 1

			const copies = byContent.get(source) ?? []

			copies.push(file)
			byContent.set(source, copies)
		}

		const violations: Violation[] = []

		for (const copies of byContent.values()) {
			const apps = new Set(
				copies.map((file) => APP_SOURCE.exec(file)?.[1] ?? ''),
			)

			if (apps.size < 2) {
				continue
			}

			for (const file of copies) {
				const others = copies.filter((other) => other !== file)

				violations.push({
					file,
					message: `identical in ${apps.size} apps (${others.join(', ')}) — move it to its owner: a Turystack library when it has nothing of the project, a package of the project when it does`,
					rule: 'STR-8',
				})
			}
		}

		return conclude(
			'no-duplicate-across-apps',
			violations,
			judged,
			'app source file(s)',
		)
	},
}

const COMPONENT_SOURCE = /^(?:apps\/[^/]+\/src|packages\/[^/]+\/src)\/.+\.tsx?$/

/**
 * `STR-9` — a component's contract lives in `{component}.types.ts`, always.
 *
 * "When the props are not trivial" was the old condition, and it decided
 * nothing: every alias started trivial. One rule — the contract is a file of
 * its own — is the rule a reader can rely on without opening the `.tsx`.
 */
export const propsInTypesFile: Check = {
	id: 'props-in-types-file',
	rules: [
		'STR-9',
	],
	async run(context: CheckContext) {
		const library = await isReactUiProject(context)

		if (library) {
			return conclude('props-in-types-file', [], 0, 'project source file(s)')
		}

		const files = context.files.filter((file) => {
			const component = COMPONENT_SOURCE.test(file)
			const contract = file.endsWith('.types.ts')

			const source = isProjectSource(context, file)
			const test = isTestFile(file)

			return component && !contract && source && !test
		})
		const violations: Violation[] = []

		for (const file of files) {
			const source = await context.read(file)

			for (const declaration of typeDeclarations(source, /Props$/)) {
				violations.push({
					file,
					line: lineOf(source, declaration.offset),
					message: `\`${declaration.name}\` is declared beside the implementation — a component's contract lives in its own \`.types.ts\`, even a one-line alias`,
					rule: 'STR-9',
				})
			}
		}

		return conclude(
			'props-in-types-file',
			violations,
			files.length,
			'project source file(s)',
		)
	},
}

const LOCAL_TEST_HELPERS: Array<{
	pattern: RegExp
	instead: string
}> = [
	{
		instead:
			'fakeRepository from @turystack/nestjs-database/testing — a local fake is a copy of the library every domain makes again',
		pattern:
			/\bfunction\s+fake(?:\w*\s*<|(?:\w*Repositor\w*)?\s*\()|\b(?:const|let)\s+fake(?:\w*\s*=\s*<|(?:\w*Repositor\w*)?\s*=\s*\()/,
	},
	{
		instead:
			'fixedClock(now) from @turystack/nestjs-context/testing — a hand-built clock is a stub nobody else keeps in step with the service',
		pattern:
			/\bas\s+ClockService\b|\bsatisfies\s+ClockService\b|<ClockService>\s*\{|:\s*ClockService\s*=\s*\{/,
	},
	{
		instead:
			'readQuery from @turystack/nestjs-database/testing — its operators are the real ones, a local copy holds a hand-picked subset',
		pattern: /\b(?:function\s+readQuery\b|(?:const|let)\s+readQuery\s*=)/,
	},
]

/**
 * `TST-L5` — a test helper the libraries ship is imported, never rewritten.
 *
 * `fakeRepository`, `readQuery` and `fixedClock` live in the `testing`
 * subpath of the library that owns what they fake. A project that writes its
 * own copies — a `*.test-utils.ts`, a `function fake<…>()` or a
 * `fakeUserRepository()` per spec, a clock
 * object cast to `ClockService` — makes every new domain copy them again, and
 * the copies drift from the library they stand in for. The double of what no
 * library fakes — a provider, a storage — is the project's own (`fakeStripe()`).
 */
export const noLocalTestHelper: Check = {
	id: 'no-local-test-helper',
	rules: [
		'TST-L5',
	],
	async run(context: CheckContext) {
		const name = (await projectName(context)) ?? ''
		const turystackLibrary = name.startsWith('@turystack/')

		if (turystackLibrary) {
			return conclude('no-local-test-helper', [], 0, 'project file(s)')
		}

		const violations: Violation[] = []
		const files = context.files.filter((file) => isProjectSource(context, file))

		for (const file of files) {
			const helperFile = /\.test-utils?\.[cm]?tsx?$/.test(file)

			if (helperFile) {
				violations.push({
					file,
					message:
						'a local test-utils file — the helpers come from the `testing` subpath of the library that owns what they fake',
					rule: 'TST-L5',
				})
			}

			// A `fakeId<T>()` in production code is not a test helper: only test
			// code — a spec, a helpers file, the support harness — is read.
			const testFile = isTestFile(file)
			const harness = /(?:^|\/)support\/test\//.test(file)
			const testCode = testFile || helperFile || harness

			if (!testCode) {
				continue
			}

			const source = await context.read(file)
			const { code } = scan(source)

			for (const helper of LOCAL_TEST_HELPERS) {
				const found = helper.pattern.exec(code)

				if (!found) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, found.index),
					message: `a local test helper — use ${helper.instead}`,
					rule: 'TST-L5',
				})
			}
		}

		return conclude(
			'no-local-test-helper',
			violations,
			files.length,
			'project file(s)',
		)
	},
}

const THEME_STYLESHEET = /(?:^|\/)theme\.css$/
const THEME_PACKAGE = /^packages\/theme\//

/**
 * `STR-10` — the theme is `packages/theme`, and nowhere else.
 *
 * A `theme.css` inside `packages/web-ui` or an app is a second place the
 * tokens are written: the apps then read the theme from a package whose job is
 * components, and the first override lands in only one of them. The theme is
 * its own package (`@acme/theme`), and each app's `styles.css` imports it.
 */
export const themePackage: Check = {
	id: 'theme-package',
	rules: [
		'STR-10',
	],
	run(context: CheckContext) {
		const stylesheets = context.files.filter((file) => {
			const theme = THEME_STYLESHEET.test(file)
			const outside = /(?:^|\/)(?:node_modules|dist|build)\//.test(file)

			return theme && !outside
		})
		const violations: Violation[] = stylesheets
			.filter((file) => {
				const owned = THEME_PACKAGE.test(file)

				return !owned
			})
			.map((file) => ({
				file,
				message:
					'a theme.css outside packages/theme — the theme is its own package (@<scope>/theme), and each app’s styles.css imports it',
				rule: 'STR-10',
			}))

		return conclude(
			'theme-package',
			violations,
			stylesheets.length,
			'theme.css',
		)
	},
}

/**
 * The packages that mount components the way an app does: every frontend app
 * (`apps/<app>`) and `packages/web-ui`, whose tree is the apps' tree and whose
 * specs mount through the same harness. Captures the package root.
 */
const HARNESS_PACKAGE_SOURCE = /^(apps\/[^/]+|packages\/web-ui)\/src\/.+\.tsx?$/
const COMPONENT_SPEC = /\.test\.tsx$/
const TESTING_LIBRARY = '@testing-library/react'
const TEST_HARNESS = '@turystack/react-testing'

/**
 * `TST-8` — every app mounts through the one harness,
 * `@turystack/react-testing`.
 *
 * The providers a spec needs (the locale and its messages, the theme, the
 * query client, the permissions, a router) are the same in every app; written
 * per app they were byte-for-byte copies that drifted. So:
 * - no file of an app imports `render`/`renderHook` from Testing Library, or
 *   the whole module as a namespace (`import * as rtl`, which mounts through
 *   `rtl.render`) — `@testing-library/react` or any subpath of it
 *   (`/pure`); a spec mounts with `renderWithProviders` (`screen`, `within`,
 *   `act`… stay);
 * - an app with a component spec configures the harness once, in its root
 *   `vitest.setup.ts`, by importing `configureTestHarness` from
 *   `@turystack/react-testing`; what is the project's (messages,
 *   the session, fixtures) is what it passes there.
 *
 * `packages/web-ui` is read the same way. The harness is not the package's —
 * it lives in `@turystack/react-testing` — and web-ui's specs mount
 * components exactly as an app's do: a `render` there is the same hand-built
 * provider stack, and its `vitest.setup.ts` passes its test messages and
 * denial codes like an app's. `packages/oauth-clients` is not read: it mounts
 * no component of the project, and its hooks are the session the harness's
 * `wrapper` receives. The imports are read from code, so one quoted in a
 * comment is not one.
 */
export const harnessFromReactTesting: Check = {
	id: 'harness-from-react-testing',
	rules: [
		'TST-8',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const packageFiles = context.files.filter((file) => {
			const inPackage = HARNESS_PACKAGE_SOURCE.test(file)
			const blueprint = isBlueprintApp(context, file)
			const frontend = layerOf(context, file) === 'frontend'

			return inPackage && !blueprint && frontend
		})
		const packagesWithSpecs = new Set<string>()

		for (const file of packageFiles) {
			const root = HARNESS_PACKAGE_SOURCE.exec(file)?.[1] ?? ''
			const componentSpec = COMPONENT_SPEC.test(file)

			if (componentSpec) {
				packagesWithSpecs.add(root)
			}

			const source = await context.read(file)
			const mounts = importsOf(source).filter((binding) => {
				const testingLibrary =
					binding.module === TESTING_LIBRARY ||
					binding.module.startsWith(`${TESTING_LIBRARY}/`)
				// A namespace import mounts through `rtl.render(…)`.
				const mounting =
					binding.imported === 'render' ||
					binding.imported === 'renderHook' ||
					binding.imported === '*'

				return testingLibrary && mounting
			})

			for (const binding of mounts) {
				violations.push({
					file,
					line: lineOf(source, binding.offset),
					message: `imports \`${binding.imported === '*' ? `* as ${binding.local}` : binding.imported}\` from Testing Library (\`${binding.module}\`) — a spec mounts through the one harness, \`renderWithProviders\` of ${TEST_HARNESS}`,
					rule: 'TST-8',
				})
			}
		}

		for (const root of [
			...packagesWithSpecs,
		].sort()) {
			const setupFile = `${root}/vitest.setup.ts`
			const hasSetup = context.files.includes(setupFile)
			const setup = hasSetup ? await context.read(setupFile) : ''
			const configures = importsOf(setup).some((binding) => {
				const harness = binding.module === TEST_HARNESS
				const configuration =
					binding.imported === 'configureTestHarness' ||
					binding.imported === '*'

				return harness && configuration
			})

			if (configures) {
				continue
			}

			violations.push({
				file: setupFile,
				message: `${root} has component specs and its root vitest.setup.ts does not configure ${TEST_HARNESS} (configureTestHarness) — the harness is configured once, there`,
				rule: 'TST-8',
			})
		}

		return conclude(
			'harness-from-react-testing',
			violations,
			packageFiles.length,
			'app and web-ui source file(s)',
		)
	},
}

const WEB_UI_FILE = /^packages\/web-ui\/.+\.[cm]?[jt]sx?$/
const WEB_UI_CLIENT = /^packages\/web-ui\/src\/client\//
const OUTSIDE_THE_PACKAGE_SOURCE = /\/(?:node_modules|dist|build|coverage)\//

/**
 * What talks to the API, caches it or routes, and what each one is. A
 * specifier equal to one of these, or under it (`@tanstack/react-query/…`), is
 * a request door.
 */
const REQUEST_MODULES: ReadonlyArray<{
	module: string
	is: string
}> = [
	{
		is: 'the HTTP client',
		module: 'axios',
	},
	{
		is: 'the query cache',
		module: '@tanstack/react-query',
	},
	{
		is: 'the query cache',
		module: '@tanstack/query-core',
	},
	{
		is: 'a router',
		module: '@tanstack/react-router',
	},
	{
		is: 'a router',
		module: '@tanstack/router-core',
	},
	{
		is: 'a router',
		module: 'react-router',
	},
	{
		is: 'a router',
		module: 'react-router-dom',
	},
	...[
		'ky',
		'ofetch',
		'superagent',
		'got',
		'graphql-request',
		'socket.io-client',
	].map((module) => ({
		is: 'an HTTP client',
		module,
	})),
	...[
		'swr',
		'@apollo/client',
		'urql',
	].map((module) => ({
		is: 'a data-fetching cache',
		module,
	})),
]

/**
 * The browser's own doors besides `fetch`: `XMLHttpRequest`, a `WebSocket`,
 * an `EventSource` and `navigator.sendBeacon`, bare or through the global
 * object. A member of something else (`client.WebSocket`) is not the global.
 */
const GLOBAL_REQUEST_NAMES =
	/(?<![\w$.])(?:(?:window|globalThis|self)\s*\.\s*)?(?:XMLHttpRequest|WebSocket|EventSource|navigator\s*\.\s*sendBeacon)\b/g

/** The package's own client, reached by its export (`@acme/web-ui/client`). */
const WEB_UI_CLIENT_EXPORT = /^(?:@[\w.-]+\/)?web-ui\/client(?:\/|$)/

/**
 * Whether a specifier written in a web-ui file lands in `src/client/`: by
 * the `@/` alias (`@/client/query-client.js`), by a relative path, or by the
 * package's own `./client` export.
 */
export function reachesWebUiClient(file: string, module: string): boolean {
	const byExport = WEB_UI_CLIENT_EXPORT.test(module)

	if (byExport) {
		return true
	}

	let target: string | undefined

	if (module.startsWith('@/')) {
		target = `packages/web-ui/src/${module.slice(2)}`
	} else if (module.startsWith('.')) {
		target = posix.join(posix.dirname(file), module)
	}

	if (target === undefined) {
		return false
	}

	const normalized = posix.normalize(target)

	return (
		normalized === 'packages/web-ui/src/client' ||
		normalized.startsWith('packages/web-ui/src/client/') ||
		/^packages\/web-ui\/src\/client\.[cm]?[jt]sx?$/.test(normalized)
	)
}

/**
 * The global `fetch`, bare or through `window`/`globalThis`/`self`. A method
 * of something else (`client.fetch(`, `refetch(`) is not the global, so a dot
 * or a word character right before `fetch` keeps it out.
 */
const GLOBAL_FETCH =
	/(?<![\w$.])(?:(?:window|globalThis|self)\s*\.\s*)?fetch\s*\(/g

/** What a module is when it is a request door, `undefined` when it is not. */
export function requestDoor(module: string): string | undefined {
	const sdk = module.includes('~sdk')

	if (sdk) {
		return 'the SDK'
	}

	const door = REQUEST_MODULES.find((candidate) => {
		const exact = module === candidate.module

		return exact || module.startsWith(`${candidate.module}/`)
	})

	return door?.is
}

const PROPS_IN_EVENTS_OUT =
	'@<scope>/web-ui fetches nothing: props in, events out (a write event returns a Promise, and the app runs the request); only @<scope>/web-ui/client talks to the API'

/**
 * `STR-10` — `packages/web-ui` fetches nothing.
 *
 * The package holds what every web app renders the same way, and it is shared
 * because it decides nothing about where the data comes from: a component
 * takes its data as props and hands its writes back as events, the app runs
 * the request (its own Kubb hooks and React Query) and the types arrive
 * through `Register`. One import of the SDK, the HTTP client, the query cache
 * or a router puts a request — or a URL — back inside the shared piece, and
 * every app then inherits the call it was supposed to own.
 *
 * Read across the whole package, tests and configuration included; the one
 * exception is `src/client/` (`@<scope>/web-ui/client`: `configureSdkClient`
 * and `createQueryClient`, how an app talks to the API, the same in all of
 * them) — and only inside it: a file outside that imports it (`@/client/…`,
 * a relative path, the package's `./client` export) is the door again. Every
 * door counts — `import … from`, a bare `import`, `export … from`, `import()`,
 * `require()` — over the SDK, axios, ky, ofetch, superagent, got,
 * graphql-request, socket.io-client, SWR, Apollo, urql, the query cache and a
 * router; and so does the global `fetch`, `XMLHttpRequest`, a `WebSocket`, an
 * `EventSource` or `navigator.sendBeacon`. Read from code, so a comment or a
 * string that names one is not one.
 */
export const webUiNoRequest: Check = {
	id: 'web-ui-no-request',
	rules: [
		'STR-10',
	],
	async run(context: CheckContext) {
		const files = context.files.filter((file) => {
			const inPackage = WEB_UI_FILE.test(file)
			const client = WEB_UI_CLIENT.test(file)
			const outside = OUTSIDE_THE_PACKAGE_SOURCE.test(file)

			return inPackage && !client && !outside
		})
		const violations: Violation[] = []

		for (const file of files) {
			const source = await context.read(file)
			const scanned = scan(source)

			for (const reference of moduleReferences(source, scanned)) {
				const client = reachesWebUiClient(file, reference.module)
				const door = client
					? 'the API client of src/client, exempt only inside that folder'
					: requestDoor(reference.module)

				if (door === undefined) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, reference.offset),
					message: `imports \`${reference.module}\`, ${door} — ${PROPS_IN_EVENTS_OUT}`,
					rule: 'STR-10',
				})
			}

			for (const call of scanned.code.matchAll(GLOBAL_FETCH)) {
				violations.push({
					file,
					line: lineOf(source, call.index ?? 0),
					message: `calls the global \`fetch\` — ${PROPS_IN_EVENTS_OUT}`,
					rule: 'STR-10',
				})
			}

			for (const name of scanned.code.matchAll(GLOBAL_REQUEST_NAMES)) {
				violations.push({
					file,
					line: lineOf(source, name.index ?? 0),
					message: `names the browser's \`${name[0].replace(/\s+/g, '')}\` — ${PROPS_IN_EVENTS_OUT}`,
					rule: 'STR-10',
				})
			}
		}

		return conclude(
			'web-ui-no-request',
			violations,
			files.length,
			'web-ui file(s)',
		)
	},
}

const WORKERS_HANDLER = /^apps\/workers\/src\/(.+)\.handler\.ts$/
const WORKERS_HANDLER_UNIT_TEST =
	/^apps\/workers\/src\/.+\.handler\.(?:[\w-]+\.)?(?:test|spec)\.tsx?$/
const DOMAIN_PACKAGE = /^domains\/([^/~]+)\/package\.json$/
/**
 * The consumers a library ships, each in the folder named after it — read
 * from the same table `gate:domain-codes` reserves their codes from.
 */
const LIBRARY_CONSUMER_FOLDERS = new Set(Object.keys(LIBRARY_DOMAIN_CODES))

/** A `@Handler('schedule' …)` in code: a handler a schedule invokes. */
const SCHEDULE_HANDLER = /@Handler\s*\(\s*(['"`])schedule\1/

/**
 * `PRJ-16` — a background handler is one file, in its domain's folder, under
 * what triggers it, and has no unit test.
 *
 * `apps/workers/src/domains/<domain>/consumers/<name>.handler.ts` for one that
 * reacts (an event, a file, a table's change) and
 * `apps/workers/src/domains/<domain>/schedulers/<name>.handler.ts` for one a
 * schedule invokes, `<domain>` a package of `domains/`: the handler is found
 * from the domain it serves, and a domain's routines read in one listing. The
 * consumers a library ships are the exception, each directly under the folder
 * named after it: `src/notifications/` (the notification worker) and
 * `src/database-translation/` (content translation).
 *
 * A finding: a handler straight in `domains/<domain>/` (beside `consumers/`
 * and `schedulers/`), a `handlers/` tree, a folder per handler, any folder
 * other than those two, a domain folder no package answers to; a handler
 * whose `@Handler` names the `schedule` trigger outside `schedulers/`, and one
 * under `schedulers/` that names another trigger (read in code, comments
 * aside; a handler whose trigger is not a literal is not judged on it); and a
 * unit test beside a handler, which holds no logic — its E2E mirrors the path
 * under `e2e/` (`gate:handler-e2e`).
 */
export const handlerPlacement: Check = {
	id: 'handler-placement',
	rules: [
		'PRJ-16',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const domains = new Set(
			context.files.flatMap((file) => {
				const domain = DOMAIN_PACKAGE.exec(file)?.[1]

				return domain
					? [
							domain,
						]
					: []
			}),
		)
		const handlers = context.files.filter((file) => {
			const handler = WORKERS_HANDLER.test(file)
			const test = /\.(?:test|spec)\.tsx?$/.test(file)

			return handler && !test
		})
		const unitTests = context.files.filter((file) => {
			const unitTest = WORKERS_HANDLER_UNIT_TEST.test(file)
			const endToEnd = /\.e2e\.(?:test|spec)\.tsx?$/.test(file)

			return unitTest && !endToEnd
		})
		const layout =
			'apps/workers/src/domains/<domain>/consumers/<name>.handler.ts (an event, a file, a table change) or …/schedulers/<name>.handler.ts (a schedule)'

		for (const file of handlers) {
			const parts = (WORKERS_HANDLER.exec(file)?.[1] ?? '').split('/')
			const isLibraryConsumer =
				parts.length === 2 && LIBRARY_CONSUMER_FOLDERS.has(parts[0] ?? '')

			if (isLibraryConsumer) {
				continue
			}

			const inDomains = parts[0] === 'domains' && parts.length >= 3
			const domain = parts[1] ?? ''
			const trigger = parts.length === 4 ? parts[2] : undefined
			const isTriggerFolder =
				trigger === 'consumers' || trigger === 'schedulers'

			if (inDomains && !domains.has(domain)) {
				violations.push({
					file,
					message: `the handler sits in domains/${domain}/ and no package of domains/ is named ${domain} — the folder is the domain whose use-case it calls: ${layout}`,
					rule: 'PRJ-16',
				})
				continue
			}

			if (!inDomains) {
				violations.push({
					file,
					message: `a handler outside its domain folder — it is one file, ${layout}, <domain> the package of domains/ it delivers; only a library consumer sits directly under its own folder (src/notifications/, src/database-translation/)`,
					rule: 'PRJ-16',
				})
				continue
			}

			if (!isTriggerFolder) {
				violations.push({
					file,
					message:
						parts.length === 3
							? `a handler straight in domains/${domain}/ — it sits under what triggers it: domains/${domain}/consumers/${parts[2]}.handler.ts, or domains/${domain}/schedulers/${parts[2]}.handler.ts when a schedule invokes it`
							: `a handler in domains/${domain}/${parts.slice(2, -1).join('/')}/ — the only folders of a domain are consumers/ and schedulers/: ${layout}`,
					rule: 'PRJ-16',
				})
				continue
			}

			const source = await context.read(file)
			const { code } = scan(source)
			const decorator = /@Handler\s*\(\s*(['"`])/.exec(code)

			if (!decorator) {
				continue
			}

			const isSchedule = SCHEDULE_HANDLER.test(
				source.slice(decorator.index, decorator.index + 40),
			)

			if (isSchedule && trigger === 'consumers') {
				violations.push({
					file,
					line: lineOf(source, decorator.index),
					message: `a scheduler under consumers/ — @Handler('schedule') answers the clock: domains/${domain}/schedulers/${parts[3]}.handler.ts`,
					rule: 'PRJ-16',
				})
			}

			if (!isSchedule && trigger === 'schedulers') {
				violations.push({
					file,
					line: lineOf(source, decorator.index),
					message: `a consumer under schedulers/ — its @Handler reacts to an event, a file or a table's change, not a schedule: domains/${domain}/consumers/${parts[3]}.handler.ts`,
					rule: 'PRJ-16',
				})
			}
		}

		for (const file of unitTests) {
			violations.push({
				file,
				message:
					"a unit test beside a handler — a handler holds no logic: the use-case it calls has the unit and database cases, and the handler is proved by its E2E, its path mirrored under the app's e2e/",
				rule: 'PRJ-16',
			})
		}

		return conclude(
			'handler-placement',
			violations,
			handlers.length + unitTests.length,
			'workers handler file(s)',
		)
	},
}

export const PLACEMENT_CHECKS: Check[] = [
	audienceImports,
	configAtRoot,
	controllerContractMirror,
	controllerFolder,
	featureRootShape,
	handlerPlacement,
	harnessFromReactTesting,
	noApiFolder,
	noDuplicateAcrossApps,
	noFeatureScreen,
	noLocalTestHelper,
	propsInTypesFile,
	stageConfigAtBoot,
	themePackage,
	webUiNoRequest,
]
