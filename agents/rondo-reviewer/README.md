# Rondo Reviewer

基于当前 Issue 的执行事实复盘 Rondo 自动化工作流，定位问题并提出可验证的改进建议。查看 [角色职责](instructions.md)、[展示简介](description.md) 和 [平台回放 Skill](../../skills/issue-replay/SKILL.md)。由 [受管清单](../../workspace-config/provisioning.json) 绑定，不加入 Delivery Squad，不配置 Autopilot 或 TFS 凭据。

## 使用方式

在当前 Issue 评论中通过成员选择器提及 Rondo Reviewer。

**复盘**只在原线程反馈，分析执行过程、影响和改进方法，不写入 Git。

- `@Rondo Reviewer 复盘本次任务的执行过程，给出改进建议`
- `@Rondo Reviewer 分析这次任务的耗时，哪些等待可以减少？`

**生成回放会公开脱敏版。** 需要分享回放时单独发送生成指令。

- `@Rondo Reviewer 生成当前任务的执行回放`
- `@Rondo Reviewer 重新生成回放`

回放存入 [winning-dps-rondo 的 replay 分支](https://github.com/lilei921/winning-dps-rondo/tree/replay)。首次授权执行才创建分支。原线程回执提供固定到提交的链接，方便复核旧版本。公开数据包含相对耗时、操作类型、匿名编号、状态与缺口，仍可能体现工作量及执行规律。

## 运行条件

- 受管 Skill 完整目录、Python 3.10+ 和支持 `issue run-messages`、`issue comment list --thread --full` 的 Multica CLI。CLI 0.17.1 已完成个人身份下的只读样本验证。
- Runtime 的 Agent 身份需要能读取本工作区当前 Issue、其他 Agent 的 Run 消息、自己的 Agent 信息和原评论线程，并能回复该线程。使用平台 Task 身份，禁止回退到个人账号。
- 仅发布回放需要 Git 和本仓库的非交互式 HTTPS Git 凭据。建议仅授予该仓库内容写入能力，并通过分支保护限制其他分支。不要把令牌写入仓库、运行参数或远程 URL。
- 资产登记不会创建远端对象。实际部署时先配置受控工作区，校验重复名称的本地个人 Skill 不会遮蔽受管包，再用测试 Issue 核实 Agent 身份、跨 Runtime 读取、受限写入和回执。无需修改业务 Project Resource。

## 离线验收

在仓库根目录运行 `python -B -X utf8 validation/test_issue_replay.py -v`。测试使用模拟平台和临时本地裸仓库，覆盖只读复盘、发布授权、脱敏、回放核验、首次及增量写入和回执失败。
