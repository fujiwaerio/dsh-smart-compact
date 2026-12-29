import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture } from './fixture.mjs'
import { Controller, Store, summarize, settings, makePlan, redact } from '../lib/core.js'
function args(stream, overrides = {}) {
  const s = settings({ route: { provider: 'mock', model: 'm' }, chunkTokens: 2048, ...overrides })
  const plan = makePlan(
    Array.from({ length: 9 }, (_, i) => ({
      role: 'user',
      content: [{ type: 'text', text: i + ' ' + 'part '.repeat(980) }],
    })),
    s,
    { context: { contextWindow: 128000 } },
  )
  return { llm: { stream }, signal: new AbortController().signal, settings: s, plan, sessionId: 's' }
}
async function* finish(text) {
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
test('a persistent 504 stops after one retry and one smaller probe per worker', async () => {
  const lengths = []
  const request = args(async function* (q) {
    lengths.push(q.messages[0].content[0].text.length)
    yield { type: 'finish', reason: { kind: 'error', failure: { status: 504, message: 'Gateway Timeout' } } }
  })
  await assert.rejects(summarize(request), /超时/)
  assert(lengths.length <= 3 * request.settings.concurrency)
  assert(lengths.some(n => n < lengths[0]))
})
test('simultaneous 429s cool all workers and each retry runs alone', async () => {
  let calls = 0,
    running = 0,
    peak = 0,
    firstFinished
  const out = await summarize(
    args(async function* () {
      if (++calls <= 3) {
        await delay(10)
        firstFinished = Date.now()
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 50 } },
        }
        return
      }
      assert(Date.now() - firstFinished >= 48)
      peak = Math.max(peak, ++running)
      await delay(8)
      running--
      yield* finish('合并完成')
    }),
  )
  assert.equal(peak, 1)
  assert.equal(out.retries, 3)
})
test('intermediate summaries are recursively reduced and never merged out of order', async () => {
  const seen = []
  const q = args(async function* (request) {
    const text = request.messages[0].content[0].text
    const numbers = [...text.matchAll(/(\d) part /g)].map(x => x[1])
    const src = numbers.length
      ? numbers.join('')
      : [...text.matchAll(/<ids>(\d+)<\/ids>/g)].map(x => x[1]).join('')
    seen.push(src)
    yield* finish('<ids>' + src + '</ids>' + ' hi'.repeat(510))
  })
  const out = await summarize(q)
  assert.match(out.text, /<ids>012345678<\/ids>/)
  assert(out.calls > q.plan.parts.length + 1)
  assert.equal(seen.at(-1), '012345678')
})
test('trailing chunks, malformed stops and reasoning-only responses are rejected', async () => {
  await assert.rejects(
    summarize(
      args(async function* () {
        yield* finish('prior')
        yield { type: 'block-end', index: 1, block: { type: 'text', text: 'after finish' } }
      }),
    ),
  )
  await assert.rejects(
    summarize(
      args(async function* () {
        yield* finish('<think>private raw reasoning</think>')
      }),
    ),
  )
  assert(!redact('before <reasoning>private data</reasoning> after').includes('private'))
  assert.match(redact('plain ' + 'x'.repeat(4000)), /x{100}/)
})
test('a concurrent read-only status command does not invalidate an otherwise identical checkpoint', async () => {
  let begin, complete
  const start = new Promise(r => {
      begin = r
    }),
    open = new Promise(r => {
      complete = r
    })
  const { s, host, agent } = fixture(async () => {
    begin()
    await open
  })
  const api = new Controller(host, new Store())
  const task = api.compact(agent)
  await start
  s.append('command/run', { commandId: 'peek', name: 'compact', args: '--status', source: { kind: 'user' } })
  s.append('command/done', { commandId: 'peek', name: 'compact', result: { kind: 'success', text: 'ok' } })
  complete()
  assert((await task).after < 30000)
})
test('explicit cross-provider permission cannot migrate to a different destination', async () => {
  const { agent, host, requests } = fixture()
  const api = new Controller(host, new Store())
  await api.saveSettings(agent, 'global', {
    allowCrossProvider: true,
    route: { provider: 'b', model: 'summary' },
  })
  await assert.rejects(api.compact(agent, { route: { provider: 'c', model: 'new' } }), /跨服务商/)
  assert.equal(requests.length, 0)
})
test('a session cannot grant unbound consent to its current or future global provider', async () => {
  const { agent, host, requests } = fixture()
  const api = new Controller(host, new Store())
  await assert.rejects(api.saveSettings(agent, 'session', { allowCrossProvider: true }), /指定.*模型/)
  await api.saveSettings(agent, 'global', { route: { provider: 'a', model: 'small' } })
  await assert.rejects(api.saveSettings(agent, 'session', { allowCrossProvider: true }), /指定.*模型/)
  assert.throws(
    () => settings({ route: { provider: 'a', model: 'small' } }, { allowCrossProvider: true }),
    /指定.*模型/,
  )
  assert.throws(() => settings({ route: null, allowCrossProvider: true }), /指定.*模型/)
  await api.saveSettings(agent, 'session', {
    route: { provider: 'b', model: 'small' },
    allowCrossProvider: true,
  })
  assert.equal((await api.preview(agent)).route.provider, 'b')
  assert.equal((await api.preview(agent, { route: { provider: 'b', model: 'other' } })).route.model, 'other')
  await assert.rejects(api.preview(agent, { route: { provider: 'c', model: 'small' } }), /跨服务商/)
  assert.equal(requests.length, 0)
})
test('plugin shutdown drains an uncooperative request without a checkpoint', async () => {
  let begin
  const start = new Promise(r => {
    begin = r
  })
  const { host, agent, s } = fixture(() => {
    begin()
    return new Promise(() => {})
  })
  const api = new Controller(host, new Store())
  const pending = api.compact(agent)
  await start
  await api.close()
  await assert.rejects(pending, /卸载/)
  assert.equal(s.surface.nodes.length, 13)
  await assert.rejects(api.compact(agent), /关闭/)
})
test('a proposed cross-provider switch cannot silently reroute a manual summary', async () => {
  const { host, agent, s, requests } = fixture()
  const old = agent.model.current()
  s.append('request/header', { header: { config: old }, reason: 'initial' })
  agent.model.current = () => ({ provider: 'new-target', model: 'chat' })
  const api = new Controller(host, new Store())
  const preview = await api.preview(agent)
  assert.equal(preview.route.provider, old.provider)
  assert.equal(api.getStatus(agent).summaryDefault.provider, old.provider)
  await assert.rejects(api.preview(agent, { route: { provider: 'new-target', model: 'chat' } }), /跨服务商/)
  assert.equal(requests.length, 0)
})
