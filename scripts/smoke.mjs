// Standalone test process. Never use the user's home, keychain or provider keys.
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { mkdirSync, readFileSync, writeFileSync, cpSync, mkdtempSync, existsSync } from 'node:fs'
import assert from 'node:assert/strict'
import { locate } from '../bin/host.mjs'
import { browserExecutable } from './browser.mjs'
const root = fileURLToPath(new URL('../', import.meta.url))
const installer = resolve(process.env.DSH_PLUGIN_ROOT || root, 'bin/cli.mjs')
const cli = locate()
const [profile = 'web', mode = 'installed'] = process.argv.slice(2)
const gui = profile === 'web' || profile === 'desktop'
const ops = process.env.DSH_OPS_ROOT ? resolve(process.env.DSH_OPS_ROOT) : undefined
if (ops && !existsSync(join(ops, 'package.json'))) throw Error('Invalid DSH_OPS_ROOT')
const browserPath = mode === 'browser' ? browserExecutable() : undefined
const sandbox = resolve(process.env.DSH_TEST_HOME_PARENT || join(root, '.sandbox'))
mkdirSync(sandbox, { recursive: true })
const dir = mkdtempSync(join(sandbox, profile + '-'))
const profileDir = join(dir, 'profiles', profile)
const modules = join(profileDir, 'node_modules')
mkdirSync(modules, { recursive: true })
process.chdir(dir)
for (const key of Object.keys(process.env)) {
  if (/^(DSH_|DEEPSEEK|ANTHROPIC|OPENAI)|_API_KEY|TOKEN|SECRET|PROXY/i.test(key)) delete process.env[key]
}
if (browserPath) process.env.CHROME_PATH = browserPath
Object.assign(process.env, {
  DSH_HOME: dir,
  DSH_TELEMETRY_DISABLED: '1',
  HOME: dir,
  USERPROFILE: dir,
  ...(profile === 'headless' ? { DSH_PERMISSION_MODE: 'workspace-write' } : {}),
  ...(profile === 'sdk-minimal' && mode === 'loop' ? { DSH_SYSTEM_PROMPT: 'Local SDK test marker' } : {}),
  APPDATA: join(dir, 'roaming'),
  LOCALAPPDATA: join(dir, 'local'),
  DOTENV_CONFIG_PATH: join(dir, '.env'),
})
const { PROFILE_TEMPLATES } = await import('@deepseek-ai/dsh-official-bundles')
const bundles = [...PROFILE_TEMPLATES[gui ? 'web' : profile].bundles]
const dependencies = {}
if (gui && ops) {
  cpSync(ops, join(modules, 'dsh-ops'), { recursive: true, filter: s => !s.endsWith('node_modules') })
  const opsManifest = JSON.parse(readFileSync(join(ops, 'package.json')))
  assert.equal(opsManifest.name, 'dsh-ops')
  dependencies['dsh-ops'] = opsManifest.version
  bundles.push('dsh-ops')
}
const manifest = {
  name: 'dsh-profile-' + profile,
  private: true,
  dependencies,
  dsh: { profile: { bundles } },
}
writeFileSync(join(profileDir, 'package.json'), JSON.stringify(manifest, null, 2))
function cliCall(action) {
  return JSON.parse(
    execFileSync(
      process.execPath,
      [installer, action, '--home', dir, '--profile', profile, '--cli-root', cli],
      { encoding: 'utf8' },
    ),
  )
}
if (mode !== 'baseline') cliCall('install')
if (mode === 'uninstalled') {
  cliCall('uninstall')
  assert.equal(readFileSync(join(profileDir, 'package.json'), 'utf8'), JSON.stringify(manifest, null, 2))
}
const disabled = gui
  ? ['desktop-product-telemetry', 'product-analytics', 'session-title-llm']
  : profile === 'acp'
    ? ['acp']
    : profile === 'headless'
      ? ['headless-runner']
      : profile === 'sdk'
        ? ['sdk-jsonrpc-server', 'schedule']
        : ['sdk-jsonrpc-server']
const overlay = join(dir, 'smoke.yml')
if (!gui && mode !== 'uninstalled' && mode !== 'baseline') disabled.push('smart-compact-transport')
if (!gui && profile !== 'sdk-minimal' && profile !== 'sdk') disabled.push('session-title-llm')
writeFileSync(
  overlay,
  disabled.map(id => '- id: ' + id + '\n  disabled: true\n').join('') +
    (gui ? '- id: web-runtime\n  config:\n    printUrl: false\n    openBrowser: false\n' : ''),
)
const { runProfile } = await import(pathToFileURL(join(cli, 'lib/profile-boot.js')))
const { loadLayeredEnv } = await import('@deepseek-ai/dsh-app-boot')
const { ctx, shutdown } = await runProfile({
  profile,
  args: gui ? ['--no-open', '--port', '0'] : profile === 'headless' ? ['smoke'] : [],
  patchFiles: [overlay],
  environment: loadLayeredEnv('dsh'),
})
try {
  const enabled = mode !== 'baseline' && mode !== 'uninstalled'
  const smart = ctx.get('smartCompact')
  const engine = ctx.get('compaction')
  const registry = ctx.get('agentPresets')
  const commands = ctx.get('commands')
  const result = {
    profile,
    mode,
    service: !!smart,
    engine: engine?.constructor.name,
    smart: !!engine?.smart,
    commands: !!commands,
    registry: !!registry,
  }
  if (registry) {
    result.presets = (await registry.list()).map(x =>
      x.broken ? { id: x.id, reason: JSON.stringify(x.broken).slice(0, 350) } : x.id,
    )
    result.modules = registry.inspectCompositions().map(({ id, modules, leakedServices }) => ({
      id,
      items: modules
        .map(m => m.moduleName)
        .filter(m => /compact-basic|compaction-basic|command-compact|smart-compact/.test(m)),
      leakedServices,
    }))
    if (gui && ops) assert(result.presets.includes('ops-ptc'), 'dsh-ops did not expose ops-ptc')
  }
  console.error('[smoke]', JSON.stringify(result))
  assert.equal(!!smart, enabled)
  assert.equal(!!engine?.smart, enabled && !gui)
  if (gui) assert(registry)
  if (gui) {
    for (const preset of result.presets) assert.equal(typeof preset, 'string')
    for (const { items, leakedServices } of result.modules) {
      assert.deepEqual(leakedServices, [])
      assert.deepEqual(
        items,
        enabled
          ? ['dsh-smart-compact/engine', 'dsh-smart-compact/command']
          : ['@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-command-compact'],
      )
    }
    assert.equal(result.modules.length, result.presets.length)
  }
  const { exercise } = await import('./exercise.mjs')
  await exercise(ctx, { profile, enabled, gui, dir, root, mode })
} finally {
  await shutdown.shutdown(0)
}
if (mode !== 'baseline' && mode !== 'uninstalled') cliCall('uninstall')
