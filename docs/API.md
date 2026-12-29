# 接入接口与行为约定

## Cordis 服务

宿主插件注入 smartCompact。需要接收实际已加载的 Agent 实例，避免仅靠字符串 ID 在错误的作用域里创建另一个会话。以下示例在已打开的会话中预估一次压缩。

~~~ts
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Overrides } from 'dsh-smart-compact'

export const inject = ['smartCompact']

export async function inspectBeforeCompaction(ctx: Context, agent: Agent, signal: AbortSignal) {
  const once: Overrides = {
    route: { provider: 'demo', model: 'team/summary', effort: 'high' },
    target: 20,
    deep: true,
  }
  return ctx.smartCompact.preview(agent, once, signal)
}
~~~

| 方法 | 返回值与副作用 |
| --- | --- |
| preview(agent, options?, signal?) | 异步。获取模型元数据，估算分段、输入、摘要上限和可达下限。不发出推理请求 |
| compact(agent, options?, signal?) | 异步。通过 Agent 的维护任务进行手动压缩。成功返回用量、模型、次数和原生 result。无可用区间时返回 null |
| cancel(agent) | 同步。向当前压缩任务发出取消信号，返回是否找到了任务 |
| getStatus(agent) | 同步。当前路由、分项估算、进度、警告、本次运行最近结果和原生检查点摘要信息 |
| getSettings(agent) | 同步。返回合并后的有效配置 |
| saveSettings(agent, scope, values) | 异步。scope 为 session 或 global，部分字段合并保存，传 null 清除该层设置 |
| execute(agent, line, signal?) | 异步。执行完整 /compact 命令或参数串，返回原生命令结果 |

直接调用服务时宿主负责展示返回值。结构化 command/run、command/done 事件由 DSH 的 commands.execute 负责。若需要完整的原生命令生命周期，应使用 ctx.commands.execute(agent, line, [], signal)。手动压缩要求 Agent 空闲。摘要运行期间可以查询状态、停止任务或关闭弹窗。关闭弹窗后任务在宿主继续。

## 接入方式

`route: null` 每次读取会话当前模型，`followEffort: null` 同时继承会话明确选择的思考强度。可将 `followEffort` 设为模型声明的档位或 `"default"`。独立目标则用 `route: { provider, model, effort? }`，省略 effort 使用该模型默认。路由与强度作为一组逐层覆盖。旧配置的 `route: null` 仍表示完整跟随。切换服务商但尚未成功发送新请求时，默认用原服务商摘要，按新模型的窗口规划。

成功压缩的 `last.usage` 可选。`samples` 统计报告用量的流数，每个流取最后一份用量，含合并和重试。`inputTokens` 为未缓存输入，`outputTokens` 为输出。`cacheReadTokens` 和 `cacheWriteTokens` 仅在所有样本都报告相应字段时分别合计。没有样本时省略整个 usage。若 samples 小于 calls，只能解释有样本的部分。单次流在提供商内部可能再次发送。

- Web 中，在 agent-preset-registry 启动前安装 Cordis 的 loader/patch-context 监听器。仅在隔离 compaction 的组中替换已声明的原生引擎和配套命令。预设树已经复制了定义，不改写磁盘上的预设。动态注册的 ops-ptc 经过同一入口。
- Headless、ACP、SDK 和 SDK Minimal 使用宿主级 compaction。通过配置层停用原生默认实现，安装 SmartEngine 和命令。SDK Minimal 原本没有 commands 服务，适配层会挂载 DSH 自带的命令注册表。
- 命令行传输适配单独维护在 bin/transports.mjs。安装时核验宿主编译产物哈希，把入口复制到插件目录并进行限定位置的文本替换。通过 Cordis 读取原入口的最终配置，保留用户的模型、工作区、启动参数和协议初始化。Headless 支持普通和 JSON 输出。ACP 使用标准通知。SDK 通过内置命令身份识别参数。
- 客户端按钮注册在 conversation.input.right，弹窗挂载到 document.body。浏览器经 DSH Connection 的所有者认证访问 POST /api/dsh-smart-compact。接口只接受 JSON。模型目录只返回必要元数据，浏览器不接收历史文本和摘要正文。直接使用宿主服务返回的 result 包含摘要，请勿写入协议日志。

## 非图形环境

Headless 可在原工作目录运行 `dsh --profile headless --json "/compact --status"`。继续已有会话时添加 `--session-id` 和实际会话 ID。ACP 使用 `session/prompt` 的单个文本块，结果通过 `session/update` 返回。SDK 和 SDK Minimal 使用 `session/query` 的纯文本块，返回原生 `command` 结果。协议适配不会向标准输出附加状态日志。

`getStatus` 中的 `sources.route` 和 `sources.payload` 给出已保存设置的来源。`payloadEnabled` 表示 413 选项，`payloadCooldownUntil` 是冷却截止的 Unix 毫秒数，无冷却时省略。`last.reason` 区分 manual、pressure、overflow、budget、payload、region，`last.calls` 包含所有摘要调用。`payload` 只在主请求的 413 恢复中使用。

~~~ts
await ctx.smartCompact.saveSettings(agent, 'session', { compactOnPayloadTooLarge: true })
await ctx.smartCompact.saveSettings(agent, 'session', { allowCrossProvider: false })
~~~

撤销时原有跨服务商路由恢复跟随，不要求原服务商在线。启用 413 恢复会产生额外摘要费用，详见[次数和冷却限制](../README.md#可选的-413-恢复)。

## 请求与事务

普通步骤开始前按待选模型、预留输出、当前请求头和待提交消息计量。在适配器收到主请求之前，再根据写入的系统更新和工具定义检查压力。最后一层只识别 DSH 标记的 Agent Loop 请求，避免对摘要请求递归触发。默认使用 DSH TokenMeter，分段另用保守的文本与 UTF-8 字节预算。

摘要请求直接走 ctx.llm.stream，purpose 为 compaction。请求含 provider、model、maxTokens、信号、独立系统指令和一条资料消息。只有选定明确强度时才写入 reasoningEffort，默认值留给适配器。无 tools、无子会话。不能用于判断历史事实真伪。拒绝空响应、思考块替代正文、工具调用、未正常终止的流和未收敛的分层结果。

SmartEngine 继承 BasicCompactionEngine，复用同一版本的 compactSurfaceRegion、原生消息替换、工具配对检查和 sessions.flush。覆盖范围在提交之前须与当前会话一致。新消息、收件箱改动、模型选择和其他状态变化会使旧摘要失效。查询命令产生的纯生命周期事件不影响正文。摘要阶段失败只留下原生失败事务，原始可见消息不被摘要替换。写入成功后的持久化异常由宿主报告，此时请先检查会话和存储，避免盲目重发。

## 有限重试

| 情况 | 行为 |
| --- | --- |
| 主请求超限 | 同一连续失败序列最多压缩并重发一次。只有计量严格变小才重发 |
| 主请求 429、504 | 合计最多两次等待重发，遵守有效的服务端等待。超过 120 秒停止 |
| 参数拒绝、普通 400 | 在通用重试前停止。图像卸载仍交给 DSH 专用恢复逻辑 |
| 模型切换 | 按目标窗口和预留重新计算。预检查失败保留原请求头，并给出 MODEL_SWITCH_COMPACTION_FAILED |
| 请求体过大 | 默认停止。可选一次压缩，实测缩小后才重发一次。该轮任一摘要失败即终止，不应用下列重试策略 |
| 摘要 504 | 同段短暂等待后再试一次，再将资料二分。单段递归最多三层 |
| 摘要 429 | 所有工作者共用冷却，后续并发降到 1。单次请求至多两次等待重发 |
| 摘要超限或截断 | 尝试更小的分段并重新合并。不会用截断正文作为检查点 |

所有摘要调用共享次数上限。普通层级合并最多十轮，若摘要不再缩短会停止。未识别的主请求故障由宿主原策略处理。

## 安装维护

升级或更换 DSH fork 后，先卸载先前版本并运行兼容性验证。若新版本的入口哈希变化，不能只改哈希来绕过检查。应重新核对实际命令分派、流输出、关闭流程、V4 格式与宿主声明，重建插件并在隔离目录复测。卸载不需要原来的 DSH 版本仍在运行。
