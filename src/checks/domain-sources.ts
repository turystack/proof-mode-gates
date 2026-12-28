import { posix } from 'node:path'

import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { isProjectSource } from '@/checks/project-source.js'
import { scan } from '@/checks/source.js'

/**
 * How a domain writes two things the libraries type for it (roadmap 33,
 * items 34 and 35): its notifications, each topic beside the JSX and
 * WhatsApp templates it goes out with, and the `with` blocks its reads share,
 * typed against the schema.
 */

const DOMAIN_SOURCE = /^domains\/([^/]+)\/src\//
const DOMAIN_PACKAGE = /^domains\/([^/]+)\/package\.json$/

/** A file of a domain's channel folder: `domains/<domain>/src/notifications/<channel>/<rest>`. */
const NOTIFICATION_CHANNEL =
	/^domains\/([^/]+)\/src\/notifications\/(emails|whatsapp)\/(.+)$/

/** The places templates lived before the owner's 2026-12-20 decision. */
const OLD_DOMAIN_TEMPLATES =
	/^domains\/([^/]+)\/src\/(?:messaging-templates\/)?(emails|whatsapp)\//
const OLD_PACKAGE_SOURCE = /^packages\/messaging-templates\//
const OLD_PACKAGE_CHANNEL =
	/^packages\/messaging-templates\/src\/(emails|whatsapp)\/(?:([^/]+)\/)?[^/]+$/

const TEMPLATE_FILE = /(?:^|\/)[a-z0-9-]+\.(?:email\.tsx|whatsapp\.ts)$/
const isTest = (file: string) => /\.(?:test|spec)\.tsx?$/.test(file)

/** What `notifications/emails/` may hold: the e-mails and their render tests. */
const EMAILS_FOLDER_FILE = /^[a-z0-9-]+\.email(?:\.test)?\.tsx$/

/** What `notifications/whatsapp/` may hold: the templates and their tests. */
const WHATSAPP_FOLDER_FILE = /^[a-z0-9-]+\.whatsapp(?:\.test)?\.ts$/

const IMPORT_SPECIFIER =
	/\b(?:import|export)\s[^'"]*?from\s*(['"])([^'"]+)\1|\bimport\s*\(\s*(['"])([^'"]+)\3|\brequire\s*\(\s*(['"])([^'"]+)\5/g

/** A path into a domain's notifications: its topics, its alerts, its templates, or an old template folder. */
const NOTIFICATION_PATH =
	/(?:^|\/)(?:notifications|emails|whatsapp|messaging-templates)(?:\/|$)|\.(?:topics?|alerts?|emails?|whatsapp)(?:\.[cm]?[jt]sx?)?$/

const WHERE =
	'`domains/<domain>/src/notifications/emails/<name>.email.tsx` or `domains/<domain>/src/notifications/whatsapp/<name>.whatsapp.ts`'

/**
 * The domain a specifier reaches into, and the path inside it — through the
 * domain's package name, a relative path or a path naming `domains/`.
 */
function reachedDomain(
	file: string,
	specifier: string,
	packages: Map<string, string>,
):
	| {
			domain: string
			inside: string
	  }
	| undefined {
	for (const [name, domain] of packages) {
		const named = specifier === name || specifier.startsWith(`${name}/`)

		if (named) {
			return {
				domain,
				inside: specifier.slice(name.length),
			}
		}
	}

	const path = specifier.startsWith('.')
		? posix.normalize(posix.join(posix.dirname(file), specifier))
		: specifier
	const into = /(?:^|\/)domains\/([^/]+)(\/.*)?$/.exec(path)

	if (!into) {
		return undefined
	}

	return {
		domain: into[1] ?? '',
		inside: into[2] ?? '',
	}
}

/**
 * Backend `PRJ-15` — each domain declares its own notifications: the topics
 * and the templates they go out with, each e-mail a JSX file of its own.
 *
 * A domain that notifies holds `src/notifications/`: its topics
 * (`<name>.topic.ts`, listed by `<domain>.topics.ts`) and, beside them, one
 * folder per channel — every file of `notifications/emails/` is
 * `<name>.email.tsx` or its render test `<name>.email.test.tsx`, every file of
 * `notifications/whatsapp/` is `<name>.whatsapp.ts` or its test
 * `<name>.whatsapp.test.ts`, with no subfolder and no list: the topic imports
 * its templates and the topics list is the only list. A template anywhere
 * else in a domain's source is a finding, and so is a template with no render
 * test beside it.
 *
 * The old places are findings, not warnings — one per folder, naming how many
 * files wait: `packages/messaging-templates/` (the shared package of
 * 2026-12-14, gone since the owner's decision of 2026-12-20),
 * `domains/<domain>/src/messaging-templates/<channel>/` and
 * `domains/<domain>/src/<channel>/`. A domain importing the shared package is
 * one too. A migration that warns stays half done; red is the list of what is
 * left.
 *
 * A domain never reaches into another domain's notifications: an import
 * naming another domain's package or path whose target is its
 * `notifications/`, a topic, an alert or a template is a finding — a domain sends its
 * own topics, which carry its own templates.
 *
 * And no file of a domain's source (nor of the old package) calls
 * `createElement(`: a tree of nested calls hides the message it builds, which
 * JSX writes the way it reads. Tests are not read for the call nor the
 * imports.
 */
export const emailTemplateJsx: Check = {
	id: 'email-template-jsx',
	rules: [
		'PRJ-15',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const all = new Set(context.files)
		const domainPackages = new Map<string, string>()

		for (const file of context.files) {
			const manifest = DOMAIN_PACKAGE.exec(file)

			if (!manifest) {
				continue
			}

			try {
				const name = (
					JSON.parse(await context.read(file)) as {
						name?: unknown
					}
				).name

				if (typeof name === 'string') {
					domainPackages.set(name, manifest[1] ?? '')
				}
			} catch {
				// A manifest that is not JSON names no package.
			}
		}

		const files = context.files.filter((file) => {
			const read = DOMAIN_SOURCE.test(file) || OLD_PACKAGE_SOURCE.test(file)

			return read && isProjectSource(context, file)
		})
		let templates = 0
		const waiting = new Map<
			string,
			{
				files: string[]
				target: string
			}
		>()
		const wait = (folder: string, file: string, target: string) => {
			const entry = waiting.get(folder) ?? {
				files: [],
				target,
			}

			entry.files.push(file)
			waiting.set(folder, entry)
		}

		for (const file of files) {
			const oldPackage = OLD_PACKAGE_SOURCE.test(file)
			const oldDomain = OLD_DOMAIN_TEMPLATES.exec(file)
			const channel = NOTIFICATION_CHANNEL.exec(file)

			if (oldPackage) {
				const folder = OLD_PACKAGE_CHANNEL.exec(file)
				const [, kind, domain] = folder ?? []
				const where =
					kind === undefined
						? 'packages/messaging-templates/'
						: `packages/messaging-templates/src/${kind}/${domain === undefined ? '' : `${domain}/`}`

				wait(
					where,
					file,
					kind === undefined || domain === undefined
						? WHERE
						: `\`domains/${domain}/src/notifications/${kind}/\``,
				)
			} else if (oldDomain) {
				const [, domain = '', kind = ''] = oldDomain
				const where = `domains/${domain}/src/${file.includes('/messaging-templates/') ? 'messaging-templates/' : ''}${kind}/`

				wait(where, file, `\`domains/${domain}/src/notifications/${kind}/\``)
			} else if (channel) {
				const [, , kind = '', name = ''] = channel
				const allowed =
					kind === 'emails'
						? EMAILS_FOLDER_FILE.test(name)
						: WHATSAPP_FOLDER_FILE.test(name)

				if (!allowed) {
					violations.push({
						file,
						message:
							kind === 'emails'
								? '`notifications/emails/` holds only e-mails — each is `<name>.email.tsx` written in JSX, with its render test `<name>.email.test.tsx` beside it; no list, no barrel, no subfolder: the topic imports its templates'
								: '`notifications/whatsapp/` holds only WhatsApp templates — each is `<name>.whatsapp.ts`, with its test `<name>.whatsapp.test.ts` beside it; no list, no barrel, no subfolder: the topic imports its templates',
						rule: 'PRJ-15',
					})
				}

				const template = /^([a-z0-9-]+)\.(email\.tsx|whatsapp\.ts)$/.exec(name)

				if (template) {
					templates += 1

					const stem = file.replace(/\.tsx?$/, '')
					const tested = [
						`${stem}.test.tsx`,
						`${stem}.test.ts`,
					].some((test) => all.has(test))

					if (!tested) {
						violations.push({
							file,
							message: `a template with no render test beside it — \`${template[1]}.${template[2].replace(/\.tsx?$/, '')}.test.ts${kind === 'emails' ? 'x' : ''}\` renders it and reads what the person receives`,
							rule: 'PRJ-15',
						})
					}
				}
			} else if (DOMAIN_SOURCE.test(file) && TEMPLATE_FILE.test(file)) {
				const domain = DOMAIN_SOURCE.exec(file)?.[1] ?? ''
				const kind = file.endsWith('.email.tsx') ? 'emails' : 'whatsapp'

				violations.push({
					file,
					message: `a message template outside its channel folder — it lives in \`domains/${domain}/src/notifications/${kind}/\`, beside the topics that import it`,
					rule: 'PRJ-15',
				})
			}

			if (isTest(file)) {
				continue
			}

			const source = await context.read(file)
			const { code } = scan(source)

			for (const match of code.matchAll(/\bcreateElement\s*\(/g)) {
				violations.push({
					file,
					line: lineOf(source, match.index ?? 0),
					message: `\`createElement(\` — an e-mail body is JSX in its own ${WHERE.split(' or ')[0]}`,
					rule: 'PRJ-15',
				})
			}

			const owner = DOMAIN_SOURCE.exec(file)?.[1]

			if (owner === undefined) {
				continue
			}

			for (const match of source.matchAll(IMPORT_SPECIFIER)) {
				const at = match.index ?? 0
				const specifier = match[2] ?? match[4] ?? match[6] ?? ''
				const isCode = code[at] === source[at]

				if (!isCode) {
					continue
				}

				const sharedPackage = /(?:^|\/)messaging-templates(?:\/|$)/.test(
					specifier,
				)
				const reached = sharedPackage
					? undefined
					: reachedDomain(file, specifier, domainPackages)
				const foreign =
					reached !== undefined &&
					reached.domain !== owner &&
					NOTIFICATION_PATH.test(reached.inside)

				if (sharedPackage) {
					violations.push({
						file,
						line: lineOf(source, at),
						message: `imports the shared templates package \`${specifier}\` — there is none: each domain declares its templates in ${WHERE}, and only its topic imports them`,
						rule: 'PRJ-15',
					})
				} else if (foreign) {
					violations.push({
						file,
						line: lineOf(source, at),
						message: `reaches into the notifications of the domain \`${reached.domain}\` (\`${specifier}\`) — a domain sends its own topics, which carry its own templates: declare them in \`domains/${owner}/src/notifications/\``,
						rule: 'PRJ-15',
					})
				}
			}
		}

		for (const [folder, { files: moved, target }] of waiting) {
			violations.push({
				file: moved.find((file) => !isTest(file)) ?? moved[0] ?? folder,
				message: `\`${folder}\` holds ${moved.length} file(s) of message templates out of their domain's notifications — each domain declares its own templates beside its topics: ${target}, imported only by the topic`,
				rule: 'PRJ-15',
			})
		}

		return conclude(
			'email-template-jsx',
			violations,
			files.length,
			'domain source file(s)',
			` (${templates} template(s) in the domains' notifications/)`,
		)
	},
}

const RELATIONS_EXPORT =
	/(?:^|\n)[ \t]*export\s+const\s+([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_RELATIONS)\b/g

const TYPED_CLOSE =
	/^\}\s*as\s+const\s+satisfies\s+RepositoryWith<\s*'[a-z][a-z0-9_]*'\s*>/

/**
 * Backend `REP-L3` — a relations constant is typed against the schema.
 *
 * Every `export const <ENTITY>_RELATIONS` of a domain's or a package's source
 * closes with `} as const satisfies RepositoryWith<'<table>'>`: without it a
 * renamed relation or column reaches the database instead of failing the
 * build where the constant is written. The constant's block ends at the
 * first `}` back at its declaration's indentation.
 */
export const relationsTyped: Check = {
	id: 'relations-typed',
	rules: [
		'REP-L3',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const files = context.files.filter((file) => {
			const project = /^(?:domains|packages)\/[^/]+\/src\//.test(file)
			const source = isProjectSource(context, file)

			return project && source && !isTest(file)
		})

		for (const file of files) {
			const source = await context.read(file)
			const { code } = scan(source)

			for (const match of code.matchAll(RELATIONS_EXPORT)) {
				const at = (match.index ?? 0) + match[0].indexOf('export')
				const indentation = /^\n?([ \t]*)/.exec(match[0])?.[1] ?? ''
				const closing = code.indexOf(`\n${indentation}}`, at)
				const closeLine =
					closing === -1
						? ''
						: (source.slice(closing + 1 + indentation.length).split('\n')[0] ??
							'')
				const typed = TYPED_CLOSE.test(closeLine)

				if (typed) {
					continue
				}

				violations.push({
					file,
					line: lineOf(source, at),
					message: `\`${match[1]}\` is not typed against the schema — close it with \`} as const satisfies RepositoryWith<'<table>'>\` (@turystack/nestjs-database), so a wrong relation or column fails where it is written`,
					rule: 'REP-L3',
				})
			}
		}

		return conclude(
			'relations-typed',
			violations,
			files.length,
			'source file(s)',
		)
	},
}

export const DOMAIN_SOURCE_CHECKS: Check[] = [
	emailTemplateJsx,
	relationsTyped,
]
