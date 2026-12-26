#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { locate, plugin } from './host.mjs'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { configure } from './install.mjs'

const help = [
  'dsh-smart-compact ' + plugin.version + ' · DSH ' + plugin.engines.dsh,
  '  install | uninstall | status --profile web|desktop|headless|acp|sdk|sdk-minimal|all [--home 目录] [--dry-run]',
  '  export <session.v4.jsonl.zstd> --out 新目录 [--window 1000000] [--summary-window 128000] [--chunk 48000] [--deep]',
  '  import <session.v4.jsonl.zstd> --from 导出目录 --summary 已审核的摘要.md [--apply]',
  '  rollback <session.v4.jsonl.zstd> --backup 备份目录 [--apply]',
  '  救援前请关闭该会话的所有写入者。import 和 rollback 默认只验证，不落盘。',
  '  可指定 --cli-root 本机DSH安装目录，默认读取 DSH_CLI_ROOT 或查找系统安装。',
].join('\n')
async function main() {
  const args = process.argv.slice(2)
  if (args.length === 0 || ['help', '--help', '-h'].includes(args[0])) return help
  const action = args.shift()
  const config = ['install', 'uninstall', 'status'].includes(action)
  const opts = { string: { type: 'string' }, flag: { type: 'boolean' } }
  const schemas = {
    export: {
      out: opts.string,
      window: opts.string,
      'summary-window': opts.string,
      chunk: opts.string,
      deep: opts.flag,
      target: opts.string,
    },
    import: { from: opts.string, summary: opts.string, apply: opts.flag },
    rollback: { backup: opts.string, apply: opts.flag },
  }
  if (!config && !Object.hasOwn(schemas, action)) throw Error('未知子命令，使用 --help 查看说明')
  const { values: v, positionals } = parseArgs({
    args,
    options: {
      'cli-root': opts.string,
      ...(config ? { home: opts.string, profile: opts.string, 'dry-run': opts.flag } : schemas[action]),
    },
    allowPositionals: true,
  })
  if (positionals.length !== (config ? 0 : 1))
    throw Error(config ? '多余的路径参数' : '需要指定一份 DSH V4 会话日志')
  const root = action === 'install' || !config ? locate(v['cli-root']) : null
  if (config)
    return configure(
      action,
      v.home || process.env.DSH_HOME || join(homedir(), '.dsh'),
      v.profile,
      v['dry-run'],
      root,
    )
  // Resolve this package's runtime peers from the exact host, independent of cwd.
  const anchor = pathToFileURL(join(root, 'package.json')).href
  const local = new URL('../lib/', import.meta.url).href
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (context.parentURL?.startsWith(local) && (id.startsWith('@deepseek-ai/') || id === 'koffi'))
        return next(id, { ...context, parentURL: anchor })
      return next(id, context)
    },
  })
  try {
    const rescue = await import('../lib/rescue.js')
    const requirePath = name => {
      if (!v[name]) throw Error('需要指定 --' + name)
      return resolve(v[name])
    }
    const file = resolve(positionals[0])
    switch (action) {
      case 'export':
        return await rescue.exportParts(file, requirePath('out'), {
          window: Number(v.window ?? 1000000),
          summaryWindow: Number(v['summary-window'] ?? 128000),
          chunkTokens: Number(v.chunk ?? 48000),
          target: Number(v.target ?? 20),
          deep: v.deep === true,
        })
      case 'import':
        return await rescue.importSummary(file, requirePath('from'), requirePath('summary'), v.apply)
      case 'rollback':
        return await rescue.rollback(file, requirePath('backup'), v.apply)
    }
  } finally {
    hooks.deregister()
  }
}
try {
  const output = await main()
  process.stdout.write((typeof output === 'string' ? output : JSON.stringify(output, null, 2)) + '\n')
} catch (e) {
  const detail =
    e?.code === 'SESSION_ALREADY_OWNED'
      ? '会话有活动写入者，请关闭对应宿主'
      : String(e?.message ?? '操作未完成')
          .split('\n')[0]
          .slice(0, 300)
  process.stderr.write('dsh-smart-compact ' + detail + '\n')
  process.exitCode = 1
}
