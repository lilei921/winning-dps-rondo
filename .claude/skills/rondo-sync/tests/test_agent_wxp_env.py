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
        self.fail = False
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

    def cli(self, args, stdin_text=None, transient=False):
        self.assertNotIn("mock-private-session", str(args))
        if args[1:3] == ["workspace", "list"]:
            data = [{"id": "ws", "slug": "winning-demo"}, {"id": "other", "slug": "winning-other"}]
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
                if self.fail:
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
        self.assertIn("WXP_MODULE_BRANCH", self.state["b"])
        self.assertNotIn("WXP_MODULE_BRANCH", self.state["d"])

    def test_rotation_preserves_user_values(self):
        self.state["b"].update({wxp.SESSION: "old", "WXP_PRODUCT_NAME": "指定产品"})
        self.sync()
        self.assertEqual(self.state["b"][wxp.SESSION], "old")
        self.sync(force_session=True)
        self.assertEqual(self.state["b"]["WXP_PRODUCT_NAME"], "指定产品")
        self.assertEqual(self.state["b"][wxp.SESSION], self.values[wxp.SESSION])

    def test_existing_file_is_not_shadowed(self):
        self.state["d"]["WXP_TENANTSESSION_FILE"] = "/private/key"
        self.sync()
        self.assertNotIn(wxp.SESSION, self.state["d"])
        with self.assertRaises(ValueError):
            self.sync(force_session=True)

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
        self.fail = True
        with self.assertRaises(ValueError) as err:
            self.sync()
        self.assertNotIn("mock-private-session", str(err.exception))
        self.assertEqual(self.writes, ["b"])

    def test_readback_mismatch_stops(self):
        self.bad_readback = True
        with self.assertRaisesRegex(ValueError, "回读不一致"):
            self.sync()
        self.assertEqual(self.writes, ["b"])
