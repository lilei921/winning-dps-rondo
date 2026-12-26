---
name: codebase-explorer
description: 按需定位 Repository、Capability、功能实现与跨仓调用关系并提供可追溯工程证据；适用于业务归属、功能定位和变更影响调查。
---

# Codebase Explorer

## Preconditions / Inputs

- 根据当前调查事项及已有工程上下文明确待验证的问题，不要求预先定位或检出全部候选 Repository。

## Methods（按需组合，非固定调查步骤）

从当前业务目标、页面、接口、数据对象或已知工程线索出发，**选择能补足当前证据缺口的方法**。已有 Repository、源码位置或有效 Evidence 时直接核实使用，不强制重新定位、遍历全部候选仓或执行完整 CodeGraph。

- **Locate（归属与入口定位）**：需要确认 Repository / Capability 归属时，按已有工程上下文定位根仓，读取 `docs/config/repo-context.yaml`；以 `responsibility` / `not_responsible_for` 判断候选 `repo_id`，`keywords` 仅辅助。`repo_path` 用于定位，不替代 `repo_id` 作为身份。按需读取 `docs/router/` 与 Specs；已核实身份时不重复发现。
- **Trace（实现与影响追踪）**：需要理解行为或依赖时，核查对应源码与 Symbol、调用链 / 数据流或跨仓边界。复杂跨仓关系优先使用 CodeGraph 并回到源码核实关键结论；简单定位可用精确源码检索。CodeGraph 不可用时采用适当替代方法，并说明未覆盖范围。
- **Verify Evidence（事实校核）**：当已有结论不完整、来源失效或相互矛盾时，按需核对 Repository / Ref / Commit、文件 / Symbol、现行 Router / Spec 与对应观察；区分 Observed Facts、Hypotheses、Unknowns 和访问限制，只补查影响当前判断的事实。

以上方法可单独使用或往返执行，调查充分即可停止；不以执行方法数量或调用特定工具作为完成条件。

**只读边界：** 对业务仓，以已核实目标分支的 `origin/<target-branch>` Commit 为调查基线，按需使用 `git show` / `git log` 读取；不将任何检出工作树的当前内容（含本任务在研变更）误判为已交付行为，不修改源码或其他工程资源。写隔离细则见 `contracts/references/repo-write-isolation-contract.md`（contracts 单一 Owner）。

## Validation

- Repository 归属依据与 `repo-context.yaml` 的职责映射一致；身份或位置未核实时不得根据目录名猜测 `repo_id`。
- 关键工程事实可回溯至 Repository / Ref / Commit、文件 / Symbol / 行号或 Router / Spec 等可读取的证据；未经验证的行为与调用关系只能标为假设。
- 说明实际调查范围、工具降级影响及剩余未知项。

## Output

- 根据当前调查目标按需提供 `candidate_repositories`（涉及 Repository 时包含经核实的 `repo_id`、`repo_path`、依据）、`capabilities_and_boundaries`、`evidence_refs`、`observed_facts` / `hypotheses`、`access_constraints` / `unresolved` 等信息；这些是可选的信息类别，并非每次必须齐备的字段清单。关键事实仍须有可追溯证据，按需关联可核实的来源版本。
- 未确认的候选仓库与工程行为须明确列入未知项；不要求生成独立 Artifact。

## Error Handling / Stop Conditions

- 根仓映射或目标 Repository 不可访问、关键证据不足时，说明受影响的判断及访问限制；可继续其他有证据支持的只读调查，不猜测身份或事实。
- 仅执行只读调查，不修改源码及其他工程资源。
