import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { compactSurfaceRegion } from '@deepseek-ai/dsh-compaction-basic/src/region.ts'
import { createUserMessage, type Message, type LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { frameSummary } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import type { Session, SessionSeq, EpochHeader } from '@deepseek-ai/dsh-session'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { TokenMeter, TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import { makePlan, sdkIndexes, redact } from './history.js'
import type { Settings } from './settings.js'

export function inspect(session: Session, meter: TokenMeter, header?: EpochHeader) {
  const m = meter.measure(session, header)
  let system = 0,
    sdk = 0,
    tool = 0,
    ordinary = 0,
    sdkUpdates = 0
  let checkpoint:
    { seq: number; provider: string; model: string; shadowed: number; count: number } | undefined
  for (const { seq, tokens } of m.nodes) {
    const event = session.eventAt(seq)!
    if (event.type === 'system/message') {
      const msg = event.data.message
      const indexes = sdkIndexes(msg)
      if (indexes.size) sdkUpdates++
      const n = indexes.size
        ? Math.min(
            tokens,
            meter.estimateMessage({ ...msg, content: msg.content.filter((_, i) => indexes.has(i)) }),
          )
        : 0
      sdk += n
      system += tokens - n
    } else if (event.type === 'tool/result') tool += tokens
    else {
      ordinary += tokens
      if (event.type === 'user/message' && event.data.source?.kind === 'compact-checkpoint') {
        const source = event.sourceEventSeqs?.[1]
        const summary = source === undefined ? undefined : session.eventAt(source)
        if (summary?.type === 'compaction/summary' && (!checkpoint || checkpoint.seq < summary.seq)) {
          const { provider, model, shadowedTokenCount, shadowedSeqs } = summary.data
          checkpoint = {
            seq: summary.seq,
            provider,
            model,
            shadowed: shadowedTokenCount,
            count: shadowedSeqs.length,
          }
        }
      }
    }
  }
  const tools = header?.tools ?? session.requestHeader()?.tools
  const schemas = tools?.length ? Math.ceil(JSON.stringify(tools).length / 4) + 4 : 0
  return {
    system,
    sdk,
    sdkUpdates,
    tool,
    ordinary,
    schemas,
    checkpoint,
    total: m.totalTokens,
    surface: m.surfaceTokens,
    visible: m.nodes.length,
  }
}

export interface Span {
  start: SessionSeq
  end: SessionSeq
  seqs: SessionSeq[]
  /** Retained history plus the minimum native checkpoint and protected instruction. */
  floor: number
  tokens: number
  recent: string
  revision: number
}
function isHuman(session: Session, seq: SessionSeq) {
  const event = session.eventAt(seq)
  if (event?.type !== 'user/message') return false
  return event.data.source === undefined || ['user', 'user-question-reply'].includes(event.data.source.kind)
}
// Follow native checkpoint ancestry only, never unrelated events from a branch.
function latestInstruction(session: Session, nodes: readonly SessionSeq[]) {
  const pending = [...nodes]
  const seen = new Set<SessionSeq>()
  while (pending.length) {
    const seq = pending.pop()!
    if (seen.has(seq)) continue
    seen.add(seq)
    const e = session.eventAt(seq)
    if (e?.type !== 'user/message') continue
    if (e.data.source?.kind === 'compact-checkpoint') {
      for (const source of e.sourceEventSeqs?.slice(2) ?? []) if (source < seq) pending.push(source)
      continue
    }
    if (!isHuman(session, seq)) continue
    const text = redact(
      e.data.content
        .flatMap(b => {
          if (b.type === 'text') return [b.text]
          if (b.type === 'file' || b.type === 'image')
            return ['[' + b.type + ' ' + b.attachment.attachmentId + ']']
          return []
        })
        .join('\n'),
    )
    return text ? '\n\n最近一条用户指令（历史记录 #' + seq + '，已脱敏）\n' + text : ''
  }
  return ''
}
export function select(
  session: Session,
  m: TokenMeasurement,
  s: Settings,
  window: number,
  meter: TokenMeter,
  explicit?: { start: SessionSeq; end: SessionSeq },
): Span | null {
  const nodes = m.nodes
  if (!nodes.length) return null
  const offset = session.eventAt(nodes[0].seq)?.type === 'system/message' ? 1 : 0
  const start = explicit ? nodes.findIndex(n => n.seq === explicit.start) : offset
  const latest = nodes.findLast(n => isHuman(session, n.seq))?.seq
  let end = explicit ? nodes.findIndex(n => n.seq === explicit.end) : nodes.length - 1
  if (start < offset || end < start) return null
  if (!explicit) {
    // A system head, tools and provider usage drift cannot be removed by a checkpoint.
    const fixed = Math.max(0, m.totalTokens - m.surfaceTokens) + (offset ? nodes[0].tokens : 0)
    const room = Math.max(0, Math.floor((window * s.target) / 100) - fixed - s.maxTokens - 256)
    const keep = s.keepRecent ? Math.min(room, s.deep ? 8192 : 32768, Math.floor(m.surfaceTokens * 0.25)) : 0
    let tail = 0
    for (let i = nodes.length - 1; i > start; i--) {
      const { seq, tokens } = nodes[i]
      const e = session.eventAt(seq)
      // Never let a large stale SDK replacement pin the tail in place.
      if (s.trimSdk && e?.type === 'system/message' && sdkIndexes(e.data.message).size) break
      if (tail + tokens > keep && !(latest === seq && tail + tokens <= room && s.keepRecent)) break
      tail += tokens
      if (toolPairingBalancedBefore(session, seq)) end = i - 1
    }
    // Retain final user messages. If SDK updates follow, latestInstruction
    // keeps the text and attachment handles without pinning stale schemas.
    if (latest === nodes.at(-1)?.seq && end === nodes.length - 1) end--
    while (end >= start && !toolPairingBalancedAfter(session, nodes[end].seq)) end--
  }
  if (
    end < start ||
    !toolPairingBalancedBefore(session, nodes[start].seq) ||
    !toolPairingBalancedAfter(session, nodes[end].seq)
  )
    return null
  const region = nodes.slice(start, end + 1)
  const tokens = region.reduce((n, v) => n + v.tokens, 0)
  const seqs = region.map(n => n.seq)
  const first = session.eventAt(seqs[0])
  if (
    !explicit &&
    region.length === 1 &&
    first?.type === 'user/message' &&
    first.data.source?.kind === 'compact-checkpoint'
  )
    return null
  const recent = nodes.slice(end + 1).some(n => isHuman(session, n.seq))
    ? ''
    : latestInstruction(session, seqs)
  const minimum = meter.estimateMessage(
    createUserMessage({
      content: frameSummary([{ type: 'text', text: 'x' + recent }]),
      source: { kind: 'user' },
    }),
  )
  if (minimum >= tokens) return null
  return {
    start: nodes[start].seq,
    end: nodes[end].seq,
    seqs,
    tokens,
    floor: Math.max(0, m.totalTokens - tokens) + minimum,
    recent,
    revision: session.seq,
  }
}

export function planFor(
  session: Session,
  span: Span,
  s: Settings,
  info: Pick<LlmResolvedModelInfo, 'context' | 'reasoning'>,
) {
  const messages = span.seqs
    .map(seq => session.deriveEventMessage(session.eventAt(seq)!))
    .filter((message): message is Message => message !== null)
  return makePlan(messages, s, info)
}
export interface Generated {
  text: string
  provider: string
  model: string
  maxTokens?: number
}
interface Transaction {
  session: Session
  meter: TokenMeter
  agent?: Agent
  span: Span
  signal: AbortSignal
  generate: () => Promise<Generated>
  automatic?: boolean
  sourceCommandId?: CommandId
  flush?: () => Promise<void>
}
export async function commit(q: Transaction) {
  const { session, meter, span, signal } = q
  signal.throwIfAborted()
  if (session.seq !== span.revision) throw Error('历史已更新，请重新预览')
  const recent = span.recent
  const lastRevision = session.seq
  return compactSurfaceRegion(
    {
      meter,
      // 0.4 can quote recent dialogue and shorten tool outputs independently.
      // The plugin already protects the tail and splits redacted history.
      ...{ fileText: () => '[附件]', shorten: () => null },
      summarize: async () => {
        const result = await q.generate()
        signal.throwIfAborted()
        // In particular detect inbox edits, not just newly priced messages.
        if (
          session.seq !== lastRevision + 1 &&
          session
            .snapshotEvents(SessionLogOffset(lastRevision + 1))
            .some(e => e.type !== 'command/run' && e.type !== 'command/done')
        )
          throw Error('摘要期间会话发生变更，原文已保留')
        const body = redact(result.text.trim())
        if (!body) throw Error('摘要为空')
        return {
          provider: result.provider,
          model: result.model,
          ...(result.maxTokens !== undefined ? { maxTokens: result.maxTokens } : {}),
          summary: [{ type: 'text', text: body + recent }],
        }
      },
      recover: () => false,
    },
    session,
    span.start,
    span.end,
    q.agent ?? ({ session } as Agent),
    {
      owner: q.automatic ? 'current-turn' : null,
      stability: 'whole-surface',
      ...{
        quoteTokens: 0,
        quoteBeforeSummary: false,
        includeFailedToolCalls: false,
        maxSummaryOmissions: 0,
        toolResultLimits: { thresholdChars: 2048, headChars: 1536, tailChars: 448 },
      },
      sourceCommandId: q.sourceCommandId,
      flush: q.flush,
    },
    signal,
  )
}
