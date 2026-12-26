import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'

type Row = PresetDefinition['plugins'][number]
const engine = 'dsh-smart-compact/engine'
const command = 'dsh-smart-compact/command'

/** Only transform copies of native declarations. Never change persistent preset definitions. */
export function enhance<T extends Pick<PresetDefinition, 'plugins'>>(definition: T): T {
  const basic = (row: Row) => row.name === '@deepseek-ai/dsh-compaction-basic' || row.name === engine
  const owns = (rows: readonly Row[]): boolean =>
    rows.some(
      row =>
        row.disabled !== true &&
        (basic(row) || !!(row.group && Array.isArray(row.config) && owns(row.config))),
    )
  if (!owns(definition.plugins)) return definition
  let found = false,
    hasCommand = false,
    declaredCommand = false
  const replace = (rows: readonly Row[]): Row[] =>
    rows.map(row => {
      if (row.disabled === true && row.group) return row
      if (row.group && Array.isArray(row.config)) return { ...row, config: replace(row.config) }
      if (basic(row)) {
        if (row.disabled === true) return row
        if (found) return { ...row, disabled: true }
        found = true
        return { ...row, name: engine }
      }
      if (row.name === '@deepseek-ai/dsh-command-compact' || row.name === command) {
        declaredCommand = true
        if (row.disabled === true) return row
        if (hasCommand) return { ...row, disabled: true }
        hasCommand = true
        return { ...row, name: command }
      }
      return row
    })
  const plugins = replace(definition.plugins)
  // Do not create a second service inside a preset that owns a custom backend.
  if (found && !declaredCommand) plugins.push({ id: 'smart-compact-command', name: command })
  return { ...definition, plugins }
}

export function installPresetHook(ctx: Context) {
  // The loader calls this after importing the group and before mounting its children.
  // PresetTree has already cloned the entries, including late dsh-ops registrations.
  ctx.on(
    'loader/patch-context',
    async (entry, next) => {
      const opts = entry.options
      if (opts.group && opts.isolate?.compaction && Array.isArray(opts.config)) {
        opts.config = enhance({ plugins: opts.config }).plugins
      }
      await next()
    },
    { global: true, prepend: true },
  )
}
