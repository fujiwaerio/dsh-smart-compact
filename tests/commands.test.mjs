import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './fixture.mjs'
import { Controller, Store } from '../lib/core.js'
import { execute } from '../lib/command.js'
import { enhance } from '../lib/registry.js'

test('slash grammar retains nested model names, saved defaults and one-off overrides', async () => {
  const { agent, host, requests } = fixture()
  const service = new Controller(host, new Store())
  const command = rawInput => execute(service, { agent, rawInput, signal: new AbortController().signal })
  assert.equal((await command(' --settings --model a/chat --effort low --target 30%')).kind, 'success')
  assert.equal((await command(' --preview --model a/demo/summary --effort high --deep')).kind, 'success')
  assert.equal(requests.length, 0)
  const result = await command(' --model a/demo/summary --effort high --target 20%')
  assert.equal(result.kind, 'success')
  assert.equal(requests[0].model, 'demo/summary')
  assert.equal(requests[0].reasoningEffort, 'high')
  assert.equal(service.getSettings(agent).target, 30)
  assert.match((await command(' --status')).text, /SDK/)
  assert.equal((await command(' --effort invalid --settings')).kind, 'error')
  assert.equal((await command(' --wat')).kind, 'error')
})
test('preset replacement is idempotent and leaves third party rows intact', () => {
  const row = { id: 'custom', name: 'customPlugin', config: { foo: 12 } }
  const input = {
    id: 'ops-ptc',
    plugins: [
      row,
      {
        id: 'local',
        group: true,
        name: 'cordis:group',
        isolate: { compaction: true },
        config: [
          { id: 'compact', name: '@deepseek-ai/dsh-compaction-basic' },
          { id: 'compact-cmd', name: '@deepseek-ai/dsh-command-compact' },
          row,
        ],
      },
    ],
  }
  const out = enhance(input)
  assert.deepEqual(enhance(out), out)
  assert.deepEqual(
    out.plugins[1].config.map(x => x.name),
    ['dsh-smart-compact/engine', 'dsh-smart-compact/command', 'customPlugin'],
  )
  assert.equal(input.plugins[1].config[0].name, '@deepseek-ai/dsh-compaction-basic')
  assert.deepEqual(out.plugins[0], row)
})
test('custom backends remain untouched; duplicate native declarations yield one owner', () => {
  const engine = { name: '@deepseek-ai/dsh-compaction-basic' }
  const command = { name: '@deepseek-ai/dsh-command-compact' }
  const custom = { plugins: [{ id: 'my-backend', name: 'other-engine' }, command] }
  assert.deepEqual(enhance(custom), custom)
  const compound = enhance({ plugins: [engine, command, engine, command] })
  assert.deepEqual(
    compound.plugins.filter(p => !p.disabled).map(p => p.name),
    ['dsh-smart-compact/engine', 'dsh-smart-compact/command'],
  )
})
test('inactive preset branches do not consume the active engine or command', () => {
  const engine = { name: '@deepseek-ai/dsh-compaction-basic' }
  const command = { name: '@deepseek-ai/dsh-command-compact' }
  const disabled = { disabled: true, group: true, config: [engine, command] }
  const output = enhance({ plugins: [disabled, engine, command] })
  assert.deepEqual(output.plugins[0], disabled)
  assert.deepEqual(output.plugins.slice(1), [
    { name: 'dsh-smart-compact/engine' },
    { name: 'dsh-smart-compact/command' },
  ])
  assert.deepEqual(enhance(output), output)
})
test('settings accept custom pressure levels and validate them atomically', async () => {
  const { agent, host } = fixture()
  const service = new Controller(host, new Store())
  const command = rawInput => execute(service, { agent, rawInput, signal: new AbortController().signal })
  assert.equal(
    (await command('--settings --warn 55 --trigger 62% --urgent 81 --critical 93')).kind,
    'success',
  )
  assert.equal(service.getSettings(agent).trigger, 62)
  assert.equal((await command('--settings --warn 88 --target 75%')).kind, 'error')
  assert.equal(service.getSettings(agent).warn, 55)
  assert.equal(service.getSettings(agent).target, 20)
})

test('payload recovery requires settings and exposes its effective scope', async () => {
  const { agent, host, requests } = fixture()
  const api = new Controller(host, new Store())
  const run = rawInput => execute(api, { agent, rawInput, signal: new AbortController().signal })
  assert.equal((await run('--payload-too-large')).kind, 'error')
  assert.equal((await run('--settings --payload-too-large')).kind, 'success')
  assert.equal(api.getSettings(agent).compactOnPayloadTooLarge, true)
  assert.match((await run('--status')).text, /413.*开启.*全局/)
  assert.equal((await run('--settings --session --no-payload-too-large')).kind, 'success')
  assert.equal(api.getSettings(agent).compactOnPayloadTooLarge, false)
  assert.match((await run('--status')).text, /413.*关闭.*会话/)
  assert.match((await run('--help')).text, /413.*多次/)
  assert.equal(requests.length, 0)
})
test('same-provider revokes an obsolete foreign route without discovery, including inherited consent', async () => {
  const { agent, host, requests } = fixture()
  const api = new Controller(host, new Store())
  const run = rawInput => execute(api, { agent, rawInput, signal: new AbortController().signal })
  assert.equal((await run('--settings --model remote/demo --allow-cross-provider')).kind, 'success')
  const original = host.llm.resolveModelInfo
  let lookups = 0
  host.llm.resolveModelInfo = async () => {
    lookups++
    throw Error('offline')
  }
  for (const scope of ['--session', '']) {
    const reply = await run('--settings --same-provider ' + scope)
    assert.equal(reply.kind, 'success', reply.text)
    assert.equal(api.getSettings(agent).allowCrossProvider, false)
    assert.equal(api.getSettings(agent).route, null)
    if (scope) {
      await api.saveSettings(agent, 'session', null)
      assert.equal(api.getSettings(agent).allowCrossProvider, true)
    }
  }
  assert.equal(lookups, 0)
  host.llm.resolveModelInfo = original
  assert.equal((await api.preview(agent)).route.provider, 'a')
  assert.equal(requests.length, 0)
})

test('billable automatic features can be switched off when model discovery is unavailable', async () => {
  const { host, agent } = fixture()
  const api = new Controller(host, new Store())
  await api.saveSettings(agent, 'global', {
    route: { provider: 'remote', model: 'summary' },
    allowCrossProvider: true,
    compactOnPayloadTooLarge: true,
  })
  host.llm.resolveModelInfo = async () => {
    throw Error('discovery unavailable')
  }
  const disabled = await api.saveSettings(agent, 'global', { compactOnPayloadTooLarge: false, auto: false })
  assert.equal(disabled.compactOnPayloadTooLarge, false)
  assert.equal(disabled.auto, false)
  assert.equal(disabled.route.provider, 'remote')
})

test('preview discloses the minimum call count and status distinguishes disabled automation', async () => {
  const { host, agent, requests } = fixture()
  const api = new Controller(host, new Store(undefined, { auto: false, compactOnPayloadTooLarge: true }))
  const run = rawInput => execute(api, { agent, rawInput, signal: new AbortController().signal })
  assert.match((await run('--preview --deep')).text, /至少 \d+ 次调用/)
  assert.match((await run('--status')).text, /自动.*关闭/)
  assert.equal(requests.length, 0)
})
