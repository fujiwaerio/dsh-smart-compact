// Runs the shipped archive against an isolated DSH installation profile.
// No live sessions are opened, and no package is installed to a user's home.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  mkdtempSync,
  mkdirSync,
  lstatSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from 'node:fs'
import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { locate, plugin } from '../bin/host.mjs'
import { fixtures } from './fixtures.mjs'
const root = fileURLToPath(new URL('../', import.meta.url))
process.chdir(root)
const cli = locate(undefined, true)
const native = existsSync(join(cli, 'runtime/node.exe')) ? join(cli, 'runtime/node.exe') : process.execPath
const dir = mkdtempSync(join(tmpdir(), 'dsh-smart-qa-'))
const dest = join(root, 'dist')
mkdirSync(dest, { recursive: true })
assert(lstatSync(dest).isDirectory())
const exec = promisify(execFile)
const invoke = async (bin, args, env = process.env) => {
  const { stdout, stderr } = await exec(bin, args, {
    encoding: 'utf8',
    env,
    windowsHide: true,
    timeout: 150000,
    maxBuffer: 4 * 1024 * 1024,
  })
  return stdout + '\n' + stderr
}
const node = (...args) => invoke(process.execPath, args)
const report = {
  version: plugin.version,
  node: process.version,
  platform: process.platform,
  architecture: process.arch,
  ops: process.env.DSH_OPS_ROOT
    ? JSON.parse(readFileSync(join(process.env.DSH_OPS_ROOT, 'package.json'))).version
    : null,
  baseline: JSON.parse(readFileSync(join(cli, 'package.json'))).version,
}
if (!report.ops) console.log('DSH_OPS_ROOT not set. Web uses standard, ops-ptc will not be claimed.')
await node('scripts/build.mjs')
console.log('build and declarations OK')
const tests = readdirSync('tests')
  .filter(n => n.endsWith('.test.mjs'))
  .map(n => 'tests/' + n)
const tap = await node(
  '--max-old-space-size=6144',
  '--test',
  '--test-concurrency=1',
  '--test-reporter=tap',
  ...tests,
)
report.tests = Object.fromEntries(
  [...tap.matchAll(/^# (tests|pass|fail|skipped|cancelled) (\d+)/gm)].map(m => [m[1], Number(m[2])]),
)
const privateCases = fixtures().length
assert(report.tests.pass && report.tests.fail === 0 && report.tests.cancelled === 0)
assert.equal(report.tests.skipped, privateCases ? 0 : 1)
console.log('tests', report.tests)
const npm = process.env.npm_execpath
assert(npm, 'Run this check using npm run verify')
const name = 'dsh-smart-compact-' + report.version + '.tgz'
const packed = join(dest, name)
await node(npm, 'pack', '--silent', '--ignore-scripts', '--pack-destination', dest)
const files = (await invoke('tar', ['-tzf', packed])).trim().split(/\r?\n/)
assert(
  files.every(
    file =>
      /^package\/(lib\/|docs\/|examples\/|bin\/|profiles\/|README\.md$|LICENSE$|NOTICE\.md$|package\.json$|cordis\.patch\.yml$)/.test(
        file,
      ) &&
      !file.includes('..') &&
      !/\.(zstd|log|jsonl|tmp|env)$/.test(file),
  ),
)
for (const file of [
  'bin/cli.mjs',
  'bin/host.mjs',
  'docs/API.md',
  'docs/COMPATIBILITY.md',
  'docs/OFFLINE.md',
  'examples/settings.json',
  'lib/client.js',
  'lib/host.json',
  'lib/index.js',
  'lib/types/index.d.ts',
  'lib/rescue.js',
  'NOTICE.md',
  'LICENSE',
  'README.md',
])
  assert(files.includes('package/' + file), file)
await invoke('tar', ['-xzf', packed, '-C', dir])
const archive = join(dir, 'package')
assert.equal(JSON.parse(readFileSync(join(archive, 'lib/host.json'))).version, report.baseline)
const manifest = JSON.parse(readFileSync(join(archive, 'package.json')))
assert.equal(manifest.license, 'SEE LICENSE IN LICENSE')
assert.match(readFileSync(join(archive, 'LICENSE'), 'utf8'), /^MIT \+ NO CLAUDE License \(MITNC-1\.0\)/)
assert.match(readFileSync(join(archive, 'NOTICE.md'), 'utf8'), /Copyright \(c\) 2026 DeepSeek/)
for (const file of files) {
  assert(
    /^package\/(?:(?:bin\/[\w-]+\.mjs|lib\/(?:host\.json|shared\/chunk-[A-Z0-9]+\.js|types\/[\w-]+\.d\.ts|[\w-]+\.js)|docs\/[\w-]+\.(?:png|md)|profiles\/[\w-]+\.patch\.yml|examples\/settings\.json)|README\.md|LICENSE|NOTICE\.md|package\.json|cordis\.patch\.yml)$/.test(
      file,
    ),
    file,
  )
  if (file.endsWith('.png')) continue
  const data = readFileSync(join(dir, file), 'utf8')
  assert(
    !/(?:\b[A-Z]:[\\/][\w. -]+[\\/]|\/(?:home|Users)\/[^/\s]+\/|session-[0-9a-f]{8}-[\da-f-]{27,}|(?:github_pat_|ghp_|sk-)[\w-]{16,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/i.test(
      data,
    ),
    'Unexpected private material in ' + file,
  )
}
report.archive = {
  file: name,
  bytes: readFileSync(packed).length,
  sha256: createHash('sha256').update(readFileSync(packed)).digest('hex'),
  files: files.length,
}
console.log('packed', report.archive)
const env = {
  ...process.env,
  DSH_TEST_HOME_PARENT: join(dir, 'profiles-test'),
  DSH_PLUGIN_ROOT: archive,
  DSH_CLI_ROOT: cli,
}
const run = (...args) => invoke(native, args, env)
if (privateCases) {
  const output = await run('scripts/fixture-rescue.mjs')
  report.offline = output
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  assert.equal(report.offline.length, privateCases)
  assert(report.offline.every(x => x.restored))
  console.log('private fixture replays OK')
}
const profiles = ['web', 'headless', 'acp', 'sdk', 'sdk-minimal']
const jobs = []
let browserJob
const results = []
for (const profile of profiles) {
  const gui = profile === 'web'
  for (const mode of [gui ? 'browser' : 'installed', 'uninstalled', 'loop', ...(gui ? [] : ['stdio'])]) {
    const check = async () => {
      const output =
        mode === 'stdio'
          ? await run('scripts/protocol.mjs', profile)
          : mode === 'browser'
            ? await invoke(native, ['scripts/smoke.mjs', profile, mode], {
                ...env,
                DSH_TEST_HOME_PARENT: join(root, '.sandbox'),
              })
            : await run('scripts/smoke.mjs', profile, mode)
      const row = { profile, mode }
      if (mode === 'stdio') {
        const res = JSON.parse(output.split('\n')[0])
        assert.equal(res.stray, 0)
        row.packets = res.packets
        row.stray = res.stray
      } else {
        const info = JSON.parse(
          output
            .split('\n')
            .find(s => s.startsWith('[smoke] '))
            .slice(8),
        )
        if (gui) {
          row.presets = info.presets
          if (report.ops) assert(info.presets.includes('ops-ptc'))
        }
        assert(
          !output.includes('entries did not activate') && !output.includes('entry did not activate'),
          output.slice(0, 540),
        )
        if (mode === 'loop') {
          row.turns = output.split('\n').filter(s => s.startsWith('[loop]')).length
          const ok = output.split('\n').find(s => s.startsWith('[loop-ok] '))
          assert(ok && row.turns > 0 && row.turns === JSON.parse(ok.slice(10)).turns)
          if (gui && report.ops) {
            row.opsReads = JSON.parse(ok.slice(10)).opsReads
            assert.equal(row.opsReads, 2)
          }
        } else if (mode !== 'uninstalled') {
          const r = JSON.parse(
            output
              .split('\n')
              .find(s => s.startsWith('[exercise] '))
              .slice(11),
          )
          row.calls = r.calls
          row.before = r.before
          row.after = r.after
        }
      }
      console.log('OK', profile, mode)
      results.push(row)
    }
    if (mode === 'browser') browserJob = check
    else jobs.push(check)
  }
}
const errors = []
// Keep Chromium startup separate from concurrent Node host boot on hosted runners.
assert(browserJob)
try {
  await browserJob()
} catch (e) {
  console.error(
    String(e.stderr || e.message)
      .slice(-2600)
      .replace(/token=[^&\s]+/gi, 'token=hidden'),
  )
  throw Error('Web browser acceptance failed')
}
await Promise.all(
  Array.from({ length: 3 }, async () => {
    while (jobs.length) {
      const job = jobs.shift()
      try {
        await job()
      } catch (e) {
        // Keep the failing assertion instead of truncating inside the preset list.
        const detail = String(e.stderr || e.message).replace(/token=[^&\s]+/gi, 'token=hidden')
        console.error('acceptance failed', e.cmd || '', detail.slice(-2600))
        errors.push(e)
      }
    }
  }),
)
assert.equal(errors.length, 0)
report.host = results.sort((a, b) => (a.profile + a.mode).localeCompare(b.profile + b.mode))
writeFileSync(join(dest, 'verification.json'), JSON.stringify(report, null, 2) + '\n')
console.log('verified ' + results.length + ' profiles and modes')
