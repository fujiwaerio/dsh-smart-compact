# 复用代码与版权声明

本版本自有代码适用 [MITNC-1.0](./LICENSE)（LicenseRef-MITNC-1.0），采用 [The Shop 的 1.0 版原文](https://github.com/the-shop/mitnc/blob/main/versions/MITNC-1.0/LICENSE)，替换了项目版权行。源码可见，使用和再分发受许可条件约束。此前已按 MIT 分发的副本保留原许可。以下第三方代码单独适用上游 MIT 许可。

可选的 dsh-ops 兼容归档独立分发，源自 [T-Auto/dsh-ops 0.5.11](https://github.com/T-Auto/dsh-ops/tree/v0.5.11)。Copyright (c) 2026 T-Auto and the dsh-ops contributors。保留该归档内的 MIT LICENSE、NOTICE 及第三方许可。此非官方适配仅修改宿主版本声明、包元数据与工具查询接口。

本项目分别以 DeepSeek Harness 0.3.0-rc.4 和 0.4.0-rc.1 为构建基线。构建时从对应版本复用压缩区域事务、会话状态投影、会话日志编码、Zstandard 帧处理和会话锁。安装 Headless、ACP、SDK 配置时，在插件目录生成对应入口的本地适配副本。上游代码遵循下列许可证。

MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
