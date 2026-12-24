import test from "node:test";
import assert from "node:assert/strict";
import { assertRequirementPrepareGate } from "./requirement-mode.js";

function caseFixture(t: { after: (fn: () => void) => void }, analyst: string, human: boolean) {
  const source = { repo_url: "http://tfs.test/tfs/C/P/_git/root", branch: "main", commit: "a".repeat(40), change_ref: "c-x" };
  const metadata = {
    "analysis.source": JSON.stringify(source),
    "analysis.gate.result": "PASS",
    "analysis.verify_agent.recommendation": analyst,
    "analysis.human_approval": JSON.stringify({
      source, decision: "approved", by: "human", at: "2026-11-08T00:00:00Z",
      comment_ref: "approval-1", verify_agent_required: human,
    }),
  };
  const check = (values = metadata) =>
    assertRequirementPrepareGate(values, "in_review");
  return { metadata, check };
}

test("Human override required -> not_required: original Analyst recommendation does not block completion", (t) => {
  const f = caseFixture(t, "required", false);
  assert.doesNotThrow(() => f.check());
});

test("Requirement Prepare preserves the independent verification decision without blocking closeout", (t) => {
  const f = caseFixture(t, "not_required", true);
  assert.equal(f.check().required, true);
  assert.throws(() => f.check({ ...f.metadata, "analysis.gate.result": "FAIL" }), /analysis.gate.result/);
  assert.throws(() => assertRequirementPrepareGate(f.metadata, "blocked"), /blocked/);
});

test("Requirement completion reads the approved decision, not the independent Bug field", (t) => {
  const f = caseFixture(t, "not_required", false);
  assert.doesNotThrow(() => f.check({ ...f.metadata, "verify_agent.required": "" } as typeof f.metadata));
  assert.doesNotThrow(() => f.check({ ...f.metadata, "verify_agent.required": "true" } as typeof f.metadata));
  assert.throws(() => f.check({ ...f.metadata, "analysis.human_approval": "{}" }), /尚未批准/);
});
