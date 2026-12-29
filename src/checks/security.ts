import type { Check, CheckContext, Violation } from '@/types.js'

import { dependenciesOf } from '@/checks/backend-structure.js'
import { conclude, lineOf } from '@/checks/conclude.js'
import { isUnderOperations } from '@/checks/operation-files.js'
import {
	operationGraph,
	operationsReachedFrom,
} from '@/checks/operation-graph.js'
import { isBlueprintApp, isSchemaSource } from '@/checks/project-root.js'
import { isTestFile, isTestSupport } from '@/checks/project-source.js'
import { aside, scannable } from '@/checks/scope.js'
import { closeOf, scan } from '@/checks/source.js'

// turystack-proof:pattern-data — the secret and credential shapes below are the patterns being looked for, not uses of them.

/**
 * The security laws a tree can answer.
 *
 * None of these is a vulnerability scanner. Each is the *declaration* the law
 * requires — a strict schema, a verified signature, a credential that is not in
 * the repository — and the declaration is what a gate can check honestly.
 */

/**
 * `ARC-SEC-4` — input schemas reject what they did not declare.
 *
 * A permissive object accepts extra fields and passes them on. Somewhere
 * downstream, one of them is spread into an update.
 */
export const schemaStrict: Check = {
	id: 'schema-strict',
	rules: [
		'ARC-SEC-4',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const schemas = context.files.filter(isSchemaSource)
		let objects = 0

		for (const file of schemas) {
			const source = await context.read(file)

			const { code } = scan(source)

			for (const match of code.matchAll(
				/export const (\w*(?:Request|Input|Body)\w*)\s*=\s*z\s*\.\s*object\(/g,
			)) {
				objects += 1

				// `.strict()` is chained *after* the closing `)`, so the chain is
				// read from there to the end of the statement, however the
				// formatter broke it. `.strict()` on the shape is the only thing
				// that counts: a later `.extend()` keeps it, a `.loose()` does not.
				const close = closeOf(code, (match.index ?? 0) + match[0].length - 1)
				const chain = code.slice(close + 1).split(/\n\s*\n|\bexport\b/)[0]

				const strict = /\.\s*strict\s*\(\s*\)/.test(chain ?? '')

				if (strict) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, match.index ?? 0),
					message: `${match[1]} is not .strict() — an undeclared field is accepted and carried on, and somewhere downstream it is spread into an update`,
					rule: 'ARC-SEC-4',
				})
			}
		}

		return conclude('schema-strict', violations, objects, 'input schema(s)')
	},
}

const VERIFIES_SIGNATURE =
	/\b(?:verifySignature|constructEvent|timingSafeEqual|verifyWebhook|createVerify|jwtVerify|compactVerify|verifyIdToken|SignedDataVerifier)\b/

const PORT_INJECTED =
	/@Inject\s*\(\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)?([A-Z][A-Z0-9_]*_PORT)\s*\)/g

/**
 * Whether an operation the route calls — directly or through others — verifies
 * the signature: in its own file, or in an adapter of a port it injects.
 */
async function verifiedInTheDomain(
	context: CheckContext,
	source: string,
): Promise<boolean> {
	const called = dependenciesOf(source).flatMap(({ name }) => name ?? [])
	const reached = operationsReachedFrom(await operationGraph(context), called)
	const tokens = new Set(
		reached.flatMap((operation) =>
			[
				...operation.source.matchAll(PORT_INJECTED),
			].map((match) => match[1]),
		),
	)

	if (reached.some((operation) => VERIFIES_SIGNATURE.test(operation.source))) {
		return true
	}

	for (const port of context.files) {
		const folder = /^(domains\/[^/]+\/src)\/ports\/([^/]+)\/\2\.port\.ts$/.exec(
			port,
		)

		if (!folder) {
			continue
		}

		const declares = /\bconst\s+([A-Z][A-Z0-9_]*_PORT)\b/.exec(
			await context.read(port),
		)

		if (!tokens.has(declares?.[1] ?? '')) {
			continue
		}

		for (const adapter of context.files) {
			const isAdapter =
				adapter.startsWith(`${folder[1]}/adapters/${folder[2]}/`) &&
				!isTestFile(adapter)

			if (isAdapter && VERIFIES_SIGNATURE.test(await context.read(adapter))) {
				return true
			}
		}
	}

	return false
}

/**
 * `ARC-SEC-8` — a webhook verifies the signature before it believes anything.
 *
 * A webhook endpoint is a public POST that mutates. Without the signature check
 * it is an unauthenticated write with a friendly name. The check may sit in the
 * route, in an operation it calls or in the provider's adapter behind it.
 */
export const webhookSignature: Check = {
	id: 'webhook-signature',
	rules: [
		'ARC-SEC-8',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			// A receiver lives under a `webhook(s)/` directory — the webhooks
			// audience — or is a file named for it. A name that merely contains
			// the word (`billing-webhook.entity.ts`, a generated SDK hook) is a
			// record of webhooks, not the public POST that receives them.
			// A domain's operation in a `webhook` context is called by one.
			const receivesWebhook =
				/(?:^|\/)webhooks?(?:\/|\.)/i.test(file) && !isUnderOperations(file)

			if (!receivesWebhook) {
				return false
			}

			const generatedClient = /(?:^|\/)~sdk\//.test(file)
			const testSupport = isTestSupport(file)

			if (generatedClient || testSupport) {
				return false
			}

			// The contract, the types and the barrel of a receiver receive nothing.
			const receives =
				file.endsWith('.ts') &&
				!/(?:\.contract|\.types|\.schema|\.test)\.ts$|(?:^|\/)index\.ts$/.test(
					file,
				)

			if (!receives) {
				return false
			}

			const blueprintApp = isBlueprintApp(context, file)

			return !blueprintApp
		})

		for (const file of files) {
			const source = await context.read(file)
			// The module of the webhooks audience lists the receivers (`PRJ-23`);
			// each of them is read on its own.
			const isModule =
				file.endsWith('.module.ts') && !/@Controller\(/.test(source)

			if (isModule) {
				continue
			}

			const verifiesSignature =
				VERIFIES_SIGNATURE.test(source) ||
				(await verifiedInTheDomain(context, source))

			if (verifiesSignature) {
				continue
			}

			violations.push({
				file,
				message:
					'no signature verification — a webhook is a public POST that mutates, so without it this is an unauthenticated write with a friendly name',
				rule: 'ARC-SEC-8',
			})
		}

		return conclude(
			'webhook-signature',
			violations,
			files.length,
			'webhook file(s)',
		)
	},
}

/**
 * `ARC-SEC-7` — a credential is never committed.
 *
 * The check looks for the shapes that are unambiguous. It is deliberately not
 * an entropy heuristic: a gate that cries wolf gets an ignore comment, and the
 * ignore comment is what the next real leak hides behind.
 */
const SECRET_SHAPES: Array<
	[
		RegExp,
		string,
	]
> = [
	[
		/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/,
		'a provider secret key',
	],
	[
		/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
		'an AWS access key id',
	],
	[
		/-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/,
		'a private key',
	],
	[
		/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
		'a signed token',
	],
	[
		/\bgh[opsur]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/,
		'a GitHub token',
	],
	[
		/\baws_?secret_?access_?key\w*['"]?\s*[:=]\s*['"]?[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/i,
		'an AWS secret access key',
	],
	[
		/\bwhsec_[A-Za-z0-9+/]{24,}/,
		'a webhook signing secret',
	],
	[
		/\bsk-(?:ant|proj)-[A-Za-z0-9_-]{24,}/,
		'an AI provider key',
	],
	[
		/\bxox[abeoprs]-[A-Za-z0-9-]{20,}/,
		'a Slack token',
	],
	[
		/\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/,
		'a Google API key',
	],
]

export function secretIn(line: string): string | undefined {
	for (const [shape, what] of SECRET_SHAPES) {
		const matches = shape.test(line)

		if (matches) {
			return what
		}
	}

	return undefined
}

export const secretScan: Check = {
	id: 'secret-scan',
	rules: [
		'ARC-SEC-7',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const { excluded, files } = await scannable(context, () => true)

		for (const file of files) {
			const source = await context.read(file).catch(() => '')

			for (const [index, line] of source.split('\n').entries()) {
				const what = secretIn(line)

				if (!what) {
					continue
				}

				violations.push({
					file,
					line: index + 1,
					message: `${what} is committed here — rotate it, then move it to the environment; a repository is not a secret store`,
					rule: 'ARC-SEC-7',
				})
			}
		}

		return conclude(
			'secret-scan',
			violations,
			files.length,
			'file(s)',
			aside(excluded),
		)
	},
}

/**
 * `UPL-1` — the browser never holds a storage credential.
 *
 * A signed URL expires and is scoped to one object; a key shipped to the client
 * is neither, and it is readable by anyone who opens the bundle.
 */
export const noStorageCredential: Check = {
	id: 'no-storage-credential',
	rules: [
		'UPL-1',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		// A bundle carries no spec: a key there is the test's own.
		const { excluded, files } = await scannable(
			context,
			(file) =>
				/\.(?:ts|tsx)$/.test(file) && !isTestFile(file) && !isTestSupport(file),
		)
		const CLIENT_CREDENTIAL =
			/\b(?:accessKeyId|secretAccessKey|storageAccountKey|VITE_[A-Z_]*(?:SECRET|KEY|TOKEN))\b/

		for (const file of files) {
			const source = await context.read(file).catch(() => '')
			const match = CLIENT_CREDENTIAL.exec(source)

			if (!match) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, match.index),
				message: `${match[0]} reaches the browser — a signed URL expires and is scoped to one object; a key in the bundle is neither`,
				rule: 'UPL-1',
			})
		}

		return conclude(
			'no-storage-credential',
			violations,
			files.length,
			'source file(s)',
			aside(excluded),
		)
	},
}

export const SECURITY_CHECKS: Check[] = [
	noStorageCredential,
	schemaStrict,
	secretScan,
	webhookSignature,
]
