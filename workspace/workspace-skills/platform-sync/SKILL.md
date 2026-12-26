---
name: platform-sync
description: 平台同步单周期（bot：对账/准入/送批/放行/PR 对账/Bug 收口；人区：对账/批准镜像/PR 对账收口）与工作日晚间补标。Platform Sync Agent 在 Autopilot 周期被唤醒时使用。
---

# platform-sync

Autopilot 每个周期只做一件事：执行 `rondo platform cycle`，正常轮次不展开明细、不逐项复核。只有返回 `failed` / `unknown` 非空时才介入。

## 周期入口

```bash
rondo platform cycle --config "<sync-config.json>" \
  --registry-config "<repo-registry.json>" [--role bot|human] \
  [--steps reconcile,mirror,pr-sync] [--dry-run]
```

- 角色缺省由 sync 配置推导：含 `sync.service_account` = bot，否则 human；显式 `--role` 与推导不一致时告警并按显式值覆盖执行，正常 Autopilot 不手传角色。
- bot 缺省五步：`reconcile`（TFS→Issue 同步）、`intake`（限量准入激活 + blocked 恢复）、`review`（送批 `review-request --scan --apply`）、`scan`（放行/升级 `approval-scan`）、`pr-sync`（PR 对账 `reconcile-status --apply --handoff auto`）。
- human 缺省三步：`reconcile` + `mirror`（批准/驳回/待定答复反向镜像）+ `pr-sync`；`pr-sync` 与 bot 同一命令、同一参数，覆盖个人工作区需求交接与独立 Bug 直跑收口。
- `--registry-config` 显式优先；省略时取 sync-config 同目录 `repo-registry.json`（platform-sync `config/` 渲染布局），两者都缺失才报错。角色不匹配的步骤会被拒绝，不自行改写清单。
- `--steps` 可拆分运行，`--dry-run` 零写入。单步失败隔离：失败步骤的依赖步骤标记 SKIPPED，其余继续。

## 结果处理

- 输出 `{ result, role, steps, failed[], unknown[] }`。以 `steps` 为准汇报，正常轮次只给摘要与计数；`failed` / `unknown` 非空时展开对应 reasons。
- 不要求再次读取 metadata / 评论确认命令结果；命令 PASS 即事实成立。
- TFS 数据字段：`platform-sync/references/metadata-contract.md`（仅异常排查时按需读取）。

## 补标（独立定时任务）

工作日晚间按 `platform-sync/references/tag-batch.md` 执行 `rondo query` → `rondo tfs tag-batch`。配置分支、完整 WIQL、零写入、退出码、报告和唯一 tag 写入边界均由该 reference 持有。

## Stop Conditions

- 任一 `failed` → `FAIL` / exit 2（优先于同时存在的 `unknown`）：报告部分失败与未确认残留，不自行补跑，不回滚已确认写入，下一周期自然覆盖。
- 无 `failed` 且存在 `unknown` → `UNKNOWN` / exit 3：配置不可读、权限不足或写入结果无法确认时停止受影响事项并报告原因，不生成/修改配置，不自动重试或重放未确认写入。
- `run-start-unconfirmed` 类未知结果禁止自动重发。
