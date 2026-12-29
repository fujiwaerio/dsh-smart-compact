import type { Message, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type { Settings } from './settings.js'

export interface Plan {
  parts: string[]
  budget: number
  maxTokens: number
  route: { provider: string; model: string; effort?: string }
  inputEstimate: number
  sdkSkipped: number
}

/** Only text fields and tool references are copied. Never serialize a raw event. */
export function redact(text: string): string {
  return text
    .replace(/<(think|reasoning|analysis)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(
      /-----BEGIN [A-Z0-9 ]{0,45}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,45}PRIVATE KEY-----|$)/gi,
      '[PRIVATE KEY REDACTED]',
    )
    .replace(/(\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)[^\r\n]*/gi, '$1[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z\d.+_~=/\-]{6,}/gi, '$1 [REDACTED]')
    .replace(
      /((?:[\w-]{0,32}[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|passwd|password|authorization|sessionid|cookie|密码|口令)(?:\\*["'])?\s*[:=]\s*|--(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|passwd|password|cookie|authorization)\s+)(?:(\\+)"[^\r\n]*?\2"|"(?:\\.|[^"\\])*"|'[^'\r\n]*'|[^\s,;&}]+)/gi,
      '$1[REDACTED]',
    )
    .replace(
      /((?:[a-z]:[\\/]+Users|\/(?:Users|home))[\\/]+)(?:[^\\/\r\n"'<>|?*]+(?=[\\/])|[^\s\\/"'<>|?*]+)/gi,
      '$1[USER]',
    )
    .replace(/[\w.+-]{1,64}@[\w-]+(?:\.[\w-]+)+\b/gi, '[EMAIL]')
    .replace(/\bsession-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/gi, '[SESSION]')
    .replace(
      /\b(?:sk-[\w-]{10,}|gh[pousr]_[\w-]{14,}|github_pat_[\w-]{15,}|AKIA[0-9A-Z]{16}|eyJ[\w-]{6,}\.[\w-]+\.[\w-]+)/g,
      '[REDACTED]',
    )
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s]+/gi, '$1?[REDACTED]')
    .replace(/\b[A-Za-z0-9+/=_-]{512,}/g, s => (new Set(s.slice(0, 512)).size > 30 ? '[BINARY REDACTED]' : s))
    .replace(/<\/?compacted-summary>/gi, '[checkpoint]')
}

// More conservative than the DSH ASCII meter. Hard byte ceiling additionally
// bounds any byte-fallback tokenizer, including CJK, identifiers and JSON.
export function estimate(text: string): number {
  const bytes = Buffer.byteLength(text)
  return Math.ceil((bytes + 2 * (bytes - text.length)) / 3)
}
export function sdkIndexes(message: Message): Set<number> {
  const indexes = new Set<number>()
  if (message.role !== 'system') return indexes
  for (const s of message.source?.sections ?? []) {
    if (s.name === 'tools:sdk' && s.contentIndex !== undefined) indexes.add(s.contentIndex)
  }
  if (
    message.content[0]?.type === 'text' &&
    /^The following replaces the earlier instructions from tools:sdk\./.test(message.content[0].text)
  ) {
    indexes.add(0)
    if (!message.source?.sections?.length) message.content.forEach((_, i) => indexes.add(i))
  }
  return indexes
}

function render(message: Message, trim: boolean, skip: { n: number }): string {
  const sdk = trim ? sdkIndexes(message) : new Set<number>()
  if (sdk.size) skip.n++
  const lines: string[] = []
  message.content.forEach((b, i) => {
    if (sdk.has(i)) return
    if (b.type === 'text') lines.push(b.text)
    else if (b.type === 'tool-call') lines.push('call ' + b.id + ' ' + b.name + ' ' + b.arguments)
    else if (b.type === 'image' || b.type === 'file') lines.push('[附件已省略]')
  })
  if (!lines.length) return ''
  const tag =
    message.role === 'tool'
      ? 'tool ' + message.toolCallId
      : message.role === 'user'
        ? 'user ' + (message.source?.kind ?? 'user')
        : message.role
  return redact('[' + tag + '] ' + lines.join('\n'))
}
function groups(
  messages: readonly Message[],
  trim: boolean,
  skip: { n: number },
): { text: string; label: string }[] {
  const result: { text: string; label: string }[] = []
  const pending = new Set<string>()
  let lines: string[] = [],
    labels: string[] = []
  for (const message of messages) {
    if (message.role === 'assistant')
      for (const b of message.content)
        if (b.type === 'tool-call') {
          if (pending.has(b.id)) throw Error('重复的工具调用标识')
          pending.add(b.id)
          labels.push(b.id + ' ' + b.name)
        }
    if (message.role === 'tool' && !pending.delete(message.toolCallId)) throw Error('工具结果缺少对应调用')
    const text = render(message, trim, skip)
    if (text) lines.push(text)
    if (pending.size === 0) {
      if (lines.length)
        result.push({ text: lines.join('\n'), label: redact(labels.join(', ')).slice(0, 256) })
      lines = []
      labels = []
    }
  }
  if (pending.size) throw Error('还有尚未结束的工具调用')
  return result
}
export function bisect(text: string): [string, string] {
  let at = Math.floor(text.length / 2)
  if (/[\uDC00-\uDFFF]/.test(text[at] ?? '')) at++
  return [text.slice(0, at), text.slice(at)]
}
/** Prefer a boundary between serialized groups. For a single huge tool result
 * keep the call references even when a provider forces further subdivision. */
export function retryParts(text: string, merge: boolean): [string, string] {
  if (merge) return bisect(text)
  const middle = text.length / 2
  let boundary = 0
  for (const match of text.matchAll(/\n\n(?=\[(?:assistant|system|user|fragment)(?:\s|\]))/g)) {
    if (Math.abs(match.index - middle) < Math.abs(boundary - middle)) boundary = match.index
  }
  if (Math.abs(boundary - middle) < middle * 0.55) return [text.slice(0, boundary), text.slice(boundary + 2)]
  const [a, b] = bisect(text)
  const ids = new Set<string>()
  for (const m of text.matchAll(
    /(?:^|\n)(?:\[assistant\] )?call ([^\s]{1,128}) |(?:^|\n)\[tool ([^\]\s]{1,128})\]/g,
  ))
    ids.add(m[1] ?? m[2])
  const old = text.match(/^\[fragment [0-9]+\/[0-9]+ ([^\]\n]{1,260})\]/)
  const label = redact((old?.[1] ?? [...ids].join(', ')).slice(0, 80))
  return ['[fragment 1/2 ' + label + ']\n' + a, '[fragment 2/2 ' + label + ']\n' + b]
}
// Only split a group when it cannot fit in a fresh request. Fill the previous
// request's remaining space with its first fragment if there is enough room.
function fragments(text: string, label: string, budget: number, free: number) {
  if (estimate(text) <= budget) return [text]
  const overhead = estimate(label) + 48
  const full = budget - overhead
  let room = free - overhead >= full / 4 ? free - overhead : full
  const slices: string[] = []
  let start = 0,
    end = 0,
    units = 0
  for (const ch of text) {
    // Exactly the numerator of estimate(). Iterating code points keeps pairs intact.
    const cost = 3 * Buffer.byteLength(ch) - 2 * ch.length
    if (units + cost > room * 3) {
      slices.push(text.slice(start, end))
      start = end
      units = 0
      room = full
    }
    units += cost
    end += ch.length
  }
  slices.push(text.slice(start))
  return slices.map((slice, i) => '[fragment ' + (i + 1) + '/' + slices.length + ' ' + label + ']\n' + slice)
}
function packGroups(items: readonly { text: string; label: string }[], budget: number): string[] {
  const parts: string[] = []
  let current = '',
    cost = 0
  for (const { text, label } of items) {
    for (const item of fragments(text, label, budget, budget - cost - 2)) {
      const price = estimate(item) + 2
      if (current && cost + price > budget) {
        parts.push(current)
        current = ''
        cost = 0
      }
      current += (current ? '\n\n' : '') + item
      cost += price
    }
  }
  if (current) parts.push(current)
  return parts
}
export function pack(items: readonly string[], budget: number): string[] {
  return packGroups(
    items.map(text => ({ text, label: '' })),
    budget,
  )
}
export function makePlan(
  messages: readonly Message[],
  s: Settings,
  info: Pick<LlmResolvedModelInfo, 'context' | 'reasoning'>,
): Plan {
  if (!s.route) throw Error('缺少压缩模型')
  const { effort } = s.route
  if (effort && !info.reasoning?.efforts.some(e => e.id === effort))
    throw Error('压缩模型不支持所选思考强度 ' + effort)
  const window = info.context?.contextWindow
  if (!window || window < 6144) throw Error('压缩模型窗口未知或过小，请检查模型配置')
  const maxTokens = Math.min(s.maxTokens, Math.floor(window / 4))
  const budget = Math.min(
    s.deep ? Math.max(768, Math.floor(s.chunkTokens * 0.65)) : s.chunkTokens,
    Math.floor((window - maxTokens - 1536) / 3),
  )
  if (budget < 768) throw Error('分段预算过小')
  const skip = { n: 0 }
  const parts = packGroups(groups(messages, s.trimSdk, skip), budget)
  if (!parts.length) parts.push('[该段只有可重建的系统说明、空消息或已省略的内容，无用户任务。]')
  return {
    parts,
    budget,
    maxTokens,
    route: s.route,
    sdkSkipped: skip.n,
    inputEstimate: parts.reduce((n, part) => n + estimate(part), 0),
  }
}
