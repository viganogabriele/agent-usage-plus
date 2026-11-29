# AI Agent Usage Plus

![AI Agent Usage Plus](preview.png)

<p align="center">
  <img src="preview-full.png" alt="The panel's Usage, Activity and Cost views" width="49%">
  <img src="preview-providers.png" alt="Settings: providers, accounts and alerts" width="49%">
</p>

Native Omarchy bar widget for AI coding usage, limits, balances, pace, costs
and history. It reads Omarchy and local collector records, so it works with
subscriptions and API accounts without storing credentials.

The panel opens on a dashboard: Session and Weekly rings with each window's
reset as a countdown and a clock time, whether you are ahead of or behind the
window's clock and when you would run out at this rate, and one sentence on
what that means. Below it, four views: **Usage** (today's tokens against your
7-day average, streak, free resets you can redeem, other limits, accounts),
**Activity** (calendar heatmap and token trend), **Models** (token mix and
cache hit share, per-model use) and **Cost** (API-rate equivalent by day and
by model, and every provider side by side).

Forked from the MIT-licensed `omarchy.agents` widget bundled with Omarchy and
expanded into a standalone plugin.

## Install

```bash
omarchy plugin add https://github.com/viganogabriele/agent-usage-plus.git --enable
```

## Update

```bash
omarchy plugin update io.github.viganogabriele.agent-usage-plus
```

## Remove

```bash
omarchy plugin remove io.github.viganogabriele.agent-usage-plus
```

## Providers

Claude Code, Codex, Fireworks, OpenRouter, DeepSeek, Gemini, Cursor, Kimi,
OpenCode Go, Devin, Google Antigravity, xAI/Grok and Z.AI/GLM.

Claude Code and Codex use Omarchy's built-in records. Other providers use the
optional collectors:

```bash
./collectors/install.sh
~/.local/share/agent-usage-plus-collectors/bin/agent-usage-plus-collectors update
```

Requires Omarchy with Quickshell plugin support. The plugin has no other
runtime dependency; optional collector setup is documented in
[collectors/README.md](collectors/README.md).

In Settings, import existing Claude or Codex account directories (one or more
paths, including a parent such as `~/.codex-t3/`), or add new accounts, and
choose which account the bar launches. Opening either provider shows each
account's limits. See [multi-account setup](docs/multi-account.md).

The widget follows Omarchy's live theme. An optional traffic-light palette uses
green, amber, and red for Healthy, Warn, and Critical meters. Notifications are
off by default; when enabled, each provider alerts once at Warn and once at
Critical. The widget can optionally express quota as available instead of used;
percentages, meters, warning controls, and alerts switch together while keeping
the same underlying trigger points.

![Used and available quota side by side](preview-available.png)

## Multi-device sync

Local providers (Claude Code, Codex) only see the transcripts on the machine
they run on, so a fresh machine reads as all-zero for today and history until
it has done some work of its own. To combine usage across every machine you
use, turn on **Multi-device sync** in the panel's Settings and point it at a
folder — each machine then writes its own small JSON snapshot into that
folder and reads every other machine's snapshot from it, summing today's
tokens and merging the daily history.

The panel never syncs the folder itself — it only reads and writes inside
one that's already kept identical across your machines by some other tool.
[Syncthing](https://syncthing.net) is a common, free, no-cloud-required
choice; a synced Nextcloud/Dropbox folder or a network mount (NFS/SMB/sshfs)
works just as well. Point every machine's sync folder setting at the same
path once that folder itself is syncing, and each machine picks up the
others' numbers on its next refresh.

Details: [collector setup](collectors/README.md),
[record contract](docs/collector-contract.md), [manual QA](docs/manual-qa.md),
[troubleshooting](docs/troubleshooting.md), [contributing](CONTRIBUTING.md).

MIT licensed; see [LICENSE](LICENSE).
