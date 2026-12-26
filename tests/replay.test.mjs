import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixtures } from '../scripts/fixtures.mjs'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { restoreLog, encodeTail } from '../lib/offline.js'
import { select, inspect, commit, planFor, settings, summarize, redact } from '../lib/core.js'
import { setImmediate as yieldOnce } from 'node:timers/promises'
import { toolPairingBalancedAfter } from '@deepseek-ai/dsh-compaction'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const cases = fixtures()
if (!cases.length) test.skip('optional private V4 replay (set DSH_FIXTURES)', () => {})
for (const [index, sample] of cases.entries()) {
  test('private V4 read-only replay ' + (index + 1), async () => {
    const raw = sample.read()
    const hash = sha(raw)
    const { session: s, length } = restoreLog(raw)
    const human = s.surface.nodes
      .map(seq => s.eventAt(seq))
      .findLast(e => e.type === 'user/message' && (!e.data.source || e.data.source.kind === 'user'))
    const initialState = s
      .snapshotEvents()
      .filter(e => ['goal/change', 'todo/write', 'model/selection'].includes(e.type))
    const meter = new TokenMeter(new Context())
    const cfg = settings({ route: { provider: 'a', model: 'small', effort: 'high' } })
    const before = inspect(s, meter)
    const span = select(s, meter.measure(s), cfg, 1000000, meter)
    const plan = planFor(s, span, cfg, {
      context: { contextWindow: 128000 },
      reasoning: { efforts: [{ id: 'high' }] },
    })
    assert.ok(plan.sdkSkipped <= before.sdkUpdates)
    assert.ok(plan.parts.length >= 1)
    const head = s.surface.nodes[0]
    const prevHeader = JSON.stringify(s.requestHeader())
    const signal = new AbortController().signal
    let calls = 0,
      active = 0,
      peak = 0,
      maxBytes = 0
    const llm = {
      async *stream(q) {
        assert.equal(q.model, 'small')
        assert.equal(q.provider, 'a')
        assert.equal(q.reasoningEffort, 'high')
        assert.equal(q.purpose, 'compaction')
        assert.equal(q.tools, undefined)
        const size = Buffer.byteLength(JSON.stringify(q.messages)) + Buffer.byteLength(q.system)
        maxBytes = Math.max(maxBytes, size)
        assert(size + q.maxTokens < 128000)
        calls++
        peak = Math.max(peak, ++active)
        await yieldOnce()
        active--
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'text', text: '模拟交接文本。保留下一步、证据与状态。' },
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const result = await commit({
      session: s,
      meter,
      span,
      signal,
      generate: async () => ({
        ...(await summarize({ llm, plan, settings: cfg, sessionId: s.id, signal })),
        provider: 'a',
        model: 'small',
      }),
    })
    assert.equal(peak, Math.min(3, plan.parts.length))
    assert(calls >= plan.parts.length + Number(plan.parts.length > 1))
    assert(prevHeader === JSON.stringify(s.requestHeader()))
    const after = inspect(s, meter)
    assert.ok(after.total < before.total)
    if (s.eventAt(head)?.type === 'system/message') assert.equal(s.surface.nodes[0], head)
    assert(toolPairingBalancedAfter(s, s.surface.nodes.at(-1)))
    const next = await encodeTail(raw, s, length)
    assert(sha(next.subarray(0, raw.length)) === hash)
    const restored = restoreLog(next).session
    assert(JSON.stringify(restored.surface.nodes) === JSON.stringify(s.surface.nodes))
    assert(restored.id === s.id)
    assert(JSON.stringify(restored.requestHeader()) === prevHeader)
    assert(
      JSON.stringify(restored.eventAt(result.summarySeq).data.summary) ===
        JSON.stringify(s.eventAt(result.summarySeq).data.summary),
    )
    const events = restored
      .snapshotEvents()
      .filter(e => ['goal/change', 'todo/write', 'model/selection'].includes(e.type))
    assert(JSON.stringify(events) === JSON.stringify(initialState))
    if (human && !restored.surface.nodes.includes(human.seq)) {
      const original = redact(
        human.data.content
          .filter(b => b.type === 'text')
          .map(b => b.text)
          .join('\n'),
      )
      const summary = restored
        .eventAt(result.summarySeq)
        .data.summary.map(b => b.text)
        .join('\n')
      assert(!original || summary.includes(original))
    }
    assert(maxBytes < 128000)
    sample.read()
  })
}
