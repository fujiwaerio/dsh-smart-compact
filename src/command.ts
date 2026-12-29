import type { Context } from '@deepseek-ai/cordis'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { CommandId, CommandDefinitionId } from '@deepseek-ai/dsh-commands/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Controller } from './controller.js'
import type { Overrides, Route } from './settings.js'
import { redact } from './history.js'
import type {} from './index.js'
export const inject = ['smartCompact', 'commands']
export const name = 'smart-compact-command'
const hint =
  '[--follow | --model 服务商/模型] [--effort 强度或 default] --target 20% --deep | --preview | --status | --settings [--session] | --cancel'

function parse(input: string) {
  const args = input.trim().split(/\s+/).filter(Boolean)
  const values: Overrides = {}
  let action = '',
    scope: 'global' | 'session' = 'global',
    reset = false,
    effort: string | undefined
  const take = () => {
    const value = args.shift()
    if (!value || value.startsWith('--')) throw Error('选项缺少值')
    return value
  }
  while (args.length) {
    const flag = args.shift()!
    switch (flag) {
      case '--preview':
      case '--settings':
      case '--status':
      case '--cancel':
      case '--help':
        if (action) throw Error('一次只能执行一个压缩操作')
        action = flag
        break
      case '--model': {
        if (values.route === null) throw Error('--model 与 --follow 不能同时使用')
        const raw = take(),
          slash = raw.indexOf('/')
        if (slash < 1 || slash === raw.length - 1) throw Error('模型格式为 provider/model')
        values.route = { provider: raw.slice(0, slash), model: raw.slice(slash + 1) }
        break
      }
      case '--follow':
        if (values.route) throw Error('--model 与 --follow 不能同时使用')
        values.route = null
        break
      case '--effort':
        effort = take()
        break
      case '--deep':
        values.deep = true
        break
      case '--normal':
        values.deep = false
        break
      case '--target':
        values.target = Number(take().replace(/%$/, ''))
        break
      case '--warn':
        values.warn = Number(take().replace(/%$/, ''))
        break
      case '--trigger':
        values.trigger = Number(take().replace(/%$/, ''))
        break
      case '--urgent':
        values.urgent = Number(take().replace(/%$/, ''))
        break
      case '--critical':
        values.critical = Number(take().replace(/%$/, ''))
        break
      case '--timeout-ms':
        values.timeoutMs = Number(take())
        break
      case '--session':
        scope = 'session'
        break
      case '--reset':
        reset = true
        break
      case '--no-tail':
        values.keepRecent = false
        break
      case '--keep-tail':
        values.keepRecent = true
        break
      case '--no-trim-sdk':
        values.trimSdk = false
        break
      case '--trim-sdk':
        values.trimSdk = true
        break
      case '--allow-cross-provider':
        values.allowCrossProvider = true
        break
      case '--same-provider':
        values.allowCrossProvider = false
        break
      case '--payload-too-large':
      case '--no-payload-too-large':
        values.compactOnPayloadTooLarge = flag === '--payload-too-large'
        break
      case '--auto':
        values.auto = true
        break
      case '--no-auto':
        values.auto = false
        break
      case '--chunk':
        values.chunkTokens = Number(take())
        break
      case '--concurrency':
        values.concurrency = Number(take())
        break
      case '--output':
        values.maxTokens = Number(take())
        break
      default:
        throw Error('不支持的参数。用法 /compact ' + hint)
    }
  }
  if (action !== '--settings' && (reset || scope === 'session'))
    throw Error('--session 和 --reset 仅用于 --settings')
  if (action !== '--settings' && values.compactOnPayloadTooLarge !== undefined)
    throw Error('413 恢复开关仅用于 --settings')
  if (reset && (Object.keys(values).length || effort)) throw Error('--reset 不能和设置值同时使用')
  return { values, action, scope, effort, reset }
}
function routeText(route: Route) {
  return route.provider + '/' + route.model + ' · ' + (route.effort ?? '模型默认')
}
export function errorText(error: unknown) {
  return redact(error instanceof Error ? error.message : '压缩失败').slice(0, 500)
}
export async function execute(
  api: Controller,
  invocation: Pick<CommandInvocation, 'rawInput' | 'agent' | 'signal'> & { commandId?: CommandId },
): Promise<CommandResult> {
  const { agent, signal } = invocation
  const ok = (text: string): CommandResult => ({ kind: 'success', text })
  try {
    const { values, action, scope, effort, reset } = parse(invocation.rawInput)
    if (action === '--help')
      return ok(
        '/compact ' +
          hint +
          '\n--follow 跟随会话模型和强度。可加 --effort high 固定强度，或 --effort default 使用模型默认。' +
          '\n--settings [--session] [--follow | --model 服务商/模型] [--auto | --no-auto] [--reset]' +
          '\n--settings --payload-too-large | --no-payload-too-large（413 恢复默认关闭，每轮可能多次调用摘要模型并计费）' +
          '\n--chunk 数量 --concurrency 数量 --output 数量 --timeout-ms 毫秒' +
          '\n--warn 65 --trigger 75 --urgent 85 --critical 95 --target 20%' +
          '\n--keep-tail | --no-tail · --trim-sdk | --no-trim-sdk · --allow-cross-provider | --same-provider' +
          '\n如无法继续，退出宿主后使用 dsh-smart-compact export 导出本地分段。',
      )
    if (action === '--cancel') return ok(api.cancel(agent) ? '已请求取消压缩' : '当前没有压缩任务')
    if (action === '--status') {
      const x = await api.usage(agent)
      const tokens = x.last?.usage
      const source = { default: '内置默认', plugin: '插件配置', global: '全局', session: '会话' }
      const reason = {
        manual: '手动',
        pressure: '自动预防',
        budget: '输出预算',
        payload: '413 恢复',
        overflow: '上下文超限',
        region: '指定范围',
      }
      return ok(
        [
          '上下文 ' + x.total + ' / ' + x.window + ' · 预留输出 ' + x.reserve,
          '系统 ' +
            x.system +
            ' · SDK ' +
            x.sdk +
            ' · 工具定义 ' +
            x.schemas +
            ' · 工具结果 ' +
            x.tool +
            ' · 对话 ' +
            x.ordinary,
          (x.auto ? '自动预防与恢复开启' : '自动预防与恢复关闭') +
            ' · 摘要模型来源 ' +
            source[x.sources.route] +
            ' · 413 恢复 ' +
            (x.payloadEnabled ? '开启' : '关闭') +
            '（' +
            source[x.sources.payload] +
            '）' +
            (x.payloadCooldownUntil
              ? ' · 冷却剩余 ' + Math.max(0, Math.ceil((x.payloadCooldownUntil - Date.now()) / 1000)) + ' 秒'
              : ''),
          x.running ? '压缩中 ' + (x.progress?.completed ?? 0) + '/' + (x.progress?.total ?? '?') : '空闲',
          x.last
            ? '最近压缩 ' +
              x.last.before +
              ' → ' +
              x.last.after +
              ' · ' +
              routeText(x.last.route) +
              ' · ' +
              reason[x.last.reason] +
              ' · ' +
              x.last.calls +
              ' 次调用'
            : x.checkpoint
              ? '原生检查点 #' +
                x.checkpoint.seq +
                ' · ' +
                x.checkpoint.provider +
                '/' +
                x.checkpoint.model +
                ' · 已概括 ' +
                x.checkpoint.count +
                ' 条历史，约 ' +
                x.checkpoint.shadowed +
                ' token'
              : '',
          x.last &&
            (tokens
              ? `摘要用量（${tokens.samples}/${x.last.calls} 次调用返回 token 统计）未缓存输入 ${tokens.inputTokens} · 输出 ${tokens.outputTokens} · 缓存读取 ${tokens.cacheReadTokens ?? '未知'} · 缓存写入 ${tokens.cacheWriteTokens ?? '未知'}`
              : '服务商未返回摘要用量。'),
          x.warning,
        ]
          .filter(Boolean)
          .join('\n'),
      )
    }
    if (effort) {
      const saved =
        action === '--settings' && scope === 'global' ? api.globalSettings() : api.getSettings(agent)
      const route = values.route === undefined ? saved.route : values.route
      if (route) {
        const { provider, model } = route
        values.route = { provider, model, ...(effort !== 'default' ? { effort } : {}) }
      } else {
        values.followEffort = effort
      }
    }
    if (action === '--settings') {
      const update = reset || Object.keys(values).length > 0
      const effective = update
        ? await api.saveSettings(agent, scope, reset ? null : values)
        : api.getSettings(agent)
      return ok(
        (update ? '已保存' + (scope === 'global' ? '全局' : '会话') + '设置。' : '') +
          '当前生效设置\n' +
          JSON.stringify(effective, null, 2),
      )
    }
    if (action === '--preview') {
      const p = await api.preview(agent, values, signal)
      return ok(
        routeText(p.route) +
          ' · ' +
          p.parts +
          ' 段 · 预计分段输入 ' +
          p.inputEstimate +
          ' token' +
          (p.parts ? ' · 至少 ' + p.callsMin + ' 次调用' : '') +
          '\n' +
          (p.parts
            ? '范围 #' + p.from + ' 至 #' + p.to + ' · 下限 ' + p.floor + ' · 目标 ' + p.target
            : '暂无可压缩区间'),
      )
    }
    const r = await api.compact(agent, values, { commandId: invocation.commandId, signal })
    if (!r) return ok('暂无适合压缩的历史')
    return {
      kind: 'success',
      text:
        r.before +
        ' → ' +
        r.after +
        ' token · ' +
        r.parts +
        ' 段 · ' +
        routeText(r.route) +
        ' · ' +
        r.calls +
        ' 次调用' +
        (r.met ? '' : ' · 未达目标，可见历史估算下限 ' + r.floor),
      sourceEventSeq: r.result.summarySeq,
    }
  } catch (e) {
    return { kind: 'error', text: signal.aborted ? '压缩已取消' : errorText(e) }
  }
}
export function apply(ctx: Context) {
  const active = new Set<Promise<CommandResult>>()
  const lifetime = new AbortController()
  ctx.effect(function* () {
    yield async () => {
      lifetime.abort()
      await Promise.allSettled(active)
    }
    yield ctx.commands.register({
      definitionId: brandString<CommandDefinitionId>('@deepseek-ai/dsh-command-compact'),
      name: 'compact',
      description: '分段压缩历史，可独立选择摘要模型和思考强度',
      input: { hint },
      recordInput: false,
      handler: invocation => {
        const task = execute(ctx.smartCompact.controller, {
          ...invocation,
          signal: AbortSignal.any([lifetime.signal, invocation.signal]),
        })
        active.add(task)
        const retire = () => {
          active.delete(task)
        }
        void task.then(retire, retire)
        return task
      },
    })
  }, 'smart compact command')
}
