# Bounded Diagnosis（有界诊断升级）

> **本文件为有界诊断升级方法的唯一权威**。本文件是 `engineering` 的内部 Method，只产生当前 Finding / Evidence，不拥有 Run / Issue / 交付状态。适用于已批准 OpenSpec Change 内同类 Finding / Blocker 的升级；独立 Bug 的根因探索与 12 轮检查点由 `diagnosing-bugs` Skill 持有，两套预算不互相替代。

## Use When

- Root Cause Evidence 与代码事实冲突；
- 修复后原 Failure 仍存在，或出现新增 Failure；
- 无法形成必要反馈（Signal 建立失败）；
- 依赖 / 环境显著偏离批准假设；
- 影响范围可能超过批准边界。

**不进入**：`root_cause.status=probable` 本身不构成重分析理由——只有新事实影响已批准 Fix Strategy / Scope / Verification 正确性时才实质升级。

## Procedure（有界）

```text
Observed Failure → Reproduction / Feedback（可行时）→ Minimal Failure Path
→ Hypotheses + Discriminating Evidence → New Finding / Effect → 批准边界内继续 OR STOP / Escalate
```

输入 = 观察到的 Failure（症状、Expected / Actual）、当前 `task_refs`、Approved Fix Strategy、Candidate / Code Context、现有 Evidence、允许的诊断范围。输出 = Reproduction / Feedback Signal、Hypotheses、Finding、Evidence Refs、受影响 `task_refs` / Scope、残余不确定性、是否冲突于已批准 Analysis。

## Allowed / Forbidden Effects

- 允许：按当前 Engineer 权限做有界检查（读代码、跑复现、加临时观测）。
- 禁止：修改 Multica Status、创建 Issue / Agent、擅改 Corrective Proposal 或批准 Scope；在 Development 中生成新 Corrective Proposal 或重复完整 Requirement Analysis。
- **诊断上限 3 轮**：同类 Finding / Blocker 不收敛即停止升级。工具报错与文件目视事实矛盾时，第 1 轮必须先排除解析层假阳性（行尾 CRLF / 编码 / 编号重复），再最小复现验证；禁止修改工具源码或绕过目标文件继续执行。

## Stop

- 证据不足 → 返回 UNKNOWN / blocker；
- 新事实推翻已批准 Contract → 停止自主修复并升级（交 Delivery Lead 协调 Analysis Agent / Human）；
- 诊断范围必须越出批准边界 → 停止，报 Goal / Reason / Scope Impact。
