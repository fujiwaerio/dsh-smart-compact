import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { Controller, CompactCancelled } from './controller.js'
import { execute, errorText } from './command.js'
import { Store, type Scope } from './store.js'
import { token, validate, type Overrides } from './settings.js'
import { installPresetHook } from './registry.js'
export type { Report, Success } from './controller.js'
export type { Route, Settings, Overrides } from './settings.js'
export type { Scope } from './store.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    smartCompact: SmartCompact
  }
}
interface Config {
  directory?: string
  defaults?: Overrides
}
const apiPath = '/api/dsh-smart-compact'
export class SmartCompact extends Service {
  static inject = ['agents', 'sessions', 'tokenMeter', 'llm']
  static Config = z.object({ directory: z.string(), defaults: z.any() })
  readonly controller: Controller
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'smartCompact')
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const store = new Store(config.directory || join(home, 'smart-compact'), config.defaults ?? {})
    this.controller = new Controller(ctx, store)
    installPresetHook(ctx)
    const api = this.controller
    ctx.on(
      'session/event',
      (session, event) => {
        if (event.type === 'assistant/message') api.resetRecovery(session)
      },
      { global: true },
    )
    ctx.on(
      'llm/stream',
      async function* (options, next) {
        if (options.sessionId && isAgentLoopRequest(options)) {
          const agent = ctx.agents.get(options.sessionId)
          const failure = agent && api.checkReady(agent, options.maxTokens)
          if (failure) {
            yield { type: 'finish', reason: { kind: 'error', failure } }
            return
          }
        }
        yield* next()
      },
      { prepend: true },
    )
    ctx.effect(() => () => this.controller.close(), 'smart-compact: cancel and drain')
    ctx.inject(['connection'], scope => {
      scope.effect(
        () =>
          scope.connection.fetch.register({
            path: apiPath,
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: request => this.handle(request),
          }),
        'smart-compact: authenticated owner route',
      )
    })
  }
  preview(agent: Agent, options: Overrides = {}, signal?: AbortSignal) {
    return this.controller.preview(agent, options, signal)
  }
  compact(agent: Agent, options: Overrides = {}, signal?: AbortSignal) {
    return this.controller.compact(agent, options, { signal })
  }
  cancel(agent: Agent) {
    return this.controller.cancel(agent)
  }
  getStatus(agent: Agent) {
    return this.controller.getStatus(agent)
  }
  getSettings(agent: Agent) {
    return this.controller.getSettings(agent)
  }
  saveSettings(agent: Agent, scope: Scope, options: Overrides | null) {
    return this.controller.saveSettings(agent, scope, options)
  }
  /** Headless/SDK command surface without sending input to a conversational model. */
  execute(agent: Agent, line: string, signal = new AbortController().signal) {
    return execute(this.controller, { agent, rawInput: line.replace(/^\/compact(?:\s+|$)/, ''), signal })
  }

  private async dispatch(input: Record<string, unknown>, signal: AbortSignal) {
    const llm = this.ctx.llm
    signal.throwIfAborted()
    switch (input.action) {
      case 'providers':
        return llm.listProviders().map(({ id, name }) => ({ id, name }))
      case 'models':
        return (await llm.listModels(token(input.provider, 'provider'))).map(({ id, name }) => ({ id, name }))
      case 'efforts': {
        const info = await llm.resolveModelInfo(
          token(input.provider, 'provider'),
          token(input.model, 'model'),
          signal,
        )
        return {
          efforts: info.reasoning?.efforts ?? [],
          defaultEffort: info.reasoning?.defaultEffort,
          window: info.context?.contextWindow,
        }
      }
    }
    const agent = this.ctx.agents.get(SessionId(token(input.sessionId, '会话 ID')))
    if (!agent) throw Error('会话尚未激活，请打开会话后重试')
    if (agent.session.header.origin === 'subagent') throw Error('请在主会话中操作')
    const overrides = input.options === undefined ? {} : validate(input.options)
    switch (input.action) {
      case 'status':
        return this.controller.usage(agent)
      case 'settings':
        return input.scope === 'global' ? this.controller.globalSettings() : this.getSettings(agent)
      case 'save': {
        if (input.scope !== 'session' && input.scope !== 'global') throw Error('无效的设置范围')
        return this.saveSettings(agent, input.scope, input.reset === true ? null : overrides)
      }
      case 'preview':
        return this.preview(agent, overrides, signal)
      case 'compact': {
        const completed = await this.compact(agent, overrides, signal)
        if (!completed) return null
        // Native results carry the summary and source ids. Browser needs counters only.
        const { result: _, ...counters } = completed
        return counters
      }
      case 'cancel':
        return this.cancel(agent)
      default:
        throw Error('未知操作')
    }
  }
  async handle(request: Request) {
    const send = (value: unknown, status = 200) =>
      Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
    if (
      request.method !== 'POST' ||
      request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json'
    )
      return send({ error: '仅支持 JSON POST' }, 415)
    try {
      const raw = await request.text()
      if (raw.length > 16384) return send({ error: '请求过长' }, 413)
      const input = JSON.parse(raw)
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('无效请求')
      return send({ value: await this.dispatch(input, request.signal) })
    } catch (e) {
      if (e instanceof CompactCancelled) return send({ value: { cancelled: true } })
      return send({ error: errorText(e) }, 400)
    }
  }
}
export default SmartCompact
