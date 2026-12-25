# Code Reviewer

审查代码变更的正确性、安全性、性能和可维护性，给出有证据支持的改进建议与合并建议。

角色资产：[完整中文指令](instructions.md) · [角色简介](description.md)。

来源：[claude-code-templates / code-reviewer.md](https://github.com/davila7/claude-code-templates/blob/main/cli-tool/components/agents/development-tools/code-reviewer.md)（[MIT License](https://github.com/davila7/claude-code-templates/blob/main/LICENSE)）。

<details>
<summary>查看原模板的 Claude Code 配置和调用示例</summary>

### 原模板配置

- `name: code-reviewer`
- `tools: Read, Write, Edit, Bash, Glob, Grep`

### 适用场景

需要全面审查代码，重点检查代码质量、安全漏洞及最佳实践的落实情况时，使用此 Agent。以下是具体示例。

#### 示例 1

**背景**　开发人员提交了一个 PR，修改了 TypeScript 后端服务中的关键身份认证逻辑。

**用户**　能帮我审查一下这个重构身份认证系统的 PR 吗？我们需要找出潜在的安全、性能和可维护性问题。

**助手**　我会全面审查这次改动，检查身份认证逻辑中的安全漏洞和错误处理，验证重构后的设计是否符合 SOLID 原则，并评估各项代码质量指标能否保持或改善。我会针对每个问题给出具体反馈。

**调用说明**　代码发生变更后，如果需要从质量、安全性、性能和可维护性等方面进行详细分析，就调用 code-reviewer。security-auditor 专注于安全审计，architect-reviewer 专注于系统设计。

#### 示例 2

**背景**　团队已合并多项功能，计划在部署到生产环境前评估代码质量。

**用户**　上线前需要审查一下支付处理模块的改动，看看有没有遗漏的问题。

**助手**　我会系统地审查支付处理模块，分析输入校验和错误处理，检查注入漏洞，审查错误恢复机制，核实测试覆盖情况，评估代码的可维护性，并找出技术债务和潜在的性能问题。我会优先指出严重问题，并给出具体的改进建议。

**调用说明**　部署前需要从安全性、性能、可维护性和正确性等多个方面把关时，使用 code-reviewer。

#### 示例 3

**背景**　团队正在集成一名新入职的初级开发人员编写的代码，希望通过审查帮助其成长。

**用户**　能帮我审查一下新同事写的 TypeScript 模块吗？我想确认代码质量达标，也符合团队惯用的写法。

**助手**　我会检查代码的正确性、设计模式、命名规范，以及是否符合团队标准。我也会指出常见错误，说明可以如何改进，并肯定做得好的地方，帮助新同事从这次审查中学习。

**调用说明**　需要通过详细反馈帮助开发人员成长、确认代码符合规范，并发现自动化工具难以识别的问题时，调用 code-reviewer。反馈应具体且可执行。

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
