"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { execFileSync } = require("node:child_process")

const updater = path.join(__dirname, "..", "collectors", "bin", "omarchy-agent-usage-update")
const pluginUpdater = path.join(__dirname, "..", "collectors", "bin", "agent-usage-plus-update")
const installer = path.join(__dirname, "..", "collectors", "install.sh")

function executable(file, body) {
  fs.writeFileSync(file, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 })
}

function harness(args) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-updater-"))
  const packaged = path.join(root, "packaged-updater")
  const codex = path.join(root, "codex-collector")
  const calls = path.join(root, "calls")
  executable(packaged, `printf 'packaged:%s\\n' "$*" >>"${calls}"`)
  executable(codex, `printf 'codex:%s\\n' "$*" >>"${calls}"; printf '%s\\n' '{"id":"codex","ready":true,"limits":[{"percent":0.25}]}'`)
  execFileSync("bash", [updater, ...args], {
    env: {
      ...process.env,
      XDG_STATE_HOME: path.join(root, "state"),
      AGENT_USAGE_PLUS_PACKAGED_UPDATER: packaged,
      AGENT_USAGE_PLUS_CODEX_COLLECTOR: codex,
    },
  })
  return { root, calls: fs.readFileSync(calls, "utf8"), record: path.join(root, "state", "omarchy", "agents", "usage", "codex.json") }
}

test("local updater replaces packaged Codex while forwarding flags", t => {
  const result = harness(["--force", "codex"])
  t.after(() => fs.rmSync(result.root, { recursive: true, force: true }))
  // The packaged updater and the Codex collector now run concurrently, so
  // their relative write order isn't guaranteed.
  assert.deepEqual(result.calls.trim().split("\n").sort(), ["codex:--force", "packaged:--except codex --force codex"])
  assert.equal(JSON.parse(fs.readFileSync(result.record)).limits[0].percent, 0.25)
})

test("local updater leaves an excluded Codex untouched", t => {
  const result = harness(["--except", "codex"])
  t.after(() => fs.rmSync(result.root, { recursive: true, force: true }))
  assert.equal(result.calls, "packaged:--except codex --except codex\n")
  assert.equal(fs.existsSync(result.record), false)
})

test("plugin refresh uses the Codex compatibility updater without a separate install", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-default-codex-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const packaged = path.join(root, "packaged")
  const codex = path.join(root, "codex")
  const calls = path.join(root, "calls")
  executable(packaged, `printf 'packaged:%s\\n' "$*" >>"${calls}"`)
  executable(codex, `printf 'codex:%s\\n' "$*" >>"${calls}"; printf '%s\\n' '{"id":"codex","limits":[{"percent":0.2}]}'`)
  execFileSync("bash", [pluginUpdater, "--force", "codex"], {
    env: { ...process.env, AGENT_USAGE_PLUS_BASE_UPDATER: "", XDG_BIN_HOME: path.join(root, "missing-bin"),
      XDG_STATE_HOME: path.join(root, "state"), AGENT_USAGE_PLUS_PACKAGED_UPDATER: packaged,
      AGENT_USAGE_PLUS_CODEX_COLLECTOR: codex },
  })
  assert.deepEqual(fs.readFileSync(calls, "utf8").trim().split("\n").sort(),
    ["codex:--force", "packaged:--except codex --except claude --force codex --except devin --except agy"])
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "state/omarchy/agents/usage/codex.json"))).limits[0].percent, 0.2)
})

function claudeRouting(extraEnv) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-claude-route-"))
  const base = path.join(root, "base")
  const seen = path.join(root, "seen")
  executable(base, `printf '%s' "\${AGENT_USAGE_PLUS_CLAUDE_COLLECTOR-unset}" >"${seen}"`)
  const env = { ...process.env, AGENT_USAGE_PLUS_BASE_UPDATER: base, ...extraEnv }
  if (!("AGENT_USAGE_PLUS_CLAUDE_COLLECTOR" in extraEnv)) delete env.AGENT_USAGE_PLUS_CLAUDE_COLLECTOR
  execFileSync("bash", [pluginUpdater, "claude"], { env })
  return { root, seen: fs.readFileSync(seen, "utf8") }
}

test("plugin updater publishes Claude through the cost wrapper by default", t => {
  const result = claudeRouting({})
  t.after(() => fs.rmSync(result.root, { recursive: true, force: true }))
  assert.equal(result.seen, path.join(path.dirname(pluginUpdater), "omarchy-agent-usage-claude-cost"))
})

test("an empty Claude collector setting still leaves Claude to Omarchy", t => {
  const result = claudeRouting({ AGENT_USAGE_PLUS_CLAUDE_COLLECTOR: "" })
  t.after(() => fs.rmSync(result.root, { recursive: true, force: true }))
  assert.equal(result.seen, "")
})

test("a failing packaged updater still lets the Codex refresh land", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-updater-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const packaged = path.join(root, "packaged-updater")
  const codex = path.join(root, "codex-collector")
  executable(packaged, "exit 1")
  executable(codex, "printf '%s\\n' '{\"id\":\"codex\",\"ready\":true,\"limits\":[{\"percent\":0.5}]}'")

  const record = path.join(root, "state", "omarchy", "agents", "usage", "codex.json")
  assert.throws(() =>
    execFileSync("bash", [updater, "--force"], {
      env: {
        ...process.env,
        XDG_STATE_HOME: path.join(root, "state"),
        AGENT_USAGE_PLUS_PACKAGED_UPDATER: packaged,
        AGENT_USAGE_PLUS_CODEX_COLLECTOR: codex,
      },
    })
  )
  assert.equal(JSON.parse(fs.readFileSync(record)).limits[0].percent, 0.5)
})

test("compat installer links both the collector and updater", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-install-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bin = path.join(root, "bin")
  const data = path.join(root, "data")
  execFileSync("bash", [installer, "--codex-cli-compat"], {
    env: { ...process.env, XDG_BIN_HOME: bin, XDG_DATA_HOME: data },
  })
  assert.equal(
    fs.realpathSync(path.join(bin, "omarchy-agent-usage-codex")),
    path.join(data, "agent-usage-plus-collectors", "bin", "omarchy-agent-usage-codex-compat"),
  )
  assert.equal(
    fs.realpathSync(path.join(bin, "omarchy-agent-usage-update")),
    path.join(data, "agent-usage-plus-collectors", "bin", "omarchy-agent-usage-update"),
  )
})

test("installer never replaces commands or user units it did not install", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-install-owned-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bin = path.join(root, "omarchy-bin")
  const data = path.join(root, "data")
  const config = path.join(root, "config")
  fs.mkdirSync(bin)
  const foreign = path.join(bin, "omarchy-agent-usage-kimi")
  fs.writeFileSync(foreign, "#!/bin/sh\necho mine\n")
  const env = { ...process.env, XDG_DATA_HOME: data, XDG_CONFIG_HOME: config }
  assert.throws(() => execFileSync("bash", [installer, "--omarchy-bin", bin], { env, stdio: "pipe" }))
  assert.equal(fs.readFileSync(foreign, "utf8"), "#!/bin/sh\necho mine\n")
  // Nothing was linked before the refusal.
  assert.equal(fs.existsSync(path.join(bin, "omarchy-agent-usage-openrouter")), false)
  fs.rmSync(foreign)
  execFileSync("bash", [installer, "--omarchy-bin", bin], { env })
  execFileSync("bash", [installer, "--omarchy-bin", bin], { env })
  assert.equal(fs.realpathSync(path.join(bin, "omarchy-agent-usage-kimi")),
    path.join(data, "agent-usage-plus-collectors", "bin", "omarchy-agent-usage-kimi"))

  const units = path.join(config, "systemd", "user")
  fs.mkdirSync(units, { recursive: true })
  const service = path.join(units, "agent-usage-plus-collectors.service")
  fs.writeFileSync(service, "[Unit]\nDescription=Someone else\n")
  assert.throws(() => execFileSync("bash", [installer, "--enable-timer"], { env, stdio: "pipe" }))
  assert.equal(fs.readFileSync(service, "utf8"), "[Unit]\nDescription=Someone else\n")
  assert.equal(fs.existsSync(path.join(units, "agent-usage-plus-collectors.timer")), false)
})

test("installer never writes through a linked data directory or links inside an install", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-install-data-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const data = path.join(root, "data")
  const elsewhere = path.join(root, "elsewhere")
  fs.mkdirSync(data)
  fs.mkdirSync(elsewhere)
  const victim = path.join(elsewhere, "agent-usage-plus-collectors")
  fs.writeFileSync(path.join(elsewhere, "keep"), "unrelated\n", { mode: 0o600 })
  const env = { ...process.env, XDG_DATA_HOME: data }

  // The package directory itself is a link: refuse, touch nothing behind it.
  fs.symlinkSync(elsewhere, path.join(data, "agent-usage-plus-collectors"))
  assert.throws(() => execFileSync("bash", [installer], { env, stdio: "pipe" }))
  assert.deepEqual(fs.readdirSync(elsewhere), ["keep"])
  assert.equal(fs.statSync(path.join(elsewhere, "keep")).mode & 0o777, 0o600)
  assert.equal(fs.existsSync(victim), false)
  fs.rmSync(path.join(data, "agent-usage-plus-collectors"))

  // A link left inside an existing install is replaced, never followed.
  execFileSync("bash", [installer], { env })
  const installed = path.join(data, "agent-usage-plus-collectors")
  fs.rmSync(path.join(installed, "bin"), { recursive: true })
  fs.symlinkSync(elsewhere, path.join(installed, "bin"))
  fs.rmSync(path.join(installed, "logic", "cost.js"))
  fs.symlinkSync(path.join(elsewhere, "keep"), path.join(installed, "logic", "cost.js"))
  execFileSync("bash", [installer], { env })
  assert.deepEqual(fs.readdirSync(elsewhere), ["keep"])
  assert.equal(fs.readFileSync(path.join(elsewhere, "keep"), "utf8"), "unrelated\n")
  assert.equal(fs.statSync(path.join(elsewhere, "keep")).mode & 0o777, 0o600)
  assert.equal(fs.lstatSync(path.join(installed, "bin")).isDirectory(), true)
  assert.equal(fs.lstatSync(path.join(installed, "logic", "cost.js")).isFile(), true)
  assert.ok(fs.statSync(path.join(installed, "bin", "agent-usage-plus-collectors")).mode & 0o100)
  // No staging or backup directories are left behind.
  assert.deepEqual(fs.readdirSync(data), ["agent-usage-plus-collectors"])
})

test("installer preserves the previous package when replacement and rollback fail", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-install-rollback-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const data = path.join(root, "data")
  const installed = path.join(data, "agent-usage-plus-collectors")
  const bin = path.join(root, "bin")
  fs.mkdirSync(installed, { recursive: true })
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(installed, "previous"), "previous contents\n")
  const realMv = execFileSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).trim()
  executable(path.join(bin, "mv"), 'if [[ $4 == "$PACKAGE_DESTINATION" ]]; then exit 1; fi\nexec "$REAL_MV" "$@"')
  const env = {
    ...process.env,
    XDG_DATA_HOME: data,
    PATH: `${bin}:${process.env.PATH}`,
    PACKAGE_DESTINATION: installed,
    REAL_MV: realMv,
  }

  assert.throws(() => execFileSync("bash", [installer], { env, stdio: "pipe" }), /Previous collectors install preserved at/)
  const entries = fs.readdirSync(data)
  assert.equal(entries.length, 1)
  assert.match(entries[0], /^\.agent-usage-plus-collectors\.old\./)
  assert.equal(fs.readFileSync(path.join(data, entries[0], "package", "previous"), "utf8"), "previous contents\n")
})

test("transcript-cost install changes nothing when any target is refused", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-install-cost-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bin = path.join(root, "omarchy-bin")
  fs.mkdirSync(bin)
  const claude = path.join(bin, "omarchy-agent-usage-claude")
  fs.writeFileSync(claude, "#!/bin/sh\n")
  fs.symlinkSync("/usr/bin/true", path.join(bin, "omarchy-agent-usage-codex"))
  const env = { ...process.env, XDG_DATA_HOME: path.join(root, "data"), XDG_BIN_HOME: path.join(root, "ub") }
  assert.throws(() => execFileSync("bash", [installer, "--omarchy-bin", bin, "--with-transcript-cost", "--codex-cli-compat"], { env, stdio: "pipe" }))
  assert.equal(fs.lstatSync(claude).isSymbolicLink(), false)
  assert.equal(fs.existsSync(path.join(bin, "agent-usage-plus-base-claude")), false)
  assert.equal(fs.existsSync(path.join(bin, "omarchy-agent-usage-kimi")), false)
  assert.equal(fs.existsSync(path.join(root, "ub")), false)
  assert.equal(fs.existsSync(path.join(root, "data")), false)
})

test("plugin updater adds Devin without running every bundled collector", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-plugin-updater-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = path.join(root, "base-updater")
  const bundled = path.join(root, "bundled-runner")
  const calls = path.join(root, "calls")
  executable(base, `printf 'base:%s\n' "$*" >>"${calls}"`)
  executable(bundled, `printf 'bundled:%s\n' "$*" >>"${calls}"`)

  execFileSync("bash", [pluginUpdater, "--force", "devin", "--except", "kimi"], {
    env: {
      ...process.env,
      AGENT_USAGE_PLUS_BASE_UPDATER: base,
      AGENT_USAGE_PLUS_BUNDLED_RUNNER: bundled,
    },
  })

  const lines = fs.readFileSync(calls, "utf8").trim().split("\n")
  assert.ok(lines.includes("bundled:update --force devin"))
  const baseCall = lines.find(line => line.startsWith("base:"))
  assert.equal(baseCall, "base:--force devin --except kimi --except devin --except agy")
})

test("plugin updater adds agy without running every bundled collector", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-plugin-updater-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = path.join(root, "base-updater")
  const bundled = path.join(root, "bundled-runner")
  const calls = path.join(root, "calls")
  executable(base, `printf 'base:%s\n' "$*" >>"${calls}"`)
  executable(bundled, `printf 'bundled:%s\n' "$*" >>"${calls}"`)

  execFileSync("bash", [pluginUpdater, "--force", "agy", "--except", "kimi"], {
    env: {
      ...process.env,
      AGENT_USAGE_PLUS_BASE_UPDATER: base,
      AGENT_USAGE_PLUS_BUNDLED_RUNNER: bundled,
    },
  })

  const lines = fs.readFileSync(calls, "utf8").trim().split("\n")
  assert.ok(lines.includes("bundled:update --force agy"))
  const baseCall = lines.find(line => line.startsWith("base:"))
  assert.equal(baseCall, "base:--force agy --except kimi --except devin --except agy")
})

test("plugin updater deduplicates repeated provider arguments", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-plugin-updater-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = path.join(root, "base-updater")
  const bundled = path.join(root, "bundled-runner")
  const calls = path.join(root, "calls")
  executable(base, `printf 'base:%s\n' "$*" >>"${calls}"`)
  executable(bundled, `printf 'bundled:%s\n' "$*" >>"${calls}"`)

  execFileSync("bash", [pluginUpdater, "devin", "devin", "agy", "agy"], {
    env: {
      ...process.env,
      AGENT_USAGE_PLUS_BASE_UPDATER: base,
      AGENT_USAGE_PLUS_BUNDLED_RUNNER: bundled,
    },
  })

  const lines = fs.readFileSync(calls, "utf8").trim().split("\n")
  assert.ok(lines.includes("bundled:update devin agy"))
})

test("plugin updater keeps account settings out of Omarchy's updater arguments", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-accounts-updater-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = path.join(root, "base-updater")
  const bundled = path.join(root, "bundled-runner")
  const calls = path.join(root, "calls")
  executable(base, `printf 'base:%s\n' "$*" >>"${calls}"`)
  executable(bundled, `printf 'bundled:%s\n' "$*" >>"${calls}"`)
  execFileSync("bash", [pluginUpdater, "--force", "--profiles-json", "{}", "claude-work"], {
    env: { ...process.env, XDG_STATE_HOME: path.join(root, "state"),
      AGENT_USAGE_PLUS_BASE_UPDATER: base, AGENT_USAGE_PLUS_BUNDLED_RUNNER: bundled },
  })
  assert.match(fs.readFileSync(calls, "utf8"), /base:--force claude-work --except devin/)
  assert.doesNotMatch(fs.readFileSync(calls, "utf8"), /profiles-json/)
})

test("plugin updater takes account settings from the environment and hides them from collectors", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-accounts-env-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = path.join(root, "base-updater")
  const bundled = path.join(root, "bundled-runner")
  const calls = path.join(root, "calls")
  executable(base, `printf 'base:%s|%s\\n' "$*" "\${AGENT_USAGE_PLUS_PROFILES_JSON-unset}" >>"${calls}"`)
  executable(bundled, `printf 'bundled:%s|%s\\n' "$*" "\${AGENT_USAGE_PLUS_PROFILES_JSON-unset}" >>"${calls}"`)
  execFileSync("bash", [pluginUpdater, "--force"], {
    env: { ...process.env, XDG_STATE_HOME: path.join(root, "state"),
      AGENT_USAGE_PLUS_PROFILES_JSON: '{"claude-secret-label":{"provider":"claude","name":"Secret Label"}}',
      AGENT_USAGE_PLUS_BASE_UPDATER: base, AGENT_USAGE_PLUS_BUNDLED_RUNNER: bundled },
  })
  const recorded = fs.readFileSync(calls, "utf8")
  assert.doesNotMatch(recorded, /Secret Label|claude-secret-label/)
  assert.match(recorded, /base:.*\|unset/)
  assert.match(recorded, /bundled:.*\|unset/)
})

test("the plugin uses its current updater even when an older companion is installed", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-e2e-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bin = path.join(root, "bin")
  const data = path.join(root, "data")
  const packaged = path.join(root, "packaged-updater")
  const codex = path.join(root, "codex-collector")
  const bundled = path.join(root, "bundled-runner")
  const calls = path.join(root, "calls")
  executable(packaged, `printf 'packaged:%s\\n' "$*" >>"${calls}"`)
  executable(codex, `printf 'codex:%s\\n' "$*" >>"${calls}"; printf '%s\\n' '{"id":"codex","ready":true,"limits":[{"percent":0.1}]}'`)
  executable(bundled, `printf 'bundled:%s\\n' "$*" >>"${calls}"`)
  const claude = path.join(root, "claude-collector")
  executable(claude, `printf 'claude:%s\\n' "$*" >>"${calls}"; printf '%s\\n' '{"id":"claude","limits":[]}'`)

  execFileSync("bash", [installer, "--codex-cli-compat"], {
    env: { ...process.env, XDG_BIN_HOME: bin, XDG_DATA_HOME: data },
  })

  executable(path.join(data, "agent-usage-plus-collectors", "bin", "omarchy-agent-usage-update"), "exit 42")

  execFileSync("bash", [pluginUpdater, "--force"], {
    env: {
      ...process.env,
      XDG_BIN_HOME: bin,
      XDG_DATA_HOME: data,
      XDG_STATE_HOME: path.join(root, "state"),
      AGENT_USAGE_PLUS_PACKAGED_UPDATER: packaged,
      AGENT_USAGE_PLUS_CODEX_COLLECTOR: codex,
      AGENT_USAGE_PLUS_BUNDLED_RUNNER: bundled,
      AGENT_USAGE_PLUS_CLAUDE_COLLECTOR: claude,
    },
  })

  const lines = fs.readFileSync(calls, "utf8").trim().split("\n")
  assert.ok(lines.includes("packaged:--except codex --except claude --force --except devin --except agy"))
  assert.ok(lines.includes("claude:--force"))
  assert.ok(lines.includes("codex:--force"))
})

function claudeHarness(args, claudeBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-claude-"))
  const packaged = path.join(root, "packaged-updater")
  const codex = path.join(root, "codex-collector")
  const claude = path.join(root, "claude-collector")
  const calls = path.join(root, "calls")
  executable(packaged, `printf 'packaged:%s\\n' "$*" >>"${calls}"`)
  executable(codex, `printf '%s\\n' '{"id":"codex","limits":[]}'`)
  executable(claude, `printf 'claude:%s\\n' "$*" >>"${calls}"; ${claudeBody}`)
  execFileSync("bash", [updater, ...args], {
    env: {
      ...process.env,
      OMARCHY_PATH: path.join(root, "no-omarchy"),
      XDG_STATE_HOME: path.join(root, "state"),
      AGENT_USAGE_PLUS_PACKAGED_UPDATER: packaged,
      AGENT_USAGE_PLUS_CODEX_COLLECTOR: codex,
      AGENT_USAGE_PLUS_CLAUDE_COLLECTOR: claude,
    },
  })
  return { root, calls: fs.readFileSync(calls, "utf8").trim().split("\n").sort(),
    record: path.join(root, "state", "omarchy", "agents", "usage", "claude.json") }
}

test("local updater publishes Claude through the free-reset reader", t => {
  const result = claudeHarness(["--force", "claude"],
    `printf '%s\\n' '{"id":"claude","limits":[],"resetCredits":{"available":1,"nextExpiresAt":""}}'`)
  t.after(() => fs.rmSync(result.root, { recursive: true, force: true }))
  assert.deepEqual(result.calls, ["claude:--force", "packaged:--except codex --except claude --force claude"])
  assert.equal(JSON.parse(fs.readFileSync(result.record)).resetCredits.available, 1)
})

test("a failing Claude reader hands Claude back to the packaged updater", t => {
  const result = claudeHarness(["--force"], "exit 3")
  t.after(() => fs.rmSync(result.root, { recursive: true, force: true }))
  assert.deepEqual(result.calls, ["claude:--force", "packaged:--except codex --except claude --force", "packaged:--force claude"])
  assert.equal(fs.existsSync(result.record), false)
})


test("an invalid Claude record leaves the packaged updater responsible for Claude", t => {
  const result = claudeHarness(["--force", "claude"], `printf '%s\n' '{"id":"other","limits":[]}'`)
  t.after(() => fs.rmSync(result.root, { recursive: true, force: true }))
  assert.ok(result.calls.includes("packaged:--force claude"))
  assert.equal(fs.existsSync(result.record), false)
})
