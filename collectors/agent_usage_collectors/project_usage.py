"""Local-first, privacy-safe project attribution for Claude Code and Codex.

Scans local transcript metadata to attribute token usage to normalized
project/repository names without ever storing filesystem paths, prompts,
transcript contents, or source code. Opt-out via
``AGENT_USAGE_PLUS_PROJECT_TRACKING=0``.
"""

from __future__ import annotations

import datetime as dt
import heapq
import json
import os
import re
import stat
from collections.abc import Iterable, Iterator
from contextlib import closing
from dataclasses import dataclass
from itertools import chain, islice
from pathlib import Path
from typing import Any, BinaryIO

MAX_FILES = 4000
MAX_DIRECTORY_ENTRIES = 20_000
MAX_DIRECTORY_DEPTH = 16
MAX_SCAN_BYTES = 64 * 1024 * 1024
MAX_SCAN_LINES = 100_000
MAX_USAGE_ENTRIES = 25_000
MAX_LINE_BYTES = 1024 * 1024
MAX_PROJECTS = 25
MAX_MODELS_PER_PROJECT = 32
DAILY_WINDOW_DAYS = 31
BUCKET_KEYS = ("inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")
UsageEntry = tuple[str, str, str | None, dict[str, int]]


def tracking_enabled() -> bool:
    return os.environ.get("AGENT_USAGE_PLUS_PROJECT_TRACKING", "1").strip() != "0"


def _int(value: Any) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError, OverflowError):
        return 0


def _empty_bucket() -> dict[str, int]:
    return {key: 0 for key in BUCKET_KEYS}


def _bucket_total(bucket: dict[str, int]) -> int:
    return sum(bucket.get(key, 0) for key in BUCKET_KEYS)


def _local_day(timestamp: Any, fallback_mtime: float | None = None) -> str | None:
    if isinstance(timestamp, str) and timestamp.strip():
        try:
            parsed = dt.datetime.fromisoformat(timestamp.strip().replace("Z", "+00:00"))
            if parsed.tzinfo is not None:
                parsed = parsed.astimezone()
            return parsed.date().isoformat()
        except (OSError, OverflowError, ValueError):
            pass
    if fallback_mtime is not None:
        try:
            return dt.datetime.fromtimestamp(fallback_mtime).date().isoformat()
        except (OSError, OverflowError, ValueError):
            pass
    return None


def normalize_project_name(cwd: str | None, fallback_slug: str = "") -> str:
    """Resolve a working directory to a safe project/repo name (never a path)."""
    raw = str(cwd or "").strip()
    candidate = ""
    if raw:
        try:
            path = Path(raw)
            if path.is_dir():
                cur = path
                for _ in range(8):
                    if (cur / ".git").exists():
                        candidate = cur.name
                        break
                    if cur.parent == cur:
                        break
                    cur = cur.parent
            if not candidate:
                candidate = path.name
        except OSError:
            candidate = raw.rstrip("/\\").rsplit("/", 1)[-1].rsplit("\\", 1)[-1]

    if not candidate and fallback_slug:
        # Claude encodes "/home/user/dev/repo" as "-home-user-dev-repo"
        parts = [p for p in fallback_slug.strip("-").split("-") if p]
        if parts:
            candidate = parts[-1]

    cleaned = _CTRL_RE.sub("", candidate).replace("/", "-").replace("\\", "-").strip()
    if len(cleaned) > 64:
        cleaned = cleaned[:64]
    return cleaned or "unknown"


def _claude_projects_dir() -> Path:
    configured = os.environ.get("CLAUDE_CONFIG_DIR", "").strip()
    base = Path(configured) if configured else Path.home() / ".claude"
    return base / "projects"


def _codex_home() -> Path:
    configured = os.environ.get("CODEX_HOME", "").strip()
    return Path(configured) if configured else Path.home() / ".codex"


def _recent_transcripts(roots: Iterable[Path]) -> list[tuple[Path, float]]:
    """Keep only the newest candidates from a bounded filesystem walk."""
    remaining = MAX_DIRECTORY_ENTRIES

    def discover(root: Path, depth: int) -> Iterator[tuple[Path, float]]:
        nonlocal remaining
        if not remaining:
            return
        try:
            with os.scandir(root) as children:
                for child in children:
                    remaining -= 1
                    try:
                        if child.name.endswith(".jsonl") and child.is_file(follow_symlinks=False):
                            yield Path(child.path), child.stat(follow_symlinks=False).st_mtime
                        elif depth < MAX_DIRECTORY_DEPTH and child.is_dir(follow_symlinks=False):
                            yield from discover(Path(child.path), depth + 1)
                    except OSError:
                        pass
                    if not remaining:
                        break
        except OSError:
            return

    candidates = (item for root in roots for item in discover(root, 0))
    return heapq.nsmallest(MAX_FILES, candidates, key=lambda item: (-item[1], item[0]))


@dataclass
class _ReadBudget:
    bytes_left: int
    lines_left: int

    def readline(self, handle: BinaryIO) -> bytes:
        raw = handle.readline(min(MAX_LINE_BYTES + 1, self.bytes_left))
        self.bytes_left -= len(raw)
        return raw


def _open_transcript(path: str, flags: int) -> int:
    # A file may change after discovery. Never follow a replacement symlink or
    # wait for a writer on a FIFO.
    return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK)


def _read_entries(path: Path, budget: _ReadBudget) -> Iterator[dict[str, Any]]:
    try:
        with open(path, "rb", opener=_open_transcript) as handle:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                return
            discarding = False
            while budget.bytes_left and budget.lines_left:
                raw = budget.readline(handle)
                if not raw:
                    break
                if not discarding:
                    budget.lines_left -= 1
                if discarding or len(raw) > MAX_LINE_BYTES:
                    discarding = not raw.endswith(b"\n")
                    continue
                if not budget.bytes_left and not raw.endswith(b"\n"):
                    # A prefix cut off by the byte budget is not a JSONL row.
                    break
                try:
                    entry = json.loads(raw.decode("utf-8", errors="replace"))
                except (ValueError, RecursionError):
                    continue
                if isinstance(entry, dict):
                    yield entry
    except OSError:
        return


def _transcripts(roots: Iterable[Path]) -> Iterator[tuple[Path, float, Iterator[dict[str, Any]]]]:
    budget = _ReadBudget(MAX_SCAN_BYTES, MAX_SCAN_LINES)
    for path, mtime in _recent_transcripts(roots):
        if not budget.bytes_left or not budget.lines_left:
            break
        with closing(_read_entries(path, budget)) as entries:
            yield path, mtime, entries


def _model_id(value: Any) -> str:
    model = value.strip() if isinstance(value, str) else ""
    return model if len(model) <= 128 else ""


def _claude_entries(root: Path) -> Iterator[tuple[str | None, UsageEntry]]:
    for path, mtime, entries in _transcripts((root,)):
        slug = path.parent.name if path.parent != root else ""
        file_cwd: str | None = None
        last_cwd: str | None = None
        project = normalize_project_name(None, slug)
        for entry in entries:
            cwd = entry.get("cwd")
            if not file_cwd and isinstance(cwd, str) and cwd.strip():
                file_cwd = cwd.strip()
            if entry.get("type") != "assistant":
                continue
            msg = entry.get("message")
            if not isinstance(msg, dict):
                continue
            usage = msg.get("usage")
            model = _model_id(msg.get("model"))
            if not model or not isinstance(usage, dict):
                continue
            bucket = {
                "inputTokens": _int(usage.get("input_tokens")),
                "outputTokens": _int(usage.get("output_tokens")),
                "cacheReadInputTokens": _int(usage.get("cache_read_input_tokens")),
                "cacheCreationInputTokens": _int(usage.get("cache_creation_input_tokens")),
            }
            if _bucket_total(bucket) <= 0:
                continue
            usage_cwd = cwd if isinstance(cwd, str) else file_cwd
            if usage_cwd != last_cwd:
                project = normalize_project_name(usage_cwd, slug)
                last_cwd = usage_cwd
            day = _local_day(entry.get("timestamp"), mtime)
            msg_id = msg.get("id")
            message_id = msg_id if isinstance(msg_id, str) and 0 < len(msg_id) <= 256 else None
            yield message_id, (project, model, day, bucket)


def _scan_claude(root: Path) -> dict[str, dict[str, Any]]:
    # Deduplicate by message.id (highest outputTokens wins, last seen breaks ties).
    seen_messages: dict[str, UsageEntry] = {}
    anonymous_entries: list[UsageEntry] = []
    with closing(_claude_entries(root)) as entries:
        for msg_id, entry in islice(entries, MAX_USAGE_ENTRIES):
            if msg_id is None:
                anonymous_entries.append(entry)
            else:
                prev = seen_messages.get(msg_id)
                if prev is None or entry[3]["outputTokens"] >= prev[3]["outputTokens"]:
                    seen_messages[msg_id] = entry

    return _aggregate_entries(chain(seen_messages.values(), anonymous_entries))


def _codex_entries(home: Path) -> Iterator[UsageEntry]:
    roots = (home / "sessions", home / "archived_sessions")
    for _, mtime, entries in _transcripts(roots):
        seen_meta = False
        project = "unknown"
        current_model = "codex"
        prev_total: dict[str, int] | None = None

        for entry in entries:
            etype = entry.get("type")
            payload = entry.get("payload")
            if not isinstance(payload, dict):
                continue
            if etype == "session_meta" and not seen_meta:
                seen_meta = True
                cwd = payload.get("cwd")
                if isinstance(cwd, str):
                    project = normalize_project_name(cwd)
            elif etype == "turn_context":
                current_model = _model_id(payload.get("model")) or current_model
            elif etype == "event_msg" and payload.get("type") == "token_count":
                info = payload.get("info")
                if not isinstance(info, dict):
                    continue
                last_u = info.get("last_token_usage")
                usage = last_u if isinstance(last_u, dict) else info.get("total_token_usage")
                if not isinstance(usage, dict):
                    continue
                bucket = {
                    "inputTokens": _int(usage.get("input_tokens")),
                    "outputTokens": _int(usage.get("output_tokens")),
                    "cacheReadInputTokens": _int(usage.get("cached_input_tokens")),
                    "cacheCreationInputTokens": 0,
                }
                if not isinstance(last_u, dict):
                    cur = bucket
                    if prev_total is not None:
                        bucket = {key: max(0, cur[key] - prev_total[key]) for key in BUCKET_KEYS}
                    prev_total = cur
                if _bucket_total(bucket) > 0:
                    day = _local_day(entry.get("timestamp"), mtime)
                    yield project, current_model, day, bucket


def _scan_codex(home: Path) -> dict[str, dict[str, Any]]:
    with closing(_codex_entries(home)) as entries:
        return _aggregate_entries(islice(entries, MAX_USAGE_ENTRIES))


def _aggregate_entries(entries: Iterable[UsageEntry]) -> dict[str, dict[str, Any]]:
    projects: dict[str, dict[str, Any]] = {}
    today = dt.date.today()
    cutoff = (today - dt.timedelta(days=DAILY_WINDOW_DAYS - 1)).isoformat()
    last_day = today.isoformat()

    for project, model, day, bucket in entries:
        proj = projects.setdefault(project, {"tokens": 0, "byModel": {}, "days": {}})
        total = _bucket_total(bucket)
        proj["tokens"] += total
        models = proj["byModel"]
        if model in models or len(models) < MAX_MODELS_PER_PROJECT:
            mb = models.setdefault(model, _empty_bucket())
            for k in BUCKET_KEYS:
                mb[k] += bucket.get(k, 0)
        if day and cutoff <= day <= last_day:
            proj["days"][day] = proj["days"].get(day, 0) + total

    return projects


def collect_project_usage(
    provider: str,
    source_dir: Path | None = None,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, dict[str, int]]]]:
    """Return ``(project_entries, project_model_usage)`` for ``provider``."""
    if not tracking_enabled():
        return [], {}

    if provider == "claude":
        raw = _scan_claude(source_dir if source_dir is not None else _claude_projects_dir())
    elif provider == "codex":
        raw = _scan_codex(source_dir if source_dir is not None else _codex_home())
    else:
        return [], {}

    if not raw:
        return [], {}

    ranked = sorted(raw.items(), key=lambda item: (-item[1]["tokens"], item[0]))[:MAX_PROJECTS]
    entries: list[dict[str, Any]] = []
    model_usage: dict[str, dict[str, dict[str, int]]] = {}
    for name, data in ranked:
        if data["tokens"] <= 0:
            continue
        days = [
            {"date": d, "tokens": t}
            for d, t in sorted(data["days"].items())
            if t > 0
        ]
        entries.append({
            "project": name,
            "tokens": data["tokens"],
            "byModel": data["byModel"],
            "recentDays": days,
        })
        model_usage[name] = data["byModel"]
    return entries, model_usage
