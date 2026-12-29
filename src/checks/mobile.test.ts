import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import {
	codeOf,
	mobileUiNoRequest,
	oneNativePackage,
	screenModelNoRequest,
} from '@/checks/mobile.js'

// turystack-proof:pattern-data — every dirty file below is a deliberate violation, held as data so the checks can be proved to fire on it.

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

const SWIFT_COMPONENT =
	'packages/mobile-ui/ios/Sources/MobileUI/Features/Account/Components/UserNameSetting.swift'
const KOTLIN_COMPONENT =
	'packages/mobile-ui/android/src/main/kotlin/com/acme/mobileui/features/account/components/UserNameSetting.kt'
const SWIFT_SCREEN_MODEL =
	'packages/mobile-ui/ios/Sources/MobileUI/Features/Account/ScreenModels/UserNameSettingModel.swift'
const KOTLIN_SCREEN_MODEL =
	'apps/customer/android/app/src/main/kotlin/com/acme/customer/features/profile/models/ProfileScreenModel.kt'

async function findingsOf(
	check: typeof mobileUiNoRequest,
	files: Project,
): Promise<string[]> {
	const result = await check.run(contextOf(files))

	return result.violations.map(
		(violation) => `${violation.file}:${violation.line} ${violation.message}`,
	)
}

describe('codeOf', () => {
	it('blanks comments and strings and keeps every line break', () => {
		const source =
			'import NativeUI // import MoldaQuery\n/* outer /* import MoldaRuntime */ still comment */\nlet text = "URLSession"\nlet raw = #"a "quoted" URLSession"#\nlet block = """\nURLSession\n"""\nlet kept = 1'
		const code = codeOf(source)

		expect(code.split('\n').length).toBe(source.split('\n').length)
		expect(code).toContain('import NativeUI')
		expect(code).not.toContain('MoldaQuery')
		expect(code).not.toContain('MoldaRuntime')
		expect(code).not.toContain('URLSession')
		expect(code).toContain('let kept = 1')
	})

	it('keeps strings when asked', () => {
		const code = codeOf(
			'// "molda-query"\nimplementation("molda-runtime")',
			true,
		)

		expect(code).toContain('"molda-runtime"')
		expect(code).not.toContain('molda-query')
	})
})

describe('gate:mobile-ui-no-request (STR-10, mobile)', () => {
	const doors: Array<
		[
			string,
			string,
			string,
		]
	> = [
		[
			'Swift: MoldaRuntime',
			SWIFT_COMPONENT,
			'import MoldaRuntime',
		],
		[
			'Swift: MoldaQuery, as @testable',
			SWIFT_COMPONENT,
			'@testable import MoldaQuery',
		],
		[
			'Swift: an audience module, by a kind import',
			SWIFT_COMPONENT,
			'import struct CustomerApi.Profile',
		],
		[
			'Swift: Alamofire',
			SWIFT_COMPONENT,
			'import Alamofire',
		],
		[
			'Swift: URLSession by name',
			SWIFT_COMPONENT,
			'import Foundation\nlet session = URLSession.shared',
		],
		[
			'Kotlin: molda-runtime',
			KOTLIN_COMPONENT,
			'import com.turystack.molda.runtime.ApiException',
		],
		[
			'Kotlin: molda-query',
			KOTLIN_COMPONENT,
			'import com.turystack.molda.query.Query',
		],
		[
			'Kotlin: Ktor',
			KOTLIN_COMPONENT,
			'import io.ktor.client.HttpClient',
		],
		[
			'Kotlin: OkHttp',
			KOTLIN_COMPONENT,
			'import okhttp3.OkHttpClient',
		],
		[
			'Kotlin: Retrofit',
			KOTLIN_COMPONENT,
			'import retrofit2.Retrofit',
		],
		[
			"Kotlin: the JDK's client",
			KOTLIN_COMPONENT,
			'import java.net.http.HttpClient',
		],
		[
			'Kotlin: the generated SDK object',
			KOTLIN_COMPONENT,
			'import com.acme.customer.api.Profile',
		],
		[
			'Kotlin: HttpURLConnection by name',
			KOTLIN_COMPONENT,
			'val connection = url.openConnection() as HttpURLConnection',
		],
		[
			'Kotlin: OkHttp by its full name, no import',
			KOTLIN_COMPONENT,
			'fun load() = okhttp3.OkHttpClient().newCall(request)',
		],
		[
			'Kotlin: a URL read by its full name, no import',
			KOTLIN_COMPONENT,
			'fun load() = java.net.URL("https://example.com").readText()',
		],
		[
			'Kotlin: a URL stream',
			KOTLIN_COMPONENT,
			'import java.net.URL\nfun load(url: URL) = url.openStream().use { it.readBytes() }',
		],
		[
			'Kotlin: Ktor, whose package holds an api segment',
			KOTLIN_COMPONENT,
			'import io.ktor.client.plugins.api.createClientPlugin',
		],
		[
			'Swift: Data(contentsOf:) of a URL',
			SWIFT_COMPONENT,
			'import Foundation\nlet data = try Data(contentsOf: URL(string: "https://example.com")!)',
		],
		[
			'Swift: a transport by name',
			SWIFT_COMPONENT,
			'let transport = URLSessionTransport()',
		],
		[
			'a component at the root of a module, outside a feature',
			'packages/mobile-ui/ios/StoreMap/Sources/StoreMap/Components/StoreMap.swift',
			'import MoldaQuery',
		],
	]

	for (const [name, file, source] of doors) {
		it(`fires on ${name}`, async () => {
			const result = await mobileUiNoRequest.run(
				contextOf({
					[file]: source,
				}),
			)

			expect(result.state, result.summary).toBe('fail')
			expect(result.violations[0]).toMatchObject({
				file,
				rule: 'STR-10',
			})
		})
	}

	it('passes plain fields, native-ui and words named only in comments and strings', async () => {
		const findings = await findingsOf(mobileUiNoRequest, {
			'packages/mobile-ui/android/build.gradle.kts':
				'// no molda-runtime here\ndependencies { implementation(project(":nativeui")) }',
			'packages/mobile-ui/ios/Package.swift':
				'let package = Package(name: "MobileUI", dependencies: [.package(path: "../../../native-ui/ios")])',
			[KOTLIN_COMPONENT]:
				'package com.acme.mobileui.features.account.components\nimport com.google.android.gms.common.api.ApiException\nimport com.turystack.nativeui.TuryCard\nimport java.net.URL\n// import io.ktor.client.HttpClient\nfun UserNameSetting(name: String, email: String, onSubmit: suspend (String) -> Unit) { val text = "OkHttp"; val card = com.turystack.nativeui.TuryCard(); val avatar = File(path).readText() }',
			[SWIFT_COMPONENT]:
				'import NativeUI\nimport SwiftUI\n/* import MoldaRuntime */\nstruct UserNameSetting: View {\n  let name: String\n  let email: String\n  let onSubmit: (String) async throws -> Void\n  var body: some View { Text("URLSession") }\n}',
		})

		expect(findings).toEqual([])
	})

	it('leaves the rest of the package free: the clients, the session, the manifests', async () => {
		const result = await mobileUiNoRequest.run(
			contextOf({
				'packages/mobile-ui/android/store-api/build.gradle.kts':
					'dependencies { implementation("com.turystack.molda:molda-query") }',
				'packages/mobile-ui/android/store-api/src/main/kotlin/com/acme/store/api/Client.kt':
					'import io.ktor.client.HttpClient',
				'packages/mobile-ui/ios/StoreSession/Sources/StoreSession/Session.swift':
					'import MoldaRuntime\nlet session = URLSession.shared',
				[KOTLIN_COMPONENT]: 'import com.turystack.nativeui.TuryCard',
			}),
		)

		expect(result.state).toBe('pass')
	})

	it('reads no build output and nothing outside the package', async () => {
		const result = await mobileUiNoRequest.run(
			contextOf({
				'apps/customer/ios/CustomerApp/ProfileScreen.swift':
					'import MoldaQuery',
				'packages/mobile-ui/android/build/generated/components/Client.kt':
					'import io.ktor.client.HttpClient',
				'packages/mobile-ui/ios/.build/checkouts/Components/Thing.swift':
					'import MoldaRuntime',
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it('points at the line of the door', async () => {
		const result = await mobileUiNoRequest.run(
			contextOf({
				[SWIFT_COMPONENT]: 'import NativeUI\n\nimport MoldaQuery',
			}),
		)

		expect(result.violations).toMatchObject([
			{
				line: 3,
				rule: 'STR-10',
			},
		])
	})
})

describe('gate:one-native-package (STR-15)', () => {
	const run = (...files: string[]) =>
		oneNativePackage.run(
			contextOf(
				Object.fromEntries(
					files.map((file) => [
						file,
						'',
					]),
				),
			),
		)

	it('passes one package, its modules and the platforms of each app', async () => {
		const result = await run(
			'apps/store/android/app/build.gradle.kts',
			'apps/store/ios/StoreApp/StoreApp.swift',
			'packages/mobile-ui/android/settings.gradle.kts',
			'packages/mobile-ui/e2e/store/sign-in.yaml',
			'packages/mobile-ui/ios/StoreApi/Package.swift',
		)

		expect(result.state).toBe('pass')
	})

	it('reports each other package, and each platform at the root, once', async () => {
		const result = await run(
			'android/gradlew',
			'android/settings.gradle.kts',
			'ios/Podfile',
			'packages/mobile-api/ios/StoreApi/Package.swift',
			'packages/mobile-api/package.json',
			'packages/mobile-ui/android/mobileui/build.gradle.kts',
		)

		expect(
			result.violations.map(({ file, rule }) => `${rule} ${file}`),
		).toEqual([
			'STR-15 android',
			'STR-15 ios',
			'STR-15 packages/mobile-api',
		])
	})

	it('has nothing to read in a project with no native app', async () => {
		const result = await run(
			'apps/console/src/main.tsx',
			'packages/web-ui/a.ts',
		)

		expect(result.state).toBe('skipped')
	})
})

describe('gate:screen-model-no-request (COM-12)', () => {
	const doors: Array<
		[
			string,
			string,
			string,
		]
	> = [
		[
			'Swift: MoldaQuery',
			SWIFT_SCREEN_MODEL,
			'import MoldaQuery\n@Observable final class UserNameSettingModel {}',
		],
		[
			'Swift: the query cache by name',
			'apps/customer/ios/CustomerApp/Features/Profile/ScreenModels/ProfileScreenModel.swift',
			'@Observable final class ProfileScreenModel { let queryClient: QueryClient }',
		],
		[
			'Swift: a property typed as the facade',
			'apps/customer/ios/CustomerApp/Features/Profile/ScreenModels/ProfileScreenModel.swift',
			'import CustomerApi\n@Observable final class ProfileScreenModel { let api: CustomerApi }',
		],
		[
			'Swift: a transport',
			'apps/customer/ios/CustomerApp/Features/Profile/ScreenModels/ProfileScreenModel.swift',
			'final class ProfileScreenModel { let transport: any HTTPTransport }',
		],
		[
			'Swift: URLSession',
			'apps/customer/ios/CustomerApp/Features/Profile/ScreenModels/ProfileScreenModel.swift',
			'final class ProfileScreenModel { func load() async { _ = try? await URLSession.shared.data(from: url) } }',
		],
		[
			'Kotlin: molda-query',
			KOTLIN_SCREEN_MODEL,
			'import com.turystack.molda.query.Query\nclass ProfileScreenModel',
		],
		[
			'Kotlin: a tag API parameter',
			KOTLIN_SCREEN_MODEL,
			'class ProfileScreenModel(private val profile: ProfileApi)',
		],
		[
			'Kotlin: a client configuration',
			KOTLIN_SCREEN_MODEL,
			'class ProfileScreenModel { val configuration = ClientConfiguration(baseUrl = "x") }',
		],
		[
			'Kotlin: Ktor',
			KOTLIN_SCREEN_MODEL,
			'import io.ktor.client.HttpClient\nclass ProfileScreenModel',
		],
		[
			'Swift: the facade constructed, then called',
			'apps/customer/ios/CustomerApp/Features/Profile/ScreenModels/ProfileScreenModel.swift',
			'import CustomerApi\n@Observable final class ProfileScreenModel {\n  func load(url: URL) async throws {\n    let api = CustomerApi(configuration: .init(baseURL: url))\n    _ = try await api.profile.read()\n  }\n}',
		],
		[
			"Swift: native-molda's HTTP client held",
			'apps/customer/ios/CustomerApp/Features/Profile/ScreenModels/ProfileScreenModel.swift',
			'import MoldaRuntime\n@Observable final class ProfileScreenModel { let client: HTTPClient }',
		],
		[
			'Swift: the URLSession transport',
			'apps/customer/ios/CustomerApp/Features/Profile/ScreenModels/ProfileScreenModel.swift',
			'import MoldaRuntime\nfinal class ProfileScreenModel { let transport = URLSessionTransport() }',
		],
		[
			"Kotlin: native-molda's HTTP client and the Ktor transport",
			KOTLIN_SCREEN_MODEL,
			'import com.turystack.molda.runtime.HttpClient\nimport com.turystack.molda.runtime.KtorHttpTransport\nclass ProfileScreenModel(private val client: HttpClient) { val transport = KtorHttpTransport() }',
		],
		[
			'Kotlin: a Ktor package with an api segment',
			KOTLIN_SCREEN_MODEL,
			'import io.ktor.client.plugins.api.createClientPlugin\nclass ProfileScreenModel',
		],
		[
			'Swift: the HTTP client qualified by its module',
			'apps/customer/ios/CustomerApp/Features/Profile/ScreenModels/ProfileScreenModel.swift',
			'import MoldaRuntime\nfinal class ProfileScreenModel { let client: MoldaRuntime.HTTPClient }',
		],
		[
			'Kotlin: the HTTP client by its full name',
			KOTLIN_SCREEN_MODEL,
			'class ProfileScreenModel(private val client: com.turystack.molda.runtime.HttpClient)',
		],
		[
			'Swift: URLSession qualified by Foundation',
			'apps/customer/ios/CustomerApp/Features/Profile/ScreenModels/ProfileScreenModel.swift',
			'import Foundation\nfinal class ProfileScreenModel { let session = Foundation.URLSession.shared }',
		],
		[
			'Kotlin: a tag API constructed',
			KOTLIN_SCREEN_MODEL,
			'class ProfileScreenModel { private val profile = ProfileApi(client) }',
		],
	]

	for (const [name, file, source] of doors) {
		it(`fires on ${name}`, async () => {
			const result = await screenModelNoRequest.run(
				contextOf({
					[file]: source,
				}),
			)

			expect(result.state, result.summary).toBe('fail')
			expect(result.violations[0]?.rule).toBe('COM-12')
		})
	}

	it('allows the runtime types, the generated types and state', async () => {
		const result = await screenModelNoRequest.run(
			contextOf({
				[KOTLIN_SCREEN_MODEL]:
					'package com.acme.customer.features.profile.models\nimport com.acme.customer.api.Profile\nimport com.turystack.molda.runtime.ValidationIssue\nimport kotlinx.coroutines.flow.MutableStateFlow\nclass ProfileScreenModel { val draft = MutableStateFlow(""); val issue: com.turystack.molda.runtime.ValidationIssue? = null; val profile: Profile? = null }',
				[SWIFT_SCREEN_MODEL]:
					'import CustomerApi\nimport MoldaRuntime\nimport Observation\n// the screen owns the QueryClient and the CustomerApi\n@Observable final class UserNameSettingModel {\n  var draft = ""\n  var profile: CustomerApi.Profile?\n  var status = CustomerApi.Status.active\n  var issues: [ValidationIssue] = []\n  var error: MoldaError?\n  var nameIssue: ValidationIssue? { issues.issues(for: "name").first }\n}',
			}),
		)

		expect(result.violations.map((violation) => violation.message)).toEqual([])
		expect(result.state).toBe('pass')
	})

	it('reads no test and no file outside a screen model folder', async () => {
		const result = await screenModelNoRequest.run(
			contextOf({
				'apps/customer/android/app/src/test/kotlin/com/acme/customer/features/profile/models/ProfileScreenModelTest.kt':
					'import com.turystack.molda.query.QueryClient',
				'apps/customer/ios/CustomerApp/ProfileScreen.swift':
					'import MoldaQuery',
				'packages/mobile-ui/ios/Tests/MobileUITests/ScreenModels/UserNameSettingModelTests.swift':
					'import MoldaQuery',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})
