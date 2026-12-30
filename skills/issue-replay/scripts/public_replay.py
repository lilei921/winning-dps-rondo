"""在内存中将平台事件转换为可公开的结构化回放，禁止透传自由文本。"""
from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime
from uuid import UUID


class ReplayError(Exception):
    """只承载程序定义的安全提示，不包含 CLI 输出或平台原文。"""


def require(ok, reason):
    if not ok:
        raise ReplayError(reason)


def identity(value):
    """严格限定传入 CLI 的身份参数，不接受短 ID、路径或选项。"""
    try:
        if isinstance(value, str) and str(UUID(value)) == value:
            return value
    except ValueError:
        pass
    raise ReplayError("平台身份标识无效")


def location(workspace, issue):
    # 固定路径跨天复用，避免暴露工作区、业务编号和平台 UUID。
    def alias(value):
        return hashlib.sha256(identity(value).encode()).hexdigest()[:20]
    return f"projects/replay/{alias(workspace)}/{alias(issue)}"


def timestamp(value):
    if isinstance(value, str):
        try:
            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
            if dt.tzinfo:
                return int(dt.timestamp() * 1000)
        except (ValueError, OverflowError, OSError):
            pass
    return None


# 只映射明确认识的工具，第三方 MCP 名称、命令行和路径都不进入文档。
CATEGORIES = {
    "读取": {"read", "read_file", "view_image"},
    "检索": {"grep", "glob", "search", "list_dir", "websearch", "webfetch"},
    "编写": {"write", "edit", "multiedit", "apply_patch", "write_file"},
    "执行": {"bash", "shell", "powershell", "exec", "exec_command", "shell_command", "write_stdin"},
    "委派": {"agent", "task", "spawn_agent", "wait_agent", "send_message"},
    "规划": {"todowrite", "update_plan", "exitplanmode"},
}
TERMINAL = {"completed", "failed", "cancelled", "canceled"}
STATES = TERMINAL | {"queued", "running", "dispatched", "waiting_local_directory"}


def category(name, payload):
    key = name.lower() if isinstance(name, str) else ""
    # 只识别命令开头的固定操作，绝不保留参数、脚本或命令中的动态取值。
    if key in CATEGORIES["执行"] and isinstance(payload, dict):
        command = payload.get("command") or payload.get("cmd")
        if isinstance(command, str):
            line = command.lstrip().lower()
            for pattern, label in [
                (r"git\s+(?:status|diff|log|show|branch)\b", "版本检查"),
                (r"git\s+(?:add|commit|push|pull|fetch|merge|checkout|switch)\b", "版本操作"),
                (r"(?:pytest|python -m (?:pytest|unittest)|node --test|(?:npm|pnpm|mvn|gradle) test)\b", "测试"),
                (r"(?:(?:npm|pnpm) run build|mvn (?:compile|package)|gradle build)\b", "构建"),
            ]:
                if re.match(pattern, line):
                    return label
    return next((label for label, names in CATEGORIES.items() if key in names),
                "外部工具" if key.startswith("mcp__") else "其他工具")


def ordered(messages, run):
    """先核对消息归属，再按 seq 排序。重复页允许相同记录，冲突时停止。"""
    require(isinstance(messages, list), "消息列表格式异常")
    rows = {}
    for msg in messages:
        require(isinstance(msg, dict) and msg.get("issue_id") == run["issue_id"]
                and msg.get("task_id") == run["id"], "消息与 Run 身份不符")
        seq = msg.get("seq")
        require(type(seq) is int and seq > 0, "消息序号无效")
        require(seq not in rows or rows[seq] == msg, "同序号消息内容冲突")
        rows[seq] = msg
    return [rows[k] for k in sorted(rows)]


def project_run(run, rows, start):
    """仅输出枚举、计数和相对耗时。同名工具并行时按 call_id 关联。"""
    events, gaps, calls, results = [], {}, {}, set()
    last = truncated = 0
    state = run.get("status")
    state = state if state in STATES else "unknown"

    def gap(kind, count=1):
        gaps[kind] = gaps.get(kind, 0) + count

    if state not in TERMINAL:
        gap("运行未结束或状态未知")
    if not rows:
        gap("消息为空")
    for msg in rows:
        seq = msg["seq"]
        if seq > last + 1:
            gap("序号缺失", seq - last - 1)
        last = seq
        kind = msg.get("type")
        # 核对所有序号后才过滤非公开事件，不记录其文本或为其生成事件。
        if kind == "thinking":
            continue
        when = timestamp(msg.get("created_at"))
        elapsed = when - start if when is not None and start is not None else None
        if elapsed is None:
            gap("时间缺失")
        event = {"seq": seq, "offset_ms": elapsed}
        if kind == "text":
            event["action"] = "文本消息"
        elif kind in ("tool_use", "tool_result"):
            call = msg.get("call_id")
            valid = isinstance(call, str) and bool(call)
            if kind == "tool_use":
                event.update(action="调用", category=category(msg.get("tool"), msg.get("input")))
                if not valid or call in calls:
                    gap("调用标识缺失或重复")
                else:
                    calls[call] = event
            else:
                event.update(action="返回", truncated=msg.get("output_truncated") is True)
                if event["truncated"]:
                    truncated += 1
                    gap("结果截断")
                if not valid or call not in calls or call in results:
                    gap("结果无法配对")
                else:
                    results.add(call)
                    event.update(call_seq=calls[call]["seq"], category=calls[call]["category"])
                if msg.get("is_error") is True:
                    event["error"] = True
        else:
            gap("未支持事件")
            continue
        events.append(event)
    if len(calls) > len(results):
        gap("缺少结果", len(calls) - len(results))
    if rows and not events:
        gap("无可回放事件")
    return {"status": state, "calls": sum(e["action"] == "调用" for e in events),
            "paired": len(results), "truncated": truncated, "gaps": gaps, "events": events}


def snapshot(runs, read_messages, *, review=False):
    """跨 Runtime 按时间排列。匿名编号仅在此 Issue 内使用，不导出真实身份。"""
    require(bool(runs), "没有可回放的业务 Run")
    agents, runtimes, sessions = {}, {}, {}

    def number(mapping, key):
        return mapping.setdefault(key, len(mapping) + 1) if key else None

    def started(run):
        return timestamp(run.get("started_at") or run.get("created_at"))

    records = []
    origin = None
    for run in sorted(runs, key=lambda r: (started(r) or 0, r["id"])):
        start = started(run)
        rows = ordered(read_messages(run), run)
        record = project_run(run, rows, start)
        if review:
            # 只读复盘需要对齐不同 Run，公开回放格式保持不变。
            if origin is None:
                origin = start
            record["start_offset_ms"] = start - origin if start is not None else None
        end = timestamp(run.get("completed_at"))
        duration = end - start if start is not None and end is not None and end >= start else None
        if duration is None and record["status"] in TERMINAL:
            record["gaps"]["执行区间缺失"] = 1
        record.update(run=len(records) + 1, agent=number(agents, run.get("agent_id")),
                      runtime=number(runtimes, run.get("runtime_id")), duration_ms=duration,
                      session=number(sessions, (run.get("result") or {}).get("session_id")))
        if not record["agent"] or not record["runtime"]:
            record["gaps"]["执行身份缺失"] = 1
        records.append(record)
    require(any(r["events"] for r in records), "全部 Run 无可公开事件，保留已有版本")
    gaps = {}
    for r in records:
        for kind, count in r["gaps"].items():
            gaps[kind] = gaps.get(kind, 0) + count
    return {"schema": "public-platform-v1", "source": "platform",
            "coverage": "partial" if gaps else "complete", "gaps": gaps,
            "run_count": len(records), "agent_count": len(agents), "runtime_count": len(runtimes),
            "session_count": len(sessions), "tool_calls": sum(r["calls"] for r in records),
            "paired": sum(r["paired"] for r in records), "runs": records}


def summary(data):
    reasons = "、".join(f"{k} {n}" for k, n in data["gaps"].items()) or "未发现缺口"
    return (f"{data['run_count']} 个 Run，{data['agent_count']} 个 Agent，"
            f"{data['runtime_count']} 个 Runtime，{data['session_count']} 个已知会话，"
            f"{data['tool_calls']} 次工具调用，{data['paired']} 次配对。"
            f"平台覆盖 {data['coverage']}（{reasons}）。")


def render(data):
    """三个文件均从脱敏后的结构生成，绝不扫描本机目录或复制原始证据。"""
    index = ["# Issue 执行回放", "", summary(data), "",
             "[事件时间线](timeline.md) · [结构化记录](issue-replay.json)", "",
             "仅展示匿名编号和操作类型。覆盖仅核对平台可见事件，不代表原生日志完整或业务成功。",
             "", "| Run | Agent | Runtime | 会话 | 状态 | 耗时 ms | 调用 | 已配对 | 缺口 |",
             "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    timeline = ["# 执行时间线", "", "耗时相对各 Run 开始时刻。消息正文和工具内容已省略。", ""]
    for r in data["runs"]:
        n = r["run"]
        gaps = "、".join(f"{k} {v}" for k, v in r["gaps"].items()) or "无"
        values = [f"[{n}](timeline.md#run-{n})", r["agent"], r["runtime"], r["session"],
                  r["status"], r["duration_ms"], r["calls"], r["paired"], gaps]
        index.append("| " + " | ".join(str(v) if v is not None else "—" for v in values) + " |")
        timeline += [f"## Run {n}", "", "| 序号 | 相对时间 ms | 事件 | 工具类别 | 关联调用 | 标记 |",
                     "| --- | --- | --- | --- | --- | --- |"]
        for e in r["events"]:
            flags = " ".join(label for key, label in [("truncated", "截断"), ("error", "错误")] if e.get(key))
            elapsed = e["offset_ms"] if e["offset_ms"] is not None else "—"
            timeline.append(f"| {e['seq']} | {elapsed} | {e['action']} | {e.get('category', '')} "
                            f"| {e.get('call_seq', '')} | {flags} |")
        timeline.append("")
    return {"replay.md": "\n".join(index) + "\n", "timeline.md": "\n".join(timeline) + "\n",
            "issue-replay.json": json.dumps(data, ensure_ascii=False, indent=2) + "\n"}
