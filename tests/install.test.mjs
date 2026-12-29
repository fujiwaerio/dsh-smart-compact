import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, mkdtempSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { execFileSync } from 'node:child_process'
mkdirSync('.sandbox', { recursive: true })
const tmp = () => mkdtempSync(resolve('.sandbox/home-'))
const call = (home, ...args) =>
  JSON.parse(
    execFileSync(process.execPath, ['bin/cli.mjs', ...args, '--home', home], {
      encoding: 'utf8',
      stdio: 'pipe',
    }),
  )
test('install all, preserve unrelated settings, repeat and uninstall exactly', () => {
  const home = tmp()
  const dir = join(home, 'profiles/web')
  mkdirSync(dir, { recursive: true })
  const manifest =
    '{"name":"profile","private":true,"dependencies":{"extra":"1.0.0"},"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app","extra"]}}}'
  const patch = '# retain this file\n[]\n'
  writeFileSync(join(dir, 'package.json'), manifest)
  writeFileSync(join(dir, 'cordis.patch.yml'), patch)
  call(home, 'install', '--profile', 'all', '--dry-run')
  assert(!existsSync(join(dir, 'node_modules')))
  call(home, 'install', '--profile', 'all')
  call(home, 'install', '--profile', 'web')
  assert.equal(
    JSON.parse(readFileSync(join(dir, 'package.json'))).dsh.profile.bundles.filter(
      x => x === 'dsh-smart-compact',
    ).length,
    1,
  )
  for (const name of ['web', 'headless', 'sdk', 'sdk-minimal', 'acp']) {
    const file = join(home, 'profiles', name, 'node_modules/dsh-smart-compact/package.json')
    const data = JSON.parse(readFileSync(file))
    assert.equal(data.engines.dsh, JSON.parse(readFileSync('lib/host.json')).version)
    assert.equal(data.dsh.bundle.patch.length, name === 'web' ? 2 : name === 'sdk-minimal' ? 3 : 4)
  }
  call(home, 'uninstall', '--profile', 'all')
  assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), manifest)
  assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), patch)
  assert(!existsSync(join(dir, 'node_modules/dsh-smart-compact')))
})
test('a build for the other DSH host is rejected before profile writes', async () => {
  const home = tmp()
  const version =
    JSON.parse(readFileSync('lib/host.json')).version === '0.3.0-rc.4' ? '0.4.0-rc.1' : '0.3.0-rc.4'
  writeFileSync(join(home, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }))
  const { locate } = await import('../bin/host.mjs')
  assert.throws(() => locate(home), /需要 @deepseek-ai\/dsh/)
  assert(!existsSync(join(home, 'profiles')))
})
test('uninstall retains later edits, detects conflicting files and rejects traversal', () => {
  const home = tmp()
  const cmd = (action, profile = 'acp') => call(home, action, '--profile', profile)
  assert.throws(() => cmd('install', '../web'))
  cmd('install')
  const manifest = join(home, 'profiles/acp/package.json')
  const data = JSON.parse(readFileSync(manifest))
  data.dependencies['local-tool'] = '1.0.0'
  data.dsh.profile.bundles.push('local-tool')
  writeFileSync(manifest, JSON.stringify(data))
  const module = join(home, 'profiles/acp/node_modules/dsh-smart-compact/lib/index.js')
  const original = readFileSync(module)
  writeFileSync(module, 'local changes')
  assert.throws(() => cmd('uninstall'))
  assert.equal(readFileSync(module, 'utf8'), 'local changes')
  writeFileSync(module, original)
  cmd('uninstall')
  const final = JSON.parse(readFileSync(manifest))
  assert.equal(final.dependencies['local-tool'], '1.0.0')
  assert(!Object.hasOwn(final.dependencies, 'dsh-smart-compact'))
  assert.equal(final.dsh.profile.bundles.at(-1), 'local-tool')
})

test('uninstall and reinstall preserve whether a manifest originally existed', () => {
  const home = tmp(),
    profile = 'sdk-minimal'
  const dir = join(home, 'profiles', profile)
  const run = action => call(home, action, '--profile', profile)
  const manifest = join(dir, 'package.json')
  const receipt = join(dir, '.smart-compact', 'install.json')
  assert(!existsSync(manifest))
  run('install')
  const original = readFileSync(receipt)
  assert.equal(JSON.parse(original).before, null)
  run('uninstall')
  assert(!existsSync(manifest))
  run('install')
  assert.deepEqual(readFileSync(receipt), original)
  run('uninstall')
})
