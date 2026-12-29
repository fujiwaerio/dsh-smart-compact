import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { setImmediate as yieldOnce } from 'node:timers/promises'
import { Controller, Store } from '../lib/core.js'
import { fixture, add } from './fixture.mjs'
for (const goal of [850000, 950000]) {
  test('exact native input ' + goal + ' with a 128K compression route', async () => {
    let live = 0,
      peak = 0
    const { agent, host, s, requests, meter } = fixture(async q => {
      assert.equal(q.purpose, 'compaction')
      assert.equal(q.reasoningEffort, 'high')
      assert.equal(q.model, '128k')
      assert(!q.tools?.length)
      assert(
        Buffer.byteLength(JSON.stringify(q.messages)) + Buffer.byteLength(q.system) + q.maxTokens < 128000,
      )
      peak = Math.max(peak, ++live)
      await yieldOnce()
      live--
    })
    const base = host.llm.resolveModelInfo
    host.llm.resolveModelInfo = async (p, m) => ({
      ...(await base(p, m)),
      context: { contextWindow: m === '128k' ? 128000 : 1000000 },
    })
    while (meter.measure(s).totalTokens < goal - 40000) add(s, 'history '.repeat(15000))
    const remaining = goal - meter.measure(s).totalTokens
    const price = meter.estimateMessage({
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'word' }],
    })
    const latest = add(s, 'word'.repeat(remaining - price + 1))
    assert.equal(meter.measure(s).totalTokens, goal)
    const api = new Controller(host, new Store())
    const opts = { route: { provider: 'a', model: '128k', effort: 'high' } }
    const preview = await api.preview(agent, opts)
    assert(preview.parts > 10)
    const result = await api.compact(agent, opts)
    // Near-budget messages should not cost two mostly empty calls each.
    assert(result.calls <= (goal === 850000 ? 30 : 34))
    assert.equal(result.before, goal)
    assert.equal(result.target, 200000)
    assert(result.met && result.after > 0)
    assert.equal(peak, 3)
    assert.equal(result.calls, requests.length)
    assert(s.surface.nodes.includes(latest.seq))
    const reloaded = new Controller(host, new Store()).getStatus(agent)
    assert.equal(reloaded.last, undefined)
    assert.equal(reloaded.checkpoint.seq, result.result.summarySeq)
    assert.equal(reloaded.checkpoint.model, '128k')
    assert.equal(reloaded.main.model, 'chat')
  })
}
