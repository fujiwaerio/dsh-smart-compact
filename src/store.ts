import { readdirSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { validate, settings, mergeOverrides, type Overrides } from './settings.js'
export type Scope = 'global' | 'session'

/** Keep only configuration in storage. Separate files avoid rewriting a list of sessions. */
export class Store {
  private cache = new Map<string, Overrides>()
  constructor(
    private readonly root?: string,
    private readonly initial: Overrides = {},
  ) {
    settings(initial)
  }
  private key(id?: string) {
    return id ? 'session-' + createHash('sha256').update(id).digest('hex') : 'defaults'
  }
  private read(id?: string): Overrides {
    return this.readKey(this.key(id))
  }
  private readKey(key: string): Overrides {
    if (!this.root && this.cache.has(key)) return this.cache.get(key)!
    let parsed: Overrides = {}
    if (this.root) {
      try {
        parsed = validate(
          JSON.parse(readFileSync(join(this.root, key + '.json'), 'utf8').replace(/^\uFEFF/, '')),
        )
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
          throw Error(key === 'defaults' ? '无法读取全局压缩设置' : '无法读取会话压缩设置')
      }
    }
    if (!this.root) this.cache.set(key, parsed)
    return parsed
  }
  describe(id: string) {
    const personal = this.read(id),
      global = this.read()
    const origin = (key: keyof Overrides) =>
      Object.hasOwn(personal, key)
        ? ('session' as const)
        : Object.hasOwn(global, key)
          ? ('global' as const)
          : Object.hasOwn(this.initial, key)
            ? ('plugin' as const)
            : ('default' as const)
    const config = settings(this.initial, global, personal)
    return {
      sources: { route: origin('route'), payload: origin('compactOnPayloadTooLarge') },
      payloadEnabled: config.compactOnPayloadTooLarge,
      auto: config.auto,
    }
  }
  private validateSessions(conf: Overrides) {
    // Only global writes can invalidate the threshold ordering of other sessions.
    const keys = this.root
      ? readdirSync(this.root)
          .filter(x => /^session-[a-f0-9]{64}\.json$/.test(x))
          .map(x => x.slice(0, -5))
      : [...this.cache.keys()].filter(k => k.startsWith('session-'))
    for (const key of keys) settings(this.initial, conf, this.readKey(key))
  }
  global() {
    return settings(this.initial, this.read())
  }
  get(id: string, once: Overrides = {}) {
    return settings(this.initial, this.read(), this.read(id), once)
  }
  prospective(id: string, scope: Scope, input: Overrides | null) {
    if (!['global', 'session'].includes(scope)) throw Error('未知设置范围')
    const conf = input === null ? {} : mergeOverrides(this.read(scope === 'global' ? undefined : id), input)
    const result =
      scope === 'global' ? settings(this.initial, conf) : settings(this.initial, this.read(), conf)
    return { conf, result }
  }
  save(id: string, scope: Scope, input: Overrides | null) {
    const { conf } = this.prospective(id, scope, input)
    const key = this.key(scope === 'global' ? undefined : id)
    if (this.root) mkdirSync(this.root, { recursive: true, mode: 0o700 })
    if (scope === 'global') this.validateSessions(conf)
    if (this.root) {
      const temp = join(this.root, key + '.' + randomUUID() + '.tmp')
      try {
        writeFileSync(temp, JSON.stringify(conf, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
        renameSync(temp, join(this.root, key + '.json'))
      } finally {
        try {
          unlinkSync(temp)
        } catch {}
      }
    }
    if (!this.root) this.cache.set(key, conf)
  }
}
