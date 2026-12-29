import { dirname, join, resolve } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

export const plugin = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const pkg = '@deepseek-ai/dsh'
const stamp = new URL('../lib/host.json', import.meta.url)
const supported = plugin.engines.dsh.split(' || ')

/** Explicit paths are authoritative, even if a different global CLI exists. */
export function locate(root = process.env.DSH_CLI_ROOT, building = false) {
  const candidates = []
  if (root) candidates.push(root)
  else {
    try {
      candidates.push(dirname(createRequire(import.meta.url).resolve(pkg + '/package.json')))
    } catch {}
    const prefixes = [
      process.env.npm_config_prefix,
      process.env.APPDATA && join(process.env.APPDATA, 'npm'),
      dirname(process.execPath),
    ]
    for (const prefix of prefixes.filter(Boolean)) {
      candidates.push(join(prefix, 'node_modules', pkg), join(prefix, 'lib/node_modules', pkg))
    }
    candidates.push(join(dirname(process.execPath), '../lib/node_modules', pkg))
  }
  const found = candidates.find(p => existsSync(join(p, 'package.json')))
  if (!found) throw Error('未找到 DSH，请用 --cli-root 或 DSH_CLI_ROOT 指向已安装的 @deepseek-ai/dsh 目录')
  if (!building && !existsSync(stamp)) throw Error('缺少构建版本信息，请先构建插件或使用完整发行包')
  const baseline = JSON.parse(readFileSync(building ? join(found, 'package.json') : stamp, 'utf8')).version
  if (!supported.includes(baseline)) throw Error('仅支持 DSH ' + plugin.engines.dsh + '，检测到 ' + baseline)
  for (const [dir, expected] of [
    [found, pkg],
    [join(found, 'node_modules/@deepseek-ai/dsh-compaction-basic'), '@deepseek-ai/dsh-compaction-basic'],
  ]) {
    const file = join(dir, 'package.json')
    if (!existsSync(file)) throw Error('缺少 ' + expected + '，请检查 DSH 安装目录')
    const { name, version } = JSON.parse(readFileSync(file, 'utf8'))
    if (name !== expected || version !== baseline)
      throw Error('需要 ' + expected + ' ' + baseline + '，检测到 ' + name + ' ' + version)
  }
  return resolve(found)
}
