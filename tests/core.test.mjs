import { test } from 'node:test'
import assert from 'node:assert/strict'
import { summarize, makePlan, settings } from '../lib/core.js'
const source = { provider: 'a', model: 'main', reasoningEffort: 'low' }
const info = { context: { contextWindow: 128000 }, reasoning: { efforts: [{ id: 'high', name: 'High' }] } }
const opts = settings({ route: { provider: 'a', model: 'demo/summary', effort: 'high' } })
const fake = fn => ({
  async *stream(req) {
    const text = await fn(req)
    yield { type: 'block-start', blockType: 'text', index: 0 }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
})
test('95 万 token 的工具历史分层压缩，128K 模型使用单独的路由与强度', async () => {
  const messages = Array.from({ length: 95 }, (_, i) => [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'id-' + i, name: 'read', arguments: '{}' }] },
    {
      role: 'tool',
      toolCallId: 'id-' + i,
      content: [{ type: 'text', text: 'item-' + i + ' ' + 'word '.repeat(8000) }],
    },
  ]).flat()
  const plan = makePlan(messages, opts, info)
  const seen = new Set()
  let busy = 0,
    peak = 0
  const llm = fake(async req => {
    assert.equal(req.provider, 'a')
    assert.equal(req.model, 'demo/summary')
    assert.equal(req.reasoningEffort, 'high')
    assert.equal(req.purpose, 'compaction')
    assert.ok(req.maxTokens >= 16 && req.maxTokens <= 8192)
    assert.equal(req.tools, undefined)
    assert.equal(req.toolHistory, undefined)
    const input = JSON.stringify(req.messages)
    assert.ok(input.length / 3 + req.maxTokens < 128000)
    for (const [, id] of input.matchAll(/item-(\d+) /g)) {
      seen.add(Number(id))
      assert.ok(input.includes('id-' + id))
    }
    peak = Math.max(peak, ++busy)
    await new Promise(resolve => setTimeout(resolve, 1))
    busy--
    return '用户目标与状态、待办和验收边界。'
  })
  const result = await summarize({
    plan,
    llm,
    settings: opts,
    sessionId: 'test',
    signal: new AbortController().signal,
  })
  assert.equal(seen.size, 95)
  assert.equal(peak, 3)
  assert.ok(result.calls > plan.parts.length)
  assert.match(result.text, /目标/)
  assert.equal(source.model, 'main')
})
