import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'
import type { LlmRuntime, Message, LlmFailure, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type { EpochHeader, Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { setTimeout as delay } from 'node:timers/promises'
import { commit, inspect, planFor, select } from './native.js'
import { makePlan } from './history.js'
import { summarize, issueOf, abortable, type Progress, type SummaryUsage } from './summary.js'
import { type Settings, type Overrides, type Route } from './settings.js'
import { Store, type Scope } from './store.js'

interface Host {
  llm: Pick<LlmRuntime, 'stream' | 'resolveModelInfo'>
  tokenMeter: TokenMeter
  sessions: { flush: (session: Session) => Promise<boolean | void> }
}
interface Job {
  stop: AbortController
  progress?: Progress
  done?: Promise<unknown>
}
type Reason = 'manual' | 'pressure' | 'overflow' | 'budget' | 'payload' | 'region'
interface Options {
  reason?: Reason
  automatic?: boolean
  signal?: AbortSignal
  commandId?: CommandId
  selection?: ModelSelection
  pending?: number
  range?: { start: SessionSeq; end: SessionSeq }
}
export interface Report {
  reason: Reason
  before: number
  after: number
  floor: number
  target: number
  met: boolean
  calls: number
  retries: number
  usage?: SummaryUsage
  parts: number
  removed: number
  sdkSkipped: number
  route: Route
  time: number
}
export interface Success extends Report {
  result: CompactionResult
}
export type Recovery = 'retry' | 'stop' | 'pass'
interface Gate {
  main: ModelSelection
  original: ModelSelection
  window: number
  reserve: number
  policy: Settings
  pressureChecked: boolean
}
class MissingWindow extends Error {}
export class CompactCancelled extends Error {}
const fresh = () => new AbortController().signal

// Match DSH's model-selection projection. The last adapter default is not a user choice.
function recorded(header: EpochHeader): ModelSelection {
  const { provider, model, reasoningEffort } = header.config
  return header.adapterDefaults?.reasoningEffort ? { provider, model } : { provider, model, reasoningEffort }
}
export function current(agent: Agent): ModelSelection {
  const header = agent.session.requestHeader()
  const model = agent.model.current() ?? (header ? recorded(header) : agent.options)
  if (!model.provider || !model.model) throw Error('当前会话尚未选择模型')
  return { provider: model.provider, model: model.model, reasoningEffort: model.reasoningEffort }
}
export function summaryDefault(agent: Agent, target: ModelSelection = current(agent)): ModelSelection {
  const header = agent.session.requestHeader()
  return header && header.config.provider !== target.provider ? recorded(header) : target
}
function chosen(s: Settings, main: ModelSelection): Route {
  const effort = s.followEffort === 'default' ? undefined : (s.followEffort ?? main.reasoningEffort)
  const route = s.route ?? {
    provider: main.provider,
    model: main.model,
    ...(effort ? { effort } : {}),
  }
  if (route.provider !== main.provider && !s.allowCrossProvider)
    throw Error('跨服务商压缩需要显式允许，历史尚未发送')
  return route
}
function checkEffort(route: Route, info: LlmResolvedModelInfo) {
  if (route.effort && !info.reasoning?.efforts.some(x => x.id === route.effort))
    throw Error('模型不支持所选思考强度 ' + route.effort)
}
function routeHeader(agent: Agent, model: ModelSelection): EpochHeader {
  const header = agent.session.requestHeader()
  if (
    header &&
    header.config.provider === model.provider &&
    header.config.model === model.model &&
    recorded(header).reasoningEffort === model.reasoningEffort
  )
    return header
  return {
    config: { ...model, ...(agent.options.maxTokens ? { maxTokens: agent.options.maxTokens } : {}) },
    ...(header?.tools ? { tools: header.tools } : {}),
  }
}
function category(pct: number, s: Settings) {
  return pct >= s.critical
    ? 'critical'
    : pct >= s.urgent
      ? 'urgent'
      : pct >= s.trigger
        ? 'trigger'
        : pct >= s.warn
          ? 'warn'
          : 'normal'
}
export class Controller {
  private jobs = new Map<Session, Job>()
  private reports = new WeakMap<Session, Report>()
  private warnings = new WeakMap<Session, string>()
  private recoveries = new WeakMap<Session, { reduced: boolean; waits: number; payloadRetry?: string }>()
  // An idle event or "continue" can recreate an Agent. Keep only failed
  // destinations here, outside the per-step retry counter.
  private cooldowns = new Map<string, number>()
  private destination(agent: Agent, main: ModelSelection) {
    return JSON.stringify([agent.id, main.provider, main.model])
  }
  private coolDown(key: string) {
    const now = Date.now()
    for (const [k, until] of this.cooldowns) if (until <= now) this.cooldowns.delete(k)
    this.cooldowns.set(key, now + 300_000)
    return 'stop' as const
  }
  private gates = new WeakMap<Session, Gate>()
  private lifetime = new AbortController()
  private closed = false
  constructor(
    private host: Host,
    private store: Store,
  ) {}
  globalSettings() {
    return this.store.global()
  }
  getSettings(agent: Agent, once: Overrides = {}) {
    return this.store.get(agent.id, once)
  }
  async saveSettings(agent: Agent, scope: Scope, input: Overrides | null) {
    const { result } = this.store.prospective(agent.id, scope, input)
    if (result.route && input?.allowCrossProvider === false && input.route === undefined) {
      // Removing consent must work even when the old provider is gone.
      if (result.route.provider !== summaryDefault(agent).provider) input = { ...input, route: null }
    } else if (input?.route || input?.followEffort) {
      const route = chosen(result, summaryDefault(agent))
      checkEffort(route, await this.host.llm.resolveModelInfo(route.provider, route.model))
      const latest = this.store.prospective(agent.id, scope, input).result
      if (JSON.stringify(result) !== JSON.stringify(latest)) throw Error('设置已变更，请重新读取后再保存')
    }
    this.store.save(agent.id, scope, input)
    return this.getSettings(agent)
  }
  getStatus(agent: Agent) {
    const job = this.jobs.get(agent.session)
    const main = current(agent)
    const until = this.cooldowns.get(this.destination(agent, main)) ?? 0
    const payloadCooldownUntil = until > Date.now() ? until : undefined
    return {
      payloadCooldownUntil,
      ...this.store.describe(agent.id),
      running: !!job,
      progress: job?.progress,
      main,
      summaryDefault: summaryDefault(agent, main),
      ...inspect(agent.session, this.host.tokenMeter, routeHeader(agent, main)),
      last: this.reports.get(agent.session),
      warning:
        [
          this.warnings.get(agent.session),
          payloadCooldownUntil ? '413 自动恢复失败，冷却中。请检查请求体、附件和网关限制' : '',
        ]
          .filter(Boolean)
          .join('。') || undefined,
    }
  }
  private async budget(agent: Agent, s: Settings, main: ModelSelection, signal: AbortSignal, pending = 0) {
    signal.throwIfAborted()
    const header = routeHeader(agent, main)
    const info = await abortable(this.host.llm.resolveModelInfo(main.provider, main.model, signal), signal)
    const window = info.context?.contextWindow
    if (!window || window <= 0) throw new MissingWindow('当前模型未声明窗口大小，无法计算安全压缩范围')
    const m = this.host.tokenMeter.measure(agent.session, header)
    const reserve = header.config.maxTokens ?? info.defaultMaxTokens ?? Math.min(8192, Math.floor(window / 8))
    if (reserve >= window) throw Error('输出上限占满模型窗口，请检查 DSH 模型配置')
    const percent = (100 * (m.totalTokens + pending)) / (window - reserve)
    return { window, reserve, pending, percent, level: category(percent, s), m, info }
  }
  async usage(agent: Agent) {
    const s = this.getSettings(agent)
    const { window, reserve, level, percent } = await this.budget(agent, s, current(agent), fresh())
    const u = this.getStatus(agent)
    const notes =
      level === 'normal'
        ? [u.warning]
        : [
            u.warning ?? '当前输入预算已占 ' + percent.toFixed(1) + '%',
            u.sdkUpdates > 1 && u.sdk > window * 0.1
              ? '检测到 ' + u.sdkUpdates + ' 份 SDK 说明，占窗口 ' + ((100 * u.sdk) / window).toFixed(1) + '%'
              : '',
            u.tool > window * 0.35 ? '工具结果占用超过窗口的 35%' : '',
            u.schemas > window * 0.15 ? '工具定义占用超过窗口的 15%' : '',
            u.system > window * 0.25 ? '系统提示较长，请关注可压缩下限' : '',
          ]
    return { ...u, window, reserve, level, percent, warning: notes.filter(Boolean).join('。') || undefined }
  }
  private async prepare(agent: Agent, once: Overrides, options: Options, signal: AbortSignal) {
    const main = options.selection ?? current(agent)
    const saved = this.getSettings(agent, once)
    // During a switch summarize on the previous conversational provider unless explicitly pinned.
    const from =
      (options.automatic ? this.gates.get(agent.session)?.original : undefined) ?? summaryDefault(agent, main)
    const route = chosen(saved, from)
    const s = { ...saved, route }
    const separate = route.provider !== main.provider || route.model !== main.model
    const summaryInfo = separate
      ? await abortable(this.host.llm.resolveModelInfo(route.provider, route.model, signal), signal)
      : undefined
    // Measure only after asynchronous discovery, so the span and its revision agree.
    const budget = await this.budget(agent, s, main, signal, options.pending)
    const info = summaryInfo ?? budget.info
    checkEffort(route, info)
    const m = budget.m
    const span = select(agent.session, m, s, budget.window, this.host.tokenMeter, options.range)
    const floor = span?.floor ?? m.totalTokens
    if (
      options.reason === 'pressure' &&
      floor + budget.pending >= ((budget.window - budget.reserve) * s.critical) / 100
    )
      throw Error('即使压缩到最小仍无法腾出安全空间，请缩短输入或选择更大窗口。未调用摘要模型')
    const plan = span ? planFor(agent.session, span, s, info) : makePlan([], s, info)
    const target = Math.floor((budget.window * s.target) / 100)
    const preview = {
      route,
      before: m.totalTokens,
      window: budget.window,
      parts: span ? plan.parts.length : 0,
      callsMin: span ? plan.parts.length + Number(s.deep || plan.parts.length > 1) : 0,
      inputEstimate: span ? plan.inputEstimate : 0,
      floor,
      target,
      possible: !!span && floor < target,
      from: span?.start,
      to: span?.end,
      removed: span?.seqs.length ?? 0,
      sdkSkipped: plan.sdkSkipped,
      outputLimit: plan.maxTokens,
      budget: plan.budget,
    }
    return { s, plan, span, preview, main }
  }
  async preview(agent: Agent, once: Overrides = {}, signal = fresh()) {
    return (await this.prepare(agent, once, {}, signal)).preview
  }
  cancel(agent: Agent) {
    const job = this.jobs.get(agent.session)
    if (!job) return false
    job.stop.abort(new CompactCancelled('压缩已取消'))
    return true
  }
  async close() {
    this.closed = true
    this.lifetime.abort(new Error('插件已卸载'))
    const jobs = Array.from(this.jobs.values())
    for (const x of jobs) x.stop.abort(new Error('插件已卸载'))
    await Promise.allSettled(jobs.map(x => x.done))
  }
  async compact(agent: Agent, once: Overrides = {}, options: Options = {}): Promise<Success | null> {
    const session = agent.session
    if (this.closed) throw Error('压缩服务已关闭')
    if (this.jobs.has(session)) throw Error('该会话正在压缩')
    const job: Job = { stop: new AbortController() }
    this.jobs.set(session, job)
    const execute = async (lifetime: AbortSignal) => {
      const signal = AbortSignal.any([lifetime, job.stop.signal, options.signal ?? fresh()])
      const { s, plan, span, preview, main } = await this.prepare(agent, once, options, signal)
      signal.throwIfAborted()
      if (!span) return null
      let calls = 0,
        retries = 0
      let usage: SummaryUsage | undefined
      const result = await commit({
        agent,
        session,
        signal,
        meter: this.host.tokenMeter,
        span,
        automatic: options.automatic,
        sourceCommandId: options.commandId,
        flush: async () => {
          await this.host.sessions.flush(session)
        },
        generate: async () => {
          const out = await summarize({
            llm: this.host.llm,
            plan,
            settings: s,
            failFast: options.reason === 'payload',
            sessionId: session.id,
            signal,
            progress: p => {
              job.progress = p
            },
          })
          calls = out.calls
          retries = out.retries
          usage = out.usage
          return {
            text: out.text,
            provider: plan.route.provider,
            model: plan.route.model,
            maxTokens: plan.maxTokens,
          }
        },
      })
      const after = this.host.tokenMeter.measure(session, routeHeader(agent, main)).totalTokens
      const { before, target, floor, parts, removed, sdkSkipped, route } = preview
      const report: Report = {
        reason: options.reason ?? (options.range ? 'region' : options.automatic ? 'overflow' : 'manual'),
        before,
        after,
        target,
        floor,
        parts,
        removed,
        sdkSkipped,
        route,
        met: after <= target,
        calls,
        retries,
        ...(usage ? { usage } : {}),
        time: Date.now(),
      }
      this.reports.set(session, report)
      this.warnings.delete(session)
      return { ...report, result }
    }
    try {
      const task = options.automatic ? execute(fresh()) : agent.runMaintenance(execute)
      job.done = task
      return await task
    } catch (error) {
      if (job.stop.signal.aborted) throw job.stop.signal.reason
      const cause = error instanceof Error ? error.cause : undefined
      throw cause instanceof Error ? cause : error
    } finally {
      this.jobs.delete(session)
    }
  }
  async preStep(agent: Agent, selection: ModelSelection, messages: readonly Message[], signal: AbortSignal) {
    this.gates.delete(agent.session)
    const s = this.getSettings(agent)
    if (!s.auto) return
    const pending = messages.reduce((n, m) => n + this.host.tokenMeter.estimateMessage(m), 0)
    const budget = await this.budget(agent, s, selection, signal, pending).catch(e => {
      if (!(e instanceof MissingWindow)) throw e
      this.warnings.set(agent.session, e.message)
    })
    if (!budget) return
    const { level, percent } = budget
    this.gates.set(agent.session, {
      main: selection,
      original: summaryDefault(agent, selection),
      window: budget.window,
      reserve: budget.reserve,
      policy: s,
      pressureChecked: percent >= s.trigger,
    })
    if (level === 'normal') {
      this.warnings.delete(agent.session)
      return
    }
    const warning = '预计使用输入预算的 ' + percent.toFixed(1) + '%'
    this.warnings.set(agent.session, warning)
    if (level === 'warn') return
    const result = await this.compact(
      agent,
      { deep: s.deep || level === 'urgent' || level === 'critical' },
      { automatic: true, selection, signal, pending, reason: 'pressure' },
    )
    if (
      !result ||
      result.after >= result.before ||
      result.after + pending >= ((budget.window - budget.reserve) * s.critical) / 100
    ) {
      if (
        level === 'critical' ||
        (result?.after !== undefined && result.after + pending >= budget.window - budget.reserve)
      ) {
        throw Error('无法为当前请求腾出安全空间，请缩短输入、选择更大窗口或使用离线救援')
      }
    }
    return result
  }
  /** Explicitly invalid caps cannot be repaired by compacting history. */
  validateRequest(agent: Agent, request: { maxTokens?: number }) {
    if (request.maxTokens !== undefined && request.maxTokens < 16)
      throw Error('主会话输出上限低于 16，请调整模型输出设置。未发送请求')
    const gate = this.gates.get(agent.session)
    if (gate && request.maxTokens !== undefined) {
      if (request.maxTokens >= gate.window) throw Error('预留输出预算超过模型窗口')
      gate.reserve = request.maxTokens
    }
  }
  /** The loop writes fresh system updates, runtime context and tool schemas AFTER
   * pre-step. Check the actual immutable request before it reaches an adapter. */
  checkReady(agent: Agent, actualMaxTokens?: number): LlmFailure | undefined {
    const gate = this.gates.get(agent.session)
    if (!gate) return
    const { policy: s, window } = gate
    const reserve = actualMaxTokens ?? gate.reserve
    if (reserve < 16 || reserve >= window)
      return { code: 'INVALID_REQUEST', message: '主请求输出预算无效。请设置至少 16 token，且小于模型窗口' }
    const m = this.host.tokenMeter.measure(agent.session)
    const pct = (100 * m.totalTokens) / (window - reserve)
    if (pct >= s.warn) this.warnings.set(agent.session, '实际输入预算占用 ' + pct.toFixed(1) + '%')
    if (pct >= s.critical || (!gate.pressureChecked && pct >= s.trigger)) {
      gate.pressureChecked = true
      return {
        code: 'CONTEXT_WINDOW_EXCEEDED',
        message: '本地拦截，包含新增系统或工具说明后已占输入预算 ' + pct.toFixed(1) + '%',
      }
    }
  }
  reset(agent: Agent) {
    this.resetRecovery(agent.session)
    this.gates.delete(agent.session)
  }
  resetRecovery(session: Session) {
    this.recoveries.delete(session)
  }
  async requestError(agent: Agent, failure: LlmFailure, signal: AbortSignal): Promise<Recovery> {
    if (failure.code === 'IMAGE_OFFLOAD_REQUIRED') return 'pass'
    const state = this.recoveries.get(agent.session) ?? { reduced: false, waits: 0 }
    if (state.payloadRetry) return this.coolDown(state.payloadRetry)
    const issue = issueOf(failure)
    if (issue === 'other') return 'pass'
    const settings = this.getSettings(agent)
    if (issue === 'payload' && !settings.compactOnPayloadTooLarge) return 'stop'
    if (issue === 'unsupported' || issue === 'invalid' || issue === 'truncated' || !settings.auto)
      return 'stop'
    this.recoveries.set(agent.session, state)
    if (issue === 'rate' || issue === 'timeout') {
      if (state.waits >= 2) return 'stop'
      const wait =
        issue === 'rate' && failure.providerRetryAfterMs !== undefined
          ? failure.providerRetryAfterMs
          : (issue === 'rate' ? 1000 : 500) * 2 ** state.waits
      if (!Number.isFinite(wait) || wait < 0 || wait > 120000) return 'stop'
      state.waits++
      await delay(Math.max(1, wait), undefined, { signal: AbortSignal.any([signal, this.lifetime.signal]) })
      return 'retry'
    }
    if (state.reduced) return 'stop'
    state.reduced = true
    const gate = this.gates.get(agent.session)
    const selection = gate?.main ?? current(agent)
    if (issue === 'payload') {
      const key = this.destination(agent, selection)
      if (gate?.pressureChecked || (this.cooldowns.get(key) ?? 0) > Date.now()) return 'stop'
      try {
        const result = await this.compact(agent, {}, { automatic: true, signal, selection, reason: issue })
        if (!result) return 'stop'
        if (gate) gate.pressureChecked = true
        if (result.after >= result.before) return this.coolDown(key)
        state.payloadRetry = key
        return 'retry'
      } catch {
        signal.throwIfAborted()
        return this.coolDown(key)
      }
    }
    if (issue === 'budget') {
      const s = settings
      const b = await this.budget(agent, s, selection, signal)
      if (b.percent < s.warn || (agent.session.requestHeader()?.config.maxTokens ?? 16) < 16) return 'stop'
    }
    const r = await this.compact(agent, { deep: true }, { automatic: true, signal, selection, reason: issue })
    if (gate) gate.pressureChecked = true
    return r && r.after < r.before ? 'retry' : 'stop'
  }
}
