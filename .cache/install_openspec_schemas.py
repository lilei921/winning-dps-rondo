#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把全部自定义 OpenSpec Schema 和 Template 安装到当前用户的全局目录。

Python 3.9+，只使用标准库。默认要求已安装 OpenSpec CLI（按 1.13.2 验证）。

直接从 GitHub 安装，无需 Git/checkout：
    python install_openspec_schemas.py
    python install_openspec_schemas.py --ref <commit-sha>
私有仓库凭据：从 GITHUB_TOKEN 或 GH_TOKEN 环境变量读取，不写入文件。

从本地发布包/目录安装（允许仓库根、openspec 目录或 schemas 目录）：
    python install_openspec_schemas.py --source ./openspec/schemas
预览、离线预置、指定 CLI：
    python install_openspec_schemas.py --dry-run
    python install_openspec_schemas.py --source ./schemas --skip-validate
    python install_openspec_schemas.py --openspec /path/to/bin/openspec.js

目标遵循 OpenSpec 原生规则：
    XDG_DATA_HOME 已设置：<XDG_DATA_HOME>/openspec/schemas
    Windows：%LOCALAPPDATA%/openspec/schemas
    Linux/macOS：~/.local/share/openspec/schemas

下载并验证全部 Schema 后才更新目标。相同内容跳过；同名目录完整替换，
旧版保留在 openspec/schema-backups 下；其他 Schema 保留。通常异常会回滚
本次替换；进程被强制终止/断电不具备事务保证。请在 Runtime 空闲时部署。
本脚本不修改项目 config.yaml、业务 specs、changes 或 OpenSpec config.json。
项目同名 Schema 优先于用户级 Schema；安装不会自动切换项目默认 Schema。
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import ntpath
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


DEFAULT_REPO = "lilei921/winning-platform-monorepo"
SCHEMA_PATH = "openspec/schemas"
BASELINE = "1.13.2"
SCHEMA_NAME = re.compile(r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*\Z")


class InstallError(Exception):
    pass


def global_schemas_dir(env=None, platform=None, home=None):
    """与 OpenSpec 1.13.2 getGlobalDataDir 对齐；返回绝对路径字符串。"""
    env = os.environ if env is None else env
    platform = sys.platform if platform is None else platform
    home = str(Path.home()) if home is None else str(home)
    path = ntpath if platform == "win32" else posixpath
    if env.get("XDG_DATA_HOME"):
        root = env["XDG_DATA_HOME"]
    elif platform == "win32":
        root = env.get("LOCALAPPDATA") or path.join(home, "AppData", "Local")
    else:
        root = path.join(home, ".local", "share")
    if not path.isabs(root):
        raise InstallError("XDG_DATA_HOME / LOCALAPPDATA 必须是绝对路径。")
    return path.join(root, "openspec", "schemas")


def check_entry(path):
    """避免复制符号链接、Windows junction/reparse point 或特殊设备。"""
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
        raise InstallError(f"不支持符号链接或 junction：{path}")
    if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
        raise InstallError(f"不支持特殊文件：{path}")
    return info


def tree_digest(root):
    """比较相对路径、文件内容和 executable 位；不受 mtime 影响。"""
    check_entry(root)
    if not root.is_dir():
        raise InstallError(f"需要目录：{root}")
    digest = hashlib.sha256()
    count = 0

    def walk(folder):
        nonlocal count
        seen = set()
        for entry in sorted(folder.iterdir(), key=lambda p: p.name):
            key = entry.name.casefold()
            if key in seen:
                raise InstallError(f"存在大小写冲突的文件名：{entry}")
            seen.add(key)
            info = check_entry(entry)
            rel = entry.relative_to(root).as_posix()
            digest.update(json.dumps(rel, ensure_ascii=False).encode("utf-8"))
            if entry.is_dir():
                digest.update(b"D\0")
                walk(entry)
            else:
                digest.update(b"F\0")
                if os.name != "nt":
                    digest.update(b"X" if info.st_mode & 0o111 else b"-")
                contents = entry.read_bytes()
                digest.update(str(len(contents)).encode("ascii") + b"\0" + contents)
                count += 1

    walk(root)
    return digest.hexdigest(), count


def discover_schemas(root):
    check_entry(root)
    if not root.is_dir():
        raise InstallError(f"Schema 源目录不存在：{root}")
    names = []
    for entry in sorted(root.iterdir()):
        check_entry(entry)
        if not entry.is_dir():
            continue
        if not (entry / "schema.yaml").is_file():
            print(f"[跳过] {entry.name}：没有 schema.yaml")
            continue
        if not SCHEMA_NAME.fullmatch(entry.name):
            raise InstallError(f"Schema 目录名必须是小写 kebab-case：{entry.name}")
        if not (entry / "templates").is_dir():
            raise InstallError(f"缺少 templates 目录：{entry}")
        tree_digest(entry)
        names.append(entry.name)
    if not names:
        raise InstallError(f"没有找到 <name>/schema.yaml：{root}")
    return names


def local_source(source):
    source = source.expanduser().absolute()
    for candidate in (source / "openspec" / "schemas", source / "schemas", source):
        if candidate.is_dir() and any(candidate.glob("*/schema.yaml")):
            return candidate
    raise InstallError(f"找不到 Schema；--source 应指向仓库根、openspec 或 schemas：{source}")


class SameHostRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        url = urlsplit(newurl)
        if url.scheme != "https" or url.netloc != "api.github.com":
            raise InstallError("GitHub API 返回了跨主机重定向，已停止发送认证信息。")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class GitHub:
    def __init__(self, repo):
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
            raise InstallError("--repo 必须是 owner/repository 格式。")
        self.base = f"https://api.github.com/repos/{repo}"
        self.headers = {
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "openspec-schema-installer/1.0",
        }
        token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
        if token:
            self.headers["Authorization"] = "Bearer " + token.strip()
        self.opener = build_opener(SameHostRedirect())

    def get(self, suffix):
        try:
            request = Request(self.base + suffix, headers=self.headers)
            with self.opener.open(request, timeout=30) as response:
                return json.load(response)
        except HTTPError as exc:
            hint = ""
            if exc.code in (401, 403, 404):
                hint = " 请检查仓库/Ref、API 限额，以及 GITHUB_TOKEN 或 GH_TOKEN 的仓库读取权限。"
            raise InstallError(f"GitHub API HTTP {exc.code}。{hint}") from None
        except (URLError, TimeoutError) as exc:
            raise InstallError(f"无法连接 GitHub API：{exc}") from None

    def tree(self, sha, recursive=False):
        data = self.get(f"/git/trees/{sha}" + ("?recursive=1" if recursive else ""))
        if data.get("truncated"):
            raise InstallError("GitHub 返回的目录树被截断，不能保证全部安装。")
        return data["tree"]


def safe_relative_path(value):
    path = PurePosixPath(value)
    if (not value or path.is_absolute() or path.as_posix() != value
            or any(part in ("..", ".") for part in path.parts)
            or any(char in value for char in ("\\", ":", "\0"))):
        raise InstallError(f"不安全的仓库相对路径：{value!r}")
    for part in path.parts:
        reserved = part.split(".", 1)[0].upper()
        if (part.endswith((".", " ")) or re.search(r'[<>"|?*\x00-\x1f]', part)
                or reserved in {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"}
                or re.fullmatch(r"(?:COM|LPT)[1-9]", reserved)):
            raise InstallError(f"仓库文件名不兼容 Windows：{value!r}")
    return path


def download_schemas(repo, ref, destination):
    api = GitHub(repo)
    commit = api.get("/commits/" + quote(ref, safe=""))
    revision = commit["sha"]
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise InstallError("GitHub 未返回有效的 Commit SHA。")
    print(f"[来源] {repo}@{revision}")
    sha = commit["commit"]["tree"]["sha"]
    for component in SCHEMA_PATH.split("/"):
        match = next((e for e in api.tree(sha)
                      if e["path"] == component and e["type"] == "tree"), None)
        if match is None:
            raise InstallError(f"该 Commit 中找不到 {SCHEMA_PATH}。")
        sha = match["sha"]
    entries = [(safe_relative_path(e["path"]), e) for e in api.tree(sha, recursive=True)]
    names = {p.parts[0] for p, _ in entries
             if len(p.parts) == 2 and p.name == "schema.yaml"}
    if not names:
        raise InstallError(f"{SCHEMA_PATH} 中没有 Schema。")
    if any(not SCHEMA_NAME.fullmatch(name) for name in names):
        raise InstallError("远程 Schema 目录名必须是小写 kebab-case。")
    seen = set()
    for path, entry in entries:
        if path.parts[0] not in names:
            continue
        key = path.as_posix().casefold()
        if key in seen:
            raise InstallError(f"存在大小写冲突的仓库路径：{path}")
        seen.add(key)
        if entry["type"] == "tree":
            continue
        if entry["type"] != "blob" or entry["mode"] not in ("100644", "100755"):
            raise InstallError(f"不支持仓库符号链接或 submodule：{path}")
        blob = api.get(f"/git/blobs/{entry['sha']}")
        if blob.get("encoding") != "base64":
            raise InstallError(f"GitHub 未返回完整文件内容：{path}")
        contents = base64.b64decode("".join(blob["content"].split()), validate=True)
        digest = hashlib.sha1(b"blob " + str(len(contents)).encode("ascii") + b"\0" + contents).hexdigest()
        if digest != entry["sha"]:
            raise InstallError(f"下载内容校验失败：{path}")
        target = destination.joinpath(*path.parts)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(contents)
        if os.name != "nt":
            target.chmod(0o755 if entry["mode"] == "100755" else 0o644)
    return revision


def openspec_command(value):
    executable = shutil.which(value)
    if not executable and Path(value).is_file():
        executable = str(Path(value).absolute())
    if not executable:
        raise InstallError("未找到 OpenSpec CLI。请先安装，或用 --openspec 指定路径；"
                           "只需预置文件时可显式使用 --skip-validate。")
    path = Path(executable).absolute()
    node_directory = path.parent
    if os.name == "nt" and path.suffix.lower() in (".cmd", ".bat", ".ps1"):
        # npm 的 Windows shim：直接运行 Node entry，避免 cmd.exe 转义问题。
        entry = path.parent / "node_modules" / "@fission-ai" / "openspec" / "bin" / "openspec.js"
        if not entry.is_file():
            raise InstallError("不能解析该 Windows CLI shim；请用 --openspec 指向 "
                               "@fission-ai/openspec/bin/openspec.js。")
        path = entry
    if path.suffix.lower() in (".js", ".mjs", ".cjs"):
        sibling_node = node_directory / "node.exe"
        node = str(sibling_node) if sibling_node.is_file() else shutil.which("node")
        if not node:
            raise InstallError("未找到 Node.js。")
        return [str(Path(node).absolute()), str(path)]
    return [str(path)]


def run_cli(command, args, cwd, env, as_json=True):
    try:
        result = subprocess.run(command + args, cwd=str(cwd), env=env,
                                capture_output=True, text=True, encoding="utf-8",
                                errors="replace", timeout=45, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise InstallError(f"执行 OpenSpec 失败：{exc}") from None
    if result.returncode:
        raise InstallError(f"OpenSpec {' '.join(args)} 失败：\n"
                           f"{result.stdout.strip()}\n{result.stderr.strip()}")
    if not as_json:
        return result.stdout.strip()
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError:
        raise InstallError(f"OpenSpec 未返回有效 JSON：{result.stdout[:500]}") from None


def validate_schemas(command, names, cwd, env, installed_root=None):
    for name in names:
        if installed_root is not None:
            resolution = run_cli(command, ["schema", "which", name, "--json"], cwd, env)
            if (resolution.get("source") != "user"
                    or Path(resolution.get("path", "")).resolve() != (installed_root / name).resolve()):
                raise InstallError(f"{name} 未从预期用户级目录解析：{resolution}")
        result = run_cli(command, ["schema", "validate", name, "--json"], cwd, env)
        if result.get("valid") is not True:
            raise InstallError(f"Schema 验证失败：{name}：{result}")
        for issue in result.get("issues", []):
            print(f"[验证提示] {name}：{issue.get('message', issue)}")


def build_plan(source, target, names):
    if target.exists() or target.is_symlink():
        check_entry(target)
    plan = []
    for name in names:
        digest, count = tree_digest(source / name)
        dest = target / name
        previous = tree_digest(dest)[0] if dest.exists() or dest.is_symlink() else None
        action = "不变" if previous == digest else ("更新" if previous else "新增")
        print(f"[{action}] {name}（{count} 个文件）")
        plan.append((name, digest, previous))
    return plan


def install(source, target, plan, verify):
    changed = [(name, digest, old) for name, digest, old in plan if digest != old]
    if not changed:
        verify()
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    lock = target.parent / ".schema-install.lock"
    try:
        descriptor = os.open(str(lock), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        raise InstallError(f"安装锁已存在：{lock}。确认没有安装进程运行后再处理该锁文件。") from None
    with os.fdopen(descriptor, "w") as stream:
        stream.write(str(os.getpid()) + "\n")
    work = None
    moved_old, placed_new = [], []
    backup = None
    try:
        work = Path(tempfile.mkdtemp(prefix=".schema-stage-", dir=str(target.parent)))
        target.mkdir(exist_ok=True)
        for name, digest, old in changed:
            shutil.copytree(source / name, work / name)
            if tree_digest(work / name)[0] != digest:
                raise InstallError(f"暂存内容校验失败：{name}")
        # 任何目标在下载/验证期间发生了变化，都先停止，避免覆盖并发修改。
        for name, _, old in plan:
            dest = target / name
            current = tree_digest(dest)[0] if dest.exists() or dest.is_symlink() else None
            if current != old:
                raise InstallError(f"目标在准备期间发生变化，请重新执行：{dest}")
        if any(old is not None for _, _, old in changed):
            backups = target.parent / "schema-backups"
            if backups.exists() or backups.is_symlink():
                check_entry(backups)
            backups.mkdir(exist_ok=True)
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ-")
            backup = Path(tempfile.mkdtemp(prefix=stamp, dir=str(backups)))
        for name, _, old in changed:
            dest = target / name
            if old is not None:
                dest.rename(backup / name)
                moved_old.append(name)
            (work / name).rename(dest)
            placed_new.append(name)
        verify()
        if backup is not None:
            print(f"[备份] {backup}")
    except BaseException:
        errors = []
        for name in reversed([item[0] for item in changed]):
            try:
                if name in placed_new:
                    shutil.rmtree(target / name)
                if name in moved_old:
                    (backup / name).rename(target / name)
            except OSError as exc:
                errors.append(f"{name}：{exc}")
        if errors:
            print(f"[需要恢复] 备份保留于 {backup}；" + "；".join(errors), file=sys.stderr)
        elif placed_new or moved_old:
            print("[回滚] 本次替换已恢复。", file=sys.stderr)
        raise
    finally:
        if work is not None:
            shutil.rmtree(work, ignore_errors=True)
        lock.unlink()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--source", type=Path, help="本地仓库根、openspec 或 schemas 目录；设置后不访问网络")
    parser.add_argument("--repo", default=DEFAULT_REPO, help=f"GitHub owner/repo，默认 {DEFAULT_REPO}")
    parser.add_argument("--ref", default="main", help="远程 branch/tag/commit，默认 main；运行时固定到单一 Commit")
    parser.add_argument("--dry-run", action="store_true", help="下载/读取并验证，只显示计划，不修改安装目录")
    parser.add_argument("--skip-validate", action="store_true", help="只部署文件，显式跳过 OpenSpec CLI 验证")
    parser.add_argument("--openspec", default="openspec", help="OpenSpec 命令或 bin/openspec.js 的路径")
    args = parser.parse_args(argv)
    target = Path(global_schemas_dir())
    print(f"[目标] {target}")
    with tempfile.TemporaryDirectory(prefix="openspec-schema-install-") as temp:
        scratch = Path(temp)
        project = scratch / "project"
        staged = project / "openspec" / "schemas"
        staged.mkdir(parents=True)
        env = dict(os.environ, XDG_CONFIG_HOME=str(scratch / "config"),
                   OPENSPEC_TELEMETRY="0", OPENSPEC_NO_UPDATE_CHECK="1")
        command = None
        if not args.skip_validate:
            command = openspec_command(args.openspec)
            version = run_cli(command, ["--version"], project, env, as_json=False)
            print(f"[CLI] OpenSpec {version}")
            if version != BASELINE:
                print(f"[提示] 脚本测试基线为 {BASELINE}，本次将由当前 CLI 校验。")
        if args.source:
            source = local_source(args.source)
            print(f"[来源] 本地 {source}")
            names = discover_schemas(source)
            for name in names:
                shutil.copytree(source / name, staged / name)
                if tree_digest(source / name) != tree_digest(staged / name):
                    raise InstallError(f"源文件在复制时发生变化：{name}")
        else:
            download_schemas(args.repo, args.ref, staged)
        names = discover_schemas(staged)
        if command:
            validate_schemas(command, names, project, env)
            print(f"[预检] {len(names)} 个 Schema 及其引用的 Template 通过 CLI 验证。")
        else:
            print("[提示] 已跳过 CLI 语义验证；仅检查文件结构和复制完整性。")
        plan = build_plan(staged, target, names)
        if args.dry_run:
            print("[预览完成] 安装目录未修改。")
            return 0
        neutral = scratch / "verify"
        neutral.mkdir()

        def verify():
            for name, digest, _ in plan:
                if tree_digest(target / name)[0] != digest:
                    raise InstallError(f"安装后内容不一致：{name}")
            if command:
                validate_schemas(command, names, neutral, env, installed_root=target)

        install(staged, target, plan, verify)
        print(f"[完成] {len(names)} 个 Schema 全部就绪：{', '.join(names)}")
        if command:
            print("[验证] 全部 source=user，解析路径和 Template 验证通过。")
        print("[使用] 项目同名 Schema 仍优先；项目默认 Schema 仍由 config.yaml / Change 元数据决定。")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\n安装已中断。", file=sys.stderr)
        sys.exit(130)
    except (InstallError, OSError, ValueError, KeyError) as error:
        print(f"[失败] {error}", file=sys.stderr)
        sys.exit(1)
