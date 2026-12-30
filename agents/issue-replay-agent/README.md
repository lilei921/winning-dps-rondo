# Issue Replay Agent

独立响应 Issue 评论的人工 @mention。查看 [角色职责](instructions.md)、[展示简介](description.md) 和 [平台回放 Skill](../../skills/issue-replay/SKILL.md)。由 [受管清单](../../workspace-config/provisioning.json) 绑定，不加入 Delivery Squad，不配置 Autopilot 或 TFS 凭据。

**生成即公开脱敏版。** 在原 Issue 的评论中使用成员选择器选中 Agent，然后输入以下任一指令。

- `@Issue Replay Agent 生成当前任务的执行回放`
- `@Issue Replay Agent 重新生成回放`

回放存入 [winning-dps-rondo 的 replay 分支](https://github.com/lilei921/winning-dps-rondo/tree/replay)。首次授权执行才创建分支。原线程回执提供固定到提交的链接，方便复核旧版本。公开数据包含相对耗时、操作类型、匿名编号、状态与缺口，仍可能体现工作量及执行规律。

## 运行条件

- 受管 Skill 完整目录、Python 3.10+、Git 和支持 `issue run-messages`、`issue comment list --thread --full` 的 Multica CLI。CLI 0.17.1 已完成个人身份下的只读样本验证。
- Runtime 的 Agent 身份需要能读取本工作区当前 Issue、其他 Agent 的 Run 消息、自己的 Agent 信息和原评论线程，并能回复该线程。使用平台 Task 身份，禁止回退到个人账号执行发布。
- 运行机器预配本仓库非交互式 HTTPS Git 凭据。建议仅授予该仓库内容写入能力，并通过分支保护限制其他分支。不要把令牌写入仓库、运行参数或远程 URL。
- 资产登记不会创建远端对象。实际部署时先配置受控工作区，校验重复名称的本地个人 Skill 不会遮蔽受管包，再用测试 Issue 核实 Agent 身份、跨 Runtime 读取、受限写入和回执。无需修改业务 Project Resource。

## 离线验收

在仓库根目录运行 `python -B -X utf8 validation/test_issue_replay.py -v`。测试使用模拟平台和临时本地裸仓库，覆盖授权、脱敏、回放核验、首次及增量写入和回执失败。
