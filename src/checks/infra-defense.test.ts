import { describe, expect, it } from 'vitest'

import { runChecks } from '@/checks/registry.js'

const USE_CASE =
	'domains/billing/src/use-cases/invoice/get-invoice/get-invoice.use-case.ts'

async function run(body: string, file = USE_CASE) {
	const [result] = await runChecks(
		{
			changed: [],
			files: [
				file,
			],
			read: async () => body,
			workingDirectory: '/virtual',
		},
		[
			'no-infra-defense',
		],
	)

	return result
}

describe('ARC-RES-9 · gate:no-infra-defense', () => {
	it.each([
		[
			'a promise swallowed',
			'const product = await this.getProductUseCase.execute(input).catch(() => undefined)',
		],
		[
			'a promise swallowed over several lines',
			'const product = await this.getProductUseCase\n  .execute({ product_id: input.product_id }, options)\n  .catch(() => undefined)',
		],
		[
			'a catch without the error',
			'try { return await this.cacheService.get(key) } catch { return null }',
		],
		[
			'a failure logged and swallowed',
			'try { await this.invoiceRepository.update(invoice) } catch (error) { this.logger.error("x", { error }) }',
		],
		[
			'any error taken as the refusal',
			'try { await this.invoiceRepository.insert(invoice) } catch (error) { throw new billingExceptions.taken() }',
		],
		[
			'the base class, which every failure is',
			'try { await this.invoiceRepository.insert(invoice) } catch (error) { if (error instanceof Error) { return null } throw error }',
		],
		[
			'a refusal named, and the rest answered as nothing',
			'try { await this.invoiceRepository.insert(invoice) } catch (error) { if (error instanceof RecordNotCreatedError) { return taken }\n return null }',
		],
		[
			'a guard about the connection',
			'try { await this.invoiceRepository.insert(invoice) } catch (error) { if (isConnectionError(error)) { return null }\n throw error }',
		],
		[
			'the class of every query failure',
			'try { await this.invoiceRepository.insert(invoice) } catch (error) { if (error instanceof DrizzleQueryError) { return null }\n throw error }',
		],
		[
			'a second attempt at our own table',
			'await retry(() => this.auditRepository.insert(row))',
		],
		[
			'a connection code',
			"const isAway = failure.code === 'ECONNREFUSED'",
		],
		[
			'a SQLSTATE of the server',
			"const isShuttingDown = failure.code === '57P01'",
		],
	])('refuses %s', async (_name, body) => {
		expect((await run(body)).state).toBe('fail')
	})

	it.each([
		[
			'a refusal named by its class',
			'try { await this.invoiceRepository.insert(invoice) } catch (error) { if (error instanceof RecordNotCreatedError) { return undefined } throw error }',
		],
		[
			'a constraint',
			'try { await this.userRepository.insert(user) } catch (error) { const taken = violatesUnique(error, USER_EMAIL_KEY)\n if (taken) { throw refusal() } throw error }',
		],
		[
			'a list of refusals',
			'try { await this.reserveUseCase.execute(input) } catch (error) { const refused = REFUSALS.some((refusal) => error instanceof refusal)\n if (refused) { return null } throw error }',
		],
		[
			'a refusal of another operation',
			'const partner = await this.getPartnerUseCase.execute(input).catch((error: unknown) => { throw error instanceof eventExceptions.notFound ? new eventExceptions.gone() : error })',
		],
		[
			'a refusal known by its catalogue code',
			"try { await this.createUserUseCase.execute(input) } catch (error) { if (isAppError(error) && error.code === 'user.email_taken') { return undefined }\n throw error }",
		],
		[
			'a service that is no infrastructure of ours',
			'try { await this.jwtService.verifyAsync(token) } catch { return null }',
		],
		[
			'five digits that are no SQLSTATE',
			"const postal = ['08123', '53000']",
		],
		[
			'an external provider behind its port',
			'try { await this.paymentPort.charge(input) } catch { return declined }',
		],
		[
			'the compensation of an outside effect',
			'try { await this.invoiceRepository.insert(invoice) } catch (error) { await saga.rollback()\n throw error }',
		],
		[
			'a schema default and a parse',
			'const schema = z.string().optional().catch(undefined)\ntry { new URL(value) } catch { return undefined }',
		],
		[
			'a comment or a text about one',
			"// this.cacheService.get(key).catch(() => null)\nconst note = 'try { this.cacheService.get() } catch {}'",
		],
	])('accepts %s', async (_name, body) => {
		expect((await run(body)).state).toBe('pass')
	})

	it('reads the backend only, and leaves the connection codes to an adapter', async () => {
		const swallowed =
			'const product = await this.getProductUseCase.execute(input).catch(() => undefined)'

		expect((await run(swallowed, 'apps/console/src/lib/client.ts')).state).toBe(
			'skipped',
		)
		expect(
			(await run(swallowed, 'domains/billing/src/get.use-case.test.ts')).state,
		).toBe('skipped')
		expect(
			(
				await run(
					"const isAway = failure.code === 'ECONNREFUSED'",
					'domains/billing/src/adapters/payment/stripe.adapter.ts',
				)
			).state,
		).toBe('pass')
	})

	it('names the line of the catch', async () => {
		const result = await run(
			'async execute() {\n  try {\n    return await this.cacheService.get(key)\n  } catch {\n    return null\n  }\n}',
		)

		expect(result.violations).toMatchObject([
			{
				file: USE_CASE,
				line: 4,
				rule: 'ARC-RES-9',
			},
		])
	})
})

describe('no-infra-defense · the function a catch hands its error to is opened', () => {
	const SELLER = 'domains/billing/src/entities/seller/seller.entity.ts'
	const REFUSE =
		'domains/billing/src/use-cases/invoice/refuse-bought-invoice/refuse-bought-invoice.use-case.ts'

	async function runAll(files: Record<string, string>) {
		const [result] = await runChecks(
			{
				changed: [],
				files: Object.keys(files),
				read: async (file) => files[file] ?? '',
				workingDirectory: '/virtual',
			},
			[
				'no-infra-defense',
			],
		)

		return result
	}

	const caught = (handler: string) =>
		`export class GetInvoiceOrchestrator {
  constructor(
    @Inject(RefuseBoughtInvoiceUseCase)
    private readonly refuseBoughtInvoiceUseCase: RefuseBoughtInvoiceUseCase,
  ) {}

  execute(input, options) {
    return this.getSellerUseCase
      .execute({ is_platform: true }, options)
      .catch(${handler})
  }
}`
	const seller = (body: string) =>
		`export class Seller extends Entity {
  static absentOf(error: unknown): undefined {
${body}
  }
}`
	const NAMED =
		'    if (error instanceof billingExceptions.sellerNotFound) {\n      return undefined\n    }\n\n    throw error'

	it.each([
		[
			'an arrow that returns the call',
			'(error: unknown) => Seller.absentOf(error)',
		],
		[
			'the function itself',
			'Seller.absentOf',
		],
		[
			'a block that returns the call',
			'(error: unknown) => {\n        return Seller.absentOf(error)\n      }',
		],
	])(
		'accepts %s when it names the refusal and rethrows',
		async (_name, handler) => {
			const result = await runAll({
				[SELLER]: seller(NAMED),
				[USE_CASE]: caught(handler),
			})

			expect(result.violations).toEqual([])
		},
	)

	it('accepts a refusal that hands the error on to one that names it', async () => {
		const result = await runAll({
			[SELLER]: `${seller(
				"    const invited = error instanceof billingExceptions.invited\n\n    return PartnerMember.refuseAt(\n      error,\n      invited ? 'invited' : 'member',\n    )",
			)}

export class PartnerMember extends Entity {
  static refuseAt(error: unknown, path: string): never {
    if (!(error instanceof AppError) || error.statusCode >= 500) {
      throw error
    }

    throw Object.assign(error, { path })
  }
}`,
			[USE_CASE]: caught('(error: unknown) => Seller.absentOf(error)'),
		})

		expect(result.violations).toEqual([])
	})

	it('accepts a use-case that receives the error in its input', async () => {
		const result = await runAll({
			[REFUSE]: `export class RefuseBoughtInvoiceUseCase {
  async execute(
    { error, invoice_id }: RefuseBoughtInvoiceInput,
    options: RefuseBoughtInvoiceOptions,
  ): Promise<never> {
    if (!(error instanceof billingExceptions.invoiceNotFound)) {
      throw error
    }

    throw new billingExceptions.sellerIsPlatform()
  }
}`,
			[USE_CASE]: caught(
				'(error: unknown) =>\n        this.refuseBoughtInvoiceUseCase.execute(\n          {\n            error,\n            invoice_id,\n          },\n          options,\n        ),',
			),
		})

		expect(result.violations).toEqual([])
	})

	it.each([
		[
			'answers every failure',
			seller('    return undefined'),
			'(error: unknown) => Seller.absentOf(error)',
		],
		[
			'names the refusal and swallows the rest',
			seller(
				'    if (error instanceof billingExceptions.sellerNotFound) {\n      return undefined\n    }\n\n    return null',
			),
			'(error: unknown) => Seller.absentOf(error)',
		],
		[
			'takes the base class of every failure',
			seller(
				'    if (error instanceof Error) {\n      return undefined\n    }\n\n    throw error',
			),
			'Seller.absentOf',
		],
		[
			'is not found in the project',
			'export class Buyer {}',
			'(error: unknown) => Seller.absentOf(error)',
		],
		[
			'names the refusal, and the catch does not return its answer',
			seller(NAMED),
			'(error: unknown) => {\n        Seller.absentOf(error)\n      }',
		],
		[
			'names the refusal, after another answer was given',
			seller(NAMED),
			'(error: unknown) => {\n        if (isQuiet) { return undefined }\n        return Seller.absentOf(error)\n      }',
		],
	])('refuses a function that %s', async (_name, entity, handler) => {
		const result = await runAll({
			[SELLER]: entity,
			[USE_CASE]: caught(handler),
		})

		expect(result.violations).toMatchObject([
			{
				file: USE_CASE,
				rule: 'ARC-RES-9',
			},
		])
	})
})

describe('ARC-RES-9 · a catch that hands the error to a function', () => {
	const names =
		'if (error instanceof RecordNotFoundError) { return null }\n  throw error'
	const caught = (handler: string) =>
		`const invoice = await this.invoiceRepository.findFirstOrThrow({ where }).catch(${handler})`

	it.each([
		[
			'a function of the file',
			`${caught('(error) => absentOf(error)')}\nfunction absentOf(error: unknown) {\n  ${names}\n}`,
		],
		[
			'a function of the file, in an object it destructures',
			`${caught('(error) => absentOf({ error, invoice_id })')}\nfunction absentOf({ error, invoice_id }: Absent) {\n  ${names}\n}`,
		],
		[
			'a function of the file, in an object it renames',
			`${caught('(error) => absentOf({ cause: error })')}\nfunction absentOf({ cause: error }: Absent) {\n  ${names}\n}`,
		],
		[
			'a function of the file, in an object it reads by member',
			`${caught('(error) => absentOf({ error })')}\nfunction absentOf(input: Absent) {\n  if (input.error instanceof RecordNotFoundError) { return null }\n  throw input.error\n}`,
		],
		[
			'a method of the class',
			`export class A {\n  run() {\n    ${caught('(error) => this.absentOf(error)')}\n  }\n  absentOf(error: unknown) {\n    ${names}\n  }\n}`,
		],
		[
			'a function that hands it to another one',
			`${caught('(error) => first(error)')}\nfunction first(failure: unknown) {\n  return second(failure)\n}\nfunction second(error: unknown) {\n  ${names}\n}`,
		],
	])(
		'passes when %s names the refusal and rethrows the rest',
		async (_, body) => {
			expect((await run(body))?.state).toBe('pass')
		},
	)

	it.each([
		[
			'a function the file does not declare',
			caught('(error) => absentOf(error)'),
		],
		[
			'a function that answers anything',
			`${caught('(error) => absentOf(error)')}\nfunction absentOf(error: unknown) {\n  return null\n}`,
		],
		[
			'a function that is declared and has no body',
			`${caught('(error) => absentOf(error)')}\ndeclare function absentOf(error: unknown): null`,
		],
		[
			'a function given an object without the error',
			`${caught('(error) => absentOf({ invoice_id })')}\nfunction absentOf({ error }: Absent) {\n  ${names}\n}`,
		],
		[
			'a function that never takes the key it is given',
			`${caught('(error) => absentOf({ error })')}\nfunction absentOf({ cause }: Absent) {\n  ${names}\n}`,
		],
		[
			'a function whose answer it replaces',
			`${caught('(error) => absentOf(error) ?? null')}\nfunction absentOf(error: unknown) {\n  ${names}\n}`,
		],
		[
			'a member the class does not type',
			caught('(error) => this.absence.absentOf(error)'),
		],
	])('refuses %s', async (_, body) => {
		expect((await run(body))?.state).toBe('fail')
	})

	it('reads the findings of a file in order, and no try without a catch', async () => {
		const result = await run(
			'await this.invoiceRepository.insert(invoice).catch(() => undefined)\ntry { await this.invoiceRepository.insert(invoice) } finally { done() }\ntry { await this.invoiceRepository.insert(invoice) } catch { return null }',
		)

		expect(result?.violations.map(({ line }) => line)).toEqual([
			1,
			3,
		])
	})
})
