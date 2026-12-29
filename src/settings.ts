export interface Route {
  provider: string
  model: string
  /** Omitted uses the adapter default, not the chat's effort. */
  effort?: string
}
export interface Settings {
  route: Route | null
  /** Only for route:null. null follows the session, 'default' leaves the adapter in charge. */
  followEffort: string | null
  target: number
  keepRecent: boolean
  trimSdk: boolean
  deep: boolean
  auto: boolean
  compactOnPayloadTooLarge: boolean
  allowCrossProvider: boolean
  chunkTokens: number
  concurrency: number
  maxTokens: number
  timeoutMs: number
  warn: number
  trigger: number
  urgent: number
  critical: number
}
export type Overrides = Partial<Settings>
export const defaults: Readonly<Settings> = Object.freeze({
  route: null,
  followEffort: null,
  target: 20,
  keepRecent: true,
  trimSdk: true,
  deep: false,
  auto: true,
  compactOnPayloadTooLarge: false,
  allowCrossProvider: false,
  chunkTokens: 48_000,
  concurrency: 3,
  maxTokens: 8192,
  timeoutMs: 120_000,
  warn: 65,
  trigger: 75,
  urgent: 85,
  critical: 95,
})
const limits = {
  target: [1, 90],
  chunkTokens: [1024, 262144],
  concurrency: [1, 8],
  maxTokens: [256, 65536],
  timeoutMs: [1000, 900000],
  warn: [1, 97],
  trigger: [2, 98],
  urgent: [3, 99],
  critical: [4, 100],
} as const
export function token(value: unknown, key: string): string {
  if (typeof value !== 'string' || !value || value.length > 300 || /[\s\x00-\x1f\x7f]/.test(value))
    throw Error('无效的 ' + key)
  return value
}
export function validate(input: unknown): Overrides {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('需要配置对象')
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(defaults, key)) throw Error('未知压缩设置 ' + key)
    if (key === 'route' && value !== null) {
      if (
        !value ||
        typeof value !== 'object' ||
        Object.keys(value).some(k => !['provider', 'model', 'effort'].includes(k))
      )
        throw Error('无效的压缩模型')
      const r = value as Route
      out.route = {
        provider: token(r.provider, 'provider'),
        model: token(r.model, 'model'),
        ...(r.effort === undefined ? {} : { effort: token(r.effort, 'effort') }),
      }
    } else if (key === 'followEffort') {
      out.followEffort = value === null ? null : token(value, 'followEffort')
    } else if (Object.hasOwn(limits, key)) {
      const [lo, hi] = limits[key as keyof typeof limits]
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < lo || value > hi)
        throw Error(key + ' 应为 ' + lo + ' 至 ' + hi + ' 的整数')
      out[key] = value
    } else {
      if (key !== 'route' && typeof value !== 'boolean') throw Error(key + ' 需要布尔值')
      out[key] = value
    }
  }
  return out
}
export function mergeOverrides(base: Overrides, next: Overrides): Overrides {
  const layer = validate(next)
  // Treat the route and its effort as one choice between layers. In particular,
  // a legacy {route:null} must still restore full session inheritance.
  if (layer.followEffort !== undefined) layer.route ??= null
  if (layer.route && layer.followEffort) throw Error('固定模型的强度请使用 route.effort')
  if (layer.allowCrossProvider && !layer.route)
    throw Error('跨服务商授权需要在同一次操作中指定目标服务商和模型')
  // Consent travels with the selected destination. A later route may only
  // inherit it when the provider is unchanged.
  const different = layer.route !== undefined && layer.route?.provider !== base.route?.provider
  const merged = { ...base, ...(different ? { allowCrossProvider: false } : {}), ...layer }
  // Omit this new field on disk unless the user opted into it.
  if (layer.route !== undefined && !layer.followEffort) delete merged.followEffort
  return merged
}
export function settings(...layers: Overrides[]): Settings {
  const s = { ...defaults, ...layers.reduce<Overrides>(mergeOverrides, {}) }
  if (!(s.target < s.warn && s.warn < s.trigger && s.trigger < s.urgent && s.urgent < s.critical))
    throw Error('需要满足 target < warn < trigger < urgent < critical')
  return s
}
