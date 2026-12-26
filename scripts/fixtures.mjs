import { readFileSync, lstatSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createHash } from 'node:crypto'

// Opt in only. Never infer a user's session directory, enumerate logs or put
// private paths, fingerprints or measured lengths into release reports.
export function fixtures(manifest = process.env.DSH_FIXTURES) {
  if (!manifest) return []
  try {
    const entries = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, ''))
    if (!Array.isArray(entries) || entries.length === 0) throw Error()
    return entries.map(({ log, sha256 }) => {
      if (
        typeof log !== 'string' ||
        !/\.jsonl\.zstd$/.test(log) ||
        typeof sha256 !== 'string' ||
        !/^[\da-f]{64}$/i.test(sha256)
      )
        throw Error()
      const file = resolve(dirname(manifest), log)
      const digest = sha256.toLowerCase()
      return {
        read() {
          try {
            if (!lstatSync(file).isFile()) throw Error()
            const bytes = readFileSync(file)
            if (createHash('sha256').update(bytes).digest('hex') !== digest) throw Error()
            return bytes
          } catch {
            throw Error('Private journal is unreadable or has changed')
          }
        },
      }
    })
  } catch {
    throw Error('Invalid DSH_FIXTURES manifest')
  }
}
