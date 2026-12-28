import { describe, expect, it } from 'vitest'

import { secretIn } from '@/checks/security.js'

// Joined here, so no file of this repository holds the shape of a key.
const key = (prefix: string, length: number) =>
	`${prefix}${'aB3'.repeat(40).slice(0, length)}`
const upper = (prefix: string) => `${prefix}${'A1'.repeat(8)}`

describe('ARC-SEC-7 · gate:secret-scan, the shapes', () => {
	it.each([
		key('sk_' + 'live_', 24),
		upper('AK' + 'IA'),
		upper('AS' + 'IA'),
		'-----BEGIN ' + 'ENCRYPTED PRIVATE KEY-----',
		key('gh' + 'p_', 36),
		key('github' + '_pat_', 60),
		key('AWS_SECRET' + '_ACCESS_KEY=', 40),
		key('wh' + 'sec_', 32),
		key('sk-' + 'ant-', 40),
		key('xo' + 'xb-', 30),
		key('AI' + 'za', 35),
	])('refuses %s', (line) => {
		expect(secretIn(`const value = '${line}'`)).toBeDefined()
	})

	it.each([
		'whsec_test',
		'AWS_SECRET_ACCESS_KEY=test',
		'postgres://app:password@localhost:5432/app',
		'process.env.AWS_SECRET_ACCESS_KEY',
		'sk-ant-example',
	])('passes %s', (line) => {
		expect(secretIn(line)).toBeUndefined()
	})
})
