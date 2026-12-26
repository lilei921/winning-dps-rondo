# Analysis Conclusion 契约

本文件由 contracts 维护，是 `conclusion` 结论字段与 metadata 投影的唯一权威。

## 字段与兼容

新分析的 draft 须包含 `conclusion` 六字段结论：`problem`（问题定位）、`approach`（方案要点）、`scope`（影响面与改动范围）必填非空；`estimate`（规模估算）、`verify`（verify 建议）、`risk`（风险）可缺省。stage 将其落为 `analysis.conclusion` metadata 并由 complete 复核。facts 默认位于 `openspec/changes/<change_ref>/analysis-handoff.json`，此时结论同时绑定 Change 摘要。旧版分析缺省 `conclusion` 不阻断收口：审批桥跳过 TFS 结论发布，review-request 在输出记录原因。

## metadata 有界投影

**结论 metadata 是有界投影**：规范化 JSON ≤2048B 时内联；超过阈值时 `analysis.conclusion` 写 `conclusion-ref/v1` 指针（`{schema, ref:"analysis-handoff.json#conclusion", change_ref, sha256c, open_decisions?}`，`sha256c` 为规范 JSON 的 sha256），全文只存于 Change 的 `analysis-handoff.json`——此时 facts 必须就是该文件；facts 在 Change 目录外且结论超阈值会在 stage 直接 FAIL。`open_decisions` 始终内联（≤2048B），待定守卫与恢复路由不依赖读仓。读写两端都做 metadata 总预算预检（默认安全线 7168B，`RONDO_METADATA_BUDGET_BYTES` 可覆盖；越线 exit 2 并给出 Top 占用键）。

## 摘要生成

Gate PASS 后发布的摘要正文由 `facts.conclusion` 六字段（问题定位 / 方案要点 / 影响面与改动范围 / 规模估算 / verify 建议 / 风险）组成，缺省的可选字段注明"未提供"；摘要是 Issue View，不复制工程正文。comment-triggered Run 发布摘要必须传 `--summary-parent <触发评论ID>`（平台每轮提示的 `--parent`，与 `delivery finalize --summary-parent` 同规；与 `--no-summary` 互斥，冲突 exit 64）；未传导致平台拒绝时按 UNKNOWN 报告，不得改发顶层评论。

## 读端复核

`analysis.conclusion` 与 Facts 的 `conclusion` 回读一致。指针形态额外核验：固定 commit 的 `analysis-handoff.json#conclusion` 存在、`sha256c` 一致且与本次 facts 一致，任一不符 complete FAIL（重新 stage + Gate）；review-request 解析失败只显性 SKIP，不阻断送批。
