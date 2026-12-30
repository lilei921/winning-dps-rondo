"""只使用虚构会话和内存中的 Multica，不读真实凭据，不调用平台。"""
import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import provision_agent_wxp_env as wxp
from workspace_paths import MANIFEST_REL


class WxpEnvTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cfg = self.root / "wxp.yaml"
        self.values = {"workspace_id": "ws", wxp.SESSION: "mock-private-session",
                       "WXP_PRODUCT_NAME": "产品", "WXP_PRODUCT_BRANCH": "release",
                       "WXP_ITERATION": "-1", "WXP_MODULE_BRANCH": "dev", "WXP_APP_PREFIX": "test-"}
        self.configure()
        self.agents = [{"id": "b", "name": "WxP Build Agent", "skills": [{"name": "wxp-build"}]},
                       {"id": "d", "name": "WxP Deploy Agent", "skills": ["wxp-deploy", "ssh-deploy"]},
                       {"id": "x", "name": "Other", "skills": ["wxp-build"]}]
        self.state = {"b": {"OTHER": "keep"}, "d": {}, "x": {}}
        self.writes = []
        self.fail_write = False
        self.bad_readback = False
        self.log = io.StringIO()
        self.repo = Path(__file__).resolve().parents[4]
        self.assertTrue((self.repo / MANIFEST_REL).exists())
        for mock in (patch.object(wxp, "REGISTRY", self.cfg),
                     patch.object(wxp, "find_repo_root", return_value=self.repo),
                     patch.object(wxp, "run_cli", side_effect=self.cli),
                     patch.object(Path, "home", return_value=self.root)):
            mock.start()
            self.addCleanup(mock.stop)

    def configure(self):
        self.cfg.write_text(yaml.safe_dump({"owners": {"demo": self.values}}), encoding="utf8")

    def configure_groups(self, df, bi=None):
        # 分组成员只从清单取，测试用真实分组和模拟工作区 ID。
        self.cfg.write_text(yaml.safe_dump({"workspace_groups": {"df": df, "bi": bi or {}}}), encoding="utf8")

    def test_group_config_uses_manifest_and_keeps_workspace_sessions(self):
        template = Path(__file__).resolve().parents[1] / "config/wxp.yaml.example"
        groups = yaml.safe_load(template.read_text(encoding="utf8"))["workspace_groups"]
        df = groups["df"]
        self.configure_groups(df, dict(df, WXP_PRODUCT_BRANCH="bi-release", DEPLOY_SERVER="192.0.2.1"))
        manifest = json.loads((self.repo / MANIFEST_REL).read_text(encoding="utf8"))
        for name in ("df", "bi"):
            for slug in manifest["workspace_groups"][name]["workspaces"]:
                cfg = wxp.read_config(slug, "ws", manifest)
                self.assertEqual(cfg["DEPLOY_SERVER"], "172.17.1.96" if name == "df" else "192.0.2.1")
                self.assertEqual(cfg["WXP_PRODUCT_BRANCH"], "develop_datafactory" if name == "df" else "bi-release")
        self.state["b"][wxp.SESSION] = "build-only"
        self.state["d"] = {wxp.SESSION: "deploy-only", wxp.COOKIE: "id=mock-cookie"}
        self.sync("ws")
        self.sync("winning-lilei")
        self.assertEqual(self.writes, ["b", "d"])
        self.assertEqual(self.state["b"], {**{k: df[k] for k in wxp.SHARED}, wxp.SESSION: "build-only", "OTHER": "keep"})
        self.assertEqual(self.state["d"], {**df, wxp.SESSION: "deploy-only", wxp.COOKIE: "id=mock-cookie"})

    def test_empty_bi_and_unassigned_never_receive_df(self):
        template = Path(__file__).resolve().parents[1] / "config/wxp.yaml.example"
        self.cfg.write_bytes(template.read_bytes())
        groups = yaml.safe_load(template.read_text(encoding="utf8"))["workspace_groups"]
        for group in groups.values():
            self.assertEqual(set(group), {"WXP_PRODUCT_NAME", "WXP_PRODUCT_BRANCH", "WXP_GROUP_NAME", "DEPLOY_SERVER"})
        self.assertFalse(any(groups["bi"].values()))
        for slug in ("winning-heyan", "winning-other"):
            self.sync(slug)
            with self.assertRaises(ValueError):
                self.sync(slug, cookie="id=mock-cookie")
        self.assertFalse(self.writes)

    def test_fixed_sites_pruned_and_never_restored(self):
        template = Path(__file__).resolve().parents[1] / "config/wxp.yaml.example"
        self.cfg.write_bytes(template.read_bytes())
        self.state["b"] = {wxp.SESSION: "build", "WXP_API_HOST": "https://wxpcpp.winning.com.cn:2443"}
        self.state["d"] = {**self.state["b"], wxp.COOKIE: "id=mock-cookie", "WXP_BASE_URL": "http://172.16.7.77:8089"}
        self.sync("winning-lilei", prune_defaults=True)
        self.sync("winning-lilei")
        self.assertEqual(self.writes, ["b", "d"])
        self.assertEqual(set(self.state["b"]), {*wxp.SHARED, wxp.SESSION})
        self.assertEqual(set(self.state["d"]), {*wxp.SHARED, *wxp.DEPLOY_ONLY, wxp.SESSION, wxp.COOKIE})
        self.assertEqual([len(self.state[k]) for k in ("b", "d")], [3, 6])

    def test_fixed_sites_must_match_before_migration(self):
        self.state["b"]["WXP_API_HOST"] = "https://other.example"
        with self.assertRaisesRegex(ValueError, "站点不同"):
            self.sync()
        self.assertFalse(self.writes)
        with patch.object(wxp, "skill_config", side_effect=[{"apiHost": "https://one.example"},
                                                           {"apiHost": "https://two.example"}]):
            with self.assertRaisesRegex(ValueError, "构建站点不一致"):
                self.sync()

    def test_ambiguous_group_or_shared_secret_rejected(self):
        template = Path(__file__).resolve().parents[1] / "config/wxp.yaml.example"
        df = yaml.safe_load(template.read_text(encoding="utf8"))["workspace_groups"]["df"]
        for key in (wxp.COOKIE, wxp.SESSION, "session_source", "WXP_COOKIE_FILE"):
            self.configure_groups({**df, key: "mock-private-session"})
            with self.assertRaisesRegex(ValueError, "分组"):
                self.sync("winning-lilei")
        self.configure_groups({"WXP_PRODUCT_BRANCH": "partial"})
        with self.assertRaisesRegex(ValueError, "缺少"):
            self.sync("winning-lilei")
        self.configure_groups(df)
        manifest = {"workspace_groups": {g: {"workspaces": ["winning-lilei"]} for g in ("df", "bi")}}
        with self.assertRaisesRegex(ValueError, "多个分组"):
            wxp.read_config("winning-lilei", "ws", manifest)
        self.assertFalse(self.writes)

    def cli(self, args, stdin_text=None, transient=False):
        self.assertNotIn("mock-private-session", str(args))
        self.assertNotIn("mock-cookie", str(args))
        if args[1:3] == ["workspace", "list"]:
            grouped = "workspace_groups" in self.cfg.read_text(encoding="utf8")
            data = [{"id": "ws", "slug": "winning-lilei" if grouped else "winning-demo"},
                    {"id": "other", "slug": "winning-other"}, {"id": "bi", "slug": "winning-heyan"}]
        elif args[1:3] == ["agent", "list"]:
            data = self.agents
        else:
            aid = args[4]
            self.assertEqual(args[args.index("--workspace-id") + 1], "ws")
            self.assertNotEqual(aid, "x")
            if args[3] == "get":
                self.assertTrue(transient)
                data = {"agent_id": aid, "custom_env": self.state[aid]}
            else:
                self.assertFalse(transient)
                self.assertIn("--custom-env-stdin", args)
                self.writes.append(aid)
                if self.fail_write:
                    return subprocess.CompletedProcess(args, 1, "", "mock-private-session")
                payload = json.loads(stdin_text)
                if not self.bad_readback:
                    self.state[aid] = {k: self.state[aid][k] if v == "****" else v for k, v in payload.items()}
                data = {}
        return subprocess.CompletedProcess(args, 0, json.dumps(data), "")

    def sync(self, slug="winning-demo", **kwargs):
        with contextlib.redirect_stdout(self.log):
            wxp.provision(slug, **kwargs)
        self.assertNotIn("mock-private-session", self.log.getvalue())
        self.assertNotIn("mock-cookie", self.log.getvalue())

    def test_preview_apply_idempotency_and_scope(self):
        self.sync(dry_run=True)
        self.assertFalse(self.writes)
        self.sync()
        self.sync()
        self.assertEqual(self.writes, ["b", "d"])
        self.assertEqual(self.state["b"]["OTHER"], "keep")
        for aid in ("b", "d"):
            self.assertEqual(self.state[aid][wxp.SESSION], self.values[wxp.SESSION])
            self.assertEqual(self.state[aid]["WXP_PRODUCT_BRANCH"], "release")
            self.assertNotIn("TFS_PAT", self.state[aid])
        for a in ("b", "d"):
            self.assertTrue(set(self.state[a]).isdisjoint(wxp.LEGACY))

    def test_rotation_preserves_user_values(self):
        self.state["b"].update({wxp.SESSION: "old", "WXP_PRODUCT_NAME": "指定产品"})
        self.sync()
        self.assertEqual(self.state["b"][wxp.SESSION], "old")
        self.sync(force_session=True)
        self.assertEqual(self.state["b"]["WXP_PRODUCT_NAME"], "指定产品")
        self.assertEqual(self.state["b"][wxp.SESSION], self.values[wxp.SESSION])

    def test_multica_direct_cookie_and_cleanup_are_idempotent(self):
        self.values.pop(wxp.SESSION)
        self.values.update(session_source="multica", WXP_PRODUCT_NAME="WiNEX数据平台",
                           WXP_PRODUCT_BRANCH="develop_datafactory",
                           DEPLOY_SERVER="172.17.1.96", WXP_GROUP_NAME="测试分组")
        self.configure()
        self.state["b"] = {wxp.SESSION: "old", "WXP_APP_PREFIX": "winning-dps-df-", "WXP_MODULE_BRANCH": "dev",
                           "WXP_ITERATION": "-1"}
        self.state["d"] = {wxp.SESSION: "old", "WXP_COOKIE_FILE": "/private/file", "DEPLOY_MODE": "auto",
                           "DEPLOY_STATE_DIR": str(self.root / ".winning-deploy"), "DEPLOY_WEB_PORT": "8888",
                           "WXP_TENANTSESSION_FILE": "/private/key"}
        self.sync(dry_run=True, prune_defaults=True, cookie="id=mock-cookie")
        self.assertEqual(self.writes, [])
        self.sync(prune_defaults=True, cookie="id=mock-cookie")
        self.assertEqual(set(self.state["b"]), {*wxp.SHARED, wxp.SESSION})
        self.assertEqual(set(self.state["d"]), {*wxp.SHARED, *wxp.DEPLOY_ONLY, wxp.SESSION, wxp.COOKIE})
        self.assertEqual(self.state["d"][wxp.COOKIE], "id=mock-cookie")
        self.sync()
        self.sync(prune_defaults=True)
        self.assertEqual(self.writes, ["b", "d"])

    def test_prune_preserves_custom_values_and_foreign_server(self):
        self.values.update(DEPLOY_SERVER="192.0.2.1", WXP_GROUP_NAME="测试")
        self.configure()
        self.state["b"]["WXP_MODULE_BRANCH"] = "custom"
        self.state["d"].update(DEPLOY_SSH_TARGETS="[]", DEPLOY_STATE_DIR="/other/state", DEPLOY_WEB_PORT="9988")
        self.sync(prune_defaults=True, cookie="a=mock-cookie")
        self.assertEqual(self.state["b"]["OTHER"], "keep")
        self.assertEqual(self.state["b"]["WXP_MODULE_BRANCH"], "custom")
        self.assertEqual(self.state["d"]["DEPLOY_WEB_PORT"], "9988")
        self.assertEqual(self.state["d"]["DEPLOY_STATE_DIR"], "/other/state")
        self.assertEqual(self.state["d"]["DEPLOY_SSH_TARGETS"], "[]")

    def test_cookie_guard_no_cross_site_or_missing_replacement(self):
        self.values.update(DEPLOY_SERVER="192.0.2.1", WXP_GROUP_NAME="测试")
        self.configure()
        self.state["d"]["WXP_COOKIE_FILE"] = "/private/key"
        with self.assertRaisesRegex(ValueError, "缺少 WXP_COOKIE"):
            self.sync(prune_defaults=True)
        self.state["d"]["WXP_BASE_URL"] = "https://other.example"
        with self.assertRaisesRegex(ValueError, "站点不同"):
            self.sync(cookie="x=mock-cookie")
        self.assertEqual(self.writes, [])

    def test_prune_checks_existing_direct_values_before_any_write(self):
        self.values.update(DEPLOY_SERVER="192.0.2.1", WXP_GROUP_NAME="测试")
        self.configure()
        for key, value in [(wxp.COOKIE, "****"), (wxp.COOKIE, "/private/ops.cookie"),
                           (wxp.COOKIE, "x=mock-cookie\nother"), (wxp.SESSION, "****")]:
            with self.subTest(key=key, value=value):
                self.state["d"] = {wxp.COOKIE: "id=mock-cookie",
                                   key: value, key + "_FILE": "/private/file"}
                with self.assertRaisesRegex(ValueError, "禁止清理"):
                    self.sync(prune_defaults=True)
                self.assertEqual(self.writes, [])

    def test_no_cross_owner_or_workspace_fallback(self):
        self.sync("winning-other")
        self.values["workspace_id"] = "different"
        self.configure()
        with self.assertRaises(ValueError):
            self.sync()
        self.assertFalse(self.writes)

    def test_mcp_only_when_explicitly_selected(self):
        self.values.pop(wxp.SESSION)
        self.values["session_source"] = "wxp-mcp"
        self.configure()
        (self.root / ".claude.json").write_text(json.dumps(
            {"mcpServers": {"wxp-mcp": {"env": {wxp.SESSION: "mock-private-session"}}}}), encoding="utf8")
        self.sync()
        self.assertEqual(self.state["d"][wxp.SESSION], "mock-private-session")

    def test_invalid_registry_is_redacted(self):
        self.cfg.write_text("owners: [mock-private-session", encoding="utf8")
        with self.assertRaises(ValueError) as err:
            self.sync()
        self.assertNotIn("mock-private-session", str(err.exception))
        self.assertFalse(self.writes)

    def test_no_retry_or_secret_in_failure(self):
        self.fail_write = True
        with self.assertRaises(ValueError) as err:
            self.sync()
        self.assertNotIn("mock-private-session", str(err.exception))
        self.assertEqual(self.writes, ["b"])

    def test_readback_mismatch_stops(self):
        self.bad_readback = True
        with self.assertRaisesRegex(ValueError, "回读不一致"):
            self.sync()
        self.assertEqual(self.writes, ["b"])
