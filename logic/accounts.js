// Public profile metadata only. Credentials remain in the provider CLIs.
var PROFILE_ID = /^(claude|codex)-[a-z0-9][a-z0-9_-]{0,55}$/
var AUTH_ENV = {
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "CLAUDE_CODE_OAUTH_SCOPES",
    "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS"],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN",
    "OPENAI_FEDERATION_RULE_ID", "OPENAI_IDENTITY_TOKEN_FILE"]
}

function normalizeProfiles(raw) {
  var result = {}
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return result
  for (var id in raw) {
    if (!Object.prototype.hasOwnProperty.call(raw, id) || !PROFILE_ID.test(id)) continue
    var profile = raw[id]
    var provider = id.split("-")[0]
    if (!profile || profile.provider !== provider || typeof profile.name !== "string") continue
    var name = profile.name.trim().slice(0, 80)
    if (name) {
      result[id] = { provider: provider, name: name }
      if (typeof profile.path === "string" && profile.path.trim()) result[id].path = profile.path.trim()
    }
  }
  return result
}

// Ids are opaque: they name record files, account directories and the
// widget's provider settings, all of which can reach process arguments or
// shared files, so they must not carry anything derived from the label.
function randomSuffix(random) {
  var next = typeof random === "function" ? random : Math.random
  var out = ""
  while (out.length < 10) out += Math.floor(next() * 16).toString(16)
  return out
}

function nextProfileId(provider, name, existing, random) {
  if (provider !== "claude" && provider !== "codex") return ""
  if (!String(name || "").trim()) return ""
  for (var attempt = 0; attempt < 32; attempt++) {
    var id = provider + "-" + randomSuffix(random)
    if (!Object.prototype.hasOwnProperty.call(existing || {}, id)) return id
  }
  return ""
}

// Merge just the edited entries into the latest settings. A null entry stages
// a removal without mutating the live object or another provider's choices.
function applyEdits(current, edits) {
  var result = Object.assign({}, current)
  for (var key of Object.keys(edits)) {
    if (edits[key] === null) delete result[key]
    else result[key] = edits[key]
  }
  return result
}

// Both interactive discovery and the diagnostic IPC use the same path
// deduplication, including duplicates within one parent-directory import.
function newProfiles(current, candidates, random) {
  var all = Object.assign({}, current)
  var additions = {}
  for (var candidate of candidates) {
    if (!candidate) continue
    var id = nextProfileId(candidate.provider, candidate.name, all, random)
    if (!id) continue
    var profile = { provider: candidate.provider, name: candidate.name.trim().slice(0, 80) }
    if (candidate.path) {
      profile.path = candidate.path
      if (Object.keys(all).some(function(key) {
        return all[key].provider === profile.provider && all[key].path === profile.path
      })) continue
    }
    all[id] = additions[id] = profile
  }
  return additions
}

function activeId(provider, profiles, selected) {
  var id = selected && selected[provider]
  return id && profiles[id] && profiles[id].provider === provider ? id : provider
}

function quote(value) { return "'" + String(value).replace(/'/g, "'\\''") + "'" }

// Shell script body (not a command line): variables are cleared and set with
// shell builtins, so neither the CLI home nor the profile id becomes part of
// any process's argv — only the provider CLI's own arguments do.
function commandForProfile(id, provider, dataRoot, login, path, home) {
  if (!PROFILE_ID.test(id) || id.split("-")[0] !== provider) return ""
  var directory = String(dataRoot || "") + "/agent-usage-plus-accounts/" + id
  var native = path ? String(path).replace(/^~(?=\/|$)/, function() { return String(home || "") }) : directory + "/" + provider
  var clean = "unset " + AUTH_ENV[provider].join(" ") + "\n"
  if (provider === "claude")
    return clean + "export CLAUDE_CONFIG_DIR=" + quote(native) + "\nexec claude" + (login ? " auth login" : "")
  return clean + "export CODEX_HOME=" + quote(native) + "\nexec codex" + (login ? " login" : "")
    + (path ? "" : " -c cli_auth_credentials_store=file")
}

// Accounts created by earlier builds have ids derived from their label. They
// are re-keyed once to opaque ids; these helpers carry every id-keyed setting
// across. `plan` maps old id -> new id.
var OPAQUE_ID = /^(claude|codex)-[0-9a-f]{10}$/

function legacyRekeyPlan(profiles, random) {
  var plan = {}
  var taken = Object.assign({}, profiles || {})
  for (var id of Object.keys(profiles || {})) {
    if (OPAQUE_ID.test(id) || !PROFILE_ID.test(id)) continue
    var next = nextProfileId(id.split("-")[0], "account", taken, random)
    if (!next) continue
    taken[next] = true
    plan[id] = next
  }
  return plan
}

function remapKeys(object, plan) {
  var result = {}
  for (var key of Object.keys(object || {})) {
    var target = Object.prototype.hasOwnProperty.call(plan, key) ? plan[key] : key
    result[target] = object[key]
  }
  return result
}

function remapValues(object, plan) {
  var result = {}
  for (var key of Object.keys(object || {})) {
    var value = object[key]
    result[key] = typeof value === "string" && Object.prototype.hasOwnProperty.call(plan, value) ? plan[value] : value
  }
  return result
}

function remapList(list, plan) {
  return (Array.isArray(list) ? list : []).map(function(value) {
    return typeof value === "string" && Object.prototype.hasOwnProperty.call(plan, value) ? plan[value] : value
  })
}

// Python run with no data in argv: it renames each account directory named in
// $AGENT_USAGE_PLUS_RENAMES ({"root": ..., "plan": {old: new}}). A directory
// that is missing is fine (imported accounts may never have had one); a
// symlink, or a destination that already exists, fails the whole migration.
var RENAME_ACCOUNT_DIRS = [
  "import json, os, sys",
  "data = json.loads(os.environ['AGENT_USAGE_PLUS_RENAMES'])",
  "root = data['root']",
  "pairs = [(os.path.join(root, a), os.path.join(root, b)) for a, b in data['plan'].items()]",
  "for src, dst in pairs:",
  "    if os.path.islink(src) or os.path.lexists(dst): sys.exit(1)",
  "for src, dst in pairs:",
  "    if os.path.isdir(src): os.rename(src, dst)"
].join("\n")

// Account labels and imported CLI paths live in a private file, never in the
// shell's settings: every settings write passes its value as a process
// argument. Reads are bounded and fail closed to "no profiles".
var MAX_PROFILE_STORE_BYTES = 65536

function parseProfileStore(text) {
  var raw = String(text || "")
  if (!raw.trim() || raw.length > MAX_PROFILE_STORE_BYTES) return {}
  try {
    var parsed = JSON.parse(raw)
    return normalizeProfiles(parsed && parsed.profiles)
  } catch (e) {
    return {}
  }
}

function serializeProfileStore(profiles) {
  return JSON.stringify({ schemaVersion: 1, profiles: normalizeProfiles(profiles) }, null, 2) + "\n"
}

// Launch and sign-in run inside a terminal whose argv anyone local can read, so
// the profile id and imported CLI path must not be on that command line. They
// go into a private one-shot script instead; only its random name is visible.
function launchScript(command) {
  return command ? 'rm -f -- "$0"\n' + command + "\n" : ""
}

// Shell that writes $AGENT_USAGE_PLUS_LAUNCH_SCRIPT to a fresh 0600 file and
// prints its path. The script text reaches it through the environment.
var WRITE_LAUNCH_SCRIPT = 'umask 077; f=$(mktemp "${XDG_RUNTIME_DIR:-/tmp}/agent-usage-plus-launch.XXXXXX") || exit 1; '
  + 'printf \'%s\' "$AGENT_USAGE_PLUS_LAUNCH_SCRIPT" > "$f" && printf \'%s\' "$f"'

function launchInvocation(file) {
  return /^\/[A-Za-z0-9_.\/-]+$/.test(String(file)) ? "bash " + file : ""
}

if (typeof module !== "undefined" && module.exports)
  module.exports = { normalizeProfiles, nextProfileId, newProfiles, applyEdits, activeId, commandForProfile,
    parseProfileStore, serializeProfileStore, legacyRekeyPlan, remapKeys, remapValues, remapList, RENAME_ACCOUNT_DIRS, MAX_PROFILE_STORE_BYTES, launchScript, launchInvocation, WRITE_LAUNCH_SCRIPT }
