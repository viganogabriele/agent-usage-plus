from __future__ import annotations

import json
import os
import tempfile
import unittest
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import Mock, patch

import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from agent_usage_collectors import project_usage  # noqa: E402
from agent_usage_collectors.transcript_cost import decorate  # noqa: E402


def claude_usage(tokens: int, message_id: str | None = None) -> bytes:
    entry = {
        "type": "assistant",
        "cwd": "/synthetic/alpha",
        "message": {
            "id": message_id,
            "model": "claude-sonnet-5",
            "usage": {"output_tokens": tokens},
        },
    }
    return (json.dumps(entry) + "\n").encode()


def codex_usage(tokens: int, *, cumulative: bool = False) -> bytes:
    key = "total_token_usage" if cumulative else "last_token_usage"
    entry = {
        "type": "event_msg",
        "payload": {"type": "token_count", "info": {key: {"output_tokens": tokens}}},
    }
    return (json.dumps(entry) + "\n").encode()


def write_transcript(root: Path, name: str, data: bytes, mtime: int) -> Path:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    os.utime(path, (mtime, mtime))
    return path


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

    def test_discovery_bounds_entries_and_keeps_only_newest_candidates(self) -> None:
        root = Path("/synthetic")

        def children():
            for name, mtime in (("middle.jsonl", 200), ("ignore.txt", 400),
                                ("old.jsonl", 100), ("new.jsonl", 300)):
                entry = Mock(name=name)
                entry.name = name
                entry.path = str(root / name)
                entry.is_file.return_value = True
                entry.is_dir.return_value = False
                entry.stat.return_value.st_mtime = mtime
                yield entry
            self.fail("discovery advanced past its directory entry budget")

        with (
            patch.object(project_usage, "MAX_DIRECTORY_ENTRIES", 4),
            patch.object(project_usage, "MAX_FILES", 2),
            patch.object(project_usage.os, "scandir", return_value=nullcontext(children())),
        ):
            self.assertEqual(project_usage._recent_transcripts((root,)), [
                (root / "new.jsonl", 300),
                (root / "middle.jsonl", 200),
            ])

    def test_codex_file_budget_is_shared_by_live_and_archived_sessions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_transcript(root, "sessions/old.jsonl", codex_usage(5), 100)
            write_transcript(root, "archived_sessions/new.jsonl", codex_usage(11), 200)
            with patch.object(project_usage, "MAX_FILES", 1):
                entries, _ = project_usage.collect_project_usage("codex", root)
            self.assertEqual([entry["tokens"] for entry in entries], [11])

    def test_codex_line_budget_counts_invalid_lines_across_both_roots(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_transcript(root, "sessions/new.jsonl", b"\ninvalid\n" + codex_usage(5), 200)
            write_transcript(root, "archived_sessions/old.jsonl", codex_usage(11) + codex_usage(17), 100)
            with patch.object(project_usage, "MAX_SCAN_LINES", 4):
                entries, _ = project_usage.collect_project_usage("codex", root)
            self.assertEqual([entry["tokens"] for entry in entries], [16])

    def test_claude_byte_budget_is_shared_and_never_parses_a_truncated_prefix(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            newest = claude_usage(5)
            prefix = claude_usage(11).rstrip(b"\n")
            write_transcript(root, "new.jsonl", newest, 200)
            write_transcript(root, "old.jsonl", prefix + b" trailing data\n", 100)
            with patch.object(project_usage, "MAX_SCAN_BYTES", len(newest) + len(prefix)):
                entries, _ = project_usage.collect_project_usage("claude", root)
            self.assertEqual([entry["tokens"] for entry in entries], [5])

    def test_oversized_lines_are_skipped_through_the_next_newline(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            oversized_prefix = b"x" * 513
            write_transcript(root, "session.jsonl", oversized_prefix + claude_usage(11) + claude_usage(7), 100)
            with (
                patch.object(project_usage, "MAX_LINE_BYTES", 512),
                patch.object(project_usage, "MAX_SCAN_LINES", 2),
            ):
                entries, _ = project_usage.collect_project_usage("claude", root)
            self.assertEqual([entry["tokens"] for entry in entries], [7])

    def test_usage_budget_bounds_claude_dedup_and_anonymous_entries_together(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            newest = claude_usage(7, "same") + claude_usage(11, "same") + claude_usage(5)
            write_transcript(root, "new.jsonl", newest, 200)
            write_transcript(root, "old.jsonl", claude_usage(23), 100)
            with (
                patch.object(project_usage, "MAX_USAGE_ENTRIES", 3),
                patch.object(project_usage, "_open_transcript", wraps=project_usage._open_transcript) as opener,
            ):
                entries, _ = project_usage.collect_project_usage("claude", root)
            self.assertEqual([entry["tokens"] for entry in entries], [16])
            self.assertEqual(opener.call_count, 1)

    def test_codex_usage_budget_preserves_cumulative_deltas(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data = b"".join(codex_usage(tokens, cumulative=True) for tokens in (5, 11, 23))
            write_transcript(root, "sessions/new.jsonl", data, 200)
            with patch.object(project_usage, "MAX_USAGE_ENTRIES", 2):
                entries, _ = project_usage.collect_project_usage("codex", root)
            self.assertEqual([entry["tokens"] for entry in entries], [11])

    def test_discovery_skips_symlinks_and_nonregular_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "projects"
            outside = write_transcript(Path(tmp), "outside/session.jsonl", claude_usage(17), 300)
            local = write_transcript(root, "session.jsonl", claude_usage(5), 100)
            (root / "symlink.jsonl").symlink_to(outside)
            (root / "linked-directory").symlink_to(outside.parent, target_is_directory=True)
            os.mkfifo(root / "fifo.jsonl")
            self.assertEqual(project_usage._recent_transcripts((root,)), [(local, 100)])

    def test_decorator_keeps_base_totals_when_project_scan_reaches_a_budget(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_transcript(root, "projects/session.jsonl", claude_usage(5) + claude_usage(11), 100)
            record = {
                "id": "claude",
                "todayTotalTokens": 50,
                "limits": [{"label": "Session", "percent": 0.25}],
            }
            with (
                patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": tmp}),
                patch.object(project_usage, "MAX_USAGE_ENTRIES", 1),
                patch("agent_usage_collectors.transcript_cost.helper_path", return_value=None),
            ):
                decorated = decorate(record.copy(), "claude", "All time")
            self.assertEqual(decorated["todayTotalTokens"], 50)
            self.assertEqual(decorated["limits"], record["limits"])
            self.assertEqual([entry["tokens"] for entry in decorated["projectUsage"]], [5])

    def test_opt_out_env_disables_collection(self) -> None:
        with patch.dict(os.environ, {"AGENT_USAGE_PLUS_PROJECT_TRACKING": "0"}):
            entries, model_usage = project_usage.collect_project_usage("claude")
            self.assertEqual(entries, [])
            self.assertEqual(model_usage, {})
