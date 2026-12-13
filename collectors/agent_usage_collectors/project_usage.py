"""Local-first, privacy-safe project attribution for Claude Code and Codex.

Scans local transcript metadata to attribute token usage to normalized
project/repository names without ever storing filesystem paths, prompts,
transcript contents, or source code. Opt-out via
``AGENT_USAGE_PLUS_PROJECT_TRACKING=0``.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
from pathlib import Path
from typing import Any

MAX_FILES = 4000
MAX_PROJECTS = 25
MAX_MODELS_PER_PROJECT = 32
DAILY_WINDOW_DAYS = 31
BUCKET_KEYS = ("inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")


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
        except ValueError:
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


def _scan_claude(projects_dir: Path | None = None) -> dict[str, dict[str, Any]]:
    root = projects_dir if projects_dir is not None else _claude_projects_dir()
    if not root.is_dir():
        return {}

    # Deduplicate by message.id (highest outputTokens wins, last seen breaks ties).
    seen_messages: dict[str, tuple[str, str, str | None, dict[str, int]]] = {}
    anonymous_entries: list[tuple[str, str, str | None, dict[str, int]]] = []

    files = sorted(root.rglob("*.jsonl"))[:MAX_FILES]
    for file_path in files:
        slug = file_path.parent.name if file_path.parent != root else ""
        file_cwd: str | None = None
        try:
            mtime = file_path.stat().st_mtime
        except OSError:
            mtime = None

        try:
            with file_path.open("r", encoding="utf-8", errors="replace") as handle:
                for line in handle:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        entry = json.loads(line)
                    except (ValueError, RecursionError):
                        continue
                    if not isinstance(entry, dict):
                        continue
                    if not file_cwd and isinstance(entry.get("cwd"), str) and entry["cwd"].strip():
                        file_cwd = entry["cwd"].strip()
                    if entry.get("type") != "assistant":
                        continue
                    msg = entry.get("message")
                    if not isinstance(msg, dict):
                        continue
                    usage = msg.get("usage")
                    if not isinstance(usage, dict):
                        continue
                    model = str(msg.get("model") or "").strip()
                    if not model:
                        continue
                    bucket = {
                        "inputTokens": _int(usage.get("input_tokens")),
                        "outputTokens": _int(usage.get("output_tokens")),
                        "cacheReadInputTokens": _int(usage.get("cache_read_input_tokens")),
                        "cacheCreationInputTokens": _int(usage.get("cache_creation_input_tokens")),
                    }
                    if _bucket_total(bucket) <= 0:
                        continue
                    project = normalize_project_name(
                        entry.get("cwd") if isinstance(entry.get("cwd"), str) else file_cwd,
                        slug,
                    )
                    day = _local_day(entry.get("timestamp"), mtime)
                    msg_id = msg.get("id")
                    if isinstance(msg_id, str) and msg_id:
                        prev = seen_messages.get(msg_id)
                        if prev is None or bucket["outputTokens"] >= prev[3]["outputTokens"]:
                            seen_messages[msg_id] = (project, model, day, bucket)
                    else:
                        anonymous_entries.append((project, model, day, bucket))
        except OSError:
            continue

    return _aggregate_entries(list(seen_messages.values()) + anonymous_entries)


def _scan_codex(codex_dir: Path | None = None) -> dict[str, dict[str, Any]]:
    home = codex_dir if codex_dir is not None else _codex_home()
    files: list[Path] = []
    for sub in ("sessions", "archived_sessions"):
        sub_dir = home / sub
        if sub_dir.is_dir():
            files.extend(sorted(sub_dir.rglob("*.jsonl")))
    files = files[:MAX_FILES]
    if not files:
        return {}

    entries: list[tuple[str, str, str | None, dict[str, int]]] = []
    for file_path in files:
        seen_meta = False
        file_cwd: str | None = None
        current_model = "codex"
        prev_total: dict[str, int] | None = None
        try:
            mtime = file_path.stat().st_mtime
        except OSError:
            mtime = None

        try:
            with file_path.open("r", encoding="utf-8", errors="replace") as handle:
                for line in handle:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        entry = json.loads(line)
                    except (ValueError, RecursionError):
                        continue
                    if not isinstance(entry, dict):
                        continue
                    etype = entry.get("type")
                    payload = entry.get("payload")
                    if etype == "session_meta" and not seen_meta and isinstance(payload, dict):
                        seen_meta = True
                        if isinstance(payload.get("cwd"), str) and payload["cwd"].strip():
                            file_cwd = payload["cwd"].strip()
                        continue
                    if etype == "turn_context" and isinstance(payload, dict):
                        m = str(payload.get("model") or "").strip()
                        if m:
                            current_model = m
                        continue
                    if etype == "event_msg" and isinstance(payload, dict) and payload.get("type") == "token_count":
                        info = payload.get("info")
                        if not isinstance(info, dict):
                            continue
                        last_u = info.get("last_token_usage")
                        total_u = info.get("total_token_usage")
                        bucket = None
                        if isinstance(last_u, dict):
                            bucket = {
                                "inputTokens": _int(last_u.get("input_tokens")),
                                "outputTokens": _int(last_u.get("output_tokens")),
                                "cacheReadInputTokens": _int(last_u.get("cached_input_tokens")),
                                "cacheCreationInputTokens": 0,
                            }
                        elif isinstance(total_u, dict):
                            cur = {
                                "inputTokens": _int(total_u.get("input_tokens")),
                                "outputTokens": _int(total_u.get("output_tokens")),
                                "cacheReadInputTokens": _int(total_u.get("cached_input_tokens")),
                                "cacheCreationInputTokens": 0,
                            }
                            if prev_total is not None:
                                bucket = {k: max(0, cur[k] - prev_total[k]) for k in BUCKET_KEYS}
                            else:
                                bucket = cur
                            prev_total = cur
                        if bucket and _bucket_total(bucket) > 0:
                            project = normalize_project_name(file_cwd)
                            day = _local_day(entry.get("timestamp"), mtime)
                            entries.append((project, current_model, day, bucket))
        except OSError:
            continue

    return _aggregate_entries(entries)


def _aggregate_entries(
    entries: list[tuple[str, str, str | None, dict[str, int]]],
) -> dict[str, dict[str, Any]]:
    projects: dict[str, dict[str, Any]] = {}
    cutoff = (dt.date.today() - dt.timedelta(days=DAILY_WINDOW_DAYS - 1)).isoformat()

    for project, model, day, bucket in entries:
        proj = projects.setdefault(project, {"tokens": 0, "byModel": {}, "days": {}})
        total = _bucket_total(bucket)
        proj["tokens"] += total
        models = proj["byModel"]
        if model in models or len(models) < MAX_MODELS_PER_PROJECT:
            mb = models.setdefault(model, _empty_bucket())
            for k in BUCKET_KEYS:
                mb[k] += bucket.get(k, 0)
        if day and day >= cutoff:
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
        raw = _scan_claude(source_dir)
    elif provider == "codex":
        raw = _scan_codex(source_dir)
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
