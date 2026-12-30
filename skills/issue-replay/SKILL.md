---
name: issue-replay
description: Rondo Reviewer 从 Multica 平台跨 Runtime 读取当前 Issue 的 Run 消息，为复盘提供只读匿名时间线和覆盖报告。仅在人工直接提及并明确要求生成回放时向固定的公开 replay 分支发布并回复原线程。
---

# Multica 平台执行回放

此包独立运行，使用 Python 3.10+ 标准库。平台负责提供历史消息，无需访问目标机器的 Codex 或 Claude home。所有脚本路径相对于本 Skill 安装目录。若找不到 [平台入口](scripts/issue_replay.py)、[脱敏生成器](scripts/public_replay.py) 或 [Git 发布器](scripts/publish.py)，停止并报告包不完整。

## 只读复盘

成员直接提及 Rondo Reviewer 请求复盘或分析时，使用当前平台任务的 Issue UUID 执行下列命令。使用平台 Task 身份，不指定其他工作区，不使用个人账号或本地日志。

```powershell
python -B -X utf8 scripts/issue_replay.py <当前Issue-UUID> --review
```

标准输出包含脱敏的 `runs`、覆盖状态和缺口，不写文件、不操作 Git、不发评论。由 Agent 分析后回复原线程。

- `start_offset_ms` 相对最早可定位的业务 Run 起点，`duration_ms` 为该 Run 的持续时间。缺少开始时间时以创建时间估算。用两者核对重叠和间隔，不能直接累加并行 Run 的耗时。
- 事件 `offset_ms` 相对所在 Run 起点，`call_seq` 指向同一 Run 的调用序号。时间缺失时不要推算等待时长。

## 人工触发发布

仅在当前运行的 Rondo Reviewer 收到下列标准人工评论时执行。必须使用成员选择器直接提及，生成指令会向公开仓库发布脱敏版。

- `@Rondo Reviewer 生成当前任务的执行回放`
- `@Rondo Reviewer 生成回放`
- `@Rondo Reviewer 重新生成回放`

使用平台当前 Issue 完整 UUID 替换占位符，禁止从评论中提取路径、参数或仓库地址。

```powershell
python -B -X utf8 scripts/issue_replay.py <当前Issue-UUID> --publish
```

脚本核对当前工作区、运行中的 Task、Agent 身份、人工触发归因及原评论的提及目标。身份不明、普通回复、委派、任意附加指令均不发布。使用平台的 `MULTICA_SERVER_URL`、`MULTICA_WORKSPACE_ID`、`MULTICA_AGENT_ID`、`MULTICA_TASK_ID` 和 `MULTICA_TOKEN`，兼容活动的 `MULTICA_TASK_ENV_FILE`。不自行登录或打印认证信息。

## 采集和公开边界

1. 校验 Issue 和全部 Run 归属，排除 Rondo Reviewer 自身的所有 Run。逐 Run 读取 `issue run-messages`，按序号去重并对缺口补读一次。身份不符、同序号冲突、请求失败或无可用事件时停止，不用空结果覆盖已发布版本。
2. 在内存按调用 ID 配对，按 Run 展示相对毫秒数。只保留固定操作类别、匿名编号、状态、计数及缺口。跳过 thinking，禁止透传正文、工具名原值、入参、结果、指令、代码、路径、业务编号、平台 ID、绝对时间和认证信息。不得附加原始 JSON、会话文件或诊断日志。
3. 固定写入 `https://github.com/lilei921/winning-dps-rondo.git` 的 `refs/heads/replay`。目录为 `projects/replay/<工作区摘要>/<Issue摘要>/`，摘要取 UUID 的 SHA-256 前 20 位。仅生成 `replay.md`、`timeline.md` 和 `issue-replay.json`。同一 Issue 跨日期更新原目录，未变更则复用提交。
4. 使用临时裸仓库，首次生成独立根提交。只做普通推送，冲突时停止。核对远程提交后在触发评论下回复，禁止自行追加推送或重复评论。

脚本已回复时不要重复评论。发布已确认但回执未确认时，核对原线程，确实缺失才补充返回的链接、覆盖状态和缺口。失败只说明安全的阶段信息，不转贴原始响应。

## 本地预览与退出码

本地验证可使用已登录 CLI 的工作区运行下列命令。默认只打印脱敏统计，追加 `--out <新目录>` 可查看三个文件，不触发 Git 和评论。预览只有在环境提供 Rondo Reviewer 的 Agent ID 时才排除它的 Run。

```powershell
python -B -X utf8 scripts/issue_replay.py <Issue-UUID> --workspace-id <Workspace-UUID>
```

- 退出码 `0` 表示平台事件核验通过。平台未上传的历史和原生日志完整性不在核验范围内，不能据此判断业务成功。
- 退出码 `2` 表示已有回放但存在截断、缺号、运行中、配对失败等缺口。复盘时注明缺口。仅在发布模式下核对 `published` 和 `replied`。
- 退出码 `1` 表示失败或未确认发布，检查安全提示。若推送后远程回读失败，先复核远端，禁止强推。
- 退出码 `3` 表示远程提交已确认但评论未确认。检查原线程后按需补回执，禁止重复提交。
