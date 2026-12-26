import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Controller, Store, issueOf } from '../lib/core.js'
import { fixture, add } from './fixture.mjs'

const payloads = [
  { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'HTTP error 413: request rejected' },
  { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'PayloadTooLargeError: request size exceeded' },
  { code: 'INVALID_REQUEST', message: '400: {"type":"payload_too_large_error"}' },
  { code: 'request_body_too_large_error', message: 'gateway' },
  { code: 'PI_AI_ERROR', message: 'Request body is too large' },
  { code: 'PAYLOAD_TOO_LARGE', message: 'size limit' },
  { code: 'INVALID_REQUEST', message: 'request_too_large' },
  { code: 'UNKNOWN', message: 'upstream status code: 413' },
  { code: 'UNKNOWN', message: 'HTTP/2 413 Content Too Large' },
  { code: 'CONTEXT_WINDOW_EXCEEDED', status: 413, message: '413 Payload Too Large' },
  { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: '400: decoded body exceeds 10000 bytes' },
  { code: 'HTTP_413', message: 'unknown error' },
  { code: 'INVALID_REQUEST', status: 413, message: 'request rejected' },
  { code: 'PayloadTooLarge', message: 'gateway' },
  { code: 'PROVIDER_ERROR', message: 'HTTP 413' },
  { code: 'request_too_large', message: 'Request exceeds the maximum size' },
  { code: 'INVALID_REQUEST', message: 'Failed to buffer the request body: length limit exceeded' },
  { code: 'PI_AI_ERROR', message: 'Request Entity Too Large' },
  { code: 'UNKNOWN', message: 'PayloadTooLarge' },
  { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'proxy API error (413): failed to parse request' },
]
function setup(options = {}, handler) {
  const f = fixture(handler)
  f.s.append('turn/start', { turn: 1 })
  const api = new Controller(f.host, new Store(undefined, options))
  const signal = new AbortController().signal
  return { ...f, api, signal, request: failure => api.requestError(f.agent, failure, signal) }
}
test('413 variants including adapter-normalized context errors never trigger paid fallback by default', async () => {
  const { api, agent, s, request, requests } = setup()
  const seq = s.seq
  for (const failure of payloads) {
    assert.equal(await request(failure), 'stop', failure.message)
    assert.equal(issueOf(failure), 'payload', failure.code)
  }
  assert.equal(requests.length, 0)
  assert.equal(s.seq, seq)
  assert.equal(api.getSettings(agent).compactOnPayloadTooLarge, false)
})

test('explicit refusal, balance, auth and transport failures take precedence over misleading body text', async () => {
  const { request, requests } = setup({ compactOnPayloadTooLarge: true })
  for (const failure of [
    { code: 'AUTH', status: 401, message: 'error after 429 ms' },
    { code: 'QUOTA', status: 402, message: 'context_too_large' },
    { code: 'UNKNOWN_MODEL', message: 'payload too large' },
    { code: 'ACCOUNT_QUOTA', message: 'balance exhausted' },
    { code: 'MISSING_CREDENTIAL', message: 'gateway' },
    { code: 'PROVIDER_ERROR', status: 403, message: '413 forbidden' },
    { code: 'UNSUPPORTED_OPTION', message: 'max_output_tokens below minimum' },
    { code: 'PROVIDER_ERROR', status: 400, message: 'bad request after 504 ms' },
    { code: 'INVALID_REQUEST', message: 'insufficient_quota; payload too large' },
    { code: 'UNKNOWN', message: 'invalid api key' },
    { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'unsupported parameter' },
  ])
    assert.equal(await request(failure), 'stop', failure.code)
  assert.equal(requests.length, 0)
  assert.equal(issueOf({ status: 504, code: 'SERVER', message: '504: context_too_large' }), 'timeout')
  assert.equal(issueOf({ status: 429, code: 'RATE_LIMIT', message: 'payload too large' }), 'rate')
  assert.equal(issueOf({ code: 'SERVER', status: 500, message: 'context_too_large' }), 'other')
  assert.equal(issueOf({ code: 'UNKNOWN', message: 'response after 413 ms' }), 'other')
  assert.equal(issueOf({ code: 'HTTP_429' }), 'rate')
  assert.equal(issueOf({ code: 'HTTP_504' }), 'timeout')
})

const optIn = { compactOnPayloadTooLarge: true }
const tooBig = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 413, message: '413' }
test('opt-in works at low usage, resubmits only on shrink, and cools down after a failed replay', async t => {
  const f = setup(optIn)
  assert((await f.api.usage(f.agent)).percent < 65)
  await f.api.preStep(f.agent, f.agent.model.current(), [], f.signal)
  const [first, second] = await Promise.all([f.request(tooBig), f.request(tooBig)])
  assert.deepEqual([first, second], ['retry', 'stop'])
  const status = f.api.getStatus(f.agent)
  assert.equal(status.last.reason, 'payload')
  assert(status.last.before > status.last.after)
  assert.equal(status.last.retries, 0)
  assert.equal(status.last.calls, f.requests.length)
  assert.equal(status.payloadCooldownUntil, undefined)
  const calls = f.requests.length
  const now = Date.now()
  assert.equal(await f.request({ code: 'SERVER', status: 504 }), 'stop')
  f.api.reset(f.agent)
  add(f.s, 'more history '.repeat(3000))
  assert.equal(await f.request(tooBig), 'stop')
  const cool = await f.api.usage(f.agent)
  assert(cool.payloadCooldownUntil >= now + 300000)
  assert.match(cool.warning, /413.*冷却/)
  assert.equal(f.requests.length, calls)
  f.api.reset(f.agent)
  t.mock.method(Date, 'now', () => cool.payloadCooldownUntil + 1)
  assert.equal(await f.request(tooBig), 'retry')
  assert(f.requests.length > calls)
})
test('413 recovery obeys auto, skips fixed histories and does not repeat a pressure job', async () => {
  const off = setup({ ...optIn, auto: false })
  assert.equal(await off.request(tooBig), 'stop')
  assert.equal(off.requests.length, 0)
  const f = setup(optIn)
  for (let i = 0; i < 7; i++) add(f.s, 'pressure '.repeat(4800))
  await f.api.preStep(f.agent, f.agent.model.current(), [], f.signal)
  const n = f.requests.length
  assert(n > 0)
  add(f.s, 'more reducible data '.repeat(900))
  add(f.s, 'keep this message')
  assert((await f.api.preview(f.agent)).parts > 0)
  assert.equal(await f.request(tooBig), 'stop')
  assert.equal(f.requests.length, n)
  const tiny = setup(optIn)
  const { detached } = await import('../lib/core.js')
  const { SessionId } = await import('@deepseek-ai/dsh-session')
  const s = detached(SessionId('short'))
  tiny.agent.session = s
  tiny.agent.id = s.id
  s.append('turn/start', { turn: 1 })
  add(s, 'only a large new request '.repeat(5000))
  assert.equal(await tiny.request(tooBig), 'stop')
  assert.equal(tiny.requests.length, 0)
})
test('a failed payload job cannot recursively split or retry, nor rewrite the surface', async () => {
  for (const err of [
    tooBig,
    { status: 504 },
    { status: 429, providerRetryAfterMs: 1 },
    { code: 'context_too_large' },
  ]) {
    const f = setup({ ...optIn, concurrency: 1 }, async () => {
      throw err
    })
    const before = [...f.s.surface.nodes]
    assert.equal(await f.request(tooBig), 'stop')
    assert.deepEqual(f.s.surface.nodes, before)
    assert.equal(f.requests.length, 1)
    f.api.reset(f.agent)
    assert.equal(await f.request(tooBig), 'stop')
    assert.equal(f.requests.length, 1)
    assert(f.api.getStatus(f.agent).payloadCooldownUntil > Date.now())
  }
})
test('a 413 from a normal summary is terminal even when the recovery option is enabled', async () => {
  const f = fixture(async () => {
    throw tooBig
  })
  const api = new Controller(f.host, new Store(undefined, { ...optIn, concurrency: 1 }))
  const before = [...f.s.surface.nodes]
  await assert.rejects(api.compact(f.agent), /请求体/)
  assert.equal(f.requests.length, 1)
  assert.deepEqual(f.s.surface.nodes, before)
})

test('cooldown follows logical session and model, never blocks manual compaction or another model', async () => {
  const f = setup(optIn)
  assert.equal(await f.request(tooBig), 'retry')
  assert.equal(await f.request(tooBig), 'stop')
  f.api.reset(f.agent)
  const clone = fixture()
  assert(f.api.getStatus(clone.agent).payloadCooldownUntil > Date.now())
  assert((await f.api.compact(clone.agent)).after > 0)
  const other = fixture(undefined, 'independent')
  assert.equal(f.api.getStatus(other.agent).payloadCooldownUntil, undefined)
  f.agent.model.current = () => ({ provider: 'a', model: 'another' })
  assert.equal(f.api.getStatus(f.agent).payloadCooldownUntil, undefined)
  add(f.s, 'reducible history '.repeat(1200))
  add(f.s, 'keep')
  assert.equal(await f.request(tooBig), 'retry')
})
