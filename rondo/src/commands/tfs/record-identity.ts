import { createHash } from "node:crypto";

export const RECORD_TAG = "Multica-Record";
export const RECORD_PLAN = "tfs.record_plan";
export function recordIdentity(server: string, workspace: string, issueId: string): string {
  return RECORD_TAG + "-" + createHash("sha256").update(JSON.stringify([server.replace(/\/+$/, ""), workspace, issueId])).digest("hex");
}
export function recordTags(fields?: Record<string, unknown>): string[] {
  return typeof fields?.["System.Tags"] === "string" ? fields["System.Tags"].split(";").map(s => s.trim().toLowerCase()) : [];
}
export function isRecordedTfsItem(fields?: Record<string, unknown>): boolean {
  return recordTags(fields).some(t => t === RECORD_TAG.toLowerCase() || /^multica-record-[0-9a-f]{64}$/.test(t));
}
