import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { UnknownError } from "../../cli/errors.js";
import { parseChangeSchema } from "./change-schema.js";
import { changeEvidenceDigest, type GateEvidence } from "./gate-evidence.js";
import { readAnalysisArtifact, type AnalysisSource } from "./source.js";

/** 固定版本的 Schema 与 Gate 一起读取；不以当前工作树的同名文件替代。非 TFS 来源需根仓检出路径。 */
export async function readPublishedGate(source: AnalysisSource, rootRepo?: string) {
  const schemaFile = await readAnalysisArtifact(source, ".openspec.yaml", rootRepo);
  const gateFile = await readAnalysisArtifact(source, "logs/analysis-gate-result.json", rootRepo);
  let value: unknown;
  try { value = JSON.parse(gateFile.content); }
  catch { throw new UnknownError("固定版本 Gate Result 不是合法 JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UnknownError("固定版本 Gate Result 非法");
  return { schema: parseChangeSchema(schemaFile.content), gate: value as GateEvidence };
}

/**
 * git diff 会应用 clean filter，不能证明实际入库正文等于 Gate 检查的工作树。
 * 对全部 Gate 工件直接比对 Git blob；只容忍 Git 常见的 CRLF/LF 换行转换。
 */
export function assertCommittedGateFiles(root: string, source: AnalysisSource, metadata: Record<string, unknown>, expectedDigest: string): void {
  const prefix = `openspec/changes/${source.change_ref}/`;
  const normalize = (bytes: Buffer): string => bytes.toString("latin1").replace(/\r\n/g, "\n");
  const actual = changeEvidenceDigest(join(root, prefix), metadata, (name, bytes) => {
    const result = spawnSync("git", ["cat-file", "blob", `${source.commit}:${prefix}${name}`], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
    if (result.error || result.status !== 0 || normalize(result.stdout) !== normalize(bytes)) {
      throw new UnknownError(`Gate 工件 ${name} 与固定 commit 正文不一致，不能发布来源`);
    }
  });
  if (actual !== expectedDigest) throw new UnknownError("Gate 工件在来源核验期间变化，停止发布");
}
