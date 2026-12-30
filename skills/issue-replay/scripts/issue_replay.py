"""Multica 平台回放入口。默认只读，只有当前人工直接提及的 Task 可以公开发布。"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

sys.dont_write_bytecode = True
from public_replay import ReplayError, identity, location, ordered, render, require, snapshot, summary
from publish import REVIEWER, WEB, publish


def task_env():
    """兼容平台将 Task 身份和令牌存放于活动环境文件的运行方式。"""
    env = os.environ.copy()
    if env.get("MULTICA_TASK_ENV_FILE"):
        record = json.loads(Path(env["MULTICA_TASK_ENV_FILE"]).read_text("utf-8-sig"))
        src = record["env"]
        require(record.get("active") is True and identity(src.get("MULTICA_TASK_ID")),
                "Task 环境已经失效")
        for key in ("MULTICA_TASK_ID", "MULTICA_WORKSPACE_ID", "MULTICA_AGENT_ID", "MULTICA_SERVER_URL"):
            if env.get(key) and src.get(key):
                require(env[key] == src[key], "Task 身份与运行环境冲突")
        for key in ("MULTICA_TASK_ID", "MULTICA_TOKEN", "MULTICA_TASK_SLOT", "MULTICA_TASK_CONFIG_ROOT"):
            if not env.get(key) and src.get(key) is not None:
                env[key] = str(src[key])
    return env


class Client:
    def __init__(self, env, workspace):
        self.env = env
        self.workspace = identity(workspace)

    def cli(self, *args):
        cmd = [self.env.get("MULTICA_CLI_PATH") or "multica", "--workspace-id", self.workspace]
        if self.env.get("MULTICA_SERVER_URL"):
            cmd += ["--server-url", self.env["MULTICA_SERVER_URL"]]
        result = subprocess.run([*cmd, *args, "--output", "json"], env=self.env,
                                capture_output=True, timeout=90)
        require(result.returncode == 0, f"Multica {args[0]} {args[1]} 请求失败")
        return json.loads(result.stdout)

    def runs(self, issue):
        rows = self.cli("issue", "runs", issue)
        require(isinstance(rows, list), "Run 列表无效")
        seen = set()
        for run in rows:
            require(run.get("workspace_id") == self.workspace and run.get("issue_id") == issue
                    and identity(run.get("id")) not in seen, "Run 归属异常或重复")
            seen.add(run["id"])
        return rows

    def messages(self, run):
        rows = ordered(self.cli("issue", "run-messages", run["id"]), run)
        # 有跳号时从第一个缺口补读一次，仍缺失的数量由投影层记录。
        for expected, row in enumerate(rows, 1):
            if row["seq"] != expected:
                extra = self.cli("issue", "run-messages", run["id"], "--since", str(expected - 1))
                require(isinstance(extra, list), "补读消息格式无效")
                return rows + extra
        return rows


def authorize(client, issue, runs, *, publishing):
    """复盘和发布均校验人工直接提及，仅完整生成指令可授权公开发布。"""
    env = client.env
    agent, task = identity(env.get("MULTICA_AGENT_ID")), identity(env.get("MULTICA_TASK_ID"))
    actor = client.cli("agent", "get", agent)
    require(actor.get("id") == agent and actor.get("workspace_id") == client.workspace
            and actor.get("name") == REVIEWER, "当前执行者不是本工作区的 Rondo Reviewer")
    current = next((r for r in runs if r["id"] == task), None)
    require(current and current.get("agent_id") == agent and current.get("status") == "running"
            and current.get("kind") == "comment"
            and (current.get("attribution") or {}).get("source") == "direct_human",
            "仅允许运行中的人工评论触发任务")
    parent = identity(current.get("trigger_comment_id"))
    thread = client.cli("issue", "comment", "list", issue, "--thread", parent, "--full")
    matches = [c for c in thread if c.get("id") == parent]
    require(len(matches) == 1 and matches[0].get("issue_id") == issue
            and matches[0].get("author_type") == "member" and not matches[0].get("source_task_id"),
            "触发评论不属于当前 Issue 的人工成员")
    mention = f"[@{REVIEWER}](mention://agent/{agent})"
    content = matches[0]["content"].strip()
    require(mention in content, "请由成员直接提及 Rondo Reviewer")
    if publishing:
        command = r"(?:重新)?生成(?:当前(?:任务|Issue)的?)?(?:执行)?回放(?:记录)?[。！!]?"
        require(content.startswith(mention) and re.fullmatch(command, content[len(mention):].strip()),
                "公开发布仅接受标准生成指令")
    return parent


def execute(client, issue, publishing=False, out=None, *, review=False):
    issue = identity(issue)
    if publishing or review:
        require(out is None and not (publishing and review), "复盘、发布与本地输出不能混用")
        require(client.env.get("MULTICA_TOKEN") and client.env.get("MULTICA_SERVER_URL"),
                "缺少平台 Task 认证环境")
    detail = client.cli("issue", "get", issue)
    require(detail.get("workspace_id") == client.workspace and detail.get("id") == issue,
            "Issue 不属于当前工作区")
    rows = client.runs(issue)
    agent = client.env.get("MULTICA_AGENT_ID")
    if publishing or review:
        parent = authorize(client, issue, rows, publishing=publishing)
    business = [r for r in rows if not agent or r.get("agent_id") != agent]
    data = snapshot(business, client.messages, review=review)
    if review:
        return dict(data, published=False)
    folder = location(client.workspace, issue)
    files = render(data)
    report = {k: v for k, v in data.items() if k != "runs"}
    report.update(published=False, folder=folder)
    if not publishing:
        # 预览仅可创建新目录，不能覆盖现有原始回放或人工分析文件。
        if out:
            out.mkdir(parents=True, exist_ok=False)
            for name, text in files.items():
                (out / name).write_bytes(text.encode("utf-8"))
        return report

    def recheck():
        latest = client.runs(issue)
        require(authorize(client, issue, latest, publishing=True) == parent, "触发评论变化，停止发布")
        # 阻止较早的并发采集覆盖已结束 Run 或新加入的 Run。
        def versions(records):
            return {r["id"]: (r.get("status"), r.get("completed_at")) for r in records
                    if r.get("agent_id") != agent}
        require(versions(latest) == versions(business), "采集期间任务状态已变化，请重试")

    sha, changed = publish(folder, files, recheck)
    link = f"{WEB}/blob/{sha}/{folder}"
    receipt = (f"脱敏回放已核验。{summary(data)}\n\n"
               f"[回放]({link}/replay.md) · [时间线]({link}/timeline.md) · "
               f"[记录]({link}/issue-replay.json) · [提交]({WEB}/commit/{sha})")
    report.update(published=True, changed=changed, commit=sha, replay_url=link + "/replay.md", replied=False)
    try:
        # Git 结果与评论结果分开记录；重试同一触发评论不会重复投递。
        comment = client.cli("issue", "comment", "add", issue, "--parent", parent,
                             "--idempotency-key", f"replay-{parent}-{sha}", "--content", receipt)
        report["replied"] = comment.get("issue_id") == issue and comment.get("parent_id") == parent
    except (ReplayError, OSError, subprocess.TimeoutExpired, ValueError, AttributeError):
        pass
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("issue", help="当前 Issue 完整 UUID")
    parser.add_argument("--workspace-id", help="只读预览指定 Workspace UUID")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--review", action="store_true", help="为当前 Task 输出只读脱敏时间线")
    mode.add_argument("--publish", action="store_true", help="由当前 Task 发布并回复触发评论")
    mode.add_argument("--out", type=Path, help="将脱敏预览写入新目录")
    args = parser.parse_args()
    try:
        managed = args.publish or args.review
        require(not (managed and args.workspace_id), "复盘或发布时不能指定工作区")
        env = task_env() if managed else os.environ.copy()
        client = Client(env, args.workspace_id or env.get("MULTICA_WORKSPACE_ID"))
        result = execute(client, args.issue, args.publish, args.out, review=args.review)
        print(json.dumps(result, ensure_ascii=False))
        if result["published"] and not result["replied"]:
            return 3
        return 2 if result["coverage"] == "partial" else 0
    except ReplayError as error:
        print(str(error), file=sys.stderr)
    except (OSError, subprocess.TimeoutExpired, ValueError, TypeError, KeyError, AttributeError):
        print("运行环境、平台数据或读写操作异常，请核查后重试", file=sys.stderr)
    return 1


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    sys.exit(main())
