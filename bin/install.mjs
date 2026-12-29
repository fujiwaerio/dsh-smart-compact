import { createHash, randomUUID } from 'node:crypto'
import {
  mkdirSync,
  lstatSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  rmdirSync,
  realpathSync,
  existsSync,
} from 'node:fs'
import { resolve, join, dirname, relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import { transport } from './transports.mjs'
const pkg = 'dsh-smart-compact'
const source = fileURLToPath(new URL('../', import.meta.url))
const base = '@deepseek-ai/dsh-base'
const app = '@deepseek-ai/dsh-web-app'
const minimal = '@deepseek-ai/dsh-sdk-minimal'
const profiles = {
  web: [base, app],
  desktop: [base, app],
  headless: [base, '@deepseek-ai/dsh-headless'],
  sdk: [base, '@deepseek-ai/dsh-sdk-app'],
  'sdk-minimal': [minimal],
  acp: [base, '@deepseek-ai/dsh-acp-app'],
}
const dep = 'file:./.smart-compact/vendor'
const sha = data => createHash('sha256').update(data).digest('hex')
const serialize = data => Buffer.from(JSON.stringify(data, null, 2) + '\n')
const parse = data => JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''))
const stat = p => lstatSync(p, { throwIfNoEntry: false })
function directory(dir) {
  const s = stat(dir)
  if (s && !s.isDirectory()) throw Error('目标为链接或不是目录 ' + dir)
}
function read(file) {
  if (!stat(file)?.isFile()) throw Error('文件不存在或是链接 ' + file)
  return readFileSync(file)
}
function create(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, data, { mode: 0o600, flag: 'wx', flush: true })
}
function update(path, expected, data) {
  if (data === null) {
    // Only an unchanged manifest created by this installer can be absent again.
    if (!expected || !expected.equals(read(path))) throw Error('配置在操作期间改变 ' + path)
    unlinkSync(path)
    return
  }
  const staging = path + '.' + randomUUID() + '.tmp'
  create(staging, data)
  try {
    if (expected === null ? !!stat(path) : !expected.equals(read(path)))
      throw Error('配置在操作期间改变 ' + path)
    renameSync(staging, path)
  } finally {
    if (stat(staging)) unlinkSync(staging)
  }
}
function files(dir, rel = '', result = new Map()) {
  directory(join(dir, rel))
  for (const name of readdirSync(join(dir, rel)).sort()) {
    const key = rel ? rel + '/' + name : name
    if (stat(join(dir, key)).isDirectory()) files(dir, key, result)
    else result.set(key, read(join(dir, key)))
  }
  return result
}
function payload(bundles, root) {
  const gui = bundles.includes(app)
  if (!gui && !bundles.includes(base) && !bundles.includes(minimal)) throw Error('无法确定 DSH 压缩作用域')
  const body = new Map()
  for (const name of ['lib', 'profiles', 'bin', 'examples', 'docs']) {
    if (existsSync(join(source, name))) files(source, name, body)
  }
  for (const name of ['cordis.patch.yml', 'README.md', 'NOTICE.md', 'LICENSE']) {
    if (existsSync(join(source, name))) body.set(name, read(join(source, name)))
  }
  const manifest = parse(read(join(source, 'package.json')))
  const bridge = gui ? false : transport(root, bundles, body)
  manifest.dsh.bundle.patch = [
    './cordis.patch.yml',
    ...(gui
      ? ['./profiles/presets.patch.yml']
      : [
          './profiles/host.patch.yml',
          ...(bundles.includes(minimal) ? [] : ['./profiles/commands.patch.yml']),
        ]),
  ]
  if (bridge) {
    manifest.dsh.bundle.patch.push('./profiles/transport.patch.yml')
    manifest.exports['./transport'] = './lib/transport.js'
  }
  for (const name of [
    'lib/host.json',
    'lib/client.js',
    'lib/index.js',
    'lib/engine.js',
    'lib/command.js',
    'lib/rescue.js',
    'bin/cli.mjs',
    ...manifest.dsh.bundle.patch.map(file => file.slice(2)),
  ]) {
    if (!body.has(name)) throw Error('安装包缺少 ' + name + '，请先构建')
  }
  delete manifest.devDependencies
  delete manifest.scripts
  // The source supports both hosts. Each packaged native transaction supports one.
  manifest.engines.dsh = parse(body.get('lib/host.json')).version
  body.set('package.json', serialize(manifest))
  return body
}
const digest = body => Object.fromEntries([...body].map(([key, content]) => [key, sha(content)]))
function verify(dir, state) {
  const found = files(dir)
  if (!isDeepStrictEqual(digest(found), state.hashes))
    throw Error('插件文件有本地修改，已停止，请备份并核对 ' + dir)
  return found
}
// Remove only the regular files that we just verified. Never follow a directory link.
function remove(dir, map) {
  const root = realpathSync(dir),
    empty = new Set()
  for (const [key, bytes] of map) {
    const file = join(dir, key)
    const rel = relative(root, realpathSync(file))
    if (!rel || rel.startsWith('..' + sep) || rel !== key.split('/').join(sep) || !read(file).equals(bytes))
      throw Error('卸载期间文件发生变化 ' + file)
    unlinkSync(file)
    for (let path = dirname(file); path !== dir; path = dirname(path)) empty.add(path)
  }
  for (const path of [...empty].sort((a, b) => b.length - a.length)) rmdirSync(path)
  rmdirSync(dir)
}
function plan(home, name, action, root) {
  if (!Object.hasOwn(profiles, name)) throw Error('不支持的配置名称 ' + name)
  const dir = resolve(home, 'profiles', name)
  const track = join(dir, '.smart-compact'),
    vendor = join(track, 'vendor')
  const modules = join(dir, 'node_modules'),
    dest = join(modules, pkg)
  const receipt = join(track, 'install.json')
  const manifest = join(dir, 'package.json')
  for (const folder of [dirname(dir), dir, track, vendor, modules]) directory(folder)
  const original = stat(manifest) ? read(manifest) : null
  const data = original
    ? parse(original)
    : {
        name: 'dsh-profile-' + name,
        private: true,
        dependencies: {},
        dsh: { profile: { bundles: profiles[name].slice() } },
      }
  const bundles = data.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) throw Error('缺少 dsh.profile.bundles ' + manifest)
  const active = bundles.includes(pkg)
  const installed = !!stat(receipt)
  const operation = (status, commit = () => {}) => ({ summary: { profile: name, status }, commit })
  if (action === 'status')
    return operation(
      installed && active ? 'installed' : active ? 'external' : installed ? 'inactive' : 'absent',
    )
  if (name === 'desktop' && !original && !installed) return operation('desktop-not-initialized')
  if (!installed) {
    if (action === 'uninstall') return operation(active ? 'external' : 'absent')
    if (active || stat(track) || stat(dest) || Object.hasOwn(data.dependencies ?? {}, pkg))
      throw Error('检测到同名包或未完成的安装 ' + dir)
    const body = payload(bundles, root)
    data.dependencies ??= {}
    data.dependencies[pkg] = dep
    bundles.push(pkg)
    const next = serialize(data)
    const state = {
      version: 1,
      profile: name,
      before: original?.toString('base64') ?? null,
      after: sha(next),
      hashes: digest(body),
    }
    return operation('install', () => {
      mkdirSync(dir, { recursive: true })
      mkdirSync(track, { mode: 0o700 })
      const created = []
      try {
        create(receipt, serialize(state))
        for (const target of [vendor, dest]) {
          mkdirSync(dirname(target), { recursive: true })
          mkdirSync(target)
          const written = new Map()
          created.push([target, written])
          for (const [key, content] of body) {
            create(join(target, key), content)
            written.set(key, content)
          }
          verify(target, state)
        }
        update(manifest, original, next)
      } catch (e) {
        for (const [target, written] of created.reverse()) remove(target, written)
        if (stat(receipt)) unlinkSync(receipt)
        rmdirSync(track)
        throw e
      }
    })
  }
  const state = parse(read(receipt))
  if (state.version !== 1 || state.profile !== name) throw Error('安装清单无效 ' + receipt)
  const stored = verify(vendor, state)
  const linked = stat(dest)?.isSymbolicLink()
  if (linked) {
    const actual = realpathSync(dest)
    if (actual !== realpathSync(vendor) && !actual.startsWith(realpathSync(modules) + sep + '.pnpm' + sep))
      throw Error('指向其他包的链接 ' + dest)
    verify(actual, state)
  }
  const owned = stat(dest) && !linked ? verify(dest, state) : null
  if (data.dependencies?.[pkg] !== undefined && data.dependencies[pkg] !== dep)
    throw Error('依赖已被替换，请核对 ' + manifest)
  if (action === 'install') {
    if (
      !active ||
      !stat(dest) ||
      data.dependencies?.[pkg] !== dep ||
      !isDeepStrictEqual(digest(payload(bundles, root)), state.hashes)
    )
      throw Error('插件已变更，请先卸载后再安装 ' + name)
    return operation('already-installed')
  }
  if (!original) throw Error('配置清单已丢失 ' + manifest)
  data.dsh.profile.bundles = bundles.filter(x => x !== pkg)
  if (data.dependencies) delete data.dependencies[pkg]
  const previous = state.before === null ? null : Buffer.from(state.before, 'base64')
  const next = sha(original) === state.after ? previous : serialize(data)
  return operation('uninstall', () => {
    update(manifest, original, next)
    if (linked) unlinkSync(dest)
    if (owned) remove(dest, owned)
    remove(vendor, stored)
    unlinkSync(receipt)
    rmdirSync(track)
  })
}
export function configure(action, home, names, dryRun = false, root) {
  if (!names) throw Error('需要 --profile web|desktop|headless|acp|sdk|sdk-minimal|all')
  const selected = names === 'all' ? Object.keys(profiles) : [...new Set(names.split(','))]
  const tasks = selected.map(name => plan(home, name, action, root))
  if (!dryRun) for (const task of tasks) task.commit()
  return { home: resolve(home), dryRun, profiles: tasks.map(t => t.summary) }
}
