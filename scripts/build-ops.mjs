// Build a separate local OPS archive. Never edit an installed profile or exempt a version.
import { create, extract } from 'tar'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const [, , archive, destination] = process.argv
if (!archive || !destination)
  throw Error('Usage: node scripts/build-ops.mjs dsh-ops-0.5.11.tgz output-directory')
const integrity = 'v7h0gI8CUwAkQc0N9Ql9sjqvNMMbF1dss81UAfr0E1/TXWm1fJaws79rt9LG5KFMLdKy5bciSJ5d5vS0zgEI5w=='
const bytes = readFileSync(archive)
if (createHash('sha512').update(bytes).digest('base64') !== integrity)
  throw Error('需要 npm 官方 dsh-ops@0.5.11 原始归档，SHA-512 不匹配')
using staging = mkdtempDisposableSync(join(tmpdir(), 'dsh-ops-build-'))
const tmp = staging.path
const root = join(tmp, 'package')
// The Windows system tar can reject UTF-8 filenames on English runners.
await extract({ input: bytes, cwd: tmp, strict: true })
const host = '0.4.0-rc.1'
// The native worker verifies the original package version and binary digest
// against its provenance receipt. Keep all three intact.
const manifest = join(root, 'package.json')
const m = JSON.parse(readFileSync(manifest, 'utf8'))
m.engines.dsh = m.peerDependencies['@deepseek-ai/dsh'] = host
m.peerDependencies['@deepseek-ai/cordis'] = '4.3.0'
m.description = 'Unofficial compatibility build for DSH ' + host + '. ' + m.description
m.private = true
writeFileSync(manifest, JSON.stringify(m, null, 2) + '\n')
// get() on a PTC root exposes run_code only. Query the scoped registration
// without changing the later step-admission and permission checks.
const file = join(root, 'lib/adapter/dsh/tools-compat.js')
const source = readFileSync(file, 'utf8')
const access = /candidate(\??)\.registered\b/g
if (source.match(access)?.length !== 12) throw Error('Unexpected OPS tools adapter')
writeFileSync(file, source.replace(access, 'candidate$1.getRegistration'))
const output = resolve(destination, 'dsh-ops-' + m.version + '-dsh-' + host + '.tgz')
mkdirSync(resolve(destination), { recursive: true })
await create({ file: output, cwd: tmp, gzip: true, portable: true }, ['package'])
console.log(output)
