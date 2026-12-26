/**
 * analysis summary —— 分析完成摘要的确定性生成（analysis run 的发布内容）。
 *
 * 契约来源：workspace-skills/contracts/references/analysis-conclusion-contract.md
 * 「摘要生成」——正文由 facts.conclusion 六字段组成，缺省的可选字段注明「未提供」；
 * 摘要是 Issue View，不复制工程正文。
 */

import type { AnalysisConclusion, OpenDecision } from "../../tfs/analysis-block.js";

function text(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "未提供";
}

function openDecisions(value: unknown): OpenDecision[] {
  return Array.isArray(value)
    ? (value.filter((d): d is OpenDecision =>
        !!d && typeof d === "object" && typeof (d as OpenDecision).question === "string") as OpenDecision[])
    : [];
}

/** 由 facts（draft 形态，含可选 conclusion）生成 Issue 摘要评论正文。 */
export function buildAnalysisSummary(facts: Record<string, unknown>): string {
  const changeRef = text(facts.change_ref);
  const raw = facts.conclusion;
  const conclusion = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Partial<AnalysisConclusion>)
    : null;
  const lines = [`## 分析完成：${changeRef}`, ""];
  if (!conclusion) {
    lines.push("- 结论：未提供（旧版分析 facts 无 conclusion 字段）");
  } else {
    lines.push(`- 问题定位：${text(conclusion.problem)}`);
    lines.push(`- 方案要点：${text(conclusion.approach)}`);
    lines.push(`- 影响面与改动范围：${text(conclusion.scope)}`);
    lines.push(`- 规模估算：${text(conclusion.estimate)}`);
    lines.push(`- verify 建议：${text(conclusion.verify)}`);
    lines.push(`- 风险：${text(conclusion.risk)}`);
    const decisions = openDecisions(conclusion.open_decisions);
    if (decisions.length > 0) {
      lines.push("");
      lines.push(`### 待定问题（${decisions.length} 项）`);
      for (const d of decisions) {
        const options = Array.isArray(d.options) && d.options.length > 0
          ? `（选项：${d.options.join(" / ")}${d.default ? `；默认：${d.default}` : ""}）`
          : "";
        lines.push(`- ${d.question}${options}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}
