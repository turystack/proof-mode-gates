import { describe, expect, it } from 'vitest'

import type { Check, CheckContext } from '@/types.js'

import {
	adapterImports,
	adapterStructure,
	reachesAdapters,
} from '@/checks/backend-structure.js'

// turystack-proof:pattern-data — the dirty projects below are deliberate violations, held as data so the checks can be proved to fire on them.

function contextOf(files: Record<string, string>): CheckContext {
	return {
		changed: Object.keys(files),
		files: Object.keys(files),
		async read(file: string) {
			return files[file] ?? ''
		},
		workingDirectory: '/virtual',
	}
}

async function findingsOf(check: Check, files: Record<string, string>) {
	const result = await check.run(contextOf(files))

	return result.violations.map(
		(violation) =>
			`${violation.rule} ${violation.file}${violation.line ? `:${violation.line}` : ''}`,
	)
}

const BILLING_PORTS = {
	'domains/billing/src/ports/payment-gateway/payment-gateway.port.ts':
		"export const PAYMENT_GATEWAY_PORT = Symbol('PAYMENT_GATEWAY_PORT')\nexport interface PaymentGatewayPort {}",
	'domains/billing/src/ports/payment-gateway/payment-gateway.types.ts':
		'export type RefundInput = { amount: number }',
	'domains/billing/src/ports/payment/payment.port.ts':
		"export const PAYMENT_PORT = Symbol('PAYMENT_PORT')\nexport interface PaymentPort {}",
	'domains/billing/src/ports/payment/payment.types.ts':
		'export type PaymentProvider = string',
}

describe('adapter-structure · ADP-L1', () => {
	it('passes a direct and a strategy adapter in the domain that owns their ports', async () => {
		const result = await adapterStructure.run(
			contextOf({
				...BILLING_PORTS,
				'domains/billing/src/adapters/payment-gateway/payment-gateway.constants.ts':
					"export const PAYMENT_GATEWAY_OPTIONS = Symbol('PAYMENT_GATEWAY_OPTIONS')",
				'domains/billing/src/adapters/payment-gateway/payment-gateway.module.ts':
					'export class PaymentGatewayModule {}',
				'domains/billing/src/adapters/payment-gateway/payment-gateway.types.ts':
					'export type PaymentGatewayOptions = {}',
				'domains/billing/src/adapters/payment-gateway/stripe/stripe.adapter.test.ts':
					'it("refunds", () => {})',
				'domains/billing/src/adapters/payment-gateway/stripe/stripe.adapter.ts':
					'export class StripePaymentGatewayAdapter {}',
				'domains/billing/src/adapters/payment/app-store/app-store.adapter.ts':
					'export class AppStorePaymentAdapter {}',
				'domains/billing/src/adapters/payment/google-play/google-play.adapter.ts':
					'export class GooglePlayPaymentAdapter {}',
				'domains/billing/src/adapters/payment/payment.module.ts':
					'export class PaymentModule {}',
				'domains/billing/src/adapters/payment/payment.service.ts':
					'export class PaymentService {}',
				'domains/billing/src/adapters/payment/stripe/stripe.adapter.ts':
					'export class StripePaymentAdapter {}',
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toBe(
			'6 adapter(s), port(s) and adapter or port folder(s) inspected',
		)
	})

	it("refuses an app's adapters/ once, an adapter in a package and a port under support/", async () => {
		expect(
			await findingsOf(adapterStructure, {
				'apps/api/src/adapters/payment/payment.module.ts':
					'export class PaymentModule {}',
				'apps/api/src/adapters/payment/stripe/stripe.adapter.ts':
					'export class StripeAdapter {}',
				'domains/iam/src/support/ports/seat-limit.port.ts':
					"export const SEAT_LIMIT_PORT = Symbol('SEAT_LIMIT_PORT')",
				'packages/payment/src/stripe/stripe.adapter.ts':
					'export class StripeAdapter {}',
			}),
		).toEqual([
			'ARC-LAY-8 apps/api/src/adapters',
			'ADP-L1 domains/iam/src/support/ports',
			'ARC-LAY-8 packages/payment/src/stripe/stripe.adapter.ts',
		])
	})

	it('refuses a domain adapter off the shape, without its module, without a port, or with a second interface', async () => {
		expect(
			await findingsOf(adapterStructure, {
				'domains/billing/src/adapters/payment/payment.adapter.interface.ts':
					'export interface PaymentAdapter {}',
				'domains/billing/src/adapters/payment/stripe/client.adapter.ts':
					'export class StripeAdapter {}',
				'domains/billing/src/adapters/payment/stripe/stripe.adapter.ts':
					'export class StripePaymentAdapter {}',
				'domains/billing/src/adapters/stripe.adapter.ts':
					'export class StripeAdapter {}',
			}),
		).toEqual([
			'ADP-L1 domains/billing/src/adapters/payment/payment.adapter.interface.ts',
			'ADP-L1 domains/billing/src/adapters/payment/stripe/client.adapter.ts',
			'ADP-L1 domains/billing/src/adapters/payment/stripe/stripe.adapter.ts',
			'ADP-L1 domains/billing/src/adapters/payment/stripe/stripe.adapter.ts',
			'ADP-L1 domains/billing/src/adapters/stripe.adapter.ts',
		])
	})

	it('refuses a port off domains/<domain>/src/ports/, and an adapter whose own port is missing', async () => {
		expect(
			await findingsOf(adapterStructure, {
				'apps/api/src/ports/payment.port.ts': 'export interface PaymentPort {}',
				'domains/billing/src/adapters/maps/google/google.adapter.ts':
					'export class GoogleMapsAdapter {}',
				'domains/billing/src/adapters/maps/maps.module.ts':
					'export class MapsModule {}',
				'domains/billing/src/ports/payment/payment.port.ts':
					"export const PAYMENT_PORT = Symbol('PAYMENT_PORT')\nexport interface PaymentPort {}",
				'domains/billing/src/ports/payment/payment.types.ts':
					'export type PaymentProvider = string',
				'domains/billing/src/support/payment.port.ts':
					'export interface PaymentPort {}',
				'packages/payment/src/ports/payment.port.ts':
					'export interface PaymentPort {}',
			}),
		).toEqual([
			'ADP-L1 apps/api/src/ports/payment.port.ts',
			'ADP-L1 domains/billing/src/adapters/maps/google/google.adapter.ts',
			'ADP-L1 domains/billing/src/support/payment.port.ts',
			'ADP-L1 packages/payment/src/ports/payment.port.ts',
		])
	})

	it('counts a well-placed port of a domain that has only ports, and passes it', async () => {
		const result = await adapterStructure.run(
			contextOf({
				'domains/spot/src/ports/wind-forecast/wind-forecast.port.ts':
					"export const WIND_FORECAST_PORT = Symbol('WIND_FORECAST_PORT')\nexport interface WindForecastPort {\n  forecast(spotId: string): Promise<number>\n}",
				'domains/spot/src/ports/wind-forecast/wind-forecast.types.ts':
					'export type WindForecast = { knots: number }',
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toBe(
			'1 adapter(s), port(s) and adapter or port folder(s) inspected',
		)
	})

	it('passes a port in a folder of its own, named for it', async () => {
		expect(
			await findingsOf(adapterStructure, {
				'domains/spot/src/ports/wind-forecast/wind-forecast.port.ts':
					"export const WIND_FORECAST_PORT = Symbol('WIND_FORECAST_PORT')\nexport interface WindForecastPort {}",
				'domains/spot/src/ports/wind-forecast/wind-forecast.types.ts':
					'export type WindForecast = { knots: number }',
			}),
		).toEqual([])
	})

	it('refuses the flat layout — a port and its types straight under ports/ — pointing at the folder', async () => {
		const result = await adapterStructure.run(
			contextOf({
				'domains/spot/src/ports/wind-forecast.port.ts':
					"export const WIND_FORECAST_PORT = Symbol('WIND_FORECAST_PORT')\nexport interface WindForecastPort {}",
				'domains/spot/src/ports/wind-forecast.types.ts':
					'export type WindForecast = { knots: number }',
			}),
		)

		expect(result.state).toBe('fail')
		expect(
			result.violations.map((violation) => [
				violation.rule,
				violation.file,
				violation.message,
			]),
		).toEqual([
			[
				'ADP-L1',
				'domains/spot/src/ports/wind-forecast.port.ts',
				expect.stringContaining(
					'a port flat in ports/ — each port has a folder of its own, named for it: ports/wind-forecast/wind-forecast.port.ts beside ports/wind-forecast/wind-forecast.types.ts',
				),
			],
			[
				'ADP-L1',
				'domains/spot/src/ports/wind-forecast.types.ts',
				expect.stringContaining(
					'this file moves to ports/wind-forecast/wind-forecast.types.ts',
				),
			],
		])
	})

	it('refuses a port whose folder is not named for it', async () => {
		const result = await adapterStructure.run(
			contextOf({
				'domains/spot/src/ports/forecast/wind-forecast.port.ts':
					"export const WIND_FORECAST_PORT = Symbol('WIND_FORECAST_PORT')\nexport interface WindForecastPort {}",
				'domains/spot/src/ports/forecast/wind-forecast.types.ts':
					'export type WindForecast = { knots: number }',
			}),
		)

		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.message,
			]),
		).toEqual([
			[
				'domains/spot/src/ports/forecast/wind-forecast.port.ts',
				expect.stringContaining(
					'the folder is named for the port it holds: ports/wind-forecast/wind-forecast.port.ts',
				),
			],
			[
				'domains/spot/src/ports/forecast/wind-forecast.types.ts',
				expect.stringContaining(
					"a port's folder holds only forecast.port.ts and forecast.types.ts",
				),
			],
		])
	})

	it('refuses an index.ts or any other file inside a port folder, and types with no port beside them', async () => {
		const result = await adapterStructure.run(
			contextOf({
				'domains/spot/src/ports/tide/tide.types.ts': 'export type Tide = {}',
				'domains/spot/src/ports/wind-forecast/index.ts':
					"export * from './wind-forecast.port.js'",
				'domains/spot/src/ports/wind-forecast/wind-forecast.constants.ts':
					'export const KNOTS = 1',
				'domains/spot/src/ports/wind-forecast/wind-forecast.port.ts':
					"export const WIND_FORECAST_PORT = Symbol('WIND_FORECAST_PORT')\nexport interface WindForecastPort {}",
				'domains/spot/src/ports/wind-forecast/wind-forecast.types.ts':
					'export type WindForecast = { knots: number }',
			}),
		)

		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.message,
			]),
		).toEqual([
			[
				'domains/spot/src/ports/tide/tide.types.ts',
				expect.stringContaining(
					'ports/tide/tide.types.ts with no ports/tide/tide.port.ts beside it',
				),
			],
			[
				'domains/spot/src/ports/wind-forecast/index.ts',
				expect.stringContaining(
					"index.ts inside ports/wind-forecast/ — a port's folder holds only wind-forecast.port.ts and wind-forecast.types.ts: no index.ts",
				),
			],
			[
				'domains/spot/src/ports/wind-forecast/wind-forecast.constants.ts',
				expect.stringContaining(
					'wind-forecast.constants.ts inside ports/wind-forecast/',
				),
			],
		])
	})

	it('refuses a well-placed port without its .types.ts, and one without its Symbol or its interface', async () => {
		const result = await adapterStructure.run(
			contextOf({
				'domains/spot/src/ports/tide/tide.port.ts':
					'export interface TidePort {}\nexport const TIDE_PORT = 1',
				'domains/spot/src/ports/tide/tide.types.ts': 'export type Tide = {}',
				'domains/spot/src/ports/weather/weather.port.ts':
					"export const WEATHER_PORT = Symbol('WEATHER_PORT')",
				'domains/spot/src/ports/weather/weather.types.ts':
					'export type Weather = {}',
				'domains/spot/src/ports/wind-forecast/wind-forecast.port.ts':
					"export const WIND_FORECAST_PORT = Symbol('WIND_FORECAST_PORT')\nexport interface WindForecastPort {}",
			}),
		)

		expect(result.state).toBe('fail')
		expect(
			result.violations.map((violation) => [
				violation.file,
				violation.message,
			]),
		).toEqual([
			[
				'domains/spot/src/ports/tide/tide.port.ts',
				expect.stringContaining('lacks an exported Symbol(...) token'),
			],
			[
				'domains/spot/src/ports/weather/weather.port.ts',
				expect.stringContaining('lacks an exported interface'),
			],
			[
				'domains/spot/src/ports/wind-forecast/wind-forecast.port.ts',
				expect.stringContaining(
					'no ports/wind-forecast/wind-forecast.types.ts',
				),
			],
		])
	})

	it('still refuses a port in support/, even when its shape is right', async () => {
		expect(
			await findingsOf(adapterStructure, {
				'domains/spot/src/support/wind.port.ts':
					"export const WIND_PORT = Symbol('WIND_PORT')\nexport interface WindPort {}",
				'domains/spot/src/support/wind.types.ts': 'export type Wind = {}',
			}),
		).toEqual([
			'ADP-L1 domains/spot/src/support/wind.port.ts',
		])
	})

	it("leaves a test's own double alone", async () => {
		const result = await adapterStructure.run(
			contextOf({
				'apps/api/e2e/support/fake-payment.adapter.ts':
					'export class FakePaymentAdapter {}',
				'domains/billing/src/support/test/fake-payment.adapter.ts':
					'export class FakePaymentAdapter {}',
			}),
		)

		expect(result.state).toBe('skipped')
	})

	it("reads no library's own adapters — a repository with no apps, packages or domains", async () => {
		const result = await adapterStructure.run(
			contextOf({
				'src/adapters/apple/apple.adapter.ts': 'export class AppleAdapter {}',
			}),
		)

		expect(result.state).toBe('skipped')
	})
})

describe('reachesAdapters', () => {
	const packages = [
		'@acme/billing',
	]
	const useCase =
		'domains/billing/src/use-cases/payment/refund-payment/refund-payment.use-case.ts'

	it('follows a relative path, the domain alias and a domain package subpath', () => {
		expect(
			reachesAdapters(
				useCase,
				'../../../adapters/payment/payment.service.js',
				packages,
			),
		).toBe(true)
		expect(
			reachesAdapters(
				useCase,
				'@/adapters/payment/payment.module.js',
				packages,
			),
		).toBe(true)
		expect(
			reachesAdapters(
				'apps/api/src/app.module.ts',
				'@acme/billing/src/adapters/payment/payment.module.js',
				packages,
			),
		).toBe(true)
		expect(
			reachesAdapters(
				'apps/api/src/app.module.ts',
				'../../../domains/billing/src/adapters/payment/payment.module.js',
				packages,
			),
		).toBe(true)
	})

	it('lets the port, the package root and a library subpath through', () => {
		expect(
			reachesAdapters(
				useCase,
				'../../../ports/payment/payment.port.js',
				packages,
			),
		).toBe(false)
		expect(
			reachesAdapters(useCase, '@/ports/payment/payment.port.js', packages),
		).toBe(false)
		expect(
			reachesAdapters('apps/api/src/app.module.ts', '@acme/billing', packages),
		).toBe(false)
		expect(
			reachesAdapters(
				'apps/api/src/app.module.ts',
				'@turystack/nestjs-social-auth/adapters',
				packages,
			),
		).toBe(false)
		expect(
			reachesAdapters(
				'apps/api/src/app.module.ts',
				'@/adapters/x.js',
				packages,
			),
		).toBe(false)
	})
})

describe('adapter-imports · ARC-LAY-2', () => {
	it('refuses a use-case, an orchestrator and an app reaching adapters/, by every door', async () => {
		expect(
			await findingsOf(adapterImports, {
				'apps/api/src/modules/billing-domain.module.ts':
					"import { BillingModule } from '@acme/billing'\nimport { PaymentModule } from '@acme/billing/src/adapters/payment/payment.module.js'",
				'domains/billing/package.json': '{"name":"@acme/billing"}',
				'domains/billing/src/orchestrators/subscription/change-plan/change-plan.orchestrator.ts':
					"export { PaymentService } from '@/adapters/payment/payment.service.js'",
				'domains/billing/src/use-cases/payment/refund-payment/refund-payment.use-case.test.ts':
					"const adapter = await import('../../../adapters/payment-gateway/stripe/stripe.adapter.js')",
				'domains/billing/src/use-cases/payment/refund-payment/refund-payment.use-case.ts':
					"import { PAYMENT_GATEWAY_PORT } from '../../../ports/payment-gateway/payment-gateway.port.js'\n// '../../../adapters/payment-gateway/stripe/stripe.adapter.js' named in a comment is not an import\nimport { StripePaymentGatewayAdapter } from '../../../adapters/payment-gateway/stripe/stripe.adapter.js'",
			}),
		).toEqual([
			'ARC-LAY-2 apps/api/src/modules/billing-domain.module.ts:2',
			'ARC-LAY-2 domains/billing/src/orchestrators/subscription/change-plan/change-plan.orchestrator.ts:1',
			'ARC-LAY-2 domains/billing/src/use-cases/payment/refund-payment/refund-payment.use-case.test.ts:1',
			'ARC-LAY-2 domains/billing/src/use-cases/payment/refund-payment/refund-payment.use-case.ts:3',
		])
	})

	it("does not read the domain's module; an adapter may reach its own folder and the ports", async () => {
		const result = await adapterImports.run(
			contextOf({
				'domains/billing/src/adapters/payment/payment.module.ts':
					"import { StripePaymentAdapter } from './stripe/stripe.adapter.js'\nimport { PAYMENT_PORT } from '../../ports/payment/payment.port.js'",
				'domains/billing/src/billing.module.ts':
					"import { PaymentModule } from './adapters/payment/payment.module.js'",
			}),
		)

		expect(result.state).toBe('pass')
		expect(result.summary).toBe('1 domain or app file(s) inspected')
	})

	it('refuses an entity, a provider list and the barrel reaching adapters/', async () => {
		expect(
			await findingsOf(adapterImports, {
				'domains/billing/src/entities/invoice/invoice.entity.ts':
					"import { StripePaymentAdapter } from '../../adapters/payment/stripe/stripe.adapter.js'",
				'domains/billing/src/index.ts':
					"export * from './adapters/payment/payment.service.js'",
				'domains/billing/src/support/billing.providers.ts':
					"import { PaymentService } from '@/adapters/payment/payment.service.js'",
			}),
		).toEqual([
			'ARC-LAY-2 domains/billing/src/entities/invoice/invoice.entity.ts:1',
			'ARC-LAY-2 domains/billing/src/index.ts:1',
			'ARC-LAY-2 domains/billing/src/support/billing.providers.ts:1',
		])
	})
})

describe('adapter-imports · ADP-3', () => {
	it('refuses an adapter importing an entity, an operation, another adapter or a domain package', async () => {
		expect(
			await findingsOf(adapterImports, {
				'domains/billing/package.json': '{"name":"@acme/billing"}',
				'domains/billing/src/adapters/payment/stripe/stripe.adapter.ts': [
					"import { PAYMENT_PORT } from '../../../ports/payment/payment.port.js'",
					"import { invoiceSchema } from '@/entities/invoice/invoice.schema.js'",
					"import { RefundPaymentUseCase } from '../../../use-cases/payment/refund-payment/refund-payment.use-case.js'",
					"import { StripePaymentGatewayAdapter } from '../../payment-gateway/stripe/stripe.adapter.js'",
					"import { productSchema } from '@acme/catalog'",
					"import { HttpClient } from '@turystack/nestjs-http'",
				].join('\n'),
				'domains/catalog/package.json': '{"name":"@acme/catalog"}',
			}),
		).toEqual([
			'ADP-3 domains/billing/src/adapters/payment/stripe/stripe.adapter.ts:2',
			'ADP-3 domains/billing/src/adapters/payment/stripe/stripe.adapter.ts:3',
			'ADP-3 domains/billing/src/adapters/payment/stripe/stripe.adapter.ts:4',
			'ADP-3 domains/billing/src/adapters/payment/stripe/stripe.adapter.ts:5',
		])
	})
})
