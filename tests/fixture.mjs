import { detached } from '../lib/core.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { Context } from '@deepseek-ai/cordis'
export function add(s, text) {
  return s.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
    { surfaceOp: 'append' },
  )
}
export function fixture(run = async () => {}, id = 'case-1') {
  const s = detached(SessionId(id))
  const route = Object.freeze({ provider: 'a', model: 'chat', reasoningEffort: 'low' })
  const agent = {
    id: s.id,
    session: s,
    options: {},
    model: { current: () => route },
    status: 'idle',
    runMaintenance: f => f(new AbortController().signal),
  }
  for (let i = 0; i < 12; i++) add(s, '目标 ' + i + '\n' + 'cross check '.repeat(900))
  add(s, '最近的人类请求')
  const requests = []
  const llm = {
    async resolveModelInfo(provider, model) {
      return {
        provider,
        id: model,
        name: model,
        context: { contextWindow: model === 'smallChat' ? 35000 : 128000 },
        reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
      }
    },
    async *stream(req) {
      requests.push(req)
      await run(req)
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '已完成测试，尚未发布。' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const meter = new TokenMeter(new Context())
  return { agent, s, meter, requests, host: { llm, tokenMeter: meter, sessions: { flush: async () => {} } } }
}
