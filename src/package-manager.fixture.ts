import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import process from 'node:process'

/**
 * Stands for pnpm in a test: `exec`, `run` and `--recursive --filter <name> run`,
 * over the packages of `apps/`, `domains/` and `packages/`, the real tools of
 * `node_modules/.bin` behind them.
 */
const PACKAGE_MANAGER = `#!${process.execPath}
const { spawnSync } = require('node:child_process')
const { existsSync, readFileSync, readdirSync } = require('node:fs')
const { join } = require('node:path')
const args = process.argv.slice(2)
const root = process.env.PROOF_ROOT ?? process.cwd()
const env = { ...process.env, NO_COLOR: '1', PATH: join(root, 'node_modules/.bin') + ':' + process.env.PATH }
for (const name of Object.keys(env)) if (/^VITEST/.test(name) || name === 'NODE_ENV') delete env[name]
const start = (command, rest, cwd) => {
  const { status } = spawnSync(command, rest, { cwd, env, stdio: 'inherit' })
  if (status !== 0) process.exit(status ?? 1)
}
const script = (cwd, name, rest) => {
  const { scripts } = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
  start('sh', ['-c', scripts[name] + ' "$@"', 'sh', ...rest], cwd)
}
if (args[0] === 'exec') start(args[1], args.slice(2), process.cwd())
else if (args[0] === 'run') script(process.cwd(), args[1], args.slice(2))
else for (const group of ['packages', 'domains', 'apps'].filter((folder) => existsSync(folder))) for (const dir of readdirSync(group)) {
  const { name } = JSON.parse(readFileSync(join(group, dir, 'package.json'), 'utf8'))
  if (args.includes(name)) script(join(process.cwd(), group, dir), args.at(-1), [])
}
`

export async function writePackageManager(file: string): Promise<string> {
	await mkdir(dirname(file), {
		recursive: true,
	})
	await writeFile(file, PACKAGE_MANAGER)
	await chmod(file, 0o755)

	return file
}
