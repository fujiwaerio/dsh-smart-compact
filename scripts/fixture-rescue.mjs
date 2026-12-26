// Real-case CLI regression. Use a disposable private copy. Never acquire a write
// lease in either read-only fixture directory, and never pass any history to a model.
import {
  readFileSync,
  mkdirSync,
  writeFileSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  lstatSync,
  unlinkSync,
  rmdirSync,
} from 'node:fs'
import { resolve, join, sep } from 'node:path'
import { fixtures } from './fixtures.mjs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { strict as assert } from 'node:assert'
const repo = fileURLToPath(new URL('../', import.meta.url))
const main = resolve(process.env.DSH_PLUGIN_ROOT || repo, 'bin/cli.mjs')
const sandbox = resolve(repo, '.sandbox')
mkdirSync(sandbox, { recursive: true })
const sha = data => createHash('sha256').update(data).digest('hex')
const inputs = fixtures()
assert(inputs.length, 'Set DSH_FIXTURES to an explicit journal manifest')
for (const sample of inputs) {
  const raw = sample.read()
  const expected = sha(raw)
  const tmp = mkdtempSync(join(sandbox, 'journal-'))
  assert.equal(realpathSync(tmp), tmp)
  const log = join(tmp, 'session.v4.jsonl.zstd'),
    out = join(tmp, 'parts')
  const run = (command, ...args) =>
    JSON.parse(
      execFileSync(process.execPath, [main, command, log, ...args], {
        cwd: tmp,
        stdio: 'pipe',
        encoding: 'utf8',
        windowsHide: true,
      }),
    )
  try {
    writeFileSync(log, raw, { mode: 0o600, flag: 'wx' })
    const result = run('export', '--out', out, '--summary-window', '128000')
    const summary = join(tmp, 'summary.md')
    writeFileSync(summary, '模拟外部摘要。保留用户目标、明确授权、当前改动、核验结果和下一步。', {
      mode: 0o600,
      flag: 'wx',
    })
    const imported = run('import', '--from', out, '--summary', summary, '--apply')
    assert(imported.original === expected)
    const replaced = readFileSync(log)
    assert(sha(replaced) === imported.replacement)
    assert(replaced.subarray(0, raw.length).equals(raw))
    assert(imported.after < result.before)
    const rolled = run('rollback', '--backup', imported.backup, '--apply')
    assert(rolled.applied)
    assert(sha(readFileSync(log)) === expected)
    sample.read()
    console.log(JSON.stringify({ restored: true }))
  } finally {
    // Only descend into the unique directory just created. Never follow a link.
    const clean = p => {
      const actual = realpathSync(p)
      assert(
        p === actual && (p === tmp || p.startsWith(tmp + sep)) && tmp.startsWith(sandbox + sep + 'journal-'),
      )
      const stat = lstatSync(p)
      if (stat.isDirectory()) {
        for (const item of readdirSync(p)) clean(join(p, item))
        rmdirSync(p)
      } else {
        assert(stat.isFile() && stat.nlink === 1)
        unlinkSync(p)
      }
    }
    clean(tmp)
  }
}
