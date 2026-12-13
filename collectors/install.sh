#!/usr/bin/env bash
set -euo pipefail

# Install this self-contained package under XDG_DATA_HOME.  Optional Omarchy
# integration adds *symlinks* to an existing writable Omarchy bin directory;
# it never edits Omarchy's updater or plugin files.

source_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# Omarchy may expose ~/.local/share/omarchy as a symlink to its root-owned
# packaged assets. Keep this companion package in its own XDG-data directory.
data_root=${XDG_DATA_HOME:-"$HOME/.local/share"}/agent-usage-plus-collectors
omarchy_bin=""
enable_timer=false
with_transcript_cost=false
codex_cli_compat=false

usage() {
  cat <<'EOF'
Usage: ./collectors/install.sh [--omarchy-bin DIR] [--enable-timer] [--with-transcript-cost] [--codex-cli-compat]

Installs collectors into $XDG_DATA_HOME/agent-usage-plus-collectors.
--omarchy-bin DIR additionally links the bundled omarchy-agent-usage-* commands
into a writable Omarchy bin directory so Omarchy's usage updater invokes them.
--enable-timer installs a 10-minute user-level systemd timer for the standalone
runner. It is useful when the Omarchy bin directory is not user-writable.
--with-transcript-cost additionally links cost-decorating Claude/Codex wrappers.
--codex-cli-compat installs a user-level compatibility override for an Omarchy
Codex collector that still passes the removed Codex CLI value `-a untrusted`.
An existing user collector is moved once to a recoverable
`agent-usage-plus-base-<provider>` file which the wrapper runs as its base
scanner; that name deliberately stays outside Omarchy's collector glob.
EOF
}

while (($#)); do
  case "$1" in
    --omarchy-bin) omarchy_bin=${2:?--omarchy-bin needs a directory}; shift 2 ;;
    --enable-timer) enable_timer=true; shift ;;
    --with-transcript-cost) with_transcript_cost=true; shift ;;
    --codex-cli-compat) codex_cli_compat=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

# Create or refresh a link only when nothing is there yet or the existing link
# already points into this package. Anything else belongs to someone else.
check_link_owned() {
  local source="$1" target="$2"
  [[ -e $target || -L $target ]] || return 0
  if [[ ! -L $target || $(readlink -m -- "$target") != "$(readlink -m -- "$source")" ]]; then
    echo "Refusing to replace $target: it is not a link installed by Agent Usage Plus" >&2
    exit 1
  fi
}

unit_marker="# Managed by agent-usage-plus-collectors/install.sh"

# A user unit may be (re)written only when it is absent or was written by this
# installer (current marker, or the exact description earlier versions used).
check_unit_owned() {
  local target="$1" legacy_description="$2"
  [[ -e $target || -L $target ]] || return 0
  if [[ -L $target ]] || ! grep -qxF -e "$unit_marker" -e "Description=$legacy_description" -- "$target"; then
    echo "Refusing to replace $target: it was not installed by Agent Usage Plus" >&2
    exit 1
  fi
}

if $with_transcript_cost && [[ -z $omarchy_bin ]]; then
  echo "--with-transcript-cost requires --omarchy-bin DIR" >&2
  exit 2
fi

bundled_providers=(openrouter deepseek xai zai gemini cursor devin kimi opencode-go agy)
user_bin=${XDG_BIN_HOME:-"$HOME/.local/bin"}
unit_dir=${XDG_CONFIG_HOME:-"$HOME/.config"}/systemd/user
service_description="Refresh Agent Usage Plus API-provider records"
timer_description="Periodically refresh Agent Usage Plus API-provider records"
service_unit="$unit_dir/agent-usage-plus-collectors.service"
timer_unit="$unit_dir/agent-usage-plus-collectors.timer"

# ---- Check every target first: a refusal must leave nothing changed.
if $codex_cli_compat; then
  check_link_owned "$data_root/bin/omarchy-agent-usage-codex-compat" "$user_bin/omarchy-agent-usage-codex"
  check_link_owned "$data_root/bin/omarchy-agent-usage-update" "$user_bin/omarchy-agent-usage-update"
fi
if [[ -n $omarchy_bin ]]; then
  [[ -d $omarchy_bin && -w $omarchy_bin ]] || { echo "Not a writable Omarchy bin directory: $omarchy_bin" >&2; exit 1; }
  for provider in "${bundled_providers[@]}"; do
    check_link_owned "$data_root/bin/omarchy-agent-usage-$provider" "$omarchy_bin/omarchy-agent-usage-$provider"
  done
  if $with_transcript_cost; then
    for provider in claude codex; do
      target="$omarchy_bin/omarchy-agent-usage-$provider"
      backup="$omarchy_bin/agent-usage-plus-base-$provider"
      if [[ -L $target ]]; then
        check_link_owned "$data_root/bin/omarchy-agent-usage-$provider-cost" "$target"
      elif [[ -e $target && ( -e $backup || -L $backup ) ]]; then
        echo "Refusing to replace $target: backup already exists at $backup" >&2
        exit 1
      fi
    done
  fi
fi
if $enable_timer; then
  check_unit_owned "$service_unit" "$service_description"
  check_unit_owned "$timer_unit" "$timer_description"
fi
# The package directory must be a real directory this user owns, never a link:
# a link would send the copies and permission changes somewhere else.
data_parent=$(dirname -- "$data_root")
if [[ -e $data_root || -L $data_root ]]; then
  if [[ -L $data_root || ! -d $data_root || ! -O $data_root ]]; then
    echo "Refusing to install into $data_root: it is not a directory owned by $(id -un)" >&2
    exit 1
  fi
fi
if [[ -e $data_parent && ( ! -d $data_parent || ! -O $data_parent ) ]]; then
  echo "Refusing to install into $data_parent: it is not a directory owned by $(id -un)" >&2
  exit 1
fi

# ---- Apply.
# Build the package in a fresh private directory and swap it in whole, so no
# copy or chmod ever goes through a link left in an existing install.
mkdir -p -- "$data_parent"
staging=$(mktemp -d -- "$data_parent/.agent-usage-plus-collectors.new.XXXXXX")
previous=""
package_installed=false
cleanup() {
  [[ -n $staging && -d $staging ]] && rm -rf -- "$staging"
  if [[ -n $previous && -d $previous ]]; then
    if $package_installed || [[ ! -e $previous/package ]]; then
      rm -rf -- "$previous"
    else
      printf 'Previous collectors install preserved at %s\n' "$previous/package" >&2
    fi
  fi
  return 0
}
trap cleanup EXIT
build_root="$staging/package"
mkdir -- "$build_root" "$build_root/agent_usage_collectors" "$build_root/bin" "$build_root/scripts" "$build_root/logic"
cp -a -- "$source_root/agent_usage_collectors/." "$build_root/agent_usage_collectors/"
cp -a -- "$source_root/bin/." "$build_root/bin/"
cp -a -- "$(dirname "$source_root")/scripts/calculate-api-cost" "$build_root/scripts/"
cp -a -- "$(dirname "$source_root")/logic/cost.js" "$(dirname "$source_root")/logic/api-price-catalogue.js" "$build_root/logic/"
if [[ -n $(find "$build_root" -type l -print -quit) ]]; then
  echo "Refusing to install: the package source contains a symbolic link" >&2
  exit 1
fi
chmod 0755 "$build_root/bin/agent-usage-plus-collectors" "$build_root/bin/agent-usage-plus-accounts" "$build_root/bin/omarchy-agent-usage-openrouter" "$build_root/bin/omarchy-agent-usage-deepseek" "$build_root/bin/omarchy-agent-usage-xai" "$build_root/bin/omarchy-agent-usage-zai" "$build_root/bin/omarchy-agent-usage-gemini" "$build_root/bin/omarchy-agent-usage-cursor" "$build_root/bin/omarchy-agent-usage-devin" "$build_root/bin/omarchy-agent-usage-kimi" "$build_root/bin/omarchy-agent-usage-opencode-go" "$build_root/bin/omarchy-agent-usage-agy" "$build_root/bin/omarchy-agent-usage-claude-cost" "$build_root/bin/omarchy-agent-usage-codex-cost" "$build_root/scripts/calculate-api-cost"
chmod 0755 "$build_root/bin/agent-usage-plus-update"
chmod 0755 "$build_root/bin/omarchy-agent-usage-codex-compat" "$build_root/bin/omarchy-agent-usage-claude-compat" "$build_root/bin/omarchy-agent-usage-update"
chmod 0755 -- "$build_root"

if [[ -d $data_root ]]; then
  previous=$(mktemp -d -- "$data_parent/.agent-usage-plus-collectors.old.XXXXXX")
  mv -T -- "$data_root" "$previous/package"
fi
if ! mv -T -- "$build_root" "$data_root"; then
  echo "Could not install into $data_root" >&2
  if [[ -n $previous ]] && mv -T -- "$previous/package" "$data_root"; then
    echo "Restored the previous collectors install" >&2
  fi
  exit 1
fi
package_installed=true

if $codex_cli_compat; then
  mkdir -p "$user_bin"
  ln -sfn -- "$data_root/bin/omarchy-agent-usage-codex-compat" "$user_bin/omarchy-agent-usage-codex"
  ln -sfn -- "$data_root/bin/omarchy-agent-usage-update" "$user_bin/omarchy-agent-usage-update"
fi

if [[ -n $omarchy_bin ]]; then
  for provider in "${bundled_providers[@]}"; do
    ln -sfn -- "$data_root/bin/omarchy-agent-usage-$provider" "$omarchy_bin/omarchy-agent-usage-$provider"
  done
  if $with_transcript_cost; then
    # Opt-in and documented: the existing collector is kept, renamed to a
    # recoverable backup, and the cost wrapper runs it as its base scanner.
    for provider in claude codex; do
      target="$omarchy_bin/omarchy-agent-usage-$provider"
      backup="$omarchy_bin/agent-usage-plus-base-$provider"
      if [[ -e $target && ! -L $target ]]; then
        mv -- "$target" "$backup"
      fi
      ln -sfn -- "$data_root/bin/omarchy-agent-usage-$provider-cost" "$target"
    done
  fi
fi

if $enable_timer; then
  mkdir -p "$unit_dir"
  printf '%s\n' "$unit_marker
[Unit]
Description=$service_description

[Service]
Type=oneshot
ExecStart=$data_root/bin/agent-usage-plus-collectors update" >"$service_unit"
  printf '%s\n' "$unit_marker
[Unit]
Description=$timer_description

[Timer]
OnBootSec=1m
OnUnitActiveSec=10m
Persistent=true

[Install]
WantedBy=timers.target" >"$timer_unit"
  systemctl --user daemon-reload
  systemctl --user enable --now agent-usage-plus-collectors.timer
fi

printf 'Installed collectors at %s\n' "$data_root"
printf 'Run: %s/bin/agent-usage-plus-collectors update\n' "$data_root"
