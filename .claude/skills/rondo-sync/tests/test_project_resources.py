"""Project 仓库 Resource 供给回归：只使用临时目录与命令替身，不连接 Multica。"""
import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import provision_project_resources as resources  # noqa: E402

WS_DF = "ws-df"
WS_BI = "ws-bi"
PROJECT_DF = "p-df"
PROJECT_BI = "p-bi"
URL_A = "https://example.invalid/_git/alpha"
URL_B = "https://example.invalid/_git/beta"


class ProjectResourceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        (self.root / "workspace-config").mkdir()
        self.write_manifest({
            "project": {
                "title": "df",
                "resources": [
                    {"url": URL_A, "default_branch_hint": "master", "label": "alpha 说明"},
                    {"url": URL_B + "/", "default_branch_hint": "dev", "label": "beta 说明"},
                ],
            },
            "workspace_groups": {"bi": {
                "workspaces": ["winning-bi"],
                "project": {"title": "bi", "resources": []},
            }},
        })
        self.existing = []
        self.writes = []

    def write_manifest(self, manifest):
        (self.root / resources.MANIFEST_REL).write_text(
            json.dumps(manifest, ensure_ascii=False), encoding="utf-8"
        )

    @staticmethod
    def resource(rid, url, hint=None, rtype="github_repo"):
        return {"id": rid, "resource_type": rtype, "resource_ref": {"url": url, "default_branch_hint": hint}}

    def fake_json(self, args, env=None):
        if args[:3] == ["multica", "workspace", "list"]:
            return [
                {"id": WS_DF, "slug": "winning-df", "name": "winning-df"},
                {"id": WS_BI, "slug": "winning-bi", "name": "winning-bi"},
            ]
        if args[:3] == ["multica", "project", "list"]:
            return [{"id": PROJECT_DF, "title": "df"}, {"id": PROJECT_BI, "title": "bi"}]
        if args[:4] == ["multica", "project", "resource", "list"]:
            return [dict(r) for r in self.existing]
        raise AssertionError(f"非预期只读命令：{args}")

    def fake_write(self, args, env=None):
        self.writes.append((list(args), dict(env or {})))
        url = args[args.index("--url") + 1]
        hint = args[args.index("--default-branch-hint") + 1] if "--default-branch-hint" in args else None
        self.existing.append(self.resource(f"r-{len(self.existing)}", url, hint))
        return subprocess.CompletedProcess(args, 0, "", "")

    def run_main(self, *argv):
        output = io.StringIO()
        with patch.object(sys, "argv", [
            "provision_project_resources.py", *argv, "--repo-root", str(self.root),
        ]), \
                patch.object(resources, "run_cli_json", side_effect=self.fake_json), \
                patch.object(resources, "run_cli", side_effect=self.fake_write), \
                contextlib.redirect_stdout(output):
            try:
                resources.main()
                code = 0
            except SystemExit as exc:
                code = exc.code
        return code, output.getvalue()

    def test_adds_missing_and_skips_existing(self):
        self.existing.append(self.resource("r-a", URL_A, "master"))
        code, out = self.run_main("winning-df")
        self.assertEqual(code, 0, out)
        self.assertIn("[SKIP] alpha | 已挂载", out)
        self.assertEqual(len(self.writes), 1)
        args, env = self.writes[0]
        self.assertEqual(args[:5], ["multica", "project", "resource", "add", PROJECT_DF])
        self.assertIn(URL_B, args)
        self.assertEqual(args[args.index("--type") + 1], "github_repo")
        self.assertEqual(args[args.index("--default-branch-hint") + 1], "dev")
        self.assertEqual(args[args.index("--label") + 1], "beta 说明")
        self.assertEqual(env["MULTICA_WORKSPACE_ID"], WS_DF)
        self.assertIn("[OK  ] beta | 已挂载（dev）", out)
        self.assertEqual(len(self.existing), 2)

    def test_dry_run_writes_nothing(self):
        code, out = self.run_main("winning-df", "--dry-run")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.writes, [])
        self.assertIn("[DRY ] alpha | 预演挂载（master）", out)
        self.assertIn("[DRY ] beta | 预演挂载（dev）", out)

    def test_overlay_project_resources_override_manifest(self):
        overlay = self.root / "workspace-config" / "workspaces" / "winning-df.json"
        overlay.parent.mkdir(parents=True, exist_ok=True)
        overlay.write_text(json.dumps({"project_resources": [
            {"url": URL_A + "/", "default_branch_hint": "release"},
        ]}), encoding="utf-8")
        code, out = self.run_main("winning-df")
        self.assertEqual(code, 0, out)
        self.assertEqual(len(self.writes), 1)
        args, _ = self.writes[0]
        self.assertIn(URL_A, args)
        self.assertNotIn(URL_B, args)
        self.assertEqual(args[args.index("--default-branch-hint") + 1], "release")

    def test_group_empty_resources_is_not_inherited(self):
        code, out = self.run_main("winning-bi")
        self.assertEqual(code, 0, out)
        self.assertIn("未声明 project.resources", out)
        self.assertEqual(self.writes, [])

    def test_duplicate_url_is_rejected(self):
        self.write_manifest({
            "project": {"title": "df", "resources": [{"url": URL_A}, {"url": URL_A}]},
        })
        code, out = self.run_main("winning-df")
        self.assertNotEqual(code, 0)
        self.assertEqual(self.writes, [])

    def test_missing_url_is_rejected(self):
        self.write_manifest({"project": {"title": "df", "resources": [{}]}})
        code, out = self.run_main("winning-df")
        self.assertNotEqual(code, 0)
        self.assertEqual(self.writes, [])


if __name__ == "__main__":
    unittest.main()
