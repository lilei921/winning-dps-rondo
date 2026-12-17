import { TfsClient } from "../../tfs/client.js";
import type { CreateFields } from "../../tfs/api/workitem.js";

export const REQUIREMENT_TAGS = "AI-ANALYSIS; Ai处理";
export const TASK_TAGS = "AI-CODING; Ai处理";

/** Preserve business tags and treat TFS tag names as case insensitive. */
export function mergeTags(current: string, required: string): string {
  const tags = new Map<string, string>();
  for (const tag of (current + ";" + required).split(";").map(t => t.trim()).filter(Boolean)) {
    if (!tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
  }
  return [...tags.values()].join("; ");
}

export function deliveryFields(fields: CreateFields | undefined, required: string): CreateFields {
  const entries = Object.entries(fields ?? {});
  const current = entries.find(([key]) => key.toLowerCase() === "system.tags")?.[1];
  return { ...Object.fromEntries(entries.filter(([key]) => key.toLowerCase() !== "system.tags")),
    "System.Tags": mergeTags(typeof current === "string" ? current : "", required) };
}

/** Tags are advisory: repair once, read back, and report problems without blocking delivery. */
export async function ensureDeliveryTags(ids: number[], required: string): Promise<string[]> {
  const warnings: string[] = [];
  for (const id of ids) {
    try {
      const api = new TfsClient();
      const read = async () => {
        const item = await (await api.getWitApi()).getWorkItem(id);
        if (item?.id !== id || !item.fields || !Number.isSafeInteger(item.rev)) throw new Error("工作项标签回读不完整");
        return item;
      };
      const before = await read();
      const current = String(before.fields!["System.Tags"] ?? "");
      const merged = mergeTags(current, required);
      if (merged === mergeTags(current, "")) continue;
      // Revision check prevents overwriting a tag added concurrently by a person.
      let writeError: unknown;
      try {
        const result = await api.rawRequest(`${api.config.serverUrl}/_apis/wit/workitems/${id}?api-version=4.1`, "PATCH", JSON.stringify([
          { op: "test", path: "/rev", value: before.rev },
          { op: "add", path: "/fields/System.Tags", value: merged },
        ]), { "Content-Type": "application/json-patch+json" });
        if (result.statusCode !== 200) writeError = new Error(`HTTP ${result.statusCode}`);
      } catch (error) { writeError = error; }
      const after = await read();
      const actual = String(after.fields!["System.Tags"] ?? "");
      if (mergeTags(actual, required) !== mergeTags(actual, "")) {
        throw new Error(`标签仍缺失${writeError instanceof Error ? `（${writeError.message}）` : ""}`);
      }
    } catch (error) {
      const warning = `TFS ${id} 标签未确认：${error instanceof Error ? error.message : String(error)}；请检查，交付继续`;
      warnings.push(warning);
      process.stderr.write(`[rondo] 提醒：${warning}\n`);
    }
  }
  return warnings;
}
