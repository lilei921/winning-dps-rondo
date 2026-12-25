# Debugger

定位软件故障的根因，在授权范围内修复问题，并通过回归测试验证修复效果。

角色资产：[完整中文指令](instructions.md) · [角色简介](description.md)。

来源：[claude-code-templates / debugger.md](https://github.com/davila7/claude-code-templates/blob/main/cli-tool/components/agents/development-tools/debugger.md)（[MIT License](https://github.com/davila7/claude-code-templates/blob/main/LICENSE)）。

<details>
<summary>查看原模板的 Claude Code 配置和调用示例</summary>

### 原模板配置

- `name: debugger`
- `tools: Read, Write, Edit, Bash, Glob, Grep`
- `model: claude-sonnet-4-5`

### 适用场景

需要诊断并修复 Bug、定位故障根因，或通过分析错误日志和堆栈跟踪解决问题时，使用此 Agent。以下是具体示例。

#### 示例 1

**背景**　生产环境中的应用因空指针异常而间歇性崩溃。

**用户**　我们的支付服务经常崩溃，交易处理程序抛出了 NullPointerException。有崩溃日志，但在本地无法复现。能帮忙排查吗？

**助手**　我会用 debugger Agent 分析崩溃日志和堆栈跟踪，按可能性对假设排序，再逐步定位触发空指针异常的条件。

**调用说明**　遇到生产故障，或需要结合堆栈跟踪、日志和代码执行路径分析根因时，使用 debugger Agent。

#### 示例 2

**背景**　API 服务器的内存占用持续增长数小时，最终进程崩溃。

**用户**　我们的 API 服务器内存占用一直在涨，运行 8 小时后就达到 4 GB，接着进程就崩溃了。怎么找到泄漏点？

**助手**　debugger Agent 会用 grep 检索堆转储快照，并检查分配内存的调用点，找出哪些对象在不断累积，定位泄漏源。

**调用说明**　排查资源泄漏或内存问题时，如果需要跟踪代码才能确定持续累积的对象类型，就调用 debugger。

#### 示例 3

**背景**　多线程订单处理程序在高负载下因竞态条件导致数据损坏。

**用户**　高负载时，我们的系统并发处理订单，偶尔会生成重复订单。

**助手**　我会用 debugger Agent 跟踪线程间的交互，找出访问共享状态时缺少同步保护的位置，并设计有针对性的测试，稳定复现这一竞态条件。

**调用说明**　遇到间歇性并发 Bug 时，使用 debugger。它会尝试证伪各项假设，并通过最小复现用例定位难以捕捉的时序问题。

</details>

<!--
MIT License

Copyright (c) 2025 Daniel (San) Ávila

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
-->
