# DSH 0.4 候选版与分段压缩审计

本次核对时，官方 npm 的 `next` 为 `0.4.0-rc.1`，没有无后缀的 0.4.0。上游 Git HEAD 和 [dsh-v0.4.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/tree/a27af8b2726eccfcbdbffc1c79b5100248bb81bc) 指向同一提交。另以 0.3.0-rc.4 验证现有用户路径。结论限定到这两个构建。

## 哪些旧假设已经改变

| 位置 | 0.4.0-rc.1 的行为 | 插件处理 |
| --- | --- | --- |
| [当前模型](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/packages/core/agent/src/model-selection.ts#L106-L119) | 会话记录优先，未选择时才读取 Agent 启动配置 | 每次压缩读取当前会话。单次只改强度不锁定模型。切换服务商未完成时仍保护旧历史 |
| [内置摘要](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/packages/compaction/compaction-basic/src/summarizer.ts#L207-L236) | 复用对话前缀、工具及其历史，同路由且支持时已能传递思考强度 | 独立分段、脱敏，无可调用工具。固定模型或跟随模型的强度均可单独选择 |
| [原生引擎](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/packages/compaction/compaction-basic/src/index.ts#L243-L339) | 可以缩减工具结果，未固定摘要目标时有备用路由 | 保留插件有界分段和合并，不自动跨服务商。引用与尾部保留只处理一次 |
| [请求结束事件](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/packages/core/agent/src/runtime-types.ts#L440-L459) | 新事件覆盖成功、失败和截断，重发会丢弃本次输出 | 0.3 监听 request-error，0.4 监听 request-finish。错误先分类，其余交还宿主。主回答已有部分输出时插件不丢弃后重发，摘要截断绝不写入检查点 |
| [输出预算](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/packages/llm/llm/src/output-cap.ts#L97-L121) | 新的动态裁剪下限是配置值与 1024 之中的较小值，显式配置 1 仍可能传下去 | 过低的显式上限在主请求前停止。超窗时先检查保留内容和待提交消息能否腾出空间 |

0.4 的 [原生事务](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/packages/compaction/compaction-basic/src/region.ts#L32-L97) 新增附件、工具裁剪、近期引用和省略策略。构建时绑定对应版本的事务和事件，关闭重复摘录及丢弃早期消息。在线仍由原生事务提交。SDK、ACP 和 Headless 的四个入口文件哈希与旧基线一致。

## OPS 适配

[官方 dsh-ops 0.5.11](https://github.com/T-Auto/dsh-ops/tree/v0.5.11) 的清单和自身启动检查均排除 0.4。独立兼容包限定到 DSH 0.4.0-rc.1 与 Cordis 4.3.0。0.4 的工具服务用 `getRegistration(name, scope)` 读取作用域内的定义。直接调用 `get()` 只能看到 PTC 根入口，会遗漏供程序调用的工具。适配修改 OPS 的工具查询，保留工具准入与权限检查，无需修改 DSH。

归档只更改 `package.json` 及 `lib/adapter/dsh/tools-compat.js`。原生 worker 校验同时匹配包版本、平台、文件名和二进制摘要，所以保留版本 0.5.11 和原始收据。0.4 改变了 SDK 渲染格式，OPS 原有的 ToolOutputMap 别名折叠对新格式不会生效，当前保留完整 SDK。历史摘要仍可精简可重建的 SDK 说明。

## 缓存与调度

前缀缓存取决于实际输入前缀及提供商策略。主对话使用相同模型、相同 sessionId 也不能保证命中。摘要改用了独立系统提示，排除了工具定义、附件和推理内容。压缩后，主对话从检查点开始也会改变前缀。把历史恢复成含工具的原始请求来追求命中会改变当前的数据边界。详见 [DeepSeek 的缓存规则](https://api-docs.deepseek.com/guides/kv_cache/)和 [OpenAI 的提示缓存说明](https://developers.openai.com/api/docs/guides/prompt-caching/)。

本版优先减少无效调用。单个会话同时只有一个压缩任务，默认最多三个分段并行，合并按原顺序。每个任务独立调度，多个会话同时运行时并发会相加。共享限流较紧的账号可用 `/compact --settings --concurrency 1`。遇到 429 时本任务降到单并发并等待，服务端等待超过两分钟则停止。504 先重试一次，再缩小输入，缩小后仍超时就停止。独立的 413 开关默认关闭，开启后的单轮恢复不执行这套摘要重试。

| 合成历史 | 原分段调用 + 合并 | 调整后分段调用 + 合并 | 峰值并发 |
| --- | ---: | ---: | ---: |
| 850,000 token | 53 + 1 | 28 + 1 | 3 |
| 950,000 token | 61 + 1 | 32 + 1 | 3 |

复现实验见 `tests/scale.test.mjs`。摘要窗口 128,000，普通模式，固定短摘要。原来刚超过预算的消息对半切分，两半常常各占一段。现在按实际剩余空间切分超长组，保留每段的工具引用与字符边界。可完整放入一段的调用和结果仍整体装入。重复长文本放大了此次差别。真实摘要较长、需要多轮合并或模型限流时，调用次数会变。

用 `/compact --preview` 看当前内容和最低调用次数，用 `/compact --status` 核对最近一次成功任务的服务商计量。按 [DSH 用量定义](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/packages/llm/llm/src/types.ts#L185-L206)，未缓存输入、缓存读、缓存写互不重叠。只在统计完整时按模型各自费率计算三类输入及输出费用。任务失败、适配器内部重试、后续主对话缓存变化都可能带来额外费用。没有调用付费模型来推测命中率、摘要质量或账单。
