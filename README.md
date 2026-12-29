# dsh-smart-compact

[![Windows CI](https://github.com/fujiwaerio/dsh-smart-compact/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/fujiwaerio/dsh-smart-compact/actions/workflows/ci.yml) · [下载预览版](https://github.com/fujiwaerio/dsh-smart-compact/releases) · [GitHub Packages](https://github.com/fujiwaerio/dsh-smart-compact/packages)

把过长的 DeepSeek Harness 会话分段摘要，写成 DSH 原生检查点，然后继续使用同一个会话。可以单独选摘要模型和思考强度，主模型、Goal、Todo 和原始事件仍由 DSH 管理。

> **安装预览版**　[v0.3.0-pre.1 下载页](https://github.com/fujiwaerio/dsh-smart-compact/releases/tag/v0.3.0-pre.1)和[对应安装说明](https://github.com/fujiwaerio/dsh-smart-compact/blob/v0.3.0-pre.1/README.md)仅适用于 DSH CLI 0.3.0-rc.4。下文介绍 main 分支的 pre.2 源码。使用 DSH 0.4.0-rc.1 时，请按[开发文档](docs/DEVELOPMENT.md)单独构建。

**0.3.0-pre.2** 分别为 DSH CLI **0.3.0-rc.4** 和 **0.4.0-rc.1** 构建。使用 Windows x64 和 Node.js 24.22.3 或更新的 24.x。覆盖 Web、Headless、ACP、SDK 和 SDK Minimal。Web 的 `ops-ptc` 在 0.3 使用官方 dsh-ops 0.5.11，在 0.4 使用[独立的 OPS 兼容包](#在-040-rc1-上使用-ops-ptc)。详见[兼容性报告](docs/COMPATIBILITY.md)和[上游与缓存审计](docs/AUDIT.md)。

## 在 0.4.0-rc.1 上使用 ops-ptc

只使用内置预设时跳过本节。先关闭 CLI 启动的 Web，备份 Web 配置和锁文件。将校验过的 OPS 归档留在固定目录，在该目录执行下列 PowerShell 命令。之后按下一节安装对应的压缩插件。

~~~powershell
$ops = (Resolve-Path .\dsh-ops-0.5.11-dsh-0.4.0-rc.1.tgz).Path
dsh plugin --profile web add $ops
~~~

重启后选择 OPS (PTC)。该归档是基于官方 0.5.11 的非官方适配，保留原生 worker 和版本号。请按文件名和 SHA-256 区分。直接更新到 npm 的原版 0.5.11 会丢失适配。若安装目录旁还有全局 dsh-ops，宿主可能优先加载它。遇到版本拒绝时先核对加载路径。无需 `allow-version`。

回滚时退出 Web，执行 `dsh plugin --profile web remove dsh-ops`。退回 DSH 0.3.0-rc.4 后可用 `dsh plugin --profile web add dsh-ops@0.5.11` 恢复官方包。切换宿主时也要更换压缩插件。两个插件独立卸载。

![在 Web 中选择模型并预估分层压缩](docs/web-preview.png)

## 从发布包安装

先退出要更新的 DSH 宿主。以下 PowerShell 命令从下载目录运行。示例默认只安装 Web。需要五个 CLI 配置时，把第一行改成 `$profiles = 'web,headless,acp,sdk,sdk-minimal'`。

~~~powershell
$profiles = 'web'
# DSH 0.4.0-rc.1 请改用 dsh-smart-compact-0.3.0-pre.2-dsh-0.4.0-rc.1.tgz
$archive = '.\dsh-smart-compact-0.3.0-pre.2.tgz'
Get-FileHash -LiteralPath $archive -Algorithm SHA256
$bundle = Join-Path $env:TEMP ('smart-compact-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $bundle | Out-Null
tar -xzf $archive -C $bundle
$tool = Join-Path $bundle 'package\bin\cli.mjs'
node $tool install --profile $profiles --dry-run
node $tool install --profile $profiles
node $tool status --profile $profiles
~~~

将下载包的哈希与 `SHA256SUMS.txt` 核对后再解包。若自动发现失败，设置 `DSH_CLI_ROOT` 或传入 `--cli-root`，指向包含 `package.json` 和 `node_modules` 的 `@deepseek-ai/dsh` 目录。`--home` 可以指定独立的 DSH 数据目录，默认依次使用 `DSH_HOME` 和用户目录下的 `.dsh`。

安装器在选中的配置内登记本地依赖和 bundle，写入 `.smart-compact/vendor`、收据和插件副本。命令行协议入口经版本和文件哈希核对后在插件目录内生成。安装不修改宿主安装目录、预设定义和已有的 `cordis.patch.yml`。请保留解包目录以便卸载。

重新启动 CLI 管理的 Web，打开会话。点击模型选择器旁的压缩按钮，或先发送 `/compact --preview`。预估和状态查询可能读取模型目录，均不调用摘要模型。**开始压缩会把筛选后的历史发送到所选模型，可能产生费用。**

## 使用 GitHub Packages

此入口面向 DSH 0.3.0-rc.4。0.4.0-rc.1 请使用上面标注宿主版本的独立归档。下例固定到已发布的预览版，开发分支新增选项需要使用新构建。

GitHub Packages 提供带作用域的命令行安装器，内部保留 DSH 使用的插件名。只想下载插件时，可直接使用上面的 Releases 附件。使用 npm 客户端需要账号具有包读取权限，并按 [GitHub 的 npm 注册表说明](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry) 完成登录。不要把令牌写入仓库。

~~~powershell
npm login --scope=@fujiwaerio --auth-type=legacy --registry=https://npm.pkg.github.com
npm install --global @fujiwaerio/dsh-smart-compact@0.3.0-pre.1 --registry=https://npm.pkg.github.com
dsh-smart-compact install --profile web --dry-run
dsh-smart-compact install --profile web
~~~

更新前先退出目标宿主。卸载时先运行 `dsh-smart-compact uninstall --profile web`，再按需移除全局 npm 包。

## 手动压缩

| 命令 | 用途 |
| --- | --- |
| `/compact` | 按生效设置压缩一次 |
| `/compact --follow` | 本次跟随会话当前的服务商、模型与显式思考强度 |
| `/compact --follow --effort high` | 本次跟随会话模型，摘要强度固定为 high |
| `/compact --settings --session --follow --effort default` | 这次会话始终跟随模型，摘要强度由该模型决定 |
| `/compact --preview` | 查看范围、分段数、预计输入和保留下限 |
| `/compact --status` | 查看系统提示、SDK 说明、工具定义、工具结果、普通对话、来源和最近结果 |
| `/compact --model demo/team/summary --effort high` | 单次指定服务商、支持多级名称的模型和思考强度 |
| `/compact --target 20% --deep` | 强制分层，目标为主模型总窗口的 20% |
| `/compact --cancel` | 取消当前会话的压缩 |
| `/compact --settings` | 查看生效设置 |
| `/compact --settings --session --target 25%` | 保存当前会话覆盖 |
| `/compact --settings --follow --normal` | 全局恢复跟随模型和自动分段 |
| `/compact --settings --reset --session` | 清除当前会话覆盖，回到全局设置 |
| `/compact --settings --reset` | 清除全局覆盖，保留会话设置 |

将 `demo/team/summary` 换成 DSH 已注册的 `服务商/模型`。Web 可在「服务商」选择「跟随会话」，再独立选择「跟随会话」「模型默认」或模型声明的强度。单改强度不会锁住跟随的模型。换到不支持该强度的模型时会明确报错。用 `/compact --settings --session --follow` 恢复完整跟随，去掉 `--session` 修改全局默认。

Web 和 `/compact --status` 显示最近成功压缩中返回用量的调用数、未缓存输入、输出、缓存读取与写入。未报告的字段显示未知。分段摘要会重组并脱敏历史，即使使用相同模型，也不能保证复用主会话缓存。

**跨服务商默认关闭。** 若确需授权，在弹窗勾选目标服务商，或在同一条命令中同时提供 `--model` 和 `--allow-cross-provider`。保存为默认值会保留授权。改用另一服务商需重新授权。`/compact --settings --same-provider` 可撤销全局授权，添加 `--session` 可单独撤销会话授权。撤销外部目标后恢复跟随。主模型切换期间按目标窗口规划，默认仍由原服务商生成摘要。

## 自动预防和异常恢复

窗口扣除预留输出后才是可用输入预算。插件先计量历史、待提交消息和工具定义，在主请求发出前再检查新增的系统与工具说明。弹窗分别显示总窗口占比与输入压力。

| 输入预算占用 | 默认行为 |
| --- | --- |
| 低于 65% | 正常运行 |
| 65% 到低于 75% | 提醒占用，标出异常膨胀 |
| 75% 到低于 85% | 自动分段压缩 |
| 85% 到低于 95% | 优先深度压缩 |
| 95% 及以上 | 先恢复，仍无安全空间则停止 |

真正的上下文溢出可触发分段恢复。输出上限低于 16 时检查剩余预算，明确配置错误直接停止。主请求的 429 和 504 有限等待，普通摘要的 429 降并发，504 可减小分段。摘要被截断、失败、取消或历史已更新时，旧结果不能替换新消息。恢复耗尽后可[离线导出、人工审核并导入](docs/OFFLINE.md)。

### 可选的 413 恢复

有些网关按请求字节数限流，低占用也会返回 HTTP 413 或 `PayloadTooLarge`。默认收到该错误时停止，**不会因这个错误调用摘要模型**。确定有必要时建议先对单个会话开启。

~~~text
/compact --settings --session --payload-too-large
/compact --status
/compact --settings --session --no-payload-too-large
~~~

省略 `--session` 改为全局设置。Web 中选择保存范围后可调整相同选项。自动开关 `auto` 也需要开启。

- 只要存在可安全缩短的历史便可尝试，低占用也适用。当前步骤已经预防性压缩过时不再追加一轮。
- 一轮可以包含多次分段和合并请求，均可能计费。这条恢复路径不对失败的摘要请求重试或继续拆分。只有实测输入缩小才重发主请求一次。
- 摘要失败或重发仍失败时，同一进程中的该会话和主模型冷却 5 分钟。手动压缩仍可使用。重启会清空冷却。若问题来自大附件、代理或配置，应先处理原因。

## 配置与数据边界

本次覆盖优先，其次为会话、全局、插件配置和默认策略。偏好文件位于 `DSH_HOME/smart-compact`，包括 `defaults.json` 和以会话 ID 哈希命名的文件。参考[配置示例](examples/settings.json)。全局写入前检查与已有会话的阈值是否冲突。

~~~text
/compact --settings --warn 65 --trigger 75 --urgent 85 --critical 95
/compact --settings --chunk 48000 --concurrency 3 --output 8192 --timeout-ms 120000
/compact --settings --keep-tail --trim-sdk --auto
/compact --settings --session --no-auto
~~~

阈值满足 `target < warn < trigger < urgent < critical`。单段默认最多 48,000 token，实际还受摘要模型窗口和字节预算限制。压缩目标是估算值，受保护的系统头、工具、最新指令和近期对话可能让目标无法达到。

摘要请求没有可执行工具。历史中的推理块、附件正文和可重建的 SDK 说明会从摘要输入中排除。常见凭证、邮箱、主目录用户名和会话标识按规则脱敏。**规则无法识别所有商业信息、个人资料或凭证。** 请确认模型接收数据的范围。重要授权及验证结论应回查原始记录。

[查看窄屏深色弹窗](docs/narrow-dark.png) · [开发与验收](docs/DEVELOPMENT.md) · [服务和协议接口](docs/API.md)

## 升级、卸载与回滚

先退出相关宿主。升级前备份选中配置的 `package.json`、`.smart-compact`、插件目录、偏好文件和旧发布包。从 0.2.0 升级时，用新版安装器按下方命令卸载旧版，再安装同一批配置。新版兼容旧版安装收据。若需退回，卸载新版，恢复原偏好备份，再安装旧版。旧版无法识别新的 `compactOnPayloadTooLarge` 字段。

~~~powershell
node $tool uninstall --profile $profiles --dry-run
node $tool uninstall --profile $profiles
node $tool status --profile $profiles
~~~

卸载会核验插件文件归属和内容。未改动的原清单逐字节还原，原先没有清单且由安装器新建的文件会在内容未改变时移除。后续加入的其他依赖保留。卸载保留已提交的原生检查点、偏好设置和会话。离线写回的撤销步骤见[离线救援](docs/OFFLINE.md)。

## 社区

本项目认可并支持 [LINUX DO 社区](https://linux.do/)。

## 许可

本版本自有代码按 [MITNC-1.0](LICENSE) 提供源码，包含对特定主体的使用与再分发限制。许可原文见 [The Shop 的 1.0 版本](https://github.com/the-shop/mitnc/blob/main/versions/MITNC-1.0/LICENSE)。发布时请保留 [NOTICE.md](NOTICE.md) 中的第三方 MIT 许可。
