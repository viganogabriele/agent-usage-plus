# Multiple Claude and Codex accounts

Open the widget's **Settings → Accounts** and choose Claude or Codex. To use
existing logins, enter one or more CLI home directories (one per line) and
select **Import**. `~/` is supported. You can also enter a parent directory
such as `~/.codex-t3/`: its immediate account directories, for example
`personal` and `polinetwork`, are imported separately. Reimporting the same
directory does not add another account. Discovery inspects filenames only.

For a new login, enter a recognizable name and select **Add**, then use
**Sign in** on its row to complete the provider's normal browser login.
Back in the usage panel, open Claude
or Codex to compare the accounts' current limits; select a row to see its full
windows and reset times. Select **Use** in the Usage view's accounts card or next to an
account in Settings to show it in the bar. Account changes apply immediately.
Right-clicking its bar mark starts a new CLI session with that account.

The original `claude` and `codex` logins remain the default account for each
provider. Imported accounts use their existing directories and configuration;
the widget does not copy credentials or rewrite their CLI configuration.
New logins created with **Add** use directories under
`$XDG_DATA_HOME/agent-usage-plus-accounts/<provider>-<random id>` (or
`~/.local/share/agent-usage-plus-accounts` when XDG_DATA_HOME is unset).
Claude runs with `CLAUDE_CONFIG_DIR`; Codex runs with `CODEX_HOME` and file-based
credential storage. The providers' CLIs handle their own credentials.

Account names and imported paths are stored in
`agent-usage-plus-accounts/profiles.json`, inside that private (0700)
directory, not in the shell settings. The settings keep only the active
choice, by opaque account ID. Earlier versions stored profiles in the
settings, under IDs derived from the account name; on first start they are
moved to the private file and given new opaque IDs (the account directory and
the provider settings follow). If any step fails, nothing changes and the
accounts keep working as before.

Account records are never written to the Multi-device sync folder. Account
names and imported paths never appear in process arguments: collectors receive
them through the environment, sign-in and launch run from a one-shot private
script, and usage notifications name an extra account only as "additional
account". New account IDs are random, so they reveal nothing about the name.
Sessions launched from an imported account use that profile's own permission
settings.

Choosing an account affects new CLI sessions launched from the widget. It
doesn't change terminals or sessions already running, nor a `claude` or
`codex` command typed in another terminal. Removing an account from Settings
removes its usage record on the next refresh but leaves its CLI directory in
place, so an accidental removal doesn't destroy a login or its history.

Each extra account has its own limit record and native transcript stats. The
shared pi/omp and OpenCode histories cannot be assigned reliably to a specific
login, so those histories are excluded from extra account records. A freshly
added account shows **Waiting for auth** until its login is completed. Expired
logins and endpoint failures retain the collector's explicit status.

Claude Code documents separate configuration directories for simultaneous
accounts. Its documentation notes one exception: two Claude Console sign-ins
without API keys are not isolated by `CLAUDE_CONFIG_DIR`. Codex can use either
file or keyring credentials; this feature sets file storage within each
new `CODEX_HOME` created with **Add**, preserving the credential storage choice
of imported accounts.

- [Claude Code authentication](https://code.claude.com/docs/en/authentication)
- [Codex authentication](https://learn.chatgpt.com/docs/auth)
- [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-advanced)
