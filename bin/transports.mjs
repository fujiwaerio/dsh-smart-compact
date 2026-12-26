// Native transports do not expose a command-input middleware on this build.
// Create narrow adapters in the installed plugin only, never edit a host file.
// MIT notices for all reused host code are included in NOTICE.md.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const signatures = {
  'dsh-sdk-jsonrpc-server/lib/index.js': 'E6054D45AEE17D816E13B0E793E93F798B2EAFB58E3ADCD70D4ED28C29C2FA74',
  'dsh-acp/lib/index.js': '724A2E3858EB7C89BE61F83E2F93D746E8174E5A0304F8501F6BA9D815281289',
  'dsh-headless/lib/index.js': '8619BC14BE16802B67F674E6E3C481036F62B4DC553DCE86204260726D1DD903',
  'dsh-headless/lib/json-stream-Dc3g2Bl1.js':
    'B3855E7169B03ABF0D747DC672C7EE6A39BE4CB019DDB2BA51433A308C093DB1',
}
function verified(root, name) {
  const bytes = readFileSync(join(root, 'node_modules/@deepseek-ai', name))
  if (createHash('sha256').update(bytes).digest('hex').toUpperCase() !== signatures[name])
    throw Error('此 DSH 版本 的入口文件与兼容基线不符，未应用适配 ' + name)
  return bytes
}
function replaceOnce(source, find, replace) {
  const at = source.indexOf(find)
  if (at < 0 || source.indexOf(find, at + find.length) >= 0) throw Error('适配锚点不唯一')
  return source.slice(0, at) + replace + source.slice(at + find.length)
}
function sdk(js) {
  const line = js.split('\n').find(x => x.includes('if (builtin === "compact" && separator === -1)'))
  if (!line) throw Error('找不到 SDK 命令分派点')
  return replaceOnce(js, line, '\tif (builtin === "compact") return "/" + descriptor.name + rawInput;')
}
function acp(js) {
  const start = 'async prompt(params, imageEnabled, requestSignal) {\n\t\tthis.assertActive();'
  js = replaceOnce(
    js,
    start,
    start +
      [
        '',
        '    const first = params.prompt.find(block => block.type === "text")?.text.trim();',
        '    if (first && /^\\/(compact|压缩)(?:\\s|$)/u.test(first)) {',
        '      if (params.prompt.length !== 1) throw invalidParams$1("compact accepts only text");',
        '      const line = first.replace(/^\\/压缩/u, "/compact");',
        '      const signal = requestSignal ?? new AbortController().signal;',
        '      const exec = await this.ctx.commands.execute(this.agent, line, [], signal);',
        '      if (!exec) throw internalError$1("compact unavailable");',
        '      await this.ctx.sessions.flush(this.agent.session);',
        '      if (signal.aborted) return {stopReason:"cancelled"};',
        '      const output = this.outputTail.then(() => this.notify({',
        '        sessionId: this.agent.id, update:{sessionUpdate:"agent_message_chunk",',
        '        content:{type:"text",text:exec.result.text}}}));',
        '      this.outputTail = output.catch(()=>{});',
        '      await output;',
        '      return {stopReason:"end_turn"};',
        '    }',
      ].join('\n'),
  )
  const cancel = 'cancelPrompt(detail) {'
  return replaceOnce(js, cancel, cancel + '\n    this.ctx.smartCompact.cancel(this.agent);')
}
function headless(js) {
  const begin = 'const selection = defaultModel.currentSelection();'
  js = replaceOnce(
    js,
    begin,
    'const compactLine = /^\\/(?:compact|压缩)(?:\\s|$)/u.test(task.trim()) ? task.trim().replace(/^\\/压缩/u,"/compact") : undefined;\n\t' +
      begin,
  )
  const setup = 'if (config.sessionId !== void 0) {\n\t\t\tconst previous = agent.model.current();'
  js = replaceOnce(js, setup, setup.replace('if (', 'if (!compactLine && '))
  const send = 'agent.followup(createUserMessage({'
  return replaceOnce(
    js,
    send,
    [
      'if (compactLine) {',
      '  const execution = await ctx.commands.execute(agent,compactLine,[],new AbortController().signal);',
      '  if (!execution) throw Error("compact unavailable");',
      '  await sessions.flush(agent.session);',
      '  const {kind,text}=execution.result;',
      '  if (projection === undefined) io.stdout.write(text+"\\n");',
      '  else projection.finish(text,kind==="success"?{kind:"completed"}:{kind:"error",error:{code:"COMPACT_ERROR",message:text}});',
      '  io.exit(kind==="success"?0:1);',
      '  return;',
      '}',
      send,
    ].join('\n'),
  )
}
export function transport(root, bundles, body) {
  const contains = name => bundles.includes('@deepseek-ai/' + name)
  const minimal = contains('dsh-sdk-minimal')
  const plan = contains('dsh-acp-app')
    ? ['acp', 'dsh-acp', 'acpAppStartup', acp]
    : contains('dsh-headless')
      ? ['headless-runner', 'dsh-headless', 'headlessStartup', headless]
      : minimal || contains('dsh-sdk-app')
        ? ['sdk-jsonrpc-server', 'dsh-sdk-jsonrpc-server', 'sdkAppStartup', sdk]
        : null
  if (!plan) return false
  const [id, name, startup, patch] = plan
  const source = verified(root, name + '/lib/index.js').toString('utf8')
  const put = (path, text) => body.set(path, Buffer.from(text))
  put('lib/transport-native.js', patch(source))
  if (name === 'dsh-headless')
    put('lib/json-stream-Dc3g2Bl1.js', verified(root, name + '/lib/json-stream-Dc3g2Bl1.js'))
  // Reuse the fully composed native configuration, including a user's overrides.
  put(
    'lib/transport.js',
    [
      'import * as native from "./transport-native.js"',
      'import {interpolate} from "@deepseek-ai/cordis-plugin-loader"',
      'export const inject = [...new Set([...native.inject,"loader","smartCompact","commands","compaction","' +
        startup +
        '"])]',
      'export function apply(ctx){',
      '  const tree=ctx.fiber.entry.parent.tree',
      '  const row=[...tree.entries()].find(e=>e.options.id==="' + id + '")',
      '  if(!row || !row.disabled)throw Error("Expected exactly one disabled native transport to adapt")',
      '  ctx.plugin(native,interpolate(ctx,row.options.config))',
      '}',
      '',
    ].join('\n'),
  )
  put(
    'profiles/transport.patch.yml',
    [
      '- id: ' + id,
      '  disabled: true',
      '- insert:',
      ...(minimal
        ? [
            '    - id: smart-compact-commands',
            "      name: '@deepseek-ai/dsh-commands'",
            '    - id: smart-compact-command',
            '      name: dsh-smart-compact/command',
          ]
        : []),
      '    - id: smart-compact-transport',
      '      name: dsh-smart-compact/transport',
      '',
    ].join('\n'),
  )
  return true
}
