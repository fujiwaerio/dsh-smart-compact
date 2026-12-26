import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Controller, Store } from '../lib/core.js'
import { fixture, add } from './fixture.mjs'
const other = { route: { provider: 'a', model: 'small', effort: 'high' } }
test('preview, saved defaults, session and one-off settings stay separate', async () => {
  const { s, host, agent, requests } = fixture()
  const service = new Controller(host, new Store())
  await service.saveSettings(agent, 'global', { route: { provider: 'a', model: 'saved' } })
  await service.saveSettings(agent, 'session', { route: { provider: 'a', model: 'mine' } })
  const preview = await service.preview(agent, other)
  assert.equal(preview.route.model, 'small')
  assert.ok(preview.parts > 0)
  assert.equal(requests.length, 0)
  const before = s.seq
  const result = await service.compact(agent, other)
  assert.ok(s.seq === before + 4 && result.after < result.before)
  assert.equal((await service.getSettings(agent)).route.model, 'mine')
  assert.equal((await service.getSettings(fixture(undefined, 'case-2').agent)).route.model, 'saved')
  assert.equal(requests[0].reasoningEffort, 'high')
  assert.equal(agent.model.current().reasoningEffort, 'low')
  assert.equal(s.surface.nodes.at(-1), 12)
  assert.equal(service.getStatus(agent).running, false)
})
test('automatic recovery refreshes only once after real replacement and respects target route', async () => {
  const { s, agent, host } = fixture()
  const service = new Controller(host, new Store())
  s.append('turn/start', { turn: 1 })
  const result = await service.preStep(
    agent,
    { provider: 'a', model: 'smallChat' },
    [],
    new AbortController().signal,
  )
  assert.ok(result?.after < result?.before)
  const count = s.seq
  const response = await service.requestError(
    agent,
    { message: 'max_output_tokens below minimum', code: 'invalid_request_error' },
    new AbortController().signal,
  )
  assert.notEqual(response, 'retry')
  assert.equal(s.seq, count)
})
test('concurrent history updates invalidate generated summaries without hiding any messages', async () => {
  let resolve
  const ready = new Promise(r => {
    resolve = r
  })
  let begin
  const started = new Promise(r => {
    begin = r
  })
  const { agent, s, host } = fixture(async () => {
    begin()
    await ready
  })
  const service = new Controller(host, new Store())
  const nodes = [...s.surface.nodes]
  const job = service.compact(agent)
  await started
  await assert.rejects(service.compact(agent), /压缩/)
  add(s, '刚到的新要求')
  resolve()
  await assert.rejects(job)
  assert.deepEqual(s.surface.nodes.slice(0, -1), nodes)
  assert.equal(s.eventAt(s.surface.nodes.at(-1)).data.content[0].text, '刚到的新要求')
  assert.equal(s.eventAt(s.seq - 1).type, 'compaction/end')
  assert.ok(s.eventAt(s.seq - 1).data.error)
})
test('cancelling a live compaction never commits a checkpoint', async () => {
  let begin
  const started = new Promise(r => {
    begin = r
  })
  const { agent, s, host } = fixture(() => {
    begin()
    return new Promise(() => {})
  })
  const service = new Controller(host, new Store())
  const job = service.compact(agent)
  await started
  assert.ok(service.getStatus(agent).running)
  assert.ok(service.cancel(agent))
  await assert.rejects(job)
  assert.equal(s.surface.nodes.length, 13)
  assert.ok(!service.getStatus(agent).running)
})
test('no implicit cross-provider fallback, unsupported model never invoked', async () => {
  const { agent, host, requests } = fixture()
  const service = new Controller(host, new Store())
  await assert.rejects(service.compact(agent, { route: { provider: 'other', model: 'new' } }), /跨服务商/)
  await assert.rejects(
    service.compact(agent, { route: { provider: 'a', model: 'new', effort: 'impossible' } }),
    /不支持/,
  )
  assert.equal(requests.length, 0)
})

test('a failed global update never invalidates settings of this session or a sibling on disk', async () => {
  const { mkdirSync, mkdtempSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  mkdirSync('.sandbox', { recursive: true })
  const root = mkdtempSync('.sandbox/settings-')
  const { host, agent } = fixture()
  const sibling = fixture(undefined, 'sibling').agent
  const api = new Controller(host, new Store(root))
  await api.saveSettings(agent, 'global', { target: 25 })
  await api.saveSettings(agent, 'session', { target: 60 })
  const before = readFileSync(join(root, 'defaults.json'))
  for (const writer of [agent, sibling]) {
    await assert.rejects(api.saveSettings(writer, 'global', { warn: 55 }), /target/)
    assert.deepEqual(readFileSync(join(root, 'defaults.json')), before)
    assert.equal(api.getSettings(agent).target, 60)
    assert.equal(api.getSettings(sibling).warn, 65)
  }
})
