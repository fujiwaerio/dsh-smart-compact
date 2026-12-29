import { BasicCompactionEngine, type BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import type { CompactionTrigger } from '@deepseek-ai/dsh-compaction'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import type { Context, Events } from '@deepseek-ai/cordis'
import { LlmError, type LlmFailure, type FinishReason } from '@deepseek-ai/dsh-llm'
import { errorText } from './command.js'
import { current, type Controller } from './controller.js'
import type {} from './index.js'

// The event name and native transaction are compiled from the same pinned host.
declare const DSH_REQUEST_EVENT: Extract<keyof Events, 'agent/request-error' | 'agent/request-finish'>
type Attempt = { agent: Agent; signal: AbortSignal } & ({ failure: LlmFailure } | { reason: FinishReason })

/** Use DSH's service, lifetime and native transaction; replace only its policies. */
export default class SmartEngine extends BasicCompactionEngine {
  static override inject = [...BasicCompactionEngine.inject, 'smartCompact']
  readonly smart = true
  private readonly api: Controller
  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    // Avoid the built-in "warn and continue" and duplicate retries on the same scope.
    super(ctx, { ...config, auto: false })
    const api = (this.api = ctx.smartCompact.controller)
    if (config.auto === false) return
    ctx.on(
      'agent/pre-step',
      async ({ agent, modelSelection, signal }, next) => {
        const decision = await next()
        if (decision.kind === 'enter' && !signal.aborted) {
          const target = modelSelection ?? current(agent)
          const previous = agent.session.requestHeader()?.config
          try {
            await api.preStep(agent, target, decision.messages, signal)
          } catch (e) {
            signal.throwIfAborted()
            if (previous && (previous.provider !== target.provider || previous.model !== target.model))
              throw new LlmError(
                '切换到 ' +
                  target.provider +
                  '/' +
                  target.model +
                  ' 前压缩失败。' +
                  errorText(e) +
                  '。已保留原请求模型，请检查压缩设置或使用离线救援。',
                'MODEL_SWITCH_COMPACTION_FAILED',
                { cause: e },
              )
            throw e
          }
        }
        return decision
      },
      { prepend: true },
    )
    ctx.on(
      'agent/request',
      async ({ agent }, next) => {
        const config = await next()
        api.validateRequest(agent, config)
        return config
      },
      { prepend: true },
    )
    ctx.on(
      DSH_REQUEST_EVENT,
      async (attempt: Attempt, next) => {
        const { agent, signal } = attempt
        if (signal.aborted) return
        // 0.4 also reports successful replies and partial output. Preserve those
        // replies. Discarding one to resend would charge for a second completion.
        const reason = 'reason' in attempt ? attempt.reason : undefined
        const failure =
          'failure' in attempt
            ? attempt.failure
            : reason?.kind === 'error' || reason?.kind === 'aborted'
              ? reason.failure
              : undefined
        if (!failure) return next()
        const decision = await api.requestError(agent, failure, signal)
        if (decision === 'pass') return next()
        if (decision === 'retry') return { kind: 'retry' }
        return undefined
      },
      { prepend: true },
    )
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') api.reset(agent)
    })
  }
  override async compactIfNeeded(agent: Agent, trigger: CompactionTrigger, signal: AbortSignal) {
    const r =
      trigger === 'pressure'
        ? await this.api.preStep(agent, current(agent), [], signal)
        : await this.api.compact(agent, { deep: true }, { automatic: true, signal })
    return r?.result ?? null
  }
  override async compactNow(agent: Agent, signal: AbortSignal, sourceCommandId?: CommandId) {
    return (await this.api.compact(agent, {}, { signal, commandId: sourceCommandId }))?.result ?? null
  }
  override async compactRegion(start: SessionSeq, end: SessionSeq, agent: Agent, signal?: AbortSignal) {
    const r = await this.api.compact(agent, {}, { automatic: true, signal, range: { start, end } })
    if (!r) throw Error('压缩范围无效或会拆开工具调用')
    return r.result
  }
}
