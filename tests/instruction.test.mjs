import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Controller, Store, detached } from '../lib/core.js'
import { fixture, add } from './fixture.mjs'

function sdk(s, text) {
  s.append(
    'system/message',
    {
      turn: 1,
      step: 1,
      message: {
        role: 'system',
        content: [
          { type: 'text', text: 'The following replaces the earlier instructions from tools:sdk.' },
          { type: 'text', text },
        ],
        source: { kind: 'system-prompt', sections: [{ name: 'tools:sdk', contentIndex: 1 }] },
      },
    },
    { surfaceOp: 'append' },
  )
}
function visible(s) {
  return s.surface.nodes
    .flatMap(n => s.deriveEventMessage(s.eventAt(n))?.content ?? [])
    .map(b => b.text)
    .join('\n')
}

test('the full latest instruction survives SDK messages and repeated native checkpoints', async () => {
  const f = fixture()
  const api = new Controller(f.host, new Store())
  const instruction = 'begin ' + 'note '.repeat(360) + 'Preserve every draft.' + ' tail'.repeat(540) + ' end'
  const last = add(f.s, instruction)
  sdk(f.s, 'old schema '.repeat(800))
  const preview = await api.preview(f.agent)
  assert(preview.floor >= f.meter.estimateMessage(f.s.deriveEventMessage(last)))
  const result = await api.compact(f.agent)
  assert(result.after >= preview.floor)
  assert(result.sdkSkipped > 0)
  assert(visible(f.s).includes(instruction))
  sdk(f.s, 'updated schema '.repeat(1100))
  assert((await api.compact(f.agent)).after < result.after + 100)
  assert(visible(f.s).includes(instruction))
  assert.equal(f.s.eventAt(last.seq).data.content[0].text, instruction)
})
test('file handles survive without passing bytes to a model', async () => {
  const f = fixture()
  const api = new Controller(f.host, new Store())
  f.s.append(
    'user/message',
    createUserMessage({
      content: [
        { type: 'text', text: 'Review the last file only.' },
        { type: 'file', attachment: { attachmentId: 'file-ref-test', name: 'draft.md', bytes: 600 } },
      ],
      source: { kind: 'user' },
    }),
    { surfaceOp: 'append' },
  )
  sdk(f.s, 'old schema '.repeat(400))
  await api.compact(f.agent)
  assert.match(visible(f.s), /file-ref-test/)
  assert.match(visible(f.s), /Review the last file only/)
  assert(!JSON.stringify(f.requests).includes('file-ref-test'))
})
test('a protected instruction plus a tiny system note is not worth a paid call', async () => {
  const f = fixture()
  const api = new Controller(f.host, new Store())
  const s = detached(SessionId('minimum'))
  f.agent.session = s
  f.agent.id = s.id
  const text = 'keep every detail '.repeat(400)
  add(s, text)
  sdk(s, 'small')
  assert.equal((await api.preview(f.agent)).callsMin, 0)
  assert.equal(await api.compact(f.agent), null)
  assert.equal(f.requests.length, 0)
  assert(visible(s).includes(text))
})
