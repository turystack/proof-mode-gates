import type { Check, CheckContext, Violation } from '@/types.js'

import { conclude, lineOf } from '@/checks/conclude.js'
import { manifestOf, packageOf } from '@/checks/project-root.js'
import { importsOf, scan } from '@/checks/source.js'

/**
 * What has to be true for an incident to be readable afterwards.
 *
 * Both laws here are about the same failure: a system that logs plenty and
 * still cannot answer "what happened to *this* request", because nothing ties
 * the lines together and the error at the edge no longer resembles its cause.
 */

/**
 * `ARC-OBS-1` — a request carries a correlation id from edge to edge.
 *
 * Without it, an incident is a pile of lines with timestamps, and the join
 * everyone does by hand at 3am is the one the system should have done.
 */
/**
 * `Server.create(` from `@turystack/nestjs-server` registers the correlation
 * middleware first thing — but only when `@turystack/nestjs-context` resolves,
 * since it is an optional peer. So the entry counts only when its own package
 * lists that dependency; without it the factory runs with no correlation id.
 */
async function serverEstablishesCorrelation(
	context: CheckContext,
	file: string,
	source: string,
): Promise<boolean> {
	const scanned = scan(source)
	const imported = importsOf(source, scanned).some(
		(binding) =>
			binding.module === '@turystack/nestjs-server' &&
			binding.imported === 'Server' &&
			!binding.typeOnly,
	)

	if (!imported) {
		return false
	}

	const createsServer = /\bServer\s*\.\s*create\s*\(/.test(scanned.code)

	if (!createsServer) {
		return false
	}

	const dir = packageOf(context, file)
	const manifest =
		dir === undefined ? undefined : await manifestOf(context, dir)
	const dependencies = manifest?.dependencies

	return (
		dependencies !== null &&
		typeof dependencies === 'object' &&
		'@turystack/nestjs-context' in dependencies
	)
}

export const correlation: Check = {
	id: 'correlation',
	rules: [
		'ARC-OBS-1',
	],
	async run(context: CheckContext) {
		const entries = context.files.filter((file) =>
			/(?:^|\/)(?:main|server|app|bootstrap)\.ts$/.test(file),
		)
		const violations: Violation[] = []

		for (const file of entries) {
			const source = await context.read(file)

			// Read from code: a commented-out call establishes nothing.
			const namesCorrelation =
				/\b(?:correlationId|requestId|traceId|AsyncLocalStorage|contextMiddleware)\b/.test(
					scan(source).code,
				)

			if (namesCorrelation) {
				continue
			}

			const serverCorrelates = await serverEstablishesCorrelation(
				context,
				file,
				source,
			)

			if (serverCorrelates) {
				continue
			}

			violations.push({
				file,
				message:
					'no correlation id established at the edge — an incident then reads as a pile of timestamped lines nobody can join',
				rule: 'ARC-OBS-1',
			})
		}

		return conclude('correlation', violations, entries.length, 'entry point(s)')
	},
}

/**
 * `ARC-ERR-5` — errors leave through one envelope, so internal detail never
 * reaches the client.
 *
 * Two shapes on the wire means the client has two parsers, and the second one
 * is written the day someone hits the path that produces the other shape.
 */
export const errorEnvelope: Check = {
	id: 'error-envelope',
	rules: [
		'ARC-ERR-5',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		const controllers = context.files.filter((file) =>
			file.endsWith('.controller.ts'),
		)

		for (const file of controllers) {
			const source = await context.read(file)
			const adhoc =
				/\bres(?:ponse)?\.status\(\s*[45]\d\d\s*\)\s*\.\s*(?:json|send)\(/.exec(
					source,
				)

			if (!adhoc) {
				continue
			}

			violations.push({
				file,
				line: lineOf(source, adhoc.index),
				message:
					'an error shaped at the call site — throw the catalogue error and let the single envelope render it, or the client ends up with two parsers',
				rule: 'ARC-ERR-5',
			})
		}

		return conclude(
			'error-envelope',
			violations,
			controllers.length,
			'controller(s)',
		)
	},
}

/**
 * Packages whose whole job is a request log: each one, installed beside the
 * server factory, writes every request a second time.
 */
const REQUEST_LOGGER_PACKAGES: ReadonlySet<string> = new Set([
	'express-pino-logger',
	'express-winston',
	'morgan',
	'nestjs-pino',
	'pino-http',
])

const isBackendSource = (file: string, source: string): boolean => {
	const isTypeScript = /\.ts$/.test(file) && !/\.d\.ts$/.test(file)
	const isTest = /\.(?:test|spec|e2e-spec)\.ts$/.test(file)

	if (!isTypeScript || isTest) {
		return false
	}

	return /from\s*['"](?:@nestjs\/|@turystack\/nestjs-|express['"])/.test(source)
}

/**
 * `TEL-5` — every HTTP request leaves exactly one access line, and the server
 * factory writes it.
 *
 * Two ways to break it. A hand-made request log — a request-logger package, a
 * `finish` listener on the response — writes each request twice, with two
 * shapes nobody keeps in step, and usually with the raw URL the factory's line
 * leaves out. And an HTTP app booted with `NestFactory.create` instead of
 * `Server.create` writes none: the access line, the correlation id and the
 * error envelope come with the factory.
 */
export const accessLog: Check = {
	id: 'access-log',
	rules: [
		'TEL-5',
	],
	async run(context: CheckContext) {
		const violations: Violation[] = []
		let inspected = 0

		for (const file of context.files) {
			const source = await context.read(file)
			const isBackend = isBackendSource(file, source)

			if (!isBackend) {
				continue
			}

			inspected += 1

			const scanned = scan(source)
			const bindings = importsOf(source, scanned)
			const requestLogger = bindings.find((binding) =>
				REQUEST_LOGGER_PACKAGES.has(binding.module),
			)

			if (requestLogger) {
				violations.push({
					file,
					line: lineOf(source, requestLogger.offset),
					message: `\`${requestLogger.module}\` logs every request — the server factory already writes one access line per request; a second log doubles every line and usually carries the raw URL`,
					rule: 'TEL-5',
				})
			}

			const finishListener = scanned.literals.find((literal) => {
				const isFinish = /^['"]finish['"]$/.test(literal.text)

				return (
					isFinish &&
					/\.(?:on|once|addListener|prependListener)\(\s*$/.test(
						scanned.code.slice(Math.max(0, literal.start - 40), literal.start),
					)
				)
			})

			if (finishListener) {
				violations.push({
					file,
					line: lineOf(source, finishListener.start),
					message:
						"a 'finish' listener — a hand-made access log; the server factory already writes one line per request, so this one doubles it",
					rule: 'TEL-5',
				})
			}

			const importsNestFactory = bindings.some(
				(binding) =>
					binding.module === '@nestjs/core' &&
					binding.imported === 'NestFactory' &&
					!binding.typeOnly,
			)
			const bootsHttp = /\bNestFactory\s*\.\s*create\s*(?:<[^>]*>)?\s*\(/.exec(
				scanned.code,
			)

			if (importsNestFactory && bootsHttp) {
				violations.push({
					file,
					line: lineOf(source, bootsHttp.index),
					message:
						'an HTTP app booted with NestFactory.create — boot it with Server.create of @turystack/nestjs-server, which writes the access line, opens the correlation scope and shapes the errors',
					rule: 'TEL-5',
				})
			}
		}

		return conclude('access-log', violations, inspected, 'backend file(s)')
	},
}

export const OBSERVABILITY_CHECKS: Check[] = [
	accessLog,
	correlation,
	errorEnvelope,
]
