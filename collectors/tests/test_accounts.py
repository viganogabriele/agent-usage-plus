"""Account records remain isolated without touching real CLI credentials."""
import importlib.machinery
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "bin/agent-usage-plus-accounts"
loader = importlib.machinery.SourceFileLoader("accounts_runner", str(SCRIPT))
spec = importlib.util.spec_from_loader(loader.name, loader)
accounts = importlib.util.module_from_spec(spec)
loader.exec_module(accounts)


class AccountCollectorTests(unittest.TestCase):
    def test_existing_paths_survive_settings_and_do_not_create_or_change_config(self):
        with tempfile.TemporaryDirectory() as temporary:
            native = Path(temporary) / "existing"
            native.mkdir()
            config = native / "config.toml"
            config.write_text('# user config\n')
            profiles = accounts.profiles_from_json(json.dumps({
                "codex-personal": {"provider": "codex", "name": "Personal", "path": str(native)}
            }))
            self.assertEqual(profiles["codex-personal"]["path"], str(native))
            with patch.dict(os.environ, {"XDG_DATA_HOME": temporary}):
                environment = accounts.collector_environment("codex-personal", "codex", str(native))
            self.assertEqual(environment["CODEX_HOME"], str(native))
            self.assertEqual(config.read_text(), '# user config\n')

    def test_discovers_direct_homes_and_containers_without_reading_credentials(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("personal", "work"):
                (root / name).mkdir()
                (root / name / "auth.json").write_text("not JSON; must never be parsed")
            (root / "unrelated").mkdir()
            found = accounts.discover_paths([str(root), str(root / "personal")], "codex")
            self.assertEqual([p["name"] for p in found], ["personal", "work"])
            self.assertEqual([p["path"] for p in found], [str(root / "personal"), str(root / "work")])

    def test_profiles_only_accept_safe_matching_account_ids(self):
        parsed = accounts.profiles_from_json(json.dumps({
            "claude-work": {"provider": "claude", "name": "Claude · Work"},
            "codex-private": {"provider": "claude", "name": "Wrong provider"},
            "claude-../oops": {"provider": "claude", "name": "Bad path"},
        }))
        self.assertEqual(parsed, {"claude-work": {"provider": "claude", "name": "Claude · Work"}})

    def test_collector_uses_native_profile_and_isolated_scan_paths(self):
        with tempfile.TemporaryDirectory() as temporary:
            with patch.dict(os.environ, {"XDG_DATA_HOME": temporary, "ANTHROPIC_API_KEY": "dummy"}):
                environment = accounts.collector_environment("claude-work", "claude")
                self.assertEqual(environment["CLAUDE_CONFIG_DIR"], str(Path(temporary) / "agent-usage-plus-accounts/claude-work/claude"))
                self.assertNotEqual(environment["HOME"], os.environ.get("HOME"))
                self.assertTrue(environment["XDG_CACHE_HOME"].startswith(temporary))
                self.assertNotIn("ANTHROPIC_API_KEY", environment)
                environment = accounts.collector_environment("codex-work", "codex")
                config = Path(environment["CODEX_HOME"]) / "config.toml"
                self.assertEqual(config.read_text(), 'cli_auth_credentials_store = "file"\n')

    def test_resolve_base_collector_prefers_packaged_over_stale_backup(self):
        with tempfile.TemporaryDirectory() as temporary:
            omarchy = Path(temporary) / "omarchy"
            omarchy_bin = omarchy / "bin"
            omarchy_bin.mkdir(parents=True)
            packaged = omarchy_bin / "omarchy-agent-usage-codex"
            packaged.write_text("#!/usr/bin/env python3\n")
            home = Path(temporary) / "home"
            saved = home / ".local/bin/agent-usage-plus-base-codex"
            saved.parent.mkdir(parents=True)
            saved.write_text("#!/usr/bin/env python3\n")
            with patch.dict(os.environ, {"OMARCHY_PATH": str(omarchy)}, clear=False):
                os.environ.pop("AGENT_USAGE_PLUS_CODEX_BASE_COLLECTOR", None)
                self.assertEqual(accounts.resolve_base_collector("codex", home), packaged)

    def test_resolve_base_collector_falls_back_when_packaged_is_plugin_wrapper(self):
        with tempfile.TemporaryDirectory() as temporary:
            omarchy = Path(temporary) / "omarchy"
            omarchy_bin = omarchy / "bin"
            omarchy_bin.mkdir(parents=True)
            wrapper = Path(temporary) / "installed/bin/omarchy-agent-usage-codex-cost"
            wrapper.parent.mkdir(parents=True)
            wrapper.write_text("#!/usr/bin/env python3\n")
            packaged = omarchy_bin / "omarchy-agent-usage-codex"
            packaged.symlink_to(wrapper)
            saved = omarchy_bin / "agent-usage-plus-base-codex"
            saved.write_text("#!/usr/bin/env python3\n")
            with patch.dict(os.environ, {"OMARCHY_PATH": str(omarchy)}, clear=False), \
                 patch.object(accounts, "SYSTEM_BIN", omarchy_bin):
                os.environ.pop("AGENT_USAGE_PLUS_CODEX_BASE_COLLECTOR", None)
                self.assertEqual(accounts.resolve_base_collector("codex", Path(temporary) / "home"), saved)

    def test_rewrites_only_public_record_identity(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = json.dumps({"id": "claude", "name": "Claude Code", "limits": [{"percent": .4}]})
            def emit_record(_command, **kwargs):
                kwargs["stdout"].write(output.encode())
            with patch.dict(os.environ, {"XDG_DATA_HOME": temporary}), patch.object(accounts.subprocess, "run", side_effect=emit_record):
                record = accounts.collect("claude-work", {"provider": "claude", "name": "Work"}, [])
            self.assertEqual(record["id"], "claude-work")
            self.assertEqual(record["name"], "Claude · Work")
            self.assertEqual(record["brand"], "claude")
            self.assertEqual(record["limits"], [{"percent": .4}])

    def test_profiles_come_from_environment_and_stay_out_of_collectors(self):
        raw = json.dumps({"claude-work": {"provider": "claude", "name": "Work"}})
        with tempfile.TemporaryDirectory() as temporary:
            with patch.dict(os.environ, {"XDG_DATA_HOME": temporary, "XDG_STATE_HOME": temporary,
                                         "AGENT_USAGE_PLUS_PROFILES_JSON": raw}):
                seen = {}
                def emit_record(_command, **kwargs):
                    seen.update(kwargs["env"])
                    kwargs["stdout"].write(json.dumps({"id": "claude"}).encode())
                with patch.object(accounts.subprocess, "run", side_effect=emit_record):
                    self.assertEqual(accounts.main([]), 0)
                self.assertNotIn("AGENT_USAGE_PLUS_PROFILES_JSON", seen)
                self.assertTrue((accounts.usage_dir() / "claude-work.json").exists())

    def test_discovery_paths_can_come_from_environment(self):
        with tempfile.TemporaryDirectory() as temporary:
            home = Path(temporary) / "work"
            home.mkdir()
            (home / "projects").mkdir()
            with patch.dict(os.environ, {"AGENT_USAGE_PLUS_DISCOVER_JSON": json.dumps([str(home)])}), \
                 patch("builtins.print") as printed:
                self.assertEqual(accounts.main(["--provider", "claude"]), 0)
            self.assertIn("profiles", json.loads(printed.call_args[0][0]))

    def test_removal_only_deletes_records_owned_by_account_runner(self):
        with tempfile.TemporaryDirectory() as temporary:
            with patch.dict(os.environ, {"XDG_STATE_HOME": temporary}):
                directory = accounts.usage_dir()
                directory.mkdir(parents=True)
                owned = directory / "claude-old.json"
                owned.write_text(json.dumps({"id": "claude-old", "managedBy": "agent-usage-plus-accounts"}))
                other = directory / "claude-other.json"
                other.write_text(json.dumps({"id": "claude-other"}))
                accounts.remove_unconfigured_records({})
                self.assertFalse(owned.exists())
                self.assertTrue(other.exists())


if __name__ == "__main__":
    unittest.main()
