import type { WorkspacePackage } from '@/change-scope.js'
import type { CheckContext } from '@/types.js'

import { resolveImport } from '@/checks/contracts.js'
import { manifestOf } from '@/checks/project-root.js'
import { isTestFile } from '@/checks/project-source.js'
import { codeOf, importsOf, scan } from '@/checks/source.js'

/**
 * Who uses a value of a file, by the name it is imported under and through the
 * barrels that pass it on. Not the module graph: through an index, a graph
 * reaches nearly every file of a package from any other.
 */

/** A name a file hands on from another one; `*` is every name of it. */
type Pass = {
	imported: string
	module: string
	name: string
}

export type ModuleReading = {
	/** The value bindings it imports. */
	imports: {
		imported: string
		module: string
	}[]
	/** Nothing but `export … from`: it has no behaviour of its own. */
	isBarrel: boolean
	passes: Pass[]
	/** The types it declares. */
	types: string[]
	values: string[]
	/** The modules it runs whole: a bare or a dynamic import, `require`, the real one behind a mock. */
	whole: string[]
}

const DECLARED_VALUE =
	/\bexport\s+(?:default\s+)?(?:abstract\s+|async\s+)?(?:function\s*\*\s*|(?:class|const\s+enum|const|enum|function|let|namespace|var)\s+)([\w$]+)/g
const DECLARED_TYPE =
	/\bexport\s+(?:default\s+)?(?:declare\s+)?(?:interface|type)\s+([\w$]+)/g
const DESTRUCTURED_VALUES =
	/\bexport\s+(?:const|let|var)\s*[{[]([^}\]]*)[}\]]\s*=/g
const DEFAULT_VALUE = /\bexport\s+default\s+(?!interface\b|type\b)/
const LISTED_VALUES = /\bexport\s*\{([^}]*)\}(?!\s*from\b)/g
const PASSED =
	/\bexport\s+(type\s+)?(?:\*(?:\s*as\s+([\w$]+))?|\{([^}]*)\})\s*from\s*(['"])\s*\4;?/g
const RUN_WHOLE =
	/(?<!typeof\s*)(?:\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"])([^'"]+)\1/g
const MOCKED =
	/\bvi\s*\.\s*(?:doMock|importActual|mock)\s*(?:<[^(]*>)?\(\s*(['"])([^'"]+)\1/g
const KEEPS_ACTUAL = /\bimport(?:Actual|Original)\b/

const CODE = /\.[cm]?[jt]sx?$/
const ENDINGS = [
	'',
	'.ts',
	'.tsx',
	'.mts',
	'.cts',
	'.js',
	'.jsx',
	'.mjs',
	'/index.ts',
	'/index.tsx',
	'/index.js',
]

/** The entries of `{ a, b as c }` that are values, as `[from, to]`. */
const entriesOf = (
	list: string,
): [
	string,
	string,
][] =>
	list
		.split(',')
		.map((entry) => entry.trim())
		.filter((entry) => entry !== '' && !entry.startsWith('type '))
		.map((entry) => {
			const [from = '', to = from] = entry.split(/\s+as\s+/)

			return [
				from,
				to,
			]
		})

/** The values a file declares and exports: a type changes no test, and a re-export is of the file it names. */
export function exportedValues(source: string, code = codeOf(source)) {
	const isDefault = DEFAULT_VALUE.test(code)

	return [
		...[
			...code.matchAll(DECLARED_VALUE),
		].map(([, name = '']) => name),
		...[
			...code.matchAll(DESTRUCTURED_VALUES),
		].flatMap(([, list = '']) =>
			list
				.split(',')
				.map((entry) => /([\w$]+)\s*(?:=.*)?$/.exec(entry.trim())?.[1] ?? '')
				.filter(Boolean),
		),
		...[
			...code.matchAll(LISTED_VALUES),
		].flatMap(([, list = '']) => entriesOf(list).map(([, name]) => name)),
		...(isDefault
			? [
					'default',
				]
			: []),
	]
}

export function readModule(source: string): ModuleReading {
	const scanned = scan(source)
	const { code, literals } = scanned
	const textAt = (offset: number) =>
		literals.find(({ start }) => start === offset)?.text.slice(1, -1) ?? ''
	const passes: Pass[] = []
	const bindings = importsOf(source, scanned)

	for (const match of code.matchAll(PASSED)) {
		const [whole, typeOnly, namespace, list] = match
		const quote = (match.index ?? 0) + whole.search(/['"]/)
		const module = textAt(quote)

		if (typeOnly) {
			continue
		}

		if (list === undefined) {
			passes.push({
				imported: '*',
				module,
				name: namespace ?? '*',
			})
		} else {
			for (const [imported, name] of entriesOf(list)) {
				passes.push({
					imported,
					module,
					name,
				})
			}
		}
	}

	// `import { a } from './a'` and, below it, `export { a }`.
	for (const [, list = ''] of code.matchAll(LISTED_VALUES)) {
		for (const [local, name] of entriesOf(list)) {
			const binding = bindings.find((entry) => entry.local === local)

			if (binding && !binding.typeOnly) {
				passes.push({
					imported: binding.imported,
					module: binding.module,
					name,
				})
			}
		}
	}

	const keepsActual = KEEPS_ACTUAL.test(code)
	const called = [
		...source.matchAll(RUN_WHOLE),
		...(keepsActual ? source.matchAll(MOCKED) : []),
	]
		// A word in a comment or in a text is not code.
		.filter(({ index }) => code[index] === source[index])
		.map(([, , module = '']) => module)
	const leftover = code.replace(PASSED, '').replace(/(['"])\s*\1/g, '')

	return {
		imports: bindings
			.filter(({ typeOnly }) => !typeOnly)
			.map(({ imported, module }) => ({
				imported,
				module,
			})),
		isBarrel: /^[\s;]*$/.test(leftover),
		passes,
		types: [
			...code.matchAll(DECLARED_TYPE),
		].map(([, name = '']) => name),
		values: exportedValues(source, code),
		whole: called,
	}
}

/** A file that uses a name of a target: `*` when it takes all of it. */
type Use = {
	file: string
	name: string
}

/** A pass and the barrel it is in. */
type Door = {
	barrel: string
	pass: Pass
}

/** The `paths` of a configuration, then those of the ones it extends by path. */
async function pathsOf(
	context: CheckContext,
	file: string,
	seen: string[] = [],
): Promise<
	[
		string,
		string,
	][]
> {
	const source = seen.includes(file) ? '' : await context.read(file)
	const at = (target: string) =>
		resolveImport(file, target.startsWith('.') ? target : `./${target}`)
	const own = [
		...source.matchAll(/"([^"]+?)(\/\*)?"\s*:\s*\[\s*"([^"]+?)(?:\/\*)?"/g),
	].map(
		([, alias = '', wild, target = '']): [
			string,
			string,
		] =>
			wild
				? [
						`${alias}/`,
						`${at(target)}/`,
					]
				: [
						alias,
						at(target),
					],
	)
	const [, listed = ''] =
		/"extends"\s*:\s*(\[[^\]]*\]|"[^"]*")/.exec(source) ?? []

	for (const [, base = ''] of listed.matchAll(/"(\.[^"]*)"/g)) {
		own.push(
			...(await pathsOf(context, at(base.replace(/(?:\.json)?$/, '.json')), [
				...seen,
				file,
			])),
		)
	}

	return own
}

/** The aliases of a package, `@/` standing for its `src` when it says nothing. */
async function aliasesOf(
	context: CheckContext,
	dir: string,
): Promise<
	[
		string,
		string,
	][]
> {
	const prefix = dir === '' ? '' : `${dir}/`
	return [
		...(await pathsOf(context, `${prefix}tsconfig.json`)),
		[
			'@/',
			`${prefix}src/`,
		],
	]
}

export type Links = {
	read: (file: string) => Promise<ModuleReading>
	/** The file a specifier of this one lands on; a key of its own when none does. */
	resolve: (file: string, specifier: string) => Promise<string | undefined>
	/** The names a file is used by without a barrel between, `*` when whole. */
	takenFrom: (file: string) => Promise<string[]>
	/** The files that use one of these names of a file, in its package and in those that depend on it, barrels seen through. */
	usersOf: (file: string, names: string[]) => Promise<string[]>
}

export function linksOf(
	context: CheckContext,
	packages: WorkspacePackage[],
	ownerOf: (file: string) => string | undefined,
	/** Whether a unit test could import the file. */
	isSource: (file: string) => boolean,
): Links {
	const known = new Set(context.files)
	const readings = new Map<string, Promise<ModuleReading>>()
	const aliases = new Map<
		string,
		Promise<
			[
				string,
				string,
			][]
		>
	>()
	const uses = new Map<string, Promise<Map<string, Use[]>>>()
	const nameOf = new Map(
		packages.map(({ dir, name }) => [
			dir,
			name,
		]),
	)
	let doors: Promise<Map<string, Door[]>> | undefined

	const read = (file: string) => {
		const reading = readings.get(file) ?? context.read(file).then(readModule)

		readings.set(file, reading)

		return reading
	}

	const landing = (path: string) => {
		const bare = path.replace(/\?.*$/, '')
		const stem = bare.replace(/\.[cm]?jsx?$/, '')

		return [
			bare,
			stem,
		]
			.flatMap((start) => ENDINGS.map((ending) => `${start}${ending}`))
			.find((candidate) => known.has(candidate))
	}

	/** The source behind an entry of another package: its `exports`, else `src`. */
	async function entryOf(
		{ dir, name }: WorkspacePackage,
		specifier: string,
	): Promise<string> {
		const manifest = (await manifestOf(context, dir)) ?? {}
		const inner = specifier.slice(name.length + 1)
		const key = inner === '' ? '.' : `./${inner}`
		const exported = manifest.exports as Record<string, unknown> | undefined
		const entry =
			typeof exported === 'object'
				? (exported?.[key] ?? (inner === '' ? exported : undefined))
				: inner === ''
					? (exported ?? manifest.main)
					: undefined
		const candidates = [
			...JSON.stringify(entry ?? '').matchAll(
				/"(?:\.\/)?([^"]+\.[cm]?[jt]sx?)"/g,
			),
		].map(([, path = '']) =>
			path.replace(/\.d\.([cm]?ts)$/, '.$1').replace(/^dist\//, 'src/'),
		)
		const prefix = dir === '' ? '' : `${dir}/`

		for (const path of [
			...candidates,
			inner === '' ? 'src/index' : `src/${inner}`,
		]) {
			const file = landing(`${prefix}${path.replace(/\.[cm]?[jt]sx?$/, '')}`)

			if (file) {
				return file
			}
		}

		return `package:${name}`
	}

	async function resolve(
		file: string,
		specifier: string,
	): Promise<string | undefined> {
		const owner = ownerOf(file) ?? ''

		if (specifier.startsWith('.')) {
			return landing(resolveImport(file, specifier)) ?? `own:${owner}`
		}

		const own = aliases.get(owner) ?? aliasesOf(context, owner)

		aliases.set(owner, own)

		const matching = (await own).filter(([alias]) =>
			alias.endsWith('/') ? specifier.startsWith(alias) : specifier === alias,
		)

		for (const [alias, target] of matching) {
			const found = landing(`${target}${specifier.slice(alias.length)}`)

			if (found) {
				return found
			}
		}

		const other = packages.find(
			({ name }) => specifier === name || specifier.startsWith(`${name}/`),
		)

		if (other) {
			return entryOf(other, specifier)
		}

		// `#` and `~` start no name of a registry: an alias said somewhere else.
		const isAlias = matching.length > 0 || /^[#~]/.test(specifier)

		return isAlias ? `own:${owner}` : undefined
	}

	/** Every barrel line of the workspace, by what it passes on. */
	async function allDoors(): Promise<Map<string, Door[]>> {
		const found = new Map<string, Door[]>()

		for (const file of context.files) {
			const isModule = CODE.test(file) && isSource(file) && !isTestFile(file)
			const source = isModule ? await context.read(file) : ''
			const mayPass = source.includes('export') && source.includes('from')

			for (const pass of mayPass ? (await read(file)).passes : []) {
				const target = await resolve(file, pass.module)

				if (target) {
					found.set(target, [
						...(found.get(target) ?? []),
						{
							barrel: file,
							pass,
						},
					])
				}
			}
		}

		return found
	}

	async function usesIn(dir: string): Promise<Map<string, Use[]>> {
		const found = new Map<string, Use[]>()
		const add = (target: string | undefined, use: Use) => {
			if (target) {
				found.set(target, [
					...(found.get(target) ?? []),
					use,
				])
			}
		}

		for (const file of context.files) {
			const isOwn = ownerOf(file) === dir

			if (!isOwn || !CODE.test(file) || !isSource(file)) {
				continue
			}

			const { imports, whole } = await read(file)

			for (const { imported, module } of imports) {
				add(await resolve(file, module), {
					file,
					name: imported,
				})
			}

			for (const module of whole) {
				const target = await resolve(file, module)

				// By name is all an unknown file of its own can be matched by.
				add(target?.startsWith('own:') ? undefined : target, {
					file,
					name: '*',
				})
			}
		}

		return found
	}

	/** The packages that can import a file: its own, and those that depend on it. */
	function readersOf(file: string): string[] {
		const dirs = new Set([
			ownerOf(file) ?? '',
		])

		for (const dir of dirs) {
			for (const entry of packages) {
				if (entry.uses.includes(dir)) {
					dirs.add(entry.dir)
				}
			}
		}

		return [
			...dirs,
		]
	}

	async function indexesOf(file: string) {
		const readers: Map<string, Use[]>[] = []

		for (const dir of readersOf(file)) {
			const inPackage = uses.get(dir) ?? usesIn(dir)

			uses.set(dir, inPackage)
			readers.push(await inPackage)
		}

		doors ??= allDoors()

		return {
			through: await doors,
			usesOf: (target: string) =>
				readers.flatMap((inPackage) => inPackage.get(target) ?? []),
		}
	}

	async function takenFrom(file: string): Promise<string[]> {
		const { through, usesOf } = await indexesOf(file)

		return [
			...usesOf(file).map(({ name }) => name),
			...(through.get(file) ?? []).map(({ pass }) => pass.imported),
		]
	}

	async function usersOf(file: string, names: string[]): Promise<string[]> {
		const { through, usesOf } = await indexesOf(file)
		const users = new Set<string>()
		const seen = new Set(
			names.map((name) =>
				[
					file,
					name,
				].join('\n'),
			),
		)

		for (const entry of seen) {
			const [target = '', name = ''] = entry.split('\n')
			const isFile = known.has(target)

			for (const use of usesOf(target)) {
				if (use.name === name || use.name === '*') {
					users.add(use.file)
				}
			}

			for (const { barrel, pass } of through.get(target) ?? []) {
				const isAll = pass.name === '*'
				const isPassed = isAll
					? name !== 'default'
					: pass.imported === name || pass.imported === '*'

				if (isPassed) {
					seen.add(`${barrel}\n${isAll ? name : pass.name}`)
				}
			}

			// An entry nothing on the disk answers for is read by the name alone.
			if (isFile) {
				const owner = ownerOf(target) ?? ''

				seen.add(`own:${owner}\n${name}`)
				seen.add(`package:${nameOf.get(owner)}\n${name}`)
			}
		}

		users.delete(file)

		return [
			...users,
		]
	}

	return {
		read,
		resolve,
		takenFrom,
		usersOf,
	}
}
