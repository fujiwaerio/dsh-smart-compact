import { detached } from '../lib/core.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Controller, Store, issueOf } from '../lib/core.js'
import { fixture, add } from './fixture.mjs'
const create = () => {
  const f = fixture()
  f.s.append('turn/start', { turn: 1 })
  const api = new Controller(f.host, new Store())
  const signal = new AbortController().signal
  const recover = failure => api.requestError(f.agent, failure, signal)
  return { ...f, api, recover, signal }
}
test('deterministic failures stop before generic always-retry, overflow retries once after reduction', async () => {
  const { recover, requests, s, api, agent } = create()
  assert.equal(await recover({ code: 'INVALID_REQUEST', message: 'bad request' }), 'stop')
  assert.equal(await recover({ code: 'unsupported', message: 'model param' }), 'stop')
  assert.equal(await recover({ code: 'IMAGE_OFFLOAD_REQUIRED', status: 400 }), 'pass')
  assert.equal(await recover({ code: 'other', message: 'provider failed', status: 400 }), 'stop')
  assert.equal(requests.length, 0)
  const before = api.getStatus(agent).total
  assert.equal(await recover({ code: 'context_too_large', status: 400 }), 'retry')
  assert(api.getStatus(agent).total < before)
  const seq = s.seq
  assert.equal(await recover({ code: 'context_too_large', status: 400 }), 'stop')
  assert.equal(s.seq, seq)
})
test('main 429 honors Retry-After, exhaustion and abort; no generic retry loop', async () => {
  const { recover, requests, api, agent } = create()
  const failure = { status: 429, providerRetryAfterMs: 35 }
  const t = Date.now()
  assert.equal(await recover(failure), 'retry')
  assert(Date.now() - t >= 30)
  assert.equal(await recover(failure), 'retry')
  assert.equal(await recover(failure), 'stop')
  api.reset(agent)
  assert.equal(await recover({ ...failure, providerRetryAfterMs: 130000 }), 'stop')
  const c = new AbortController()
  const task = api.requestError(agent, { status: 504 }, c.signal)
  c.abort()
  await assert.rejects(task)
  assert.equal(requests.length, 0)
})
test('a 1-token explicit cap is refused, normal budget exhaustion can be repaired', async () => {
  const { api, agent, recover, requests, s, signal } = create()
  assert.throws(() => api.validateRequest(agent, { maxTokens: 1 }), /16/)
  assert.equal(
    issueOf({
      message:
        "Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got 1 instead.",
    }),
    'budget',
  )
  const error = { status: 400, message: 'max_output_tokens integer_below_min_value' }
  assert.equal(await recover(error), 'stop')
  api.reset(agent)
  for (let i = 0; i < 10; i++) add(s, 'extra context '.repeat(2100))
  assert.equal(await recover(error), 'retry')
  assert(requests.length)
  assert.equal(await recover(error), 'stop')
})
test('just-in-time burst in tool descriptions is stopped before adapter dispatch', async () => {
  const { api, agent, s, signal } = create()
  await api.preStep(agent, agent.model.current(), [], signal)
  assert(!api.checkReady(agent))
  add(s, 'tool results '.repeat(30000))
  assert.equal(api.checkReady(agent).code, 'CONTEXT_WINDOW_EXCEEDED')
})
test('only a protected user request remains, so an overflow cannot justify a replay', async () => {
  const { SessionId } = await import('@deepseek-ai/dsh-session')
  const { agent, api, requests, signal } = create()
  const isolated = detached(SessionId('one-request'))
  agent.session = isolated
  agent.id = isolated.id
  isolated.append('turn/start', { turn: 1 })
  const msg = add(isolated, '只保留这一条 ' + 'task '.repeat(3000))
  const outcome = await api.requestError(agent, { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal)
  assert.equal(outcome, 'stop')
  assert.equal(requests.length, 0)
  assert.deepEqual(isolated.surface.nodes, [msg.seq])
})
test('oversized pending input stops before paying for a useless summary', async () => {
  const { api, agent, s, signal, requests } = create()
  const before = s.seq
  const pending = { role: 'user', content: [{ type: 'text', text: 'input '.repeat(120000) }] }
  await assert.rejects(api.preStep(agent, agent.model.current(), [pending], signal), /未调用摘要模型/)
  assert.equal(requests.length, 0)
  assert.equal(s.seq, before)
})
test('thresholds include pending input and output reserve; a stale status never blocks a new turn', async () => {
  const { api, agent, s, requests, signal, host } = create()
  const message = n => ({
    role: 'user',
    content: [{ type: 'text', text: 'p '.repeat(n) }],
    source: { kind: 'user' },
  })
  await api.preStep(agent, agent.model.current(), [message(96000)], signal)
  assert.match(api.getStatus(agent).warning, /预计/)
  assert.equal(requests.length, 0)
  await api.preStep(agent, agent.model.current(), [message(126000)], signal)
  assert(requests.length > 0)
  host.llm.resolveModelInfo = async () => ({ provider: 'a', id: 'chat' })
  await api.preStep(agent, agent.model.current(), [], signal)
  assert.match(api.getStatus(agent).warning, /窗口/)
  assert(!api.checkReady(agent))
})
