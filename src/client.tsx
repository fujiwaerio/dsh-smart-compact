import * as React from 'react'
import { createPortal } from 'react-dom'
import type { Controller } from './controller.js'
import type { Overrides, Settings, Route } from './settings.js'
import css from './dialog.css'

type Usage = Awaited<ReturnType<Controller['usage']>>
type Preview = Awaited<ReturnType<Controller['preview']>>
type Report = Omit<NonNullable<Awaited<ReturnType<Controller['compact']>>>, 'result'>
type Item = { id: string; name?: string }
type Info = { efforts: Item[]; window?: number; defaultEffort?: string }
type Props = { sessionId: string }
const { useEffect, useState, useRef } = React
const num = (n: number) => n.toLocaleString('zh-CN')
const message = (e: unknown) => (e instanceof Error ? e.message : '操作未完成')
const fullName = (r: { provider: string; model: string }) => r.provider + '/' + r.model
async function call<T>(
  sessionId: string,
  action: string,
  extra: object = {},
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch('api/dsh-smart-compact', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal,
    body: JSON.stringify({ sessionId, action, ...extra }),
  })
  if (!response.headers.get('content-type')?.includes('application/json'))
    throw Error('压缩服务不可用，请检查登录状态和插件加载情况（HTTP ' + response.status + '）')
  const data = await response.json()
  if (!response.ok || data.error) throw Error(data.error ?? '压缩服务未响应')
  return data.value
}
function Icon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
      strokeLinecap="round"
      fill="none"
      aria-hidden="true"
    >
      <path d="M4 3l5 5m0-5v5H4m16-5-5 5m0-5v5h5M4 21l5-5m0 5v-5H4m16 5-5-5m0 5v-5h5M3 12h18" />
    </svg>
  )
}
const sources = { default: '默认策略', plugin: '插件配置', global: '全局设置', session: '会话设置' }
function TokenGrid({ rows }: { rows: Record<string, number | undefined> }) {
  return (
    <dl>
      {Object.entries(rows).map(([k, n]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{n == null ? '未知' : num(n)}</dd>
        </div>
      ))}
    </dl>
  )
}
function Meter({ usage: u }: { usage: Usage }) {
  const pct = (100 * u.total) / u.window
  const tokens = u.last?.usage
  return (
    <section className="sc-meter" data-level={u.level}>
      <div>
        <span>当前上下文</span>
        <strong>
          {num(u.total)} <small>/ {num(u.window)}</small>
        </strong>
        <b>{pct.toFixed(1)}%</b>
      </div>
      <div
        className="sc-line"
        role="progressbar"
        aria-label="当前上下文"
        aria-valuenow={Math.min(100, Math.round(pct))}
      >
        <i style={{ width: Math.min(100, pct) + '%' }} />
      </div>
      <details>
        <summary>
          输出预留 {num(u.reserve)} · 可用输入已占 {u.percent.toFixed(1)}% <span>用量明细</span>
        </summary>
        <TokenGrid
          rows={{
            系统提示: u.system,
            'SDK 说明': u.sdk,
            工具定义: u.schemas,
            工具结果: u.tool,
            普通对话: u.ordinary,
          }}
        />
        <small>分项为估算值，合计可能与服务商校准后的用量不同。</small>
        <p>
          模型来源　{sources[u.sources.route]} · 413 恢复
          {!u.auto ? '暂停（自动关闭）' : u.payloadEnabled ? '已开启' : '已关闭'}（
          {sources[u.sources.payload]}）
        </p>
        {u.last ? (
          <>
            <p>
              上次压缩　{num(u.last.before)} → {num(u.last.after)} · {u.last.parts} 段 · {u.last.calls} 次调用
              {u.last.reason === 'payload' ? ' · 413 恢复' : ''}
            </p>
            {tokens ? (
              <>
                <small>
                  摘要用量（{tokens.samples}/{u.last.calls} 次调用返回 token 统计）
                </small>
                <TokenGrid
                  rows={{
                    未缓存输入: tokens.inputTokens,
                    输出: tokens.outputTokens,
                    缓存读取: tokens.cacheReadTokens,
                    缓存写入: tokens.cacheWriteTokens,
                  }}
                />
              </>
            ) : (
              <small>服务商未返回摘要用量。</small>
            )}
          </>
        ) : (
          u.checkpoint && (
            <p>
              原生检查点 #{u.checkpoint.seq} · {fullName(u.checkpoint)} · 已概括 {num(u.checkpoint.shadowed)}{' '}
              token
            </p>
          )
        )}
      </details>
      {u.warning && <p>{u.warning}</p>}
    </section>
  )
}
// Persist only edits. A session inheriting a global permission must lose
// that permission when the global default is revoked.
function edits(base: Settings, form: Settings): Overrides {
  const patch: Overrides = {}
  for (const key of [
    'target',
    'keepRecent',
    'trimSdk',
    'deep',
    'auto',
    'compactOnPayloadTooLarge',
  ] as const) {
    if (base[key] !== form[key]) Object.assign(patch, { [key]: form[key] })
  }
  if (
    JSON.stringify(base.route) !== JSON.stringify(form.route) ||
    base.followEffort !== form.followEffort ||
    base.allowCrossProvider !== form.allowCrossProvider
  ) {
    patch.route = form.route
    if (!form.route) patch.followEffort = form.followEffort
    if (base.allowCrossProvider !== form.allowCrossProvider || base.route?.provider !== form.route?.provider)
      patch.allowCrossProvider = form.allowCrossProvider
  }
  return patch
}
function options(items: Item[], value: string) {
  return (value && !items.some(x => x.id === value) ? [{ id: value }, ...items] : items).map(x => (
    <option key={x.id} value={x.id}>
      {x.name && x.name !== x.id ? x.name + ' · ' + x.id : x.id}
    </option>
  ))
}
function CompactDialog({
  sessionId: id,
  usage,
  update,
  close,
}: {
  sessionId: string
  usage?: Usage
  update: (u: Usage) => void
  close: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [form, setForm] = useState<Settings>()
  const [saved, setSaved] = useState<{ session: Settings; global: Settings }>()
  const [providers, setProviders] = useState<Item[]>([])
  const [models, setModels] = useState<Item[]>([])
  const [info, setInfo] = useState<Info>()
  const [pin, setPin] = useState<'once' | 'session' | 'global'>('once')
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [reload, setReload] = useState(0)
  const [seen, setSeen] = useState(false)
  const main = usage?.summaryDefault
  const route = form?.route
  const provider = route?.provider ?? main?.provider ?? ''
  const model = route?.model ?? main?.model ?? ''
  const cross = !!provider && provider !== main?.provider
  const needsConsent = cross && !form?.allowCrossProvider
  const running = busy === 'compact' || !!usage?.running
  const locked = !!busy || running
  const ready = !locked && form && info && !!model && !needsConsent
  const progress = usage?.progress
  function edit(values: Overrides) {
    setForm(old => old && { ...old, ...values })
    setStatus('')
    setError('')
  }
  function changeScope(next: typeof pin) {
    if (!saved || !form) return
    const base = next === 'global' ? saved.global : saved.session
    // Carry manual edits into the save dialog, never copy inherited permission
    // or a session's billable opt-in into a different scope.
    const draft = { ...base }
    if (pin === 'once' && next !== 'once') {
      for (const key of ['target', 'keepRecent', 'trimSdk', 'deep'] as const) {
        if (form[key] !== saved.session[key]) Object.assign(draft, { [key]: form[key] })
      }
      if (edits(saved.session, form).route !== undefined) {
        draft.route = form.route
        draft.followEffort = form.followEffort
        draft.allowCrossProvider = false
      }
    }
    setForm(draft)
    setPin(next)
    setStatus('')
    setError('')
  }
  function select(r: Route | null) {
    const next = r ?? main
    if (provider !== next?.provider || model !== next?.model) setInfo(undefined)
    if (provider !== next?.provider) setModels([])
    edit({ route: r, followEffort: null, allowCrossProvider: false })
  }
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  useEffect(() => {
    const c = new AbortController()
    setError('')
    Promise.all([
      call<Usage>(id, 'status', {}, c.signal),
      call<Settings>(id, 'settings', {}, c.signal),
      call<Settings>(id, 'settings', { scope: 'global' }, c.signal),
      call<Item[]>(id, 'providers', {}, c.signal),
    ])
      .then(([u, config, global, list]) => {
        if (!c.signal.aborted) {
          setProviders(list)
          update(u)
          setSaved({ session: config, global })
          setForm(pin === 'global' ? global : config)
          setSeen(true)
        }
      })
      .catch(e => {
        if (!c.signal.aborted) setError(message(e))
      })
    return () => c.abort()
  }, [id, reload])
  useEffect(() => {
    if (!provider || !seen) return
    const c = new AbortController()
    call<Item[]>(id, 'models', { provider }, c.signal)
      .then(list => {
        if (c.signal.aborted) return
        setModels(list)
        setForm(old =>
          old?.route?.provider === provider && !old.route.model && list.length
            ? { ...old, route: { provider, model: list[0].id } }
            : old,
        )
      })
      .catch(e => {
        if (!c.signal.aborted) setError(message(e))
      })
    return () => c.abort()
  }, [id, provider, seen, reload])
  useEffect(() => {
    if (!model || !provider || !seen) return
    const c = new AbortController()
    setInfo(undefined)
    call<Info>(id, 'efforts', { provider, model }, c.signal)
      .then(data => {
        if (!c.signal.aborted) setInfo(data)
      })
      .catch(e => {
        if (!c.signal.aborted) setError(message(e))
      })
    return () => c.abort()
  }, [id, provider, model, seen, reload])
  useEffect(() => {
    if (!running) return
    const c = new AbortController()
    const timer = setInterval(
      () =>
        void call<Usage>(id, 'status', {}, c.signal)
          .then(u => {
            if (!c.signal.aborted) update(u)
          })
          .catch(() => {}),
      1100,
    )
    return () => {
      clearInterval(timer)
      c.abort()
    }
  }, [running, id])
  async function act(action: 'compact' | 'preview' | 'save' | 'cancel' | 'reset' | 'revoke') {
    if (!form || !saved || (action !== 'cancel' && locked)) return
    const { route, target, keepRecent, trimSdk, deep, auto } = form
    const changes = edits(pin === 'global' ? saved.global : saved.session, form)
    const opts = {
      route,
      ...(!route ? { followEffort: form.followEffort } : {}),
      target,
      keepRecent,
      trimSdk,
      deep,
      // Leave inherited permission to the host in case it was revoked since opening.
      ...(changes.allowCrossProvider !== undefined ? { allowCrossProvider: changes.allowCrossProvider } : {}),
      auto,
    }
    if (action !== 'cancel') setBusy(action)
    setError('')
    setStatus('')
    try {
      if (action === 'cancel') {
        setStatus('已请求停止，正在清理…')
        const accepted = await call<boolean>(id, 'cancel')
        if (!accepted) setStatus('任务已经结束')
        else if (busy !== 'compact') setStatus('已请求取消压缩')
      } else if (action === 'preview') {
        const p = await call<Preview>(id, 'preview', { options: opts })
        setStatus(
          p.parts
            ? '将处理 #' +
                p.from +
                ' 至 #' +
                p.to +
                '，共 ' +
                p.parts +
                ' 段。预计首轮输入 ' +
                num(p.inputEstimate) +
                ' token，至少 ' +
                p.callsMin +
                ' 次调用。目标 ' +
                num(p.target) +
                '，保留内容约 ' +
                num(p.floor) +
                '。' +
                (p.possible ? '' : '根据保留内容估算，可能无法达到目标。') +
                (p.sdkSkipped ? ' 已跳过 ' + p.sdkSkipped + ' 份旧 SDK 说明。' : '')
            : '暂无适合压缩的历史。',
        )
      } else {
        if (pin !== 'once') {
          const session = await call<Settings>(id, 'save', {
            scope: pin,
            options: action === 'revoke' ? { allowCrossProvider: false, route: null } : changes,
            reset: action === 'reset',
          })
          const global = await call<Settings>(id, 'settings', { scope: 'global' })
          setSaved({ session, global })
          setForm(pin === 'global' ? global : session)
          if (action !== 'compact') {
            setStatus(
              action === 'revoke'
                ? '已撤销跨服务商授权，恢复跟随会话。'
                : (pin === 'session' ? '会话' : '全局') +
                    '设置已' +
                    (action === 'reset' ? '重置' : '保存') +
                    (pin === 'global' ? '。已有会话设置仍优先。' : '。'),
            )
          }
        }
        if (action === 'compact') {
          const r = await call<Report | { cancelled: true } | null>(id, 'compact', { options: opts })
          if (r && 'cancelled' in r) {
            setStatus('压缩已取消，原历史已保留。')
            return
          }
          setStatus(
            !r
              ? '暂无适合压缩的历史。'
              : '压缩完成，' +
                  num(r.before) +
                  ' → ' +
                  num(r.after) +
                  ' token，' +
                  r.calls +
                  ' 次调用。' +
                  (r.met ? '' : '未达到目标，估算下限 ' + num(r.floor) + '。'),
          )
        }
      }
    } catch (e) {
      setError(message(e))
    } finally {
      if (action !== 'cancel') setBusy('')
      await call<Usage>(id, 'status')
        .then(update)
        .catch(() => {})
    }
  }
  const followsEffort = !route && form?.followEffort == null
  const fixed = route ? route.effort : form?.followEffort === 'default' ? undefined : form?.followEffort
  const effort = followsEffort ? main?.reasoningEffort : fixed
  const invalid = !!(info && effort && !info.efforts.some(x => x.id === effort))
  return (
    <dialog
      className="sc-window"
      aria-label="智能上下文压缩"
      ref={ref}
      onKeyDown={e => e.stopPropagation()}
      onCancel={e => {
        e.preventDefault()
        close()
      }}
    >
      <header>
        <i>
          <Icon />
        </i>
        <h2>智能上下文压缩</h2>
        <button aria-label="关闭" onClick={close}>
          ×
        </button>
      </header>
      {usage && <Meter usage={usage} />}
      {form && main ? (
        <fieldset disabled={locked}>
          <label>
            服务商
            <select
              aria-label="服务商"
              value={route ? provider : ''}
              onChange={e =>
                select(
                  !e.target.value
                    ? null
                    : { provider: e.target.value, model: e.target.value === main.provider ? main.model : '' },
                )
              }
            >
              <option value="">跟随会话 · {main.provider}</option>
              {options(providers, provider)}
            </select>
          </label>
          <label>
            压缩模型
            <select
              aria-label="压缩模型"
              value={model}
              onChange={e => select({ provider, model: e.target.value })}
            >
              {!model && <option value="">等待可选模型</option>}
              {options(models, model)}
            </select>
          </label>
          <label>
            思考强度
            <select
              aria-label="思考强度"
              value={followsEffort ? 'follow' : (fixed ?? '')}
              disabled={!info || (!!route && !info.efforts.length && !invalid)}
              onChange={e => {
                const value = e.target.value
                if (route) edit({ route: { provider, model, ...(value ? { effort: value } : {}) } })
                else edit({ followEffort: value === 'follow' ? null : value || 'default' })
              }}
            >
              {!route && <option value="follow">跟随会话 · {main.reasoningEffort ?? '模型默认'}</option>}
              <option value="">模型默认{info?.defaultEffort ? ' · ' + info.defaultEffort : ''}</option>
              {options(info?.efforts ?? [], fixed ?? '')}
            </select>
          </label>
          <small>
            {route ? '独立使用 ' + fullName(route) : '跟随 ' + fullName(main)}
            {info?.window ? ' · 窗口 ' + num(info.window) : ''}
          </small>
          {usage && main.provider !== usage.main.provider && (
            <small>切换尚未完成，按 {fullName(usage.main)} 的窗口计量。默认由原服务商压缩。</small>
          )}
          {invalid && <p className="sc-danger">模型不支持当前思考强度，请重新选择。</p>}
          {cross && (
            <label className="sc-check sc-danger">
              <input
                type="checkbox"
                checked={form.allowCrossProvider}
                onChange={e => edit({ allowCrossProvider: e.target.checked })}
              />
              允许把脱敏历史发给 {provider}
              {pin === 'once' ? '（仅本次）' : '（同时保存此授权）'}
            </label>
          )}
          <div className="sc-pair">
            <label>
              压缩方式
              <select
                aria-label="压缩方式"
                value={form.deep ? 'deep' : 'auto'}
                onChange={e => edit({ deep: e.target.value === 'deep' })}
              >
                <option value="auto">自动分段</option>
                <option value="deep">分层深度压缩</option>
              </select>
            </label>
            <label>
              压缩后目标
              <select
                aria-label="压缩后目标"
                value={form.target}
                onChange={e => edit({ target: Number(e.target.value) })}
              >
                {Array.from(new Set([10, 15, 20, 25, 30, 40, 50, form.target]))
                  .filter(t => t < form.warn)
                  .sort((a, b) => a - b)
                  .map(t => (
                    <option key={t} value={t}>
                      {t}%
                    </option>
                  ))}
              </select>
            </label>
          </div>
          <div className="sc-pair">
            <label className="sc-check">
              <input
                type="checkbox"
                checked={form.keepRecent}
                onChange={e => edit({ keepRecent: e.target.checked })}
              />
              保留最近对话
            </label>
            <label className="sc-check">
              <input
                type="checkbox"
                checked={form.trimSdk}
                onChange={e => edit({ trimSdk: e.target.checked })}
              />
              精简重复工具说明
            </label>
          </div>
          <label>
            设置范围
            <select
              aria-label="设置范围"
              value={pin}
              onChange={e => changeScope(e.target.value as typeof pin)}
            >
              <option value="once">仅本次使用</option>
              <option value="session">保存为会话默认</option>
              <option value="global">保存为全局默认</option>
            </select>
          </label>
          {pin !== 'once' && (
            <>
              {pin === 'global' && <small>正在编辑全局设置。会话设置优先。</small>}
              <div className="sc-settings">
                <label className="sc-check">
                  <input
                    type="checkbox"
                    checked={form.auto}
                    onChange={e => edit({ auto: e.target.checked })}
                  />
                  自动预防与恢复
                </label>
                <button type="button" onClick={() => act('reset')}>
                  重置
                </button>
                <button type="button" disabled={!ready || invalid} onClick={() => act('save')}>
                  仅保存
                </button>
              </div>
              <label className="sc-check">
                <input
                  type="checkbox"
                  checked={form.compactOnPayloadTooLarge}
                  onChange={e => edit({ compactOnPayloadTooLarge: e.target.checked })}
                />
                请求体过大时尝试压缩（413）
              </label>
              <small className="sc-cost">
                默认关闭。{!form.auto ? '需开启自动预防与恢复。' : ''}
                即使用量很低也可能触发一轮压缩，分段摘要可能多次调用并计费。失败后冷却 5 分钟。
              </small>
              {saved?.[pin].allowCrossProvider && (
                <div className="sc-settings">
                  <button type="button" onClick={() => act('revoke')}>
                    撤销跨服务商授权
                  </button>
                </div>
              )}
            </>
          )}
        </fieldset>
      ) : (
        !error && <p>正在读取模型与用量…</p>
      )}
      <div role="status" aria-live="polite">
        {running && (
          <p>
            {progress
              ? (progress.stage === 'merge' ? '合并中' : '分段摘要中') +
                '　' +
                progress.completed +
                ' / ' +
                progress.total +
                ' · 重试 ' +
                progress.retries +
                ' 次'
              : '正在准备压缩…'}
          </p>
        )}
        {status && <p className="sc-note">{status}</p>}
        {error && (
          <p role="alert" className="sc-danger">
            {error} <button onClick={() => setReload(n => n + 1)}>重新读取</button>
          </p>
        )}
      </div>
      <footer>
        <button disabled={!ready || invalid} onClick={() => act('preview')}>
          {busy === 'preview' ? '正在估算…' : '预估用量'}
        </button>
        <button onClick={close}>{running ? '后台运行' : '取消'}</button>
        {running ? (
          <button className="sc-stop" onClick={() => act('cancel')}>
            停止压缩
          </button>
        ) : (
          <button className="sc-primary" onClick={() => act('compact')} disabled={!ready || invalid}>
            {pin === 'once' ? '开始压缩' : '保存并压缩'}
          </button>
        )}
      </footer>
    </dialog>
  )
}
export function SmartButton({ sessionId }: Props) {
  const [open, setOpen] = useState(false)
  const [usage, update] = useState<Usage>()
  useEffect(() => {
    if (open || !sessionId) return
    const c = new AbortController()
    const read = () => {
      if (!document.hidden)
        void call<Usage>(sessionId, 'status', {}, c.signal)
          .then(u => {
            if (!c.signal.aborted) update(u)
          })
          .catch(() => {})
    }
    read()
    const timer = setInterval(read, usage?.running ? 1500 : 30000)
    return () => {
      clearInterval(timer)
      c.abort()
    }
  }, [sessionId, open, usage?.running])
  if (!sessionId) return null
  const alert = usage && usage.level !== 'normal'
  return (
    <>
      <style>{css}</style>
      <button
        className="sc-launch"
        data-level={usage?.level}
        type="button"
        aria-label="智能上下文压缩"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        title={'智能上下文压缩' + (usage ? ' · ' + num(usage.total) + ' / ' + num(usage.window) : '')}
      >
        <Icon />
        {usage?.running ? '…' : alert && <span>{Math.round(usage.percent)}%</span>}
      </button>
      {open &&
        createPortal(
          <CompactDialog sessionId={sessionId} usage={usage} update={update} close={() => setOpen(false)} />,
          document.body,
        )}
    </>
  )
}

type Slots = {
  inject: (slot: string, setup: () => unknown) => unknown
  register: (
    spec: { name: string; id: string; order: number; inject: (sessionId: string) => Props },
    view: React.ComponentType<Props>,
  ) => unknown
}
export const inject = ['slots']
export const name = 'dsh-smart-compact'
export function apply(ctx: { slots: Slots }) {
  const slot = 'conversation.input.right'
  ctx.slots.inject(slot, () =>
    ctx.slots.register({ name: slot, id: name, order: 74, inject: sessionId => ({ sessionId }) }, props => (
      <SmartButton key={props.sessionId} {...props} />
    )),
  )
}
