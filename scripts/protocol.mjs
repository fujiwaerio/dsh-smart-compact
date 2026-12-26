// End-to-end wire tests use the actual CLI and a clean home. No model traffic is permitted.
import { join, resolve } from 'node:path'
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs'
import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { locate } from '../bin/host.mjs'
const profile = process.argv[2] ?? 'sdk'
const root = fileURLToPath(new URL('../', import.meta.url))
const cli = locate()
const plugin = resolve(process.env.DSH_PLUGIN_ROOT || root)
const sandbox = resolve(process.env.DSH_TEST_HOME_PARENT || join(root, '.sandbox'))
mkdirSync(sandbox, { recursive: true })
const home = mkdtempSync(join(sandbox, profile + '-stdio-'))
const command = action =>
  execFileSync(
    process.execPath,
    [join(plugin, 'bin/cli.mjs'), action, '--home', home, '--profile', profile, '--cli-root', cli],
    { stdio: 'pipe' },
  )
command('install')
const clean = Object.fromEntries(
  Object.entries(process.env).filter(([k]) =>
    /^(systemroot|path|pathext|comspec|windir|programfiles(\(x86\))?|temp|tmp|processor_architecture|number_of_processors|lang)$/i.test(
      k,
    ),
  ),
)
const env = {
  ...clean,
  DSH_HOME: home,
  USERPROFILE: home,
  HOME: home,
  DSH_TELEMETRY_DISABLED: '1',
  APPDATA: join(home, 'roaming'),
  LOCALAPPDATA: join(home, 'local'),
  DEEPSEEK_API_KEY: 'not-a-real-key-for-local-tests',
  ...(profile === 'headless' ? { DSH_PERMISSION_MODE: 'workspace-write' } : {}),
}
const isHeadless = profile === 'headless'
const launch = [
  '--import',
  pathToFileURL(join(root, 'scripts/offline-only.mjs')).href,
  join(cli, 'lib/bin.js'),
  '--profile',
  profile,
  ...(isHeadless ? ['--json', '/compact --status'] : []),
]
const proc = spawn(process.execPath, launch, { cwd: home, env, windowsHide: true, stdio: 'pipe' })
const exit = once(proc, 'exit')
const lines = createInterface({ input: proc.stdout })
let stderr = ''
proc.stderr.setEncoding('utf8').on('data', s => {
  stderr += s
})
const pending = new Map(),
  packets = [],
  stray = []
lines.on('line', line => {
  try {
    const p = JSON.parse(line)
    packets.push(p)
    if (!isHeadless && p.jsonrpc !== '2.0') stray.push(line)
    pending.get(p.id)?.(p)
  } catch {
    stray.push(line)
  }
})
let id = 0
async function ask(method, params) {
  const n = ++id
  const response = new Promise(resolve => pending.set(n, resolve))
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n')
  const c = new AbortController()
  try {
    const packet = await Promise.race([
      response,
      exit.then(() => {
        throw Error('process exited before ' + method)
      }),
      delay(25000, null, { signal: c.signal }).then(() => {
        throw Error('timeout ' + method)
      }),
    ])
    if (packet.error) throw Error(method + ': ' + JSON.stringify(packet.error).slice(0, 340))
    return packet.result
  } finally {
    pending.delete(n)
    c.abort()
  }
}
async function finish() {
  const c = new AbortController()
  try {
    const [code] = await Promise.race([
      exit,
      delay(15000, null, { signal: c.signal }).then(() => {
        throw Error('exit timeout')
      }),
    ])
    assert.equal(code, 0)
  } finally {
    c.abort()
  }
}
try {
  if (isHeadless) {
    await finish()
    assert.match(JSON.stringify(packets), /上下文/)
  } else if (profile === 'acp') {
    await ask('initialize', { protocolVersion: 1, clientCapabilities: {} })
    const { sessionId } = await ask('session/new', { cwd: home, mcpServers: [] })
    for (const line of [
      '/compact --status',
      '/compact --preview',
      '/compact --settings --target 21% --session --payload-too-large',
      '/compact --settings --session --no-payload-too-large',
      '/compact --cancel',
    ]) {
      const before = packets.length
      const result = await ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: line }] })
      assert.equal(result.stopReason, 'end_turn')
      const msg = packets
        .slice(before)
        .find(p => p.method === 'session/update' && p.params.update.sessionUpdate === 'agent_message_chunk')
      assert(msg?.params.update.content.text)
      if (line.endsWith('--status')) assert.match(msg.params.update.content.text, /上下文/)
      if (line.endsWith('payload-too-large'))
        assert.match(
          msg.params.update.content.text,
          line.includes('--no-') ? /compactOnPayloadTooLarge": false/ : /compactOnPayloadTooLarge": true/,
        )
    }
    proc.stdin.end()
    await finish()
  } else {
    await ask('initialize', { cwd: home, provider: 'deepseek-official', model: 'deepseek-v4-flash' })
    const sessionId = 'session-' + randomUUID()
    for (const text of [
      '/compact --status',
      '/compact --preview',
      '/compact --settings --target 21% --session --payload-too-large',
      '/compact --settings --session --no-payload-too-large',
      '/compact --cancel',
      '/compact',
    ]) {
      const result = await ask('session/query', { sessionId, contentBlocks: [{ type: 'text', text }] })
      assert.equal(result.kind, 'command')
      assert.equal(result.execution.result.kind, 'success', result.execution.result.text)
      if (text.endsWith('payload-too-large'))
        assert.match(
          result.execution.result.text,
          text.includes('--no-') ? /compactOnPayloadTooLarge": false/ : /compactOnPayloadTooLarge": true/,
        )
    }
    proc.stdin.end()
    await finish()
  }
  assert.deepEqual(stray, [])
  assert(!stderr.includes('OFFLINE_ONLY'))
  if (stderr.trim()) console.error('host diagnostics', stderr.trim().slice(0, 260))
  console.log(
    JSON.stringify({
      profile,
      packets: packets.length,
      stray: stray.length,
      stderrLines: stderr.trim().split('\n').filter(Boolean).length,
    }),
  )
} catch (e) {
  console.error(
    profile,
    'failed',
    stderr.slice(0, 940),
    stray.slice(0, 2),
    JSON.stringify(packets.at(-1))?.slice(0, 280),
  )
  if (proc.exitCode === null) proc.kill()
  await exit
  throw e
} finally {
  command('uninstall')
}
