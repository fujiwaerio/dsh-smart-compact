// Bind only host-owned dependencies. All development tools come from npm ci.
import { existsSync, lstatSync, symlinkSync, realpathSync, readdirSync, rmdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { locate, plugin } from '../bin/host.mjs'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const cli = locate(undefined, true)
for (const name of Object.keys(plugin.devDependencies)) {
  if (!existsSync(join('node_modules', name, 'package.json')))
    throw Error('Missing ' + name + '. Run npm ci first.')
}
for (const name of ['@deepseek-ai', 'koffi']) {
  const src = realpathSync(join(cli, 'node_modules', name))
  const dst = resolve('node_modules', name)
  const stat = lstatSync(dst, { throwIfNoEntry: false })
  if (stat) {
    if (existsSync(dst) && realpathSync(dst) === src) continue
    if (!stat.isDirectory() || readdirSync(dst).length)
      throw Error('Refusing to replace a different peer: ' + name)
    // npm can leave an empty scope directory for optional peers.
    rmdirSync(dst)
  }
  symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir')
}
console.log('DSH peers ready', plugin.engines.dsh)
