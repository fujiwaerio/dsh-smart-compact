import { LlmAdapter, createUserMessage, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'

class Local extends LlmAdapter {
  calls = []
  main = []
  queue = []
  providerRetryPolicy() {
    return { mode: 'always', initialDelayMs: 10, maxDelayMs: 100, jitterRatio: 0 }
  }
  async listModels(provider) {
    return ['chat', 'demo/summary'].map(id => ({ id, provider, name: id }))
  }
  async resolveModel(provider, id) {
    const efforts = (id === 'chat' ? ['low', 'high'] : ['medium', 'high', 'max']).map(id => ({
      id,
      name: id,
    }))
    return {
      provider,
      id,
      name: id,
      reasoning: { efforts },
      context: { contextWindow: id === 'small' ? 65536 : 128000 },
      defaultMaxTokens: 4096,
    }
  }
  async *stream(q) {
    if (isAgentLoopRequest(q)) {
      this.main.push(q)
      const response = this.queue.shift()
      if (response?.type === 'tool-call') {
        yield { type: 'block-end', index: 0, block: response }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (response) {
        yield { type: 'finish', reason: { kind: 'error', failure: response } }
        return
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '模拟完成。' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (q.purpose !== 'compaction') throw Error('unplanned external request')
    this.calls.push(q)
    if (this.hold) {
      await new Promise(resolve => {
        if (q.signal.aborted) resolve()
        else q.signal.addEventListener('abort', resolve, { once: true })
      })
      return
    }
    if (this.summaryFailure) {
      yield { type: 'finish', reason: { kind: 'error', failure: this.summaryFailure } }
      return
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '已完成离线验证，等待下一步。' } }
    yield { type: 'usage', usage: { inputTokens: 27, outputTokens: 5, cacheReadTokens: 7 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
export async function exercise(ctx, { profile, enabled, gui, dir, root, mode }) {
  const adapter = new Local()
  const release = ctx.llm.registerAdapter(['mock', 'mock2'], adapter)
  const sessionId = SessionId('session-' + randomUUID())
  const preset = gui
    ? (await ctx.agentPresets.list()).some(x => x.id === 'ops-ptc')
      ? 'ops-ptc'
      : 'standard'
    : undefined
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd: dir, ...(preset ? { agentPreset: preset } : {}) },
    agentOptions: { provider: 'mock', model: 'chat', reasoningEffort: 'low' },
    setup: async scope => {
      if (preset) await ctx.agentPresets.mount(scope, preset)
    },
  })
  try {
    const { agent } = handle
    const commands = ctx.get('commands')
    if (commands) {
      assert.equal(commands.list(agent).filter(c => c.name === 'compact').length, 1)
      assert.equal(!!commands.find(agent, 'compact').description.includes('分段压缩'), enabled)
    }
    if (!enabled) return
    const api = ctx.smartCompact
    if (mode === 'loop') {
      const { runLoop } = await import('./loop.mjs')
      return await runLoop({ agent, adapter, api, profile, preset })
    }
    const command = async line => {
      const r = commands
        ? (await commands.execute(agent, line, [], new AbortController().signal))?.result
        : await api.execute(agent, line)
      assert.equal(r?.kind, 'success', r?.text)
      return r
    }
    const add = text =>
      agent.session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
    for (let n = 0; n < 12; n++) add('模拟历史 #' + n + ' ' + 'progress '.repeat(1200))
    add('请保留这一条新消息')
    if (gui && mode === 'browser') {
      const space = await ctx.workspaceRegistry.create(dir, '隔离工作区')
      ctx.sessionTitle.rename(agent.session, '本地压缩测试')
      await space.attachSession(sessionId)
    }
    await ctx.sessions.flush(agent.session)
    const before = api.getStatus(agent)
    const preview = await command('/compact --preview --model mock/demo/summary --effort high')
    assert.match(preview.text, /mock\/demo\/summary/)
    assert.equal(adapter.calls.length, 0)
    if (gui && mode === 'browser') {
      const { browserTest } = await import('./browser.mjs')
      await browserTest(ctx, { dir, root, sessionId, adapter, profile })
    } else {
      await command('/compact --deep --model mock/demo/summary --effort high')
    }
    const after = api.getStatus(agent)
    assert.deepEqual(after.main, before.main)
    assert(after.total < before.total)
    assert(adapter.calls.length)
    assert(
      adapter.calls.every(
        q =>
          q.model === 'demo/summary' &&
          q.reasoningEffort === 'high' &&
          q.provider === 'mock' &&
          q.purpose === 'compaction' &&
          q.maxTokens >= 16 &&
          !q.tools?.length,
      ),
    )
    assert.equal(after.last.calls, adapter.calls.length)
    assert.equal(after.last.usage.samples, adapter.calls.length)
    assert.equal(after.last.usage.cacheReadTokens, adapter.calls.length * 7)
    assert.equal(after.last.usage.cacheWriteTokens, undefined)
    await command('/compact --status')
    console.error(
      '[exercise]',
      JSON.stringify({
        profile,
        route: after.last.route,
        before: before.total,
        after: after.total,
        calls: adapter.calls.length,
      }),
    )
  } finally {
    await handle.dispose()
    release()
  }
}
