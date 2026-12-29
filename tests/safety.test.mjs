import assert from 'node:assert/strict'
import { test } from 'node:test'
import { settings, makePlan, summarize, issueOf } from '../lib/core.js'

const config = settings({ route: { provider: 'a', model: 'test' } })
function input(llm, text = 'ab c '.repeat(2400), signal = new AbortController().signal) {
  const plan = makePlan([{ role: 'user', content: [{ type: 'text', text }] }], config, {
    context: { contextWindow: 128000 },
  })
  return { plan, settings: config, llm, sessionId: 'safety', signal }
}
function adapter(handle) {
  return {
    async *stream(req) {
      const response = await handle(req.messages[0].content[0].text, req.signal)
      if (typeof response !== 'string') {
        yield { type: 'finish', reason: response }
        return
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: response } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}
const failure = (status, extra = {}) => ({
  kind: 'error',
  failure: { message: 'provider error sk-a1111111111111', code: 'PROVIDER_ERROR', status, ...extra },
})
test('429 respects provider backoff, then returns the final response', async () => {
  let times = []
  const result = await summarize(
    input(
      adapter(() => {
        times.push(Date.now())
        return times.length === 1 ? failure(429, { providerRetryAfterMs: 80 }) : 'ok'
      }),
    ),
  )
  assert.equal(result.text, 'ok')
  assert.ok(times[1] - times[0] >= 79)
})
test('504 shrinks input after one retry and merges smaller summaries', async () => {
  const seen = []
  const result = await summarize(
    input(
      adapter(t => {
        seen.push(t.length)
        return t.length > 8000 ? failure(504) : 'smaller'
      }),
    ),
  )
  assert.equal(result.text, 'smaller')
  assert.ok(seen[2] < seen[0] && seen.length <= 6)
})
test('continuous 504 retries are bounded and adapter credentials never escape', async () => {
  let n = 0
  await assert.rejects(
    summarize(
      input(
        adapter(() => {
          n++
          return failure(504)
        }),
      ),
    ),
    e => e.issue === 'timeout' && !e.message.includes('sk-'),
  )
  assert.equal(n, 3)
})
test('a second split on 504 keeps the tool reference on both smaller requests', async () => {
  const messages = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c-7', name: 'read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c-7', content: [{ type: 'text', text: 'result data '.repeat(1200) }] },
  ]
  const plan = makePlan(messages, config, { context: { contextWindow: 128000 } })
  const seen = []
  const llm = adapter(body => {
    seen.push(body)
    return seen.length < 3 ? failure(504) : 'short result'
  })
  await summarize({ plan, settings: config, llm, sessionId: 's', signal: new AbortController().signal })
  assert(seen[2].includes('c-7'))
  assert(seen[3].includes('c-7'))
})
test('invalid requests, truncation, empty and unsupported efforts cannot become checkpoints', async () => {
  for (const reason of [failure(400), { kind: 'max-tokens' }, '']) {
    let n = 0
    await assert.rejects(
      summarize(
        input(
          adapter(() => {
            n++
            return reason
          }),
          'small',
        ),
      ),
    )
    assert.equal(n, 1)
  }
  assert.throws(
    () =>
      makePlan([], settings({ route: { provider: 'a', model: 'x', effort: 'max' } }), {
        context: { contextWindow: 100000 },
      }),
    /强度/,
  )
  assert.equal(
    issueOf({
      message:
        "Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got 1 instead.",
    }),
    'budget',
  )
  assert.equal(issueOf({ code: 'MODEL_SWITCH_COMPACTION_FAILED' }), 'overflow')
})
test('cancel does not wait for an uncooperative adapter', async () => {
  const controller = new AbortController()
  const job = summarize(
    input(
      adapter(() => new Promise(() => {})),
      undefined,
      controller.signal,
    ),
  )
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(job, { name: 'AbortError' })
})
test('history redaction skips SDK, private reasoning, unknown content and common credentials', () => {
  const messages = [
    {
      role: 'system',
      source: { sections: [{ name: 'tools:sdk', contentIndex: 1 }] },
      content: [
        { type: 'text', text: 'The following replaces the earlier instructions from tools:sdk.' },
        { type: 'text', text: 'HEAVY-SDK' },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'HIDDEN' },
        { type: 'unknown', text: 'UNKNOWN' },
        { type: 'text', text: '保留测试结果 42 项' },
      ],
    },
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'API_KEY=exampleSecret\n{"password":"moreSecret"}\nAuthorization: Bearer abcdefgh\nhttps://xx.xx/get?p=secretQr',
        },
      ],
    },
    { role: 'tool', toolCallId: 'not-allocated', content: [] },
  ]
  assert.throws(() => makePlan(messages, config, { context: { contextWindow: 128000 } }), /缺少对应调用/)
  const plan = makePlan(messages.slice(0, -1), config, { context: { contextWindow: 128000 } })
  assert.equal(plan.sdkSkipped, 1)
  assert.doesNotMatch(plan.parts.join(''), /secret|HEAVY-SDK|UNKNOWN|HIDDEN|abcdefgh/i)
  assert.match(plan.parts.join(''), /42/)
})
test('packing oversized groups preserves Unicode, order and all bytes under the segment limit', async () => {
  const { estimate } = await import('../lib/core.js')
  const text = '有序😀abc '.repeat(3200)
  const input = [{ role: 'user', content: [{ type: 'text', text }] }]
  const plan = makePlan(input, config, { context: { contextWindow: 8192 } })
  assert(plan.parts.length > 1)
  assert(plan.parts.every(p => estimate(p) <= plan.budget && p.isWellFormed()))
  const rebuilt = plan.parts.join('').replace(/\[fragment \d+\/\d+ \]\n/g, '')
  assert.equal(rebuilt, '[user user] ' + text)
})
test('large tool results carry a reference on every fragment; no private notes', () => {
  const messages = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c-id', name: 'read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c-id', content: [{ type: 'text', text: '二十万字'.repeat(50000) }] },
  ]
  const plan = makePlan(messages, config, { context: { contextWindow: 8192 } })
  assert.ok(plan.parts.length > 20)
  for (const p of plan.parts) {
    assert.ok(p.includes('c-id'))
    assert.ok(Buffer.byteLength(p) + plan.maxTokens + 1500 <= 8192)
  }
})

test('sanitizes structured calls, command arguments, home paths and account identifiers before segmentation', async () => {
  const { redact } = await import('../lib/core.js')
  const raw = 'example-private-value'
  const name = 'example-local-name'
  const sid = 'session-' + ['1'.repeat(8), 'abcd', '4abc', '9abc', '0'.repeat(12)].join('-')
  const win = ['D:', 'Users', name, 'project', 'index.ts'].join('\\')
  const samples = [
    'tool --api-key ' + raw + ' --file src/main.ts',
    'tool --access_token "' + raw + ' with spaces" --verbose',
    "tool --password='" + raw + "'",
    'MY_SECRET=' + raw,
    JSON.stringify({ cmd: JSON.stringify({ password: raw + ' with spaces' }) }),
    JSON.stringify({ cmd: 'client --token "' + raw + ' with spaces"' }),
    JSON.stringify({ arguments: [{ client_secret: raw }] }),
    win,
    JSON.stringify({ path: win }),
    '/Users/' + name + '/project/index.ts',
    '/home/' + name + '/project/index.ts',
    'user ' + name + '@example.org',
    'refer to ' + sid,
  ]
  for (const [i, sample] of samples.entries()) {
    const value = redact(sample)
    assert(
      !value.includes(raw) && !value.includes(name) && !value.includes(sid) && !value.includes('with spaces'),
      'case ' + i,
    )
    if (sample.includes('index.ts')) assert.match(value, /index\.ts/)
  }
  const contents = [
    {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          id: 'c',
          name: 'exec',
          arguments: JSON.stringify({ cmd: 'client --api-key ' + raw + ' ' + win }),
        },
      ],
    },
    { role: 'tool', toolCallId: 'c', content: [{ type: 'text', text: samples.join('\n') }] },
  ]
  const plan = makePlan(contents, config, { context: { contextWindow: 128000 } })
  assert(!plan.parts.some(text => text.includes(raw) || text.includes(name) || text.includes(sid)))
  assert.equal(
    redact('src/config.ts max_output_tokens=16 --target 20%'),
    'src/config.ts max_output_tokens=16 --target 20%',
  )
})
