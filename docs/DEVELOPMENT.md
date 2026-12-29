# 开发与验证

Windows x64 与 Node.js 24.22.3 以上的 24.x。每个构建目录对应一个完整的 `@deepseek-ai/dsh` 安装，版本为 `0.3.0-rc.4` 或 `0.4.0-rc.1`。构建使用对应的原生事务、持久化和回放源码，并选择该宿主的错误回调。切换基线时使用独立工作目录。0.3.0-rc.4 直接使用官方 OPS。0.4.0-rc.1 请使用只有 DSH 的安装前缀，在构建前准备独立的 OPS 兼容包。

先在仓库根目录运行 `npm ci` 安装构建依赖。下面的步骤仅用于 0.4.0-rc.1 的 OPS 验收。打包和解包都使用项目锁定的 Node.js tar 库，以保留中文文件名。

~~~powershell
$ops = Join-Path $env:TEMP ('ops-compat-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $ops | Out-Null
npm pack dsh-ops@0.5.11 --ignore-scripts --pack-destination $ops
node scripts/build-ops.mjs "$ops/dsh-ops-0.5.11.tgz" $ops
node -e "require('tar').extractSync({file:process.argv[1], cwd:process.argv[2], strict:true})" "$ops/dsh-ops-0.5.11-dsh-0.4.0-rc.1.tgz" $ops
$env:DSH_OPS_ROOT = "$ops/package"
~~~

脚本验证官方 npm 归档的固定 SHA-512，只生成单独的兼容包。压缩插件没有捆绑 OPS。测试进程需能在 Windows 临时目录创建 DSH 原生 PTC 沙箱。验收报告中 Web loop 的 `opsReads` 应为 2。

## 从干净目录构建

~~~powershell
npm run bootstrap
npm run check
npm run build
npm test
npm run verify
~~~

`bootstrap` 只将本项目的 `node_modules/@deepseek-ai` 和 `node_modules/koffi` 链接到宿主，不修改宿主依赖。发现冲突时先检查路径，在全新目录重试。不要递归清理链接指向的目录。类型检查、构建和测试可单独执行。测试需要已构建的 `lib`。

| 环境变量 | 使用场景 |
| --- | --- |
| `DSH_CLI_ROOT` | 指向完整的 CLI 包根目录。未设置时尝试本地模块和常见 npm 安装目录 |
| `DSH_OPS_ROOT` | 指向含 `package.json` 的 dsh-ops 包根目录。验收时复制到隔离 Web 配置并检查 `ops-ptc`。缺省仅验证内置预设 |
| `CHROME_PATH` | Chromium 或 Chrome 可执行文件。自动检测失败时指定 |
| `DSH_FIXTURES` | 可选的私有回放清单文件。未设置时跳过私有测试，仍会运行合成长上下文和离线救援测试 |

`npm run verify` 先构建和测试，再打包并从解开的 tar 包安装到临时配置。Web 浏览器仅访问本地测试服务。请求循环使用模拟适配器，协议测试使用模拟目录并拒绝模型请求。`dist` 下生成安装包与 `verification.json`。报告中的 `ops` 为 null 时不得声称通过第三方预设测试。

## 只读回放

准备无活动写入者、可回放、含可压缩历史的 V4 日志备份。清单使用 UTF-8 JSON，路径相对清单或使用绝对路径。推荐将日志、清单、导出和备份全部放在仓库外。以下 PowerShell 示例在首份日志所在目录外的临时目录生成清单。

~~~powershell
$logs = @((Read-Host '第一份备份路径'), (Read-Host '第二份备份路径'))
$cases = @(
  foreach ($path in $logs) {
    $file = Get-FileHash -LiteralPath $path -Algorithm SHA256
    @{ log = $file.Path; sha256 = $file.Hash }
  }
)
$env:DSH_FIXTURES = Join-Path $env:TEMP ('compact-' + [guid]::NewGuid() + '.fixtures.json')
ConvertTo-Json -InputObject $cases | Set-Content -LiteralPath $env:DSH_FIXTURES -Encoding utf8
npm run verify
~~~

每次读取都检查哈希。在线算法只在内存回放，模型替身返回固定交接正文。离线命令只对临时副本执行导出、导入、前缀比对与回滚。测试不会把样本路径、会话标识、内容或日志哈希写入验证报告。测试失败时仍要把本地控制台和临时目录视为私密数据。

## 发布前检查

- 从无历史的干净源码快照重建，运行格式检查、类型检查、常规测试和完整验收。`npm run verify` 应设置 `DSH_OPS_ROOT` 才能核实本版本声明的第三方预设。
- 审核源码、截图、安装包清单、第三方声明和验证报告。排除真实会话、用户名、私人目录、密钥、配置备份和旧提交历史。只发布审核过的文件。
- 验收依据是归档文件的 SHA-256。修改 README、图片或生成文件之后要重新打包和验证。
- DSH 入口哈希不匹配时停止安装，核对宿主差异。不要简单放宽检查或修改系统安装。
