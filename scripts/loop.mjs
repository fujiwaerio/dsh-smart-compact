import { createUserMessage } from '@deepseek-ai/dsh-llm'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
export async function runLoop({ agent, adapter, api, profile, preset }) {
  const s = agent.session
  let turns = 0
  const send = async (text, queue = [], timeoutMs = 12000) => {
    turns++
    adapter.queue = queue.slice()
    const i = adapter.main.length,
      k = adapter.calls.length,
      a = s.seq
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    const controller = new AbortController()
    try {
      await Promise.race([
        agent.whenIdle(),
        delay(timeoutMs, null, { signal: controller.signal }).then(() => {
          agent.cancel()
          throw Error(`${profile} turn ${turns} timed out after ${timeoutMs} ms`)
        }),
      ])
    } finally {
      controller.abort()
    }
    const events = s.snapshotEvents().slice(a)
    const last = events.findLast(e => e.type === 'turn/end')
    const result = {
      main: adapter.main.length - i,
      summary: adapter.calls.length - k,
      events: events.map(e => e.type),
      end: last?.data.reason?.kind,
      code: last?.data.reason?.error?.code,
    }
    console.error(
      '[loop]',
      profile,
      JSON.stringify({
        ...result,
        events: result.events.filter(t => /compaction|retry|system|assistant/.test(t)),
      }),
    )
    if (result.main === 0 && last) console.error('blocked', JSON.stringify(last.data).slice(0, 260))
    return result
  }
  // Only the model is mocked. The host executes this request through its real
  // PTC runtime and OPS worker against the throwaway profile's own overlay.
  let opsReads = 0
  const checkOps = async () => {
    // A cold native PTC worker starts its own sandbox on a shared Windows runner.
    const workerTimeoutMs = 30000
    const prompt = adapter.main.at(-1).messages.filter(m => m.role === 'system')
    assert(
      JSON.stringify(prompt).includes('ops_inspect_local_file'),
      'OPS file reader missing from model SDK',
    )
    const id = 'ops-read-' + turns
    const probe = await send(
      '只读检查本地测试配置',
      [
        {
          type: 'tool-call',
          id,
          name: 'run_code',
          arguments: JSON.stringify({
            description: 'Read two lines of the isolated test overlay',
            code: 'inspect(await tools.ops_inspect_local_file({ path: "smoke.yml", limit: 2 }))',
          }),
        },
      ],
      workerTimeoutMs,
    )
    assert.equal(probe.main, 2)
    assert(probe.events.includes('tool/result'))
    const reply = adapter.main.at(-1).messages.find(m => m.role === 'tool' && m.toolCallId === id)
    assert(reply && !reply.isError, 'OPS file read failed in the PTC runtime')
    assert(reply.content.some(c => c.type === 'text' && c.text.includes('desktop-product-telemetry')))
    opsReads++
  }
  const first = await send('请检查本地模拟会话。')
  assert.equal(first.main, 1)
  assert(first.events.includes('assistant/message'))
  if (preset === 'ops-ptc') await checkOps()
  const invalid = {
    code: 'INVALID_REQUEST',
    message:
      "400: Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got 1 instead.",
    status: 400,
  }
  const denied = await send('模拟过低输出预算', [invalid, invalid, invalid])
  assert.equal(denied.main, 1)
  assert.equal(denied.summary, 0)
  const bad = { code: 'INVALID_REQUEST', message: 'unsupported parameter test', status: 400 }
  const stopped = await send('参数测试', [bad, bad, bad])
  assert.equal(stopped.main, 1)
  const flood = { code: 'RATE_LIMIT', message: '限流', status: 429, providerRetryAfterMs: 15 }
  const rate = await send('限流测试', [flood, flood, flood, flood])
  assert.equal(rate.main, 3)
  const deadline = { code: 'PROVIDER_ERROR', message: '504 Gateway Timeout', status: 504 }
  const gateway = await send('网关测试', [deadline, deadline, deadline, deadline])
  assert.equal(gateway.main, 3)
  const tooBig = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 413, message: '413 Payload Too Large' }
  const off = await send('模拟按字节拒绝 ' + 'gateway '.repeat(1200), [tooBig, tooBig])
  assert.equal(off.main, 1)
  assert.equal(off.summary, 0)
  await api.saveSettings(agent, 'session', { compactOnPayloadTooLarge: true })
  const paid = await send('仅重试一次', [tooBig, tooBig, tooBig])
  assert.equal(paid.main, 2)
  assert.equal(paid.events.filter(t => t === 'compaction/start').length, 1)
  assert(paid.summary > 0)
  const status = api.getStatus(agent)
  assert.equal(status.last.reason, 'payload')
  assert(status.last.after < status.last.before)
  assert(status.payloadCooldownUntil > Date.now())
  const cooled = await send('继续', [tooBig, tooBig])
  assert.equal(cooled.main, 1)
  assert.equal(cooled.summary, 0)
  await api.saveSettings(agent, 'session', null)
  const overflow = { code: 'CONTEXT_WINDOW_EXCEEDED', message: '400 context_too_large', status: 400 }
  const initial = s.surface.nodes[0]
  s.append(
    'user/message',
    createUserMessage({
      content: [{ type: 'text', text: 'preceding work '.repeat(800) }],
      source: { kind: 'user' },
    }),
    { surfaceOp: 'append' },
  )
  const out = await send('用户指令保留 ' + 'ab cd ef '.repeat(1500), [overflow])
  assert.equal(out.main, 2)
  assert(out.summary > 0)
  assert(out.events.includes('assistant/message'))
  const rebuilt = s.eventAt(s.surface.nodes[0])
  assert.equal(rebuilt.type, 'system/message')
  assert(rebuilt.seq > initial && s.eventAt(initial).type === 'system/message')
  assert.equal(rebuilt.data.message.source.kind, 'system-prompt')
  const sections = rebuilt.data.message.source.sections.map(x => x.name)
  assert.equal(new Set(sections).size, sections.length)
  if (s.eventAt(initial).data.message.source.sections.length) assert(sections.length)
  assert(out.events.indexOf('system/message') > out.events.indexOf('compaction/end'))
  assert(adapter.main.at(-1).messages.some(m => m.role === 'system'))
  if (profile === 'sdk-minimal')
    assert(
      adapter.main
        .at(-1)
        .messages.some(
          m => m.role === 'system' && m.content.some(c => c.text?.includes('Local SDK test marker')),
        ),
    )
  assert(
    adapter.main
      .at(-1)
      .messages.some(m => m.content.some(c => c.type === 'text' && c.text.includes('用户指令保留'))),
  )
  assert(adapter.main.at(-1).tools?.length > 0)
  assert(!adapter.calls.some(m => m.tools?.length))
  if (preset === 'ops-ptc') await checkOps()
  const size = api.getStatus(agent).total
  for (let n = 0; n < 18; n++)
    s.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'local data '.repeat(1800) }],
        source: { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )
  const prevent = await send('最后一步，只做本地验证')
  assert(prevent.summary > 0)
  assert.equal(prevent.main, 1)
  assert(prevent.events.includes('assistant/message'))
  assert(api.getStatus(agent).total < size + 50000)
  // A smaller target from another provider is a routing decision for the next
  // conversation, not an implicit override of the previous summarization route.
  for (let n = 0; n < 12; n++)
    s.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'switch budget '.repeat(1450) }],
        source: { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )
  const previous = s.requestHeader().config
  agent.model.select({ provider: 'mock2', model: 'small', reasoningEffort: 'high' })
  const original = s.surface.nodes.slice()
  adapter.summaryFailure = { code: 'INVALID_REQUEST', status: 400, message: 'parameter not supported' }
  const closed = await send('先检查模型切换失败')
  assert.equal(closed.main, 0)
  assert.equal(closed.end, 'error')
  assert.equal(closed.code, 'MODEL_SWITCH_COMPACTION_FAILED')
  assert.deepEqual(s.surface.nodes, original)
  assert.deepEqual(s.requestHeader().config, previous)
  adapter.summaryFailure = undefined
  const callsBefore = adapter.calls.length
  const switched = await send('恢复切换')
  // rc.4 restores the unconsumed prompt when pre-step fails. A new follow-up
  // wakes both in FIFO order. Prove that they are distinct, not a retry.
  assert.equal(switched.main, 2)
  const latest = adapter.main.slice(-2).map(q =>
    q.messages
      .filter(m => m.role === 'user')
      .flatMap(m => m.content)
      .filter(b => b.type === 'text' && ['先检查模型切换失败', '恢复切换'].includes(b.text))
      .map(b => b.text),
  )
  assert.deepEqual(latest, [['先检查模型切换失败'], ['先检查模型切换失败', '恢复切换']])
  assert.equal(switched.events.filter(t => t === 'assistant/message').length, 2)
  assert(!switched.events.includes('assistant/attempt'))
  assert(switched.summary > 0)
  assert(
    adapter.calls
      .slice(callsBefore)
      .every(q => q.provider === previous.provider && q.model === previous.model),
  )
  assert.equal(adapter.main.at(-1).provider, 'mock2')
  assert.equal(adapter.main.at(-1).model, 'small')
  assert.equal(api.getStatus(agent).last.target, Math.floor(65536 * 0.2))
  assert(!s.snapshotEvents().some(e => e.type.startsWith('llm/retry')))
  console.error('[loop-ok]', JSON.stringify({ turns, opsReads }))
}
