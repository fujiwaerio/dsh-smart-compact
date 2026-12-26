import { detached } from './detached.js'
import { type Session, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { scanLog, eventLines, toHeaderLine } from '@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts'
import {
  scanZstdFrames,
  compressZstdFrame,
  createZstdFrameDecoder,
} from '@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts'

/** For a new unseeded test journal. Recovery always preserves the original bytes. */
export function encodeLog(session: Session) {
  return compressZstdFrame(
    JSON.stringify(toHeaderLine(session.header)) + '\n' + eventLines(session.snapshotEvents()) + '\n',
  )
}

/** Current DSH journal only. No migration, torn-frame repair or live writes. */
export function restoreLog(bytes: Buffer) {
  const frames = scanZstdFrames(bytes)
  if (frames.tornStart !== undefined) throw Error('存在不完整的 Zstd 帧，停止恢复')
  const decoder = createZstdFrameDecoder()
  const pieces: Buffer[] = []
  try {
    for (const part of decoder.decode(bytes, frames.frames)) pieces.push(Buffer.from(part))
  } finally {
    decoder.close()
  }
  const plain = Buffer.concat(pieces)
  const { meta, events, inheritedEventCount, committedBytes } = scanLog(plain)
  if (meta.version !== 4 || committedBytes !== plain.length || plain.at(-1) !== 10)
    throw Error('非完整 V4 会话')
  const session = detached(meta.id, meta, events, inheritedEventCount)
  return { session, length: events.length, meta }
}

export async function encodeTail(original: Buffer, session: Session, from: number) {
  const events = session.snapshotEvents(SessionLogOffset(from))
  const types = events.map(e => e.type)
  if (types[0] === 'session/end-seed') types.shift()
  if (
    types.join(',') !== 'compaction/start,compaction/summary,user/message,compaction/end' ||
    events.at(-1)?.type !== 'compaction/end'
  )
    throw Error('异常的压缩事件序列')
  const frame = await compressZstdFrame(eventLines(events) + '\n')
  return Buffer.concat([original, frame])
}
