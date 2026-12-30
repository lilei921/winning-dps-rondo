"""使用假 Multica 和本地裸仓库验证只读复盘与公开回放。测试不会连接真实 GitHub 或 Multica。"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import UUID

ROOT = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "skills/issue-replay/scripts"))
import issue_replay as app
import publish
from public_replay import ReplayError, location, render, snapshot


def uid(n):
    return str(UUID(int=n))


WS, ISSUE, AGENT, TASK, PARENT, RUN = map(uid, range(1, 7))
SECRET = "private-patient-张某-13800138000-token"
MENTION = f"[@Rondo Reviewer](mention://agent/{AGENT})"
COMMAND = f"{MENTION} 生成当前任务的执行回放"
REVIEW = f"{MENTION} 复盘本次任务的执行过程，给出改进建议"


def message(seq, kind, **kwargs):
    return dict(issue_id=ISSUE, task_id=RUN, seq=seq, type=kind,
                created_at="2026-07-10T09:00:01Z", **kwargs)


class Fixture(app.Client):
    """所有文本字段都放入敏感哨兵，以便检查文件、提交、回执和错误输出。"""
    def __init__(self):
        super().__init__(dict(MULTICA_AGENT_ID=AGENT, MULTICA_TASK_ID=TASK, MULTICA_TOKEN=SECRET,
                              MULTICA_SERVER_URL="https://internal.invalid"), WS)
        self.current = dict(id=TASK, issue_id=ISSUE, workspace_id=WS, agent_id=AGENT,
                            status="running", kind="comment", trigger_comment_id=PARENT,
                            attribution={"source": "direct_human"})
        self.run = dict(id=RUN, issue_id=ISSUE, workspace_id=WS, agent_id=uid(8), runtime_id=uid(9),
                        status="completed", started_at="2026-07-10T09:00:00Z",
                        completed_at="2026-07-10T09:00:03Z", work_dir=SECRET,
                        result={"session_id": SECRET, "output": SECRET})
        self.rows = [self.current, dict(self.current, id=uid(7), status="completed"), self.run]
        self.comment = dict(id=PARENT, issue_id=ISSUE, content=COMMAND, author_type="member")
        self.messages_list = [
            message(1, "thinking", content=SECRET),
            message(2, "tool_use", call_id=SECRET, tool=SECRET, input={"password": SECRET}),
            message(3, "tool_result", call_id=SECRET, output=SECRET, output_truncated=False),
            message(4, "text", content=f"Bearer {SECRET} https://10.1.2.3/{SECRET}")]
        self.posts = []
        self.fail_reply = False

    def cli(self, *args):
        if args[:2] == ("agent", "get"):
            return dict(id=AGENT, workspace_id=WS, name="Rondo Reviewer", env=SECRET)
        if args[:2] == ("issue", "get"):
            return dict(id=ISSUE, workspace_id=WS, title=SECRET)
        if args[:2] == ("issue", "runs"):
            return self.rows
        if args[:2] == ("issue", "run-messages") and args[2] == RUN:
            return self.messages_list
        if args[:3] == ("issue", "comment", "list"):
            return [self.comment]
        if args[:3] == ("issue", "comment", "add"):
            if self.fail_reply:
                raise ReplayError("模拟回执失败")
            self.posts.append(args)
            return dict(issue_id=ISSUE, parent_id=PARENT)
        raise AssertionError("越权调用或未排除 Rondo Reviewer 自身")


class ReplayTest(unittest.TestCase):
    def setUp(self):
        self.client = Fixture()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.repo = self.root / "remote.git"
        redirect = patch.object(publish, "REMOTE", self.repo.as_uri())
        redirect.start()
        self.addCleanup(redirect.stop)

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.repo), *args]).decode().strip()

    def init(self):
        self.repo.mkdir()
        self.git("init", "--bare", "--initial-branch=main")

    def test_assets(self):
        config = json.loads((ROOT / "workspace-config/provisioning.json").read_text("utf-8"))
        agents = [a for a in config["agents"] if a["name"] == "Rondo Reviewer"]
        self.assertEqual(len(agents), 1)
        agent = agents[0]
        self.assertEqual(agent["dir"], "rondo-reviewer")
        self.assertEqual(agent["previous_name"], "Issue Replay Agent")
        self.assertNotIn(agent["previous_name"], [a["name"] for a in config["agents"]])
        self.assertEqual(agent["skills"], ["issue-replay"])
        self.assertFalse(agent["tfs_env"])
        self.assertEqual(config["managed_skills"].count("issue-replay"), 1)
        self.assertNotIn(agent["name"], [m["name"] for m in config["squad"]["members"]])
        self.assertNotIn(agent["name"], [a["agent"] for a in config["autopilots"]])
        for file in ("description.md", "instructions.md", "README.md"):
            self.assertTrue((ROOT / "agents" / agent["dir"] / file).is_file())
        self.assertIn("name: issue-replay", (ROOT / "skills/issue-replay/SKILL.md").read_text("utf-8"))

    def test_review_read_only(self):
        self.client.comment["content"] = REVIEW
        self.client.messages_list[2].update(is_error=True, output_truncated=True)
        with patch.object(app, "publish") as publish_mock:
            data = app.execute(self.client, ISSUE, review=True)
            with self.assertRaises(ReplayError):
                app.execute(self.client, ISSUE, publishing=True)
            publish_mock.assert_not_called()
        self.assertFalse(self.client.posts)
        self.assertFalse(data["published"])
        self.assertEqual(data["coverage"], "partial")
        self.assertEqual(data["run_count"], 1)
        run, = data["runs"]
        self.assertEqual(run["start_offset_ms"], 0)
        self.assertEqual(run["duration_ms"], 3000)
        self.assertEqual(run["events"][1]["call_seq"], 2)
        self.assertTrue(run["events"][1]["error"])
        for forbidden in (SECRET, ISSUE, AGENT, RUN, "thinking", "Bearer", "password"):
            self.assertNotIn(forbidden, str(data))

    def test_review_scope(self):
        self.client.comment["content"] = REVIEW
        for options in ({"publishing": True}, {"out": self.root / "preview"}):
            with self.assertRaises(ReplayError):
                app.execute(self.client, ISSUE, review=True, **options)
        with patch.dict(self.client.env, MULTICA_TOKEN=""), patch.object(self.client, "cli") as cli:
            with self.assertRaises(ReplayError):
                app.execute(self.client, ISSUE, review=True)
            cli.assert_not_called()
        with patch.object(self.client, "messages") as read:
            for content in ("@Rondo Reviewer 复盘", REVIEW.replace(AGENT, uid(91))):
                with patch.dict(self.client.comment, content=content), self.assertRaises(ReplayError):
                    app.execute(self.client, ISSUE, review=True)
            with patch.dict(self.client.current, attribution={"source": "delegation"}), self.assertRaises(ReplayError):
                app.execute(self.client, ISSUE, review=True)
            read.assert_not_called()

    def test_preview_and_privacy(self):
        out = self.root / "new"
        report = app.execute(self.client, ISSUE, out=out)
        self.assertFalse(report["published"])
        self.assertEqual(report["coverage"], "complete")
        self.assertEqual(report["run_count"], 1)
        self.assertEqual(report["paired"], 1)
        self.assertFalse(self.client.posts)
        self.assertEqual({p.name for p in out.iterdir()}, publish.FILES)
        raw = str(report) + "".join(p.read_text("utf-8") for p in out.iterdir())
        for forbidden in (SECRET, ISSUE, WS, AGENT, RUN, "10.1.2.3", "thinking", "Bearer", "password"):
            self.assertNotIn(forbidden, raw)
        self.assertIn("其他工具", raw)
        self.assertIn('"call_seq": 2', raw)
        with self.assertRaises(FileExistsError):
            app.execute(self.client, ISSUE, out=out)

    def test_partial_and_recovery(self):
        c = self.client
        c.run["status"] = "running"
        c.messages_list[2].update(seq=5, output_truncated=True)
        c.messages_list.pop()
        report = app.execute(c, ISSUE)
        self.assertEqual(report["gaps"], {"序号缺失": 2, "结果截断": 1, "运行未结束或状态未知": 1})
        c.run["status"] = "cancelled"
        c.messages_list.pop()
        self.assertEqual(app.execute(c, ISSUE)["gaps"], {"缺少结果": 1})
        c.messages_list.append(message(3, "tool_result", call_id="another"))
        self.assertEqual(app.execute(c, ISSUE)["gaps"]["结果无法配对"], 1)
        c.messages_list.append(message(4, "unknown"))
        self.assertIn("未支持事件", app.execute(c, ISSUE)["gaps"])

    def test_cross_runtime_and_concurrent_calls(self):
        first = self.client.run
        second = dict(first, id=uid(70), agent_id=uid(71), runtime_id=uid(72), status="cancelled")
        second.pop("result")
        second["started_at"] = "2026-07-10T09:00:01Z"

        def read(run):
            if run is first:
                return self.client.messages_list
            # 返回顺序与调用顺序不同，动态命令参数不得成为公开字段。
            rows = [
                message(1, "tool_use", tool="Bash", call_id="a", input={"command": "git diff " + SECRET}),
                message(2, "tool_use", tool="exec_command", call_id="b", input={"cmd": "pytest " + SECRET}),
                message(3, "tool_result", call_id="b", output=SECRET, is_error=True),
                message(4, "tool_result", call_id="a", output=SECRET),
            ]
            return [dict(m, task_id=run["id"]) for m in reversed(rows)]

        data = snapshot([second, first], read)
        self.assertEqual((data["agent_count"], data["runtime_count"], data["paired"]), (2, 2, 3))
        self.assertNotIn("start_offset_ms", data["runs"][0])
        review = snapshot([second, first], read, review=True)
        self.assertEqual([r["start_offset_ms"] for r in review["runs"]], [0, 1000])
        self.assertNotIn("2026-07-10", str(review))
        events = data["runs"][1]["events"]
        self.assertEqual([e["category"] for e in events], ["版本检查", "测试", "测试", "版本检查"])
        self.assertEqual([e["call_seq"] for e in events[2:]], [2, 1])
        self.assertNotIn(SECRET, str(render(data)))

    def test_gap_repaired_by_since(self):
        rows = self.client.messages_list
        with patch.object(self.client, "cli", side_effect=[rows[1:], rows]) as cli:
            data = snapshot([self.client.run], self.client.messages)
        cli.assert_called_with("issue", "run-messages", RUN, "--since", "0")
        self.assertEqual(data["coverage"], "complete")
        self.assertEqual(data["tool_calls"], 1)

    def test_wrong_source_or_empty_evidence(self):
        for messages in ([], [message(1, "thinking")], [message(1, "text"), message(1, "tool_use")],
                         [message(0, "text")], [dict(message(1, "text"), task_id=uid(999))]):
            self.client.messages_list = messages
            with self.assertRaises(ReplayError):
                app.execute(self.client, ISSUE)
        self.client.run["workspace_id"] = uid(99)
        with self.assertRaises(ReplayError):
            app.execute(self.client, ISSUE)

    def test_reject_trigger(self):
        for field, value in (("content", COMMAND + "，不要推送"), ("content", COMMAND.replace(AGENT, uid(92))),
                             ("content", "@Rondo Reviewer 生成回放"),
                             ("content", COMMAND.replace("Rondo Reviewer", "Issue Replay Agent")),
                             ("content", "请分析：" + COMMAND), ("author_type", "agent"),
                             ("id", uid(83)), ("source_task_id", TASK)):
            with patch.dict(self.client.comment, {field: value}), self.assertRaises(ReplayError):
                app.execute(self.client, ISSUE, True)
        for field, value in (("kind", "direct"), ("status", "completed"), ("agent_id", uid(93)),
                             ("attribution", {"source": "delegation"})):
            with patch.dict(self.client.current, {field: value}), self.assertRaises(ReplayError):
                app.execute(self.client, ISSUE, True)
        self.assertFalse(self.client.posts)

    def test_publish_readback_reuse_and_update(self):
        self.init()
        first = app.execute(self.client, ISSUE, True)
        self.assertTrue(first["changed"] and first["replied"])
        self.assertEqual(self.git("branch", "--format=%(refname)"), publish.REF)
        self.assertEqual(self.git("rev-parse", "replay"), first["commit"])
        self.assertEqual(self.git("log", "-1", "--format=%an", "replay"), "Rondo Reviewer")
        self.assertEqual(self.git("rev-list", "--count", "replay"), "1")
        self.assertEqual(set(self.git("ls-tree", "-r", "--name-only", "replay").splitlines()),
                         {first["folder"] + "/" + name for name in publish.FILES})
        for name in publish.FILES:
            self.assertNotIn(SECRET, self.git("show", "replay:" + first["folder"] + "/" + name))
        self.assertNotIn(SECRET, self.git("log", "replay", "--format=fuller"))
        post = self.client.posts[0]
        self.assertEqual(post[post.index("--parent") + 1], PARENT)
        self.assertIn(first["commit"], post[-1])
        self.assertNotIn(SECRET, str(post))
        repeat = app.execute(self.client, ISSUE, True)
        self.assertFalse(repeat["changed"])
        self.assertEqual(repeat["commit"], first["commit"])
        self.assertEqual(post[post.index("--idempotency-key") + 1], self.client.posts[-1][-3])
        self.client.fail_reply = True
        self.client.messages_list[2]["output_truncated"] = True
        updated = app.execute(self.client, ISSUE, True)
        self.assertTrue(updated["published"] and not updated["replied"])
        self.assertEqual(updated["coverage"], "partial")
        self.assertEqual(self.git("rev-list", "--count", "replay"), "2")

    def test_stale_authorization_and_scope(self):
        self.init()
        files = render(snapshot([self.client.run], self.client.messages))
        for folder in ("../main", location(WS, ISSUE) + "/../another"):
            with self.assertRaises(ReplayError):
                publish.publish(folder, files, lambda: None)
        with self.assertRaises(ReplayError):
            publish.publish(location(WS, ISSUE), dict(files, extra=SECRET), lambda: None)
        with patch.object(app, "authorize", side_effect=[PARENT, ReplayError("授权失效")]):
            with self.assertRaises(ReplayError):
                app.execute(self.client, ISSUE, True)
        self.assertFalse(self.git("branch", "--list"))
        self.assertFalse(self.client.posts)

    def test_preserve_other_issue_and_reject_race(self):
        self.init()
        files = render(snapshot([self.client.run], self.client.messages))
        other = location(WS, uid(89))
        initial, _ = publish.publish(other, files, lambda: None)
        original = self.git("rev-parse", f"{initial}:{other}")
        # 另一 Issue 抢先推进远端。外层操作必须停止，不能覆盖并发提交。
        def advance():
            publish.publish(location(WS, uid(90)), files, lambda: None)
        with self.assertRaisesRegex(ReplayError, "远程版本已变化"):
            publish.publish(location(WS, ISSUE), files, advance)
        self.assertEqual(self.git("rev-parse", "replay:" + other), original)
        self.assertNotIn(location(WS, ISSUE), self.git("ls-tree", "-r", "--name-only", "replay"))
        self.assertEqual(self.git("rev-list", "--count", "replay"), "2")

    def test_task_context(self):
        path = self.root / "task.json"
        path.write_text(json.dumps({"active": True, "env": {"MULTICA_TASK_ID": TASK,
                                                            "MULTICA_TOKEN": SECRET}}))
        with patch.dict(os.environ, {"MULTICA_TASK_ENV_FILE": str(path)}, clear=True):
            self.assertEqual(app.task_env()["MULTICA_TASK_ID"], TASK)
            os.environ["MULTICA_TASK_ID"] = uid(52)
            with self.assertRaises(ReplayError):
                app.task_env()


if __name__ == "__main__":
    unittest.main()
