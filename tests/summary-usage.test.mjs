import assert from 'node:assert/strict'
import test from 'node:test'
import { makePlan, settings, summarize } from '../lib/core.js'

function run(stream) {
  const policy = settings({ route: { provider: 'mock', model: 'summary' }, chunkTokens: 2048 })
  const plan = makePlan(
    [1, 2].map(i => ({ role: 'user', content: [{ type: 'text', text: i + ' part'.repeat(900) }] })),
    policy,
    { context: { contextWindow: 128000 } },
  )
  assert.equal(plan.parts.length, 2)
  return summarize({
    plan,
    settings: policy,
    sessionId: 'test',
    signal: new AbortController().signal,
    llm: { stream },
  })
}

function* finish() {
  yield { type: 'block-end', index: 0, block: { type: 'text', text: '摘要' } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

test('usage takes the final sample per stream, including the failed attempt and merge', async () => {
  let calls = 0
  const result = await run(async function* () {
    const i = ++calls
    yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 0 } }
    yield {
      type: 'usage',
      usage: { inputTokens: i * 10, outputTokens: 1, cacheReadTokens: i, cacheWriteTokens: 0 },
    }
    if (i === 1) {
      const failure = { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 1 }
      yield { type: 'finish', reason: { kind: 'error', failure } }
      return
    }
    yield* finish()
  })
  assert.equal(result.calls, 4)
  assert.equal(result.retries, 1)
  assert.deepEqual(result.usage, {
    samples: 4,
    inputTokens: 100,
    outputTokens: 4,
    cacheReadTokens: 10,
    cacheWriteTokens: 0,
  })
})

test('partial coverage remains visible and missing cache fields are not counted as zero', async () => {
  let calls = 0
  const result = await run(async function* () {
    const i = ++calls
    if (i < 3) {
      const usage = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 }
      if (i === 1) usage.cacheWriteTokens = 5
      yield { type: 'usage', usage }
    }
    yield* finish()
  })
  assert.equal(result.calls, 3)
  assert.deepEqual(result.usage, { samples: 2, inputTokens: 20, outputTokens: 4, cacheReadTokens: 0 })
  const missing = await run(async function* () {
    yield* finish()
  })
  assert.equal(missing.usage, undefined)
})
