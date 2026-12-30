"""仅向预设仓库 replay 分支写入当前 Issue 的三个脱敏文件。"""
from __future__ import annotations

import os
import re
import subprocess
import tempfile

from public_replay import ReplayError, require

WEB = "https://github.com/lilei921/winning-dps-rondo"
REVIEWER = "Rondo Reviewer"
REMOTE = WEB + ".git"
REF = "refs/heads/replay"
FILES = {"replay.md", "issue-replay.json", "timeline.md"}


def publish(folder, files, authorize):
    """临时裸仓库不检出远程内容，不读取调用方工作树、索引或提交身份。"""
    require(re.fullmatch(r"projects/replay/[a-f0-9]{20}/[a-f0-9]{20}", folder)
            and set(files) == FILES, "发布路径或文件清单异常")
    env = {k: v for k, v in os.environ.items()
           if not k.upper().startswith(("GIT_", "MULTICA_"))}
    env.update(GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="Never",
               GIT_AUTHOR_NAME=REVIEWER, GIT_COMMITTER_NAME=REVIEWER,
               GIT_AUTHOR_EMAIL="issue-replay@users.noreply.github.com",
               GIT_COMMITTER_EMAIL="issue-replay@users.noreply.github.com")
    with tempfile.TemporaryDirectory(prefix="issue-replay-") as tmp:
        def git(*args, content=None):
            # 仅返回固定错误描述，避免凭证帮助器或服务端错误回显敏感内容。
            result = subprocess.run(["git", "-c", "core.hooksPath=disabled-hooks",
                                     "-c", "http.followRedirects=false", *args],
                                    cwd=tmp, env=env, input=content, capture_output=True, timeout=120)
            if result.returncode:
                raise ReplayError(f"Git {args[0]} 失败，请检查凭据、分支冲突或网络")
            return result.stdout.decode("utf-8").strip()

        def tip():
            result = git("ls-remote", "--refs", "origin", REF)
            if not result:
                return None
            sha, ref = result.split()
            require(ref == REF and re.fullmatch("[0-9a-f]{40}", sha), "远程分支身份异常")
            return sha

        git("init", "--bare", "--template=")
        git("remote", "add", "origin", REMOTE)
        for flags in [(), ("--push",)]:
            require(git("remote", "get-url", *flags, "--all", "origin") == REMOTE,
                    "Git 地址被重写，停止发布")
        parent = tip()
        if parent:
            git("fetch", "--no-tags", "--depth=1", "origin", REF)
            require(git("rev-parse", "FETCH_HEAD") == parent, "回放分支已有新提交，请重试")
            git("read-tree", parent)
        # 不存在 replay 时由空索引创建孤立根提交，绝不从当前分支派生。
        paths = {f"{folder}/{name}" for name in files}
        for name, text in sorted(files.items()):
            blob = git("hash-object", "-w", "--stdin", content=text.encode("utf-8"))
            git("update-index", "--add", "--cacheinfo", "100644", blob, f"{folder}/{name}")
        tree = git("write-tree")
        if parent and git("rev-parse", parent + "^{tree}") == tree:
            authorize()
            require(tip() == parent, "远程版本已变化，请重试")
            return parent, False
        if parent:
            changes = git("diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", parent, tree)
            require(set(changes.splitlines()) <= paths, "发现范围外的文件变化")
        args = ["commit-tree", tree]
        if parent:
            args += ["-p", parent]
        sha = git(*args, content="AI-ANALYSIS docs: 生成脱敏执行回放\n".encode())
        # 推送前再次检查当前 Task 与评论。并发推进交给普通 fast-forward 保护。
        authorize()
        require(tip() == parent, "远程版本已变化，请重试")
        git("push", "--no-follow-tags", "origin", f"{sha}:{REF}")
        require(tip() == sha, "已推送但无法确认远程分支指向，需复核")
        return sha, True
