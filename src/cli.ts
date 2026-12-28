#!/usr/bin/env node

import process from 'node:process'

import { survivesClosedReader } from '@/closed-reader.js'
import { command } from '@/command.js'

survivesClosedReader(process.stdout)
survivesClosedReader(process.stderr)

command(process.argv.slice(2), process.cwd()).catch((error: unknown) => {
	process.stderr.write(
		`${error instanceof Error ? error.message : String(error)}\n`,
	)
	process.exitCode = 1
})
