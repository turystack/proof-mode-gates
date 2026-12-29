import type { CheckContext } from '@/types.js'

import { dependenciesOf } from '@/checks/backend-structure.js'
import { resolveImport } from '@/checks/contracts.js'
import { isGenerated } from '@/checks/generated-untouched.js'
import { operationTreeOf } from '@/checks/operation-files.js'
import { operationNodes } from '@/checks/operation-graph.js'
import { modulesRunBy } from '@/checks/page-permissions.js'
import { isTestFile } from '@/checks/project-source.js'
import { scan } from '@/checks/source.js'
import { pageRouteOf } from '@/checks/test-placement.js'
import { controllerEndToEndOf, handlerEndToEndOf } from '@/checks/testing.js'

/**
 * Which E2E a change answers to, by what the repository already states: the
 * path a suite mirrors, the `@audience.operationId` in its titles, the
 * operations a controller or a handler receives, the modules a page runs. A
 * change none of them ties to a suite is named, never answered with every suite.
 */

const END_TO_END = /^(?:.+\/)?e2e\/.+\.e2e\.test\.tsx?$/
const CODE = /\.[cm]?tsx?$/
const CONTROLLER = /^(?:.+\/)?src\/controllers\/([^/]+)\/.+\.controller\.ts$/
const CONTROLLER_FOLDER = /^(.+\/src\/controllers\/.+)\/[^/]+$/
const HANDLER = /\.handler\.ts$/
const WEB_SOURCE = /^(apps\/[^/]+)\/src\//
const OPERATION_ID = /\boperationId:\s*['"`]([\w$]+)['"`]/g

const folderOf = (file: string) => file.slice(0, file.lastIndexOf('/'))

async function webPagesOf(
	context: CheckContext,
	app: string,
): Promise<(file: string) => string[]> {
	const root = `${app}/src/`
	const sources = context.files.filter((file) => {
		const isSource = file.startsWith(root) && CODE.test(file)
		const isRouteTree = file.endsWith('.gen.ts')

		return isSource && !isRouteTree && !isTestFile(file)
	})
	const known = new Set(sources)
	const routes = new Set(
		sources.filter((file) => file.startsWith(`${root}routes/`)),
	)
	const usersOf = new Map<string, string[]>()

	for (const file of sources) {
		const source = await context.read(file)

		for (const specifier of modulesRunBy(scan(source), source)) {
			const isOwn = specifier.startsWith('@/') || specifier.startsWith('.')

			if (!isOwn) {
				continue
			}

			const path = (
				specifier.startsWith('@/')
					? `${root}${specifier.slice('@/'.length)}`
					: resolveImport(file, specifier)
			).replace(/\.js$/, '')
			const landing = [
				path,
				`${path}.tsx`,
				`${path}.ts`,
				`${path}/index.ts`,
				`${path}/index.tsx`,
			].find((candidate) => known.has(candidate))

			if (landing) {
				usersOf.set(landing, [
					...(usersOf.get(landing) ?? []),
					file,
				])
			}
		}
	}

	return (changed) => {
		const seen = new Set([
			changed,
		])

		for (const file of seen) {
			for (const user of usersOf.get(file) ?? []) {
				seen.add(user)
			}
		}

		return [
			...seen,
		].flatMap((file) => {
			const page = routes.has(file)
				? pageRouteOf(file.slice(`${root}routes/`.length), routes, app)
				: undefined

			return page === undefined
				? []
				: [
						`${app}/e2e/${page}.e2e.test.ts`,
					]
		})
	}
}

/** Reads each part of the project once, and only when a change asks for it. */
function linker(context: CheckContext) {
	const files = new Set(context.files)
	const suites = context.files.filter((file) => END_TO_END.test(file))
	const pages = new Map<string, Promise<(file: string) => string[]>>()
	let entries:
		| Promise<
				{
					file: string
					receives: string[]
				}[]
		  >
		| undefined

	const entrypoints = () => {
		entries ??= Promise.all(
			context.files
				.filter((file) => {
					const isController = CONTROLLER.test(file)
					const isHandler = HANDLER.test(file)

					return isController || isHandler
				})
				.map(async (file) => ({
					file,
					receives: dependenciesOf(await context.read(file)).flatMap(
						({ name }) => name ?? [],
					),
				})),
		)

		return entries
	}

	/** The suites of a controller: the one that mirrors it, and any that tags its operations. */
	async function ofController(controller: string): Promise<string[]> {
		const audience = CONTROLLER.exec(controller)?.[1] ?? ''
		const app = controller.slice(0, controller.indexOf('/src/'))
		const contract = await context.read(
			controller.replace(/\.ts$/, '.contract.ts'),
		)
		const tags = [
			...contract.matchAll(OPERATION_ID),
		].map(([, operationId]) => new RegExp(`@${audience}\\.${operationId}\\b`))
		const tagged: string[] = []

		for (const suite of tags.length > 0 ? suites : []) {
			const isOfApp = suite.startsWith(`${app}/`)
			const source = isOfApp ? await context.read(suite) : ''

			if (tags.some((tag) => tag.test(source))) {
				tagged.push(suite)
			}
		}

		return [
			controllerEndToEndOf(controller) ?? '',
			...tagged,
		]
	}

	const ofEntrypoint = async (file: string) =>
		HANDLER.test(file)
			? [
					handlerEndToEndOf(file) ?? '',
				]
			: ofController(file)

	/** The entrypoints that run the operation of this folder, through any number of others. */
	async function runningOperation(folder: string): Promise<string[]> {
		const nodes = await operationNodes(context)
		const names = new Set(
			nodes
				.filter((node) => folderOf(node.file) === folder)
				.map(({ name }) => name),
		)

		for (const name of names) {
			for (const node of nodes) {
				if (node.receives.includes(name)) {
					names.add(node.name)
				}
			}
		}

		return (await entrypoints())
			.filter(({ receives }) => receives.some((name) => names.has(name)))
			.map(({ file }) => file)
	}

	async function candidatesFor(file: string): Promise<string[]> {
		if (END_TO_END.test(file)) {
			return [
				file,
			]
		}

		const isTest = isTestFile(file)
		const isWritten = !isGenerated(file)

		if (isTest || !CODE.test(file)) {
			return []
		}

		if (HANDLER.test(file)) {
			return ofEntrypoint(file)
		}

		const controllers = CONTROLLER_FOLDER.exec(file)?.[1]

		if (controllers) {
			const beside = context.files.filter(
				(candidate) =>
					folderOf(candidate) === controllers && CONTROLLER.test(candidate),
			)

			return (await Promise.all(beside.map(ofController))).flat()
		}

		if (operationTreeOf(file)) {
			const running = await runningOperation(folderOf(file))

			if (running.length > 0) {
				return (await Promise.all(running.map(ofEntrypoint))).flat()
			}
		}

		const app = WEB_SOURCE.exec(file)?.[1]

		if (!app || !isWritten) {
			return []
		}

		const reader = pages.get(app) ?? webPagesOf(context, app)

		pages.set(app, reader)

		return (await reader)(file)
	}

	return async (file: string) =>
		(await candidatesFor(file)).filter((suite) => files.has(suite))
}

export async function endToEndLinks(
	context: CheckContext,
	changed: string[],
	caseTests: string[] = [],
): Promise<{
	files: string[]
	/** The changed code no suite could be tied to. */
	unlinked: string[]
}> {
	const linksOf = linker(context)
	const linked = new Set(
		caseTests
			.map((test) => test.replace(/:\d+(?::\d+)?$/, ''))
			.filter((test) => END_TO_END.test(test) && context.files.includes(test)),
	)
	const unlinked: string[] = []

	for (const file of changed) {
		const suites = await linksOf(file)
		const isCode = CODE.test(file)
		const isConfig = /\.config\.[cm]?ts$/.test(file)
		const isWritten = !isTestFile(file) && !isGenerated(file) && !isConfig

		for (const suite of suites) {
			linked.add(suite)
		}

		if (suites.length === 0 && isCode && isWritten) {
			unlinked.push(file)
		}
	}

	return {
		files: [
			...linked,
		].sort(),
		unlinked,
	}
}
