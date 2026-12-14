import { createHash } from "node:crypto";

const RECORD_ID_PREFIX = "Multica-Record-";
export const RECORD_PLAN = "tfs.record_plan";

export function recordIdentity(server: string, workspace: string, issueId: string): string {
  return RECORD_ID_PREFIX + createHash("sha256").update(JSON.stringify([server.replace(/\/+$/, ""), workspace, issueId])).digest("hex");
}

// The parent already carries this stable identity in its description, written atomically with creation.
// System.Tags is exclusively business data; it is neither written nor consulted for record identity.
export function recordIdentities(fields?: Record<string, unknown>): string[] {
  const description = fields?.["System.Description"];
  if (typeof description !== "string") return [];
  // Match the complete consecutive block emitted by record, not unrelated text fragments.
  const lines = description.replace(/<\/?(?:p|div)\b[^>]*>|<br\s*\/?\s*>/gi, "\n");
  return [...lines.matchAll(/(?:^|\n)[ \t]*Multica Issue: [^\r\n<>]+\s*\r?\n\s*Multica Issue ID: [^\r\n<>]+\s*\r?\n\s*(Multica-Record-[0-9a-f]{64})[ \t]*(?=\r?\n|$)/g)].map(m => m[1]);
}
export function isRecordedTfsItem(fields?: Record<string, unknown>): boolean {
  return recordIdentities(fields).length > 0;
}
