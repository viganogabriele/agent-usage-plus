from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from agent_usage_collectors import project_usage  # noqa: E402


class ProjectUsageTests(unittest.TestCase):
    def test_normalize_project_name_prefers_git_root_and_never_leaks_paths(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "my-repo"
            sub = repo / "src" / "deep"
            sub.mkdir(parents=True)
            (repo / ".git").mkdir()

            self.assertEqual(project_usage.normalize_project_name(str(sub)), "my-repo")
            self.assertNotIn("/", project_usage.normalize_project_name(str(sub)))
            self.assertEqual(
                project_usage.normalize_project_name("", "-home-user-dev-fallback-proj"),
                "proj",
            )
            self.assertEqual(project_usage.normalize_project_name("/"), "unknown")

    def test_scan_claude_deduplicates_messages_and_groups_by_project(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            projects_dir = Path(tmp) / "projects"
            repo = Path(tmp) / "alpha-app"
            (repo / ".git").mkdir(parents=True)
            slug_dir = projects_dir / "-tmp-alpha-app"
            slug_dir.mkdir(parents=True)

            lines = [
                f'{{"type":"assistant","cwd":"{repo}","timestamp":"2026-12-08T10:00:00Z","message":{{"id":"m1","model":"claude-sonnet-5","usage":{{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}',
                # Duplicate message id with higher output_tokens should win.
                f'{{"type":"assistant","cwd":"{repo}","timestamp":"2026-12-08T10:00:01Z","message":{{"id":"m1","model":"claude-sonnet-5","usage":{{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}',
            ]
            (slug_dir / "sess.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")

            entries, model_usage = project_usage.collect_project_usage("claude", projects_dir)
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0]["project"], "alpha-app")
            self.assertEqual(entries[0]["tokens"], 150)
            self.assertIn("claude-sonnet-5", model_usage["alpha-app"])

    def test_scan_codex_reads_session_meta_cwd_and_token_count(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            codex_dir = Path(tmp) / "codex"
            repo = Path(tmp) / "beta-cli"
            (repo / ".git").mkdir(parents=True)
            sess_dir = codex_dir / "sessions" / "2026" / "12" / "08"
            sess_dir.mkdir(parents=True)

            lines = [
                f'{{"type":"session_meta","payload":{{"cwd":"{repo}"}}}}',
                '{"type":"turn_context","payload":{"model":"gpt-6.2-astra"}}',
                '{"type":"event_msg","timestamp":"2026-12-08T11:00:00Z","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":200,"output_tokens":40,"cached_input_tokens":10}}}}',
            ]
            (sess_dir / "rollout-1.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")

            entries, model_usage = project_usage.collect_project_usage("codex", codex_dir)
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0]["project"], "beta-cli")
            self.assertEqual(entries[0]["tokens"], 250)
            self.assertIn("gpt-6.2-astra", model_usage["beta-cli"])

    def test_opt_out_env_disables_collection(self) -> None:
        with patch.dict(os.environ, {"AGENT_USAGE_PLUS_PROJECT_TRACKING": "0"}):
            entries, model_usage = project_usage.collect_project_usage("claude")
            self.assertEqual(entries, [])
            self.assertEqual(model_usage, {})
