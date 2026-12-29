import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'

/**
 * The mobile side of the frontend laws (roadmap item 27): the same rule as
 * the web, read from Swift and Kotlin.
 *
 * "Frontend" names web and mobile. On the web a shared piece fetches nothing
 * (`web-ui-no-request`); on mobile the shared piece is a component of
 * `packages/mobile-ui`, the one native package, and the hook's twin is
 * the screen model (`@Observable` in Swift, a `StateFlow` holder in Kotlin):
 * state and derivation, never a request. The request belongs to the screen,
 * through the native-molda client and its server state (`MoldaQuery` /
 * `molda-query`).
 */

const SWIFT_OR_KOTLIN = /\.(?:swift|kts?)$/
const BUILD_OUTPUT =
	/(?:^|\/)(?:\.build|build|\.gradle|\.kotlin|\.swiftpm|DerivedData|node_modules)\//

/**
 * Swift and Kotlin with comments and string literals blanked out, line breaks
 * kept, so a comment or a copy text that names a door is not one and every
 * finding keeps its line. Swift's block comments nest; Kotlin's do not, and
 * reading them as nesting only matters for a `/*` inside a comment, which
 * neither codebase writes.
 */
export function codeOf(source: string, keepStrings = false): string {
	let code = ''
	let index = 0
	const blank = (text: string) => text.replace(/[^\n]/g, ' ')

	while (index < source.length) {
		const rest = source.slice(index)

		if (rest.startsWith('//')) {
			const end = source.indexOf('\n', index)
			const stop = end === -1 ? source.length : end

			code += blank(source.slice(index, stop))
			index = stop
			continue
		}

		if (rest.startsWith('/*')) {
			let depth = 0
			let cursor = index

			while (cursor < source.length) {
				const pair = source.slice(cursor, cursor + 2)

				if (pair === '/*') {
					depth += 1
					cursor += 2
					continue
				}

				if (pair === '*/') {
					depth -= 1
					cursor += 2

					if (depth === 0) {
						break
					}

					continue
				}

				cursor += 1
			}

			code += blank(source.slice(index, cursor))
			index = cursor
			continue
		}

		const quote = /^#*"(?:"")?/.exec(rest)

		if (quote) {
			const opening = quote[0]
			const hashes = opening.replace(/"+$/, '')
			const multiline = opening.endsWith('"""')
			const closing = `${multiline ? '"""' : '"'}${hashes}`
			let cursor = index + opening.length

			while (cursor < source.length) {
				const escaped = source[cursor] === '\\' && hashes === ''

				if (escaped) {
					cursor += 2
					continue
				}

				if (source.startsWith(closing, cursor)) {
					cursor += closing.length
					break
				}

				const lineEnds = source[cursor] === '\n' && !multiline

				if (lineEnds) {
					break
				}

				cursor += 1
			}

			const literal = source.slice(index, cursor)

			code += keepStrings ? literal : blank(literal)
			index = cursor
			continue
		}

		code += source[index]
		index += 1
	}

	return code
}

type Door = {
	/** What the module or the name is, for the message. */
	is: string
	/**
	 * What kind of door it is, when a reading may let one kind through: a
	 * screen model may read native-molda's runtime types and the generated types.
	 */
	kind?: 'runtime' | 'sdk'
	pattern: RegExp
}

const SWIFT_IMPORT =
	/(?<![\w.])import\s+(?:(?:typealias|struct|class|enum|protocol|let|var|func)\s+)?([A-Za-z_]\w*)/g
const KOTLIN_IMPORT = /^[ \t]*import\s+([\w.`]+)/gm

/** A Swift module a mobile piece that fetches nothing never imports. */
const SWIFT_MODULE_DOORS: Door[] = [
	{
		is: "native-molda's client runtime",
		kind: 'runtime',
		pattern: /^MoldaRuntime$/,
	},
	{
		is: "native-molda's server state",
		pattern: /^MoldaQuery$/,
	},
	{
		is: 'an HTTP client',
		pattern: /^Alamofire$/,
	},
	{
		is: 'the generated SDK (the native-molda module of an audience)',
		kind: 'sdk',
		pattern: /^[A-Z]\w*Api$/,
	},
]

/**
 * The roots of a Kotlin package that is never an audience's generated SDK,
 * whatever segment it holds: the platform, the JDK, Google's and JetBrains'
 * libraries, Square's and Turystack's own. `com.google.android.gms.common.api`
 * is Play services, not a request door of the project.
 */
const KOTLIN_THIRD_PARTY_ROOT =
	/^(?:android|androidx|java|javax|kotlin|kotlinx|dalvik|com\.android|com\.google|com\.squareup|com\.jakewharton|io\.ktor|org\.jetbrains|org\.json|okhttp3|okio|retrofit2|com\.turystack)(?:\.|$)/

/** A Kotlin package a mobile piece that fetches nothing never imports. */
const KOTLIN_PACKAGE_DOORS: Door[] = [
	{
		is: "native-molda's server state",
		pattern: /^com\.turystack\.molda\.query(?:\.|$)/,
	},
	{
		is: "native-molda's client runtime",
		kind: 'runtime',
		pattern: /^com\.turystack\.molda(?:\.|$)/,
	},
	{
		is: 'an HTTP client (Ktor)',
		pattern: /^io\.ktor(?:\.|$)/,
	},
	{
		is: 'an HTTP client (OkHttp)',
		pattern: /^okhttp3(?:\.|$)/,
	},
	{
		is: 'an HTTP client (Retrofit)',
		pattern: /^retrofit2(?:\.|$)/,
	},
	{
		is: "the JDK's HTTP client",
		pattern: /^java\.net\.(?:http(?:\.|$)|HttpURLConnection$)/,
	},
	{
		is: 'the generated SDK (the native-molda package of an audience)',
		kind: 'sdk',
		pattern: new RegExp(
			`^(?!${KOTLIN_THIRD_PARTY_ROOT.source.slice(1)})(?:[\\w]+\\.)*api(?:\\.|$)`,
		),
	},
]

/**
 * A name in code that is a request, whatever imported it: the platform's
 * session and connection, an HTTP client or transport by name (native-molda's
 * `HTTPClient` / `HttpClient`, `HTTPTransport`, `URLSessionTransport`,
 * `KtorHttpTransport`, Ktor's and OkHttp's clients) — qualified by its module
 * too (`Foundation.URLSession`, `MoldaRuntime.HTTPClient`) — and a read of a URL
 * written in one expression (`URL(…).readText()`, `openStream()`,
 * `Data(contentsOf:)`).
 */
const REQUEST_NAMES: Door[] = [
	{
		is: "the system's HTTP session",
		pattern: /(?<!\w)URLSession\b/g,
	},
	{
		is: "the JDK's HTTP connection",
		pattern: /(?<!\w)HttpURLConnection\b/g,
	},
	{
		is: 'an HTTP client or transport',
		pattern:
			/(?<!\w)(?:[A-Z]\w*)?(?:HTTP|Http)(?:Client|Transport)\b|(?<!\w)URLSessionTransport\b/g,
	},
	{
		is: 'a read of a URL',
		pattern:
			/(?<![\w.])(?:java\.net\.)?URL\s*\((?:[^()]|\([^()]*\))*\)\s*\.\s*(?:readText|readBytes|openConnection)\b/g,
	},
	{
		is: 'a read of a URL',
		pattern: /\.\s*openStream\s*\(/g,
	},
	{
		is: 'a read of a URL',
		pattern: /(?<![\w.])(?:Data|NSData|String|NSString)\s*\(\s*contentsOf\s*:/g,
	},
]

/**
 * A qualified name in Kotlin code, outside `import` and `package` lines: a
 * door package written by its full name needs no import
 * (`okhttp3.OkHttpClient()`).
 */
const KOTLIN_QUALIFIED_NAME = /(?<![\w.])[a-z]\w*(?:\.[A-Za-z_]\w*)+/g
const KOTLIN_HEADER_LINE = /^[ \t]*(?:import|package)\s.*$/gm

function importsOf(
	file: string,
	code: string,
): Array<{
	module: string
	offset: number
}> {
	const pattern = file.endsWith('.swift') ? SWIFT_IMPORT : KOTLIN_IMPORT
	const found: Array<{
		module: string
		offset: number
	}> = []

	for (const match of code.matchAll(new RegExp(pattern))) {
		found.push({
			module: match[1].replaceAll('`', ''),
			offset: match.index ?? 0,
		})
	}

	return found
}

function importDoor(file: string, module: string): Door | undefined {
	const doors = file.endsWith('.swift')
		? SWIFT_MODULE_DOORS
		: KOTLIN_PACKAGE_DOORS

	return doors.find((candidate) => candidate.pattern.test(module))
}

/** Every door a Swift or Kotlin source opens: imports, then request names. */
function requestDoors(
	file: string,
	source: string,
	options: {
		/** Names that are a door here besides {@link REQUEST_NAMES}. */
		extraNames?: Door[]
		/**
		 * A module this reading allows although it is a door elsewhere, told
		 * the door the module matched first: an HTTP client's package that
		 * happens to hold an `api` segment is the client, never the SDK.
		 */
		allowsModule?: (module: string, door: Door) => boolean
	} = {},
): Array<{
	line: number
	message: string
}> {
	const code = codeOf(source)
	const found: Array<{
		line: number
		message: string
	}> = []

	for (const reference of importsOf(file, code)) {
		const door = importDoor(file, reference.module)

		if (door === undefined) {
			continue
		}

		const allowed = options.allowsModule?.(reference.module, door) ?? false

		if (allowed) {
			continue
		}

		found.push({
			line: lineOf(source, reference.offset),
			message: `imports \`${reference.module}\`, ${door.is}`,
		})
	}

	const kotlin = !file.endsWith('.swift')

	if (kotlin) {
		const body = code.replace(KOTLIN_HEADER_LINE, (line) =>
			line.replace(/[^\n]/g, ' '),
		)

		for (const match of body.matchAll(KOTLIN_QUALIFIED_NAME)) {
			const name = match[0]
			// A chain on a value (`viewModel.api.load`) reads like a package
			// with an `api` segment; only a door of a library counts here.
			const door = KOTLIN_PACKAGE_DOORS.find(
				(candidate) => candidate.kind !== 'sdk' && candidate.pattern.test(name),
			)

			if (door === undefined) {
				continue
			}

			const allowed = options.allowsModule?.(name, door) ?? false

			if (allowed) {
				continue
			}

			found.push({
				line: lineOf(source, match.index ?? 0),
				message: `names \`${name}\` by its full name, ${door.is}`,
			})
		}
	}

	for (const name of [
		...REQUEST_NAMES,
		...(options.extraNames ?? []),
	]) {
		for (const match of code.matchAll(new RegExp(name.pattern))) {
			found.push({
				line: lineOf(source, match.index ?? 0),
				message: `names \`${match[0].trim()}\`, ${name.is}`,
			})
		}
	}

	return found
}

/** An interface piece of the native package: `Components/` on iOS, `components/` on Android. */
const MOBILE_UI_COMPONENT =
	/^packages\/mobile-ui\/(?:[^/]+\/)*[Cc]omponents\/(?:[^/]+\/)*[^/]+\.(?:swift|kt)$/

const MOBILE_PROPS_IN_EVENTS_OUT =
	'a component of packages/mobile-ui fetches nothing: plain fields in (`name`, `email`, never the SDK object), async events out, and the app runs the request through the native-molda client'

/**
 * `STR-10` (mobile) — an interface piece of `packages/mobile-ui` fetches
 * nothing.
 *
 * The native twin of `web-ui-no-request`. The package is the one place of
 * everything the native apps share, the generated clients and the session
 * included; a component in it takes plain fields
 * (`UserNameSetting(name:email:onSubmit:)`) and hands its writes back as
 * `async` events, on iOS and on Android. One import of native-molda's runtime
 * or server state, of an audience's generated module, or of an HTTP client
 * puts the request back inside the shared piece.
 *
 * Read in every `.swift` and `.kt` under a `Components/` or `components/`
 * folder of the package, build output aside. A source fails on an import of
 * `MoldaRuntime`, `MoldaQuery`, a `<Name>Api` module, Alamofire,
 * `com.turystack.molda…`, Ktor, OkHttp, Retrofit, `java.net.http`, a package
 * with an `api` segment (the generated SDK — never one under a platform or
 * library root such as `com.google.android.gms.common.api`), on a door
 * package written by its full name in Kotlin code (`okhttp3.OkHttpClient()`),
 * on naming `URLSession`, `HttpURLConnection`, an HTTP client or transport,
 * or on reading a URL in one expression (`URL(…).readText()`, `openStream()`,
 * `Data(contentsOf:)`). Comments and strings are not read.
 */
export const mobileUiNoRequest: Check = {
	id: 'mobile-ui-no-request',
	rules: [
		'STR-10',
	],
	async run(context: CheckContext) {
		const files = context.files.filter((file) => {
			const component = MOBILE_UI_COMPONENT.test(file)
			const output = BUILD_OUTPUT.test(file)

			return component && !output
		})
		const violations: Violation[] = []

		for (const file of files) {
			const source = await context.read(file)

			for (const door of requestDoors(file, source)) {
				violations.push({
					file,
					line: door.line,
					message: `${door.message} — ${MOBILE_PROPS_IN_EVENTS_OUT}`,
					rule: 'STR-10',
				})
			}
		}

		return conclude(
			'mobile-ui-no-request',
			violations,
			files.length,
			'mobile-ui component file(s)',
		)
	},
}

const NATIVE_PACKAGE = /^packages\/mobile-[^/]+\//
const ROOT_PLATFORM = /^(?:android|ios)\//
const APP_PLATFORM = /^apps\/[^/]+\/(?:android|ios)\//

/**
 * `STR-15` — a project has one native package, `packages/mobile-ui`.
 *
 * A package per concern (`mobile-api`, `mobile-session`, `mobile-maps`…) turns
 * the workspace into a list nobody can place a new file in, and an `android/`
 * at the root of the repository is a build with no owner. What has to compile
 * apart is a module inside the package, SwiftPM or Gradle; the Gradle root is
 * `packages/mobile-ui/android`. One finding per folder.
 */
export const oneNativePackage: Check = {
	id: 'one-native-package',
	rules: [
		'STR-15',
	],
	run(context: CheckContext) {
		const files = context.files.filter(
			(file) =>
				NATIVE_PACKAGE.test(file) ||
				ROOT_PLATFORM.test(file) ||
				APP_PLATFORM.test(file),
		)
		const strays = new Set(
			files.flatMap(
				(file) =>
					ROOT_PLATFORM.exec(file)?.[0] ?? NATIVE_PACKAGE.exec(file)?.[0] ?? [],
			),
		)

		strays.delete('packages/mobile-ui/')

		const violations: Violation[] = [
			...strays,
		].map((folder) => ({
			file: folder.slice(0, -1),
			message: folder.startsWith('packages/')
				? 'a second native package — packages/mobile-ui is the only one: move it there, by feature, as a SwiftPM and Gradle module of its own when it has to compile apart'
				: 'a native build at the root of the repository — the Gradle root is packages/mobile-ui/android, and an app keeps its own apps/<app>/android and ios',
			rule: 'STR-15',
		}))

		return conclude(
			'one-native-package',
			violations,
			files.length,
			'native file(s)',
		)
	},
}

/**
 * Where a screen model lives: `ScreenModels/` on iOS
 * (`Features/<Subject>/ScreenModels/`), a `models` package under a feature on
 * Android (`features/<subject>/models/`) — in an app or in
 * `packages/mobile-ui`. A test of one is not one.
 */
const SWIFT_SCREEN_MODEL = /(?:^|\/)ScreenModels\/(?:[^/]+\/)*[^/]+\.swift$/
const KOTLIN_SCREEN_MODEL =
	/(?:^|\/)features\/[^/]+\/models\/(?:[^/]+\/)*[^/]+\.kt$/
const NATIVE_TEST =
	/(?:^|\/)(?:Tests|[^/]*Tests|test|androidTest)\/|Tests?\.(?:swift|kt)$/

/**
 * What a screen model may not hold, besides the request doors (an HTTP client
 * or transport among them): a client. The query cache (`QueryClient`), a
 * client configuration, or a generated facade or tag API — held, as a
 * property, parameter or type argument (`api: CustomerApi`,
 * `profile: ProfileApi`), or constructed and reached
 * (`CustomerApi(configuration:)`, `ProfileApi(client)`,
 * `CustomerApi.shared`). A generated type read through its module
 * (`CustomerApi.Profile`) is derivation and stays allowed.
 */
const SCREEN_MODEL_CLIENT_NAMES: Door[] = [
	{
		is: "native-molda's query cache",
		pattern: /(?<![\w.])QueryClient\b/g,
	},
	{
		is: "native-molda's client configuration",
		pattern: /(?<![\w.])ClientConfiguration\b/g,
	},
	{
		is: 'a generated client (a facade or tag API), held',
		pattern: /(?<=(?:[:<,]|\bas\??|\bis)\s*)[A-Z]\w*Api(?![\w.])/g,
	},
	{
		is: 'a generated client (a facade or tag API), constructed or reached',
		pattern: /(?<![\w.])[A-Z]\w*Api(?=\s*(?:\(|\.\s*[a-z]))/g,
	},
]

/**
 * What a screen model may import although a component may not: native-molda's
 * runtime types (`ValidationIssue`, `MoldaError`) and an audience's generated
 * types, because reading them is derivation. Its server state and an HTTP
 * client stay doors.
 */
const SCREEN_MODEL_ALLOWED_IMPORT =
	/^(?:MoldaRuntime|com\.turystack\.molda\.runtime(?:\..+)?|[A-Z]\w*Api|(?:[\w]+\.)*api(?:\.[\w]+)*)$/

/**
 * `COM-12` — a screen model holds state and derivation; it never requests.
 *
 * The mobile twin of a hook: `@Observable` in Swift, a `StateFlow` holder in
 * Kotlin. It keeps what the screen is doing (a draft, a step, a selection)
 * and derives what the screen shows (issues by field, a label), and that is
 * all. The request is the screen's: it reads and writes through the native-molda
 * client's server state (`MoldaQuery` / `molda-query`, the twin of React
 * Query) and hands the model values and events. A screen model that reaches
 * the client becomes a second cache nobody invalidates.
 *
 * Read in every `ScreenModels/*.swift` and `features/<subject>/models/*.kt`,
 * apps and packages alike, tests aside. A model fails on an import of
 * `MoldaQuery` (`com.turystack.molda.query`), an HTTP client or the
 * platform's HTTP session, and on naming `QueryClient`, an HTTP client or
 * transport (`HTTPClient`, `URLSessionTransport`, `KtorHttpTransport`),
 * `ClientConfiguration`, or a generated `<Name>Api` it holds or constructs.
 * `MoldaRuntime`'s types (`ValidationIssue`, `MoldaError`) and the
 * generated types themselves are derivation and stay allowed; an import is
 * allowed as one of them only when it matched that door first, so an HTTP
 * client's package with an `api` segment
 * (`io.ktor.client.plugins.api`) stays a door.
 */
export const screenModelNoRequest: Check = {
	id: 'screen-model-no-request',
	rules: [
		'COM-12',
	],
	async run(context: CheckContext) {
		const files = context.files.filter((file) => {
			const screenModel =
				SWIFT_SCREEN_MODEL.test(file) || KOTLIN_SCREEN_MODEL.test(file)
			const test = NATIVE_TEST.test(file)
			const output = BUILD_OUTPUT.test(file)

			return screenModel && !test && !output
		})
		const violations: Violation[] = []

		for (const file of files) {
			const source = await context.read(file)
			const doors = requestDoors(file, source, {
				allowsModule: (module, door) =>
					door.kind !== undefined && SCREEN_MODEL_ALLOWED_IMPORT.test(module),
				extraNames: SCREEN_MODEL_CLIENT_NAMES,
			})

			for (const door of doors) {
				violations.push({
					file,
					line: door.line,
					message: `${door.message} — a screen model holds state and derivation and never requests: the screen reads and writes through MoldaQuery / molda-query and hands the model values`,
					rule: 'COM-12',
				})
			}
		}

		return conclude(
			'screen-model-no-request',
			violations,
			files.length,
			'screen model(s)',
		)
	},
}

export const MOBILE_CHECKS: Check[] = [
	mobileUiNoRequest,
	oneNativePackage,
	screenModelNoRequest,
]
