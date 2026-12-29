import { build } from 'esbuild'
import { existsSync, lstatSync, readdirSync, unlinkSync, readFileSync, writeFileSync } from 'node:fs'
import { locate } from '../bin/host.mjs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const cli = locate(undefined, true)
const { version } = JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8'))
const peer = JSON.parse(readFileSync('node_modules/@deepseek-ai/dsh-compaction-basic/package.json', 'utf8'))
if (peer.version !== version) throw Error('DSH 版本与构建依赖不一致，请重新执行 bootstrap')
for (const dir of ['lib', 'lib/shared', 'lib/types']) {
  if (existsSync(dir) && !lstatSync(dir).isDirectory()) throw Error('Invalid build output directory ' + dir)
}
if (existsSync('lib/shared'))
  for (const file of readdirSync('lib/shared')) {
    if (/^chunk-[A-Z0-9]+\.js$/.test(file)) unlinkSync('lib/shared/' + file)
  }
const host = ['index', 'engine', 'command', 'registry', 'offline', 'core', 'rescue'].filter(x =>
  existsSync('src/' + x + '.ts'),
)
execFileSync(
  process.execPath,
  [
    'node_modules/typescript/bin/tsc',
    '--declaration',
    '--emitDeclarationOnly',
    '--noEmit',
    'false',
    '--outDir',
    'lib/types',
  ],
  { stdio: 'inherit' },
)
if (host.length)
  await build({
    entryPoints: host.map(x => 'src/' + x + '.ts'),
    outdir: 'lib',
    platform: 'node',
    define: {
      DSH_REQUEST_EVENT: JSON.stringify(
        version === '0.3.0-rc.4' ? 'agent/request-error' : 'agent/request-finish',
      ),
    },
    format: 'esm',
    preserveSymlinks: true,
    target: 'node24',
    bundle: true,
    splitting: true,
    chunkNames: 'shared/[name]-[hash]',
    legalComments: 'inline',
    external: ['koffi'],
    plugins: [
      {
        name: 'dsh-peers',
        setup(ctx) {
          // Bundle the native transaction and JSONL codec from the pinned DSH source.
          // Runtime services and identity-bearing classes must be shared with the host.
          ctx.onResolve({ filter: /^@deepseek-ai\// }, args =>
            args.path.includes('/src/') ? undefined : { path: args.path, external: true },
          )
        },
      },
    ],
  })
if (existsSync('src/client.tsx'))
  await build({
    entryPoints: ['src/client.tsx'],
    outfile: 'lib/client.js',
    platform: 'browser',
    format: 'cjs',
    target: 'es2022',
    bundle: true,
    tsconfigRaw: { compilerOptions: { jsx: 'react' } },
    external: ['react', 'react-dom'],
    loader: { '.css': 'text' },
    banner: {
      js: 'window.__ModuleLoader__.load({id:"dsh-smart-compact",factory:(require)=>{const module={exports:{}};const exports=module.exports;',
    },
    footer: { js: 'return module.exports;}});' },
  })
writeFileSync('lib/host.json', JSON.stringify({ version }) + '\n')
