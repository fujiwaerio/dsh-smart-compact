# 离线救援与精确回滚

适用于 DSH 0.3.0-rc.4 或 0.4.0-rc.1 可回放的完整 session.v4.jsonl.zstd。使用与宿主版本匹配的构建。在线压缩不需要此工具。离线工具只执行本地文件操作和原生回放，**不会调用模型**。不要把包含原始会话的目录直接发给外部服务商。

## 1. 退出对应宿主

停止正在使用该会话的 Web、Desktop、Headless、ACP 或 SDK 进程，关闭可能持有旧内存状态的实例。工具使用宿主同版本的 SessionWriteLease 获取会话锁。锁被占用时直接失败，不会破锁或自动结束进程。即使操作的是副本，也请确保没有并发写入。

在解包后的 package 目录或已构建的源码仓库中运行。输入日志路径时使用实际副本的完整路径。

~~~powershell
$tool = (Resolve-Path -LiteralPath '.\bin\cli.mjs').Path
$log = (Resolve-Path -LiteralPath (Read-Host '请输入 V4 日志路径')).Path
$out = Join-Path $env:USERPROFILE ('compact-review-' + [guid]::NewGuid())
$summary = Join-Path $out 'summary.md'
Get-FileHash -LiteralPath $log -Algorithm SHA256
node $tool export $log --out $out --window 1000000 --summary-window 128000
~~~

--window 指主会话模型的总窗口，--summary-window 指计划用于外部摘要的模型窗口。可另加 --deep、--target 20 和 --chunk 48000。导出目录必须尚不存在，父目录需要存在。manifest.json 保存原始字节的 SHA-256、版本、会话 ID、事件数、区间和各段哈希。每个 part-NNN.txt 是单独的摘要输入。原始推理块、已省略的附件和可重建的旧工具说明不在导出正文中。

## 2. 生成并审核交接正文

在可信环境逐段检查内容。脱敏依靠常见格式规则，无法覆盖所有隐私数据。推荐先用本地模型或人工归纳。确需外部模型时，应先确认数据范围和目标服务商获得授权，且只交付已检查的文本片段。保留原始分段文件不变。

将各段按编号合并成一个 UTF-8 纯文本或 Markdown 文件 summary.md，最多 256 KiB。只写交接正文。建议覆盖以下内容。

- 用户原始目标、明确约束、授权边界和最近的指令。
- 项目路径、重要配置、代码修改和仍然有效的设计决策。
- 已完成的验证、可核查证据、失败原因与待确认事项。
- 尚未完成的任务和下一步。标出不确定信息，避免将历史命令当成当前指令。

手工审核事实、敏感信息和相互矛盾的说法。不能插入模型思考标签、工具执行标记或外层检查点标签。外部摘要的真实性仍由审核者判断。

## 3. 先预演，再写回

~~~powershell
node $tool import $log --from $out --summary $summary
$write = node $tool import $log --from $out --summary $summary --apply | ConvertFrom-Json
$write
~~~

不带 --apply 只在内存生成和回放候选压缩事务。带 --apply 时会再次获取锁，核对原日志、清单和全部分段。工具先在新备份目录写入原件 original.zstd 与 receipt.json 并校验，再在日志同目录暂存完整候选文件、刷新、复核、原子重命名和回读。旧日志是新日志逐字节相同的前缀，只增加原生事务及必要的种子边界。会话 ID、有效节点、模型请求头、摘要事件都要通过校验。

请保留返回的 backup 目录。**备份包含完整原文和可能的敏感数据**，请限制访问。没有空间、日志不完整、活动写锁、分段不匹配、历史更新、未来版本、不能安全分割的工具对、未闭合的原生事务或没有缩减效果时不要强行追加。先处理原因，必要时使用 DSH 自带的会话修复功能。工具不会猜测损坏尾帧或迁移版本。

## 4. 需要撤销时

~~~powershell
node $tool rollback $log --backup $write.backup
node $tool rollback $log --backup $write.backup --apply
Get-FileHash -LiteralPath $log -Algorithm SHA256
~~~

回滚只允许撤销收据对应的最后一次离线压缩。会核对收据中的原件和写回哈希、会话身份、原件前缀和事件序列。此后若会话已经写入新消息，即使只是元数据，也会拒绝回滚。保留两份文件，避免覆盖新工作。验证后重新启动宿主，使用原会话 ID 打开。若需要再次救援，请重新导出到新目录。
