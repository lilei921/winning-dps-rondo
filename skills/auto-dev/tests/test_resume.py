# -*- coding: utf-8 -*-
"""resume-detect / should-skip 单元测试（spec: 2026-09-08-auto-dev-resume-design.md）。"""
import hashlib
import json
import os
import subprocess
import sys
from datetime import datetime, timedelta

import pytest

HELPER = os.path.join(os.path.dirname(__file__), "..", "scripts", "stage-helper.py")
STAGES = ["spec", "pm", "code", "verify", "submit", "build", "deploy", "report"]


def run(args):
    proc = subprocess.run(
        [sys.executable, HELPER] + args,
        capture_output=True, text=True, encoding="utf-8",
        env={**os.environ, "PYTHONIOENCODING": "utf-8"},
    )
    out = proc.stdout.strip()
    assert out, f"no stdout: {proc.stderr}"
    # stage-helper 统一通过 mcp_protocol.emit_result 输出，带 "RESULT: " 前缀，剥掉后再解析
    if out.startswith("RESULT:"):
        out = out[len("RESULT:"):].strip()
    return json.loads(out)


def touch_marker(docs_dir, stage, status="success", minutes_ago=0):
    ts = (datetime.now() - timedelta(minutes=minutes_ago)).isoformat()
    path = os.path.join(docs_dir, f"{stage}-done.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"status": status, "timestamp": ts}, f)
    # 同步写对应状态文件（部分判定读状态文件）
    status_files = {"verify": ".verify-status", "submit": ".pr-status",
                    "build": ".build-status", "deploy": ".deploy-status"}
    if stage in status_files and status == "success":
        val = "pass" if stage == "verify" else "success"
        with open(os.path.join(docs_dir, status_files[stage]), "w", encoding="utf-8") as f:
            f.write(val)


def touch_artifacts(docs_dir, demand_id="123", upto="report"):
    """为 upto 之前（含）的阶段补产物文件。"""
    idx = STAGES.index(upto)
    if idx >= 0:
        base = os.path.join(docs_dir, "openspec", "changes", f"tfs-{demand_id}")
        os.makedirs(base, exist_ok=True)
        for n in ("proposal.md", "design.md", "tasks.md"):
            with open(os.path.join(base, n), "w", encoding="utf-8") as f:
                f.write("x" * 120)
    if idx >= 1:
        open(os.path.join(docs_dir, "dev-plan.md"), "w").close()
    if idx >= 2:
        open(os.path.join(docs_dir, "summary.md"), "w").close()
    if idx >= 7:
        open(os.path.join(docs_dir, "ai-report.md"), "w").close()


def confirm_spec(docs_dir, demand_id="123", record_sha1=True):
    base = os.path.join(docs_dir, "openspec", "changes", f"tfs-{demand_id}")
    h = hashlib.sha1()
    for n in ("proposal.md", "design.md", "tasks.md"):
        with open(os.path.join(base, n), "rb") as f:
            h.update(f.read())
    lines = ["confirmed", "20260908100000"]
    if record_sha1:
        lines.append("sha1:" + h.hexdigest())
    with open(os.path.join(docs_dir, ".spec-confirmed"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


def detect(docs_dir, **kw):
    args = ["resume-detect", "--docs-dir", docs_dir, "--demand-id", "123"]
    if kw.get("force_full"):
        args.append("--force-full")
    if kw.get("demand_state"):
        args += ["--demand-state", kw["demand_state"]]
    if kw.get("repos_current"):
        args += ["--repos-current", kw["repos_current"]]
    return run(args)


@pytest.fixture
def dd(tmp_path):
    d = str(tmp_path / "docs")
    os.makedirs(d)
    with open(os.path.join(d, ".deploy-env-id"), "w") as f:
        f.write("42")
    return d


# ---- 用例（对应 spec 判定表每一行） ----

def test_no_markers_full_run(dd):
    r = detect(dd)
    assert r["resume_from"] == "prepare" and r["reason"] == "no-markers"


def test_force_full(dd):
    touch_marker(dd, "spec"); touch_artifacts(dd)
    r = detect(dd, force_full=True)
    assert r["resume_from"] == "prepare" and r["reason"] == "force-full"


def test_spec_not_confirmed_restarts_spec(dd):
    touch_marker(dd, "spec"); touch_artifacts(dd, upto="spec")
    r = detect(dd)
    assert r["resume_from"] == "spec" and r["reason"] == "spec-reconfirm"


def test_legacy_confirmed_without_sha1_ok(dd):
    touch_marker(dd, "spec"); touch_artifacts(dd, upto="spec")
    confirm_spec(dd, record_sha1=False)
    r = detect(dd)
    assert r["resume_from"] == "pm"


def test_sha1_changed_reconfirms(dd):
    touch_marker(dd, "spec"); touch_artifacts(dd, upto="spec")
    confirm_spec(dd)
    with open(os.path.join(dd, "openspec", "changes", "tfs-123", "proposal.md"), "w") as f:
        f.write("user edit" * 30)
    r = detect(dd)
    assert r["resume_from"] == "spec" and r["spec_reconfirm"] is True


def test_verify_fail_resumes_from_code(dd):
    touch_marker(dd, "spec"); touch_marker(dd, "pm"); touch_marker(dd, "code")
    touch_marker(dd, "verify", status="failed", minutes_ago=-5)
    with open(os.path.join(dd, ".verify-status"), "w") as f:
        f.write("fail")
    touch_artifacts(dd, upto="verify")
    confirm_spec(dd)  # 上轮确认过 → spec 重确认检查不拦 verify-fail 回退
    r = detect(dd)
    assert r["resume_from"] == "code" and r["reason"] == "verify-fail"


def test_resume_from_submit_with_stale_downstream(dd):
    """code 重跑过（时间戳最新），verify/submit 旧 marker 视为过期 → 从 verify 起。"""
    touch_marker(dd, "spec", minutes_ago=60); touch_marker(dd, "pm", minutes_ago=59)
    touch_marker(dd, "verify", minutes_ago=58); touch_marker(dd, "submit", minutes_ago=57)
    touch_marker(dd, "code", minutes_ago=1)  # 重跑过，晚于 verify/submit
    touch_artifacts(dd, upto="submit")
    confirm_spec(dd)
    r = detect(dd)
    assert r["resume_from"] == "verify" and r["reason"] == "stale-marker"


def test_deploy_optional_skipped_without_env(dd):
    open(os.path.join(dd, ".deploy-env-id"), "w").close()  # 无部署环境
    for s in ["spec", "pm", "code", "verify", "submit", "build"]:
        touch_marker(dd, s)
    touch_artifacts(dd, upto="build")
    confirm_spec(dd)
    r = detect(dd)
    assert r["resume_from"] == "report"


def test_deploy_failed_resumes_deploy(dd):
    for s in ["spec", "pm", "code", "verify", "submit", "build"]:
        touch_marker(dd, s)
    touch_marker(dd, "deploy", status="failed")
    with open(os.path.join(dd, ".deploy-status"), "w") as f:
        f.write("failed")
    touch_artifacts(dd, upto="build")
    confirm_spec(dd)
    r = detect(dd)
    assert r["resume_from"] == "deploy"


def test_all_done_rejects(dd):
    for s in STAGES:
        touch_marker(dd, s)
    touch_artifacts(dd)
    confirm_spec(dd)
    open(os.path.join(dd, ".deploy-status"), "w").close()
    r = detect(dd, demand_state="已解决")
    assert r["resume_from"] == "none" and r["reason"] == "already-done"


def test_state_resolved_but_incomplete_passes(dd):
    for s in ["spec", "pm"]:
        touch_marker(dd, s)
    touch_artifacts(dd, upto="pm")
    confirm_spec(dd)
    r = detect(dd, demand_state="已解决")
    assert r["resume_from"] == "code"  # marker 权威，状态视为手动推进
    assert r["reason"] == "state-manual"


def test_artifacts_missing_rolls_back(dd):
    touch_marker(dd, "spec"); touch_marker(dd, "pm")
    touch_artifacts(dd, upto="spec")  # dev-plan.md 缺失
    confirm_spec(dd)
    r = detect(dd)
    assert r["resume_from"] == "pm" and r["reason"] == "artifacts-missing"


def test_repos_changed_forces_full(dd):
    for s in ["spec", "pm"]:
        touch_marker(dd, s)
    touch_artifacts(dd, upto="pm")
    confirm_spec(dd)
    with open(os.path.join(dd, ".repos"), "w", encoding="utf-8") as f:
        f.write("repo-a|http://x|master|backend-dev\nrepo-b|http://y|master|frontend-dev\n")
    r = detect(dd, repos_current="repo-a")
    assert r["resume_from"] == "prepare" and r["reason"] == "repos_changed"


def test_corrupt_marker_treated_missing(dd):
    touch_marker(dd, "spec")
    touch_artifacts(dd, upto="spec")
    confirm_spec(dd)
    with open(os.path.join(dd, "pm-done.json"), "w") as f:
        f.write("{ not json")
    r = detect(dd)
    assert r["resume_from"] == "pm"


def test_writes_resume_from_and_round(dd):
    """续跑场景落盘：spec 已完成+已确认 → 起跑 pm，round 2→3。"""
    touch_marker(dd, "spec"); touch_artifacts(dd, upto="spec")
    confirm_spec(dd)
    with open(os.path.join(dd, ".round"), "w") as f:
        f.write("2")
    r = detect(dd)
    assert r["resume_from"] == "pm" and r["round"] == 3
    assert open(os.path.join(dd, ".resume-from")).read().strip() == "pm"
    assert open(os.path.join(dd, ".round")).read().strip() == "3"


def test_already_done_does_not_write_state(dd):
    for s in STAGES:
        touch_marker(dd, s)
    touch_artifacts(dd)
    confirm_spec(dd)
    with open(os.path.join(dd, ".round"), "w") as f:
        f.write("4")
    detect(dd, demand_state="已解决")
    assert not os.path.exists(os.path.join(dd, ".resume-from"))
    assert open(os.path.join(dd, ".round")).read().strip() == "4"  # 拒绝时轮次不动


def test_force_full_bypasses_already_done(dd):
    """已完成需求 + 「重跑」：--force-full 是逃生通道，不被 already-done 拒绝。"""
    for s in STAGES:
        touch_marker(dd, s)
    touch_artifacts(dd)
    confirm_spec(dd)
    r = detect(dd, demand_state="已解决", force_full=True)
    assert r["resume_from"] == "prepare" and r["reason"] == "force-full"


def test_should_skip_tolerates_corrupt_resume_from(dd):
    """.resume-from 被手改成垃圾 → 视为 prepare 全部重跑（与损坏 marker 同一哲学）。"""
    with open(os.path.join(dd, ".resume-from"), "w") as f:
        f.write("garbage")
    r = run(["should-skip", "--docs-dir", dd, "--stage", "code"])
    assert r["skip"] is False and r["resume_from"] == "prepare"


# ---- 评审补充用例 ----

def test_corrupt_ts_marker_treated_stale(dd):
    """verify marker 时间戳损坏 + code 已重跑 → 视为过期，从 verify 起（宁可多跑不漏跑）。"""
    touch_marker(dd, "spec", minutes_ago=60)
    touch_marker(dd, "pm", minutes_ago=59)
    touch_marker(dd, "submit", minutes_ago=57)  # 早于 code 重跑
    touch_marker(dd, "code", minutes_ago=1)     # 重跑过，晚于 verify/submit
    with open(os.path.join(dd, "verify-done.json"), "w", encoding="utf-8") as f:
        json.dump({"status": "success", "timestamp": "NOT-A-DATE"}, f)
    with open(os.path.join(dd, ".verify-status"), "w") as f:
        f.write("pass")
    touch_artifacts(dd, upto="submit")
    confirm_spec(dd)
    r = detect(dd)
    assert r["resume_from"] == "verify" and r["reason"] == "stale-marker"


@pytest.mark.parametrize("stage,expected", [
    ("spec", True), ("pm", True),
    ("code", False), ("verify", False), ("submit", False),
    ("build", False), ("deploy", False), ("report", False),
])
def test_should_skip_relative_to_resume_from(dd, stage, expected):
    with open(os.path.join(dd, ".resume-from"), "w") as f:
        f.write("code")
    r = run(["should-skip", "--docs-dir", dd, "--stage", stage])
    assert r["skip"] is expected and r["resume_from"] == "code"


def test_should_skip_none_skips_every_stage(dd):
    with open(os.path.join(dd, ".resume-from"), "w") as f:
        f.write("none")
    for s in STAGES:
        r = run(["should-skip", "--docs-dir", dd, "--stage", s])
        assert r["skip"] is True, f"{s} should be skipped when resume_from=none"


def test_tail_reprocess_when_all_stages_done(dd):
    """全阶段 success + 产物齐 + 已确认（无 demand_state）→ 起跑 report 重出报告。"""
    for s in STAGES:
        touch_marker(dd, s)
    touch_artifacts(dd)
    confirm_spec(dd)
    r = detect(dd)
    assert r["resume_from"] == "report" and r["reason"] == "tail-reprocess"


def test_verify_done_failed_without_status_file_resumes_code(dd):
    """verify-done=fail 但 .verify-status 未写入（子代理崩溃窗口）→ 仍回退到 code。"""
    touch_marker(dd, "spec"); touch_marker(dd, "pm"); touch_marker(dd, "code")
    with open(os.path.join(dd, "verify-done.json"), "w", encoding="utf-8") as f:
        json.dump({"status": "failed", "timestamp": datetime.now().isoformat()}, f)
    # 注意：不写 .verify-status
    touch_artifacts(dd, upto="code")
    confirm_spec(dd)
    r = detect(dd)
    assert r["resume_from"] == "code" and r["reason"] == "verify-fail"


# ---- mark-spec-confirmed ----

def test_mark_spec_confirmed_fingerprint_roundtrip(dd):
    """指纹单一来源：写入的 sha1 与三份文档内容哈希一致，且能被 resume-detect 正确消费。"""
    touch_artifacts(dd, upto="spec")
    r = run(["mark-spec-confirmed", "--docs-dir", dd, "--demand-id", "123"])
    base = os.path.join(dd, "openspec", "changes", "tfs-123")
    h = hashlib.sha1()
    for n in ("proposal.md", "design.md", "tasks.md"):
        with open(os.path.join(base, n), "rb") as f:
            h.update(f.read())
    content = open(r["file"], encoding="utf-8").read()
    lines = content.splitlines()
    assert lines[0] == "confirmed"
    assert f"sha1:{h.hexdigest()}" in lines  # _spec_confirmed_state 兼容的指纹行
    assert r["sha1"] == h.hexdigest()
    # 真实消费端往返：spec marker success + 指纹一致 → resume-detect 不再要求重新确认
    touch_marker(dd, "spec")
    d = detect(dd)
    assert d["reason"] != "spec-reconfirm"
    assert d["resume_from"] == "pm"


def test_mark_spec_confirmed_missing_docs_errors(dd):
    """Spec 文档缺失 → mcp_protocol 错误约定：RESULT 行含 error_code=E003，退出码 3。"""
    proc = subprocess.run(
        [sys.executable, HELPER, "mark-spec-confirmed",
         "--docs-dir", dd, "--demand-id", "123"],
        capture_output=True, text=True, encoding="utf-8",
        env={**os.environ, "PYTHONIOENCODING": "utf-8"},
    )
    out = proc.stdout.strip()
    assert out.startswith("RESULT:")
    payload = json.loads(out[len("RESULT:"):].strip())
    assert payload["error_code"] == "E003"
    assert proc.returncode == 3


# ---- spec-mode 三态启停（spec: 2026-09-18-openspec-tristate-toggle-design.md）----

def set_spec_mode(docs_dir, mode):
    with open(os.path.join(docs_dir, ".spec-mode"), "w", encoding="utf-8") as f:
        f.write(mode + "\n")


def test_off_round_resume_skips_spec(dd):
    """off 轮次：无 spec marker/产物/确认 → spec 视为 no-op 通过，起跑点不落 spec。"""
    set_spec_mode(dd, "off")
    touch_marker(dd, "pm"); touch_marker(dd, "code")
    touch_artifacts(dd, upto="code")   # 只建 dev-plan/summary，不建 openspec 文档
    r = detect(dd)
    assert r["resume_from"] == "verify" and r["reason"] == "resume"
    assert r["spec_reconfirm"] is False


def test_off_round_artifacts_missing_not_rolled_back_to_spec(dd):
    """off 轮次仅 pm marker：无 openspec 文档也不按 artifacts-missing 回退到 spec。"""
    set_spec_mode(dd, "off")
    touch_marker(dd, "pm")
    open(os.path.join(dd, "dev-plan.md"), "w").close()
    r = detect(dd)
    assert r["resume_from"] == "code" and r["reason"] == "resume"


def test_off_new_round_no_markers(dd):
    """off + 无任何 marker：与普通新轮一致（prepare/no-markers），不影响判定。"""
    set_spec_mode(dd, "off")
    r = detect(dd)
    assert r["resume_from"] == "prepare" and r["reason"] == "no-markers"


def test_invalid_spec_mode_falls_back_review(dd):
    """.spec-mode 内容非法 → 按 review 处理（spec-reconfirm 语义仍生效）。写此例时现状已满足，防回归。"""
    set_spec_mode(dd, "weird")
    touch_marker(dd, "spec"); touch_artifacts(dd, upto="spec")
    r = detect(dd)
    assert r["resume_from"] == "spec" and r["reason"] == "spec-reconfirm"


def test_no_spec_mode_file_is_review(dd):
    """存量兼容：无 .spec-mode 文件 → review 行为与历史完全一致（防回归哨兵）。"""
    touch_marker(dd, "spec"); touch_artifacts(dd, upto="spec")
    r = detect(dd)
    assert r["resume_from"] == "spec" and r["reason"] == "spec-reconfirm"


def test_auto_spec_mode_same_as_review(dd):
    """auto 与 review 同路契约：spec-reconfirm 语义不因 auto 而放宽。"""
    set_spec_mode(dd, "auto")
    touch_marker(dd, "spec"); touch_artifacts(dd, upto="spec")
    r = detect(dd)
    assert r["resume_from"] == "spec" and r["reason"] == "spec-reconfirm"
