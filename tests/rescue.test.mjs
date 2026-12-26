import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, appendFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fixture, add } from './fixture.mjs'
import { restoreLog, encodeLog } from '../lib/offline.js'
import { exportParts, importSummary, rollback, leaseLog } from '../lib/rescue.js'

async function sample() {
  mkdirSync('.sandbox', { recursive: true })
  const dir = mkdtempSync(resolve('.sandbox/rescue-'))
  const log = join(dir, 'session.v4.jsonl.zstd'),
    out = join(dir, 'private')
  const { s } = fixture()
  add(s, '不要外传 token=TEST_SECRET_12345')
  add(s, '保留最新指令')
  s.append('goal/change', {
    kind: 'goal/change',
    version: 1,
    operation: 'create',
    goal: {
      id: 'goal-demo',
      revision: 1,
      objective: 'Check the draft',
      phase: 'active',
      maxGoalRounds: 3,
    },
    roundsStarted: 0,
    createdAt: 1,
    updatedAt: 1,
  })
  s.append('todo/write', { todos: [{ content: 'Review results', status: 'in_progress' }] })
  s.append('model/selection', { provider: 'mock', model: 'chat', reasoningEffort: 'low' })
  const bytes = await encodeLog(s)
  writeFileSync(log, bytes)
  const summary = join(dir, 'summary.md')
  writeFileSync(summary, '用户授权本地测试。完成第一步。尚未发布。')
  return { dir, log, out, summary, bytes }
}

test('external handoff is private, dry run does not write and rollback restores exact bytes', async () => {
  const { log, out, bytes, summary } = await sample()
  const exported = await exportParts(log, out, { chunkTokens: 4096 })
  assert(exported.parts >= 3)
  assert(!JSON.stringify(exported).includes('TEST_SECRET'))
  for (let n = 1; n <= exported.parts; n++)
    assert(
      !readFileSync(join(out, 'part-' + String(n).padStart(3, '0') + '.txt'), 'utf8').includes('TEST_SECRET'),
    )
  await assert.rejects(exportParts(log, out, {}))
  const dry = await importSummary(log, out, summary, false)
  assert.equal(dry.applied, false)
  assert(dry.after < dry.before)
  assert.deepEqual(readFileSync(log), bytes)
  const complete = await importSummary(log, out, summary, true)
  assert(complete.applied)
  assert.deepEqual(readFileSync(join(complete.backup, 'original.zstd')), bytes)
  const final = readFileSync(log)
  assert.deepEqual(final.subarray(0, bytes.length), bytes)
  const { session } = restoreLog(final)
  assert.equal(session.id, 'case-1')
  const state = journal =>
    journal.snapshotEvents().filter(e => ['goal/change', 'todo/write', 'model/selection'].includes(e.type))
  assert.equal(state(session).length, 3)
  assert.deepEqual(state(session), state(restoreLog(bytes).session))
  assert(session.surface.nodes.includes(restoreLog(bytes).session.surface.nodes.at(-1)))
  assert(!JSON.stringify(session.snapshotEvents().slice(-4)).includes('TEST_SECRET'))
  await assert.rejects(importSummary(log, out, summary, true))
  assert(!(await rollback(log, complete.backup, false)).applied)
  assert.deepEqual(readFileSync(log), final)
  await rollback(log, complete.backup, true)
  assert.deepEqual(readFileSync(log), bytes)
})
test('interrupted log, changed inputs, writer contention and later edits refuse changes', async () => {
  const { log, out, summary, bytes } = await sample()
  const lease = await leaseLog(log)
  try {
    await assert.rejects(exportParts(log, out, {}))
    assert(!existsSync(out))
  } finally {
    await lease.release()
  }
  writeFileSync(log, bytes.subarray(0, -2))
  await assert.rejects(exportParts(log, out, {}))
  writeFileSync(log, bytes)
  await exportParts(log, out, {})
  const part = join(out, 'part-001.txt'),
    initial = readFileSync(part)
  appendFileSync(part, 'modified')
  await assert.rejects(importSummary(log, out, summary, true))
  assert.deepEqual(readFileSync(log), bytes)
  writeFileSync(part, initial)
  const done = await importSummary(log, out, summary, true)
  appendFileSync(log, 'invalid')
  const later = readFileSync(log)
  await assert.rejects(rollback(log, done.backup, true))
  assert.deepEqual(readFileSync(log), later)
})
