# Handoff Comment Templates

仅在需要写对应评论时读取本契约；模板字段与幂等约束不得因场景拆分而省略。

## 准入 Decision 评论模板（/note，bot 共享工作区）

准入 Decision 评论由 `rondo analysis triage` 校验并幂等发布（顶层评论；正文完全相同复用），Agent 只生成对应 decision JSON，不手敲或重复发评论。`note` 字段即为以下完整评论文本（以 `/note` 开头）：

```text
/note 【bot 准入决策】
- decision：<eligible | needs_human | unsupported>
- tfs：TFS <tfs.id> @ <tfs.changed_at>（如适用）
- rationale：<简要理由>
- facts：<关键事实，逐条>
- evidence_refs：<可定位证据列表>
- candidate_repositories：<repo_id / repo_path / scope，或"无">
- unknowns：<未知项，或"无">
- open_questions：<待确认事项与恢复条件；needs_human 必填>
- supersedes：<原 Decision 引用或"无">；resume_ref：<Human 补充 Comment 引用或"无">
```

## 认领评论模板（bot 认领时写）

认领序列（intake-activate，from=backlog）统一使用以下 TFS 评论模板；时间戳、原经办人（回寄地址）、bot Issue 标识（workspace_id + issue UUID）必带。平台深链 URL 格式未经实证，不拼猜测链接：

```text
【bot 认领】
- 工作项：TFS <id>；认领时间：<ISO 时间戳>
- 原经办人：<AssignedTo 整串>
- 执行身份：<service account 整串>
- 接管：告诉你的助理「接管 TFS <id>」，或自行摘 multica:running 标；暂停/永久收回：告诉你的助理「暂停 TFS <id>」（打 multica:hold，不终止在飞 Run）
```

崩溃续跑幂等约定：已改派 service account 的恢复项不重复写认领评论，宁可缺评论不重复；评论仅作兜底，metadata `tfs.assignee` 才是权威回寄地址。

## 接管 / 升级现场评论统一模板

被接管退出与升级统一使用以下模板；字段无内容写"无"，不得省略小项：

```text
【bot 现场交接】<接管 | 升级>
- 工作项：TFS <id>；当前阶段：<认领/分析/开发/PR/收口>
- 已完成 task_refs：<列表或"无">
- 分支：feat/<tfs-id>（已推/未推）；PR：<链接或"未建">（open/merged/无）
- Run：<run id>；bot Issue：<链接>
- 类别：<env 环境依赖 | info 信息不足 | decision 决策待定>（接管场景写"接管"）
- 原因 / 待确认事项：<升级原因或接管确认>；需要人做什么：<具体动作与恢复条件；
  info/decision 类必须写明"请编辑 TFS 工作项描述补充，勿写评论——评论不投影进 bot Issue 正文，bot 续跑读不到">
- 建议接续跑法：<剩尾巴 → 人工短路 fetch feat/<tfs-id> 续干 | 剩大段 → @Analysis Agent 重准入（分析工件已在收敛分支）>
```
