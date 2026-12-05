"use strict"
const test = require("node:test")
const assert = require("node:assert/strict")
const Accounts = require("../logic/accounts.js")

test("existing account directories survive settings and select the same CLI home", () => {
  const profiles = Accounts.normalizeProfiles({
    "codex-personal": { provider: "codex", name: "Personal", path: "~/.codex-t3/personal" }
  })
  assert.equal(profiles["codex-personal"].path, "~/.codex-t3/personal")
  const command = Accounts.commandForProfile("codex-personal", "codex", "/tmp/data", false,
    profiles["codex-personal"].path, "/home/user")
  assert.match(command, /export CODEX_HOME='\/home\/user\/\.codex-t3\/personal'\nexec codex$/)
})

test("profiles retain only named Claude and Codex accounts with safe ids", () => {
  assert.deepEqual(Accounts.normalizeProfiles({
    "claude-work": { provider: "claude", name: " Work " },
    "codex-home": { provider: "codex", name: "Personal" },
    "claude-../oops": { provider: "claude", name: "Bad" },
    "codex-wrong": { provider: "claude", name: "Wrong" }
  }), {
    "claude-work": { provider: "claude", name: "Work" },
    "codex-home": { provider: "codex", name: "Personal" }
  })
})

test("new profile ids are opaque, unique and filename safe", () => {
  const id = Accounts.nextProfileId("claude", "Work account", {})
  assert.match(id, /^claude-[0-9a-f]{10}$/)
  assert.ok(!id.includes("work"))
  const zeros = () => 0
  assert.equal(Accounts.nextProfileId("claude", "Work", {}, zeros), "claude-0000000000")
  let n = 0
  const seq = () => (n++ < 10 ? 0 : 0.5)
  assert.equal(Accounts.nextProfileId("claude", "Work", { "claude-0000000000": {} }, seq), "claude-8888888888")
  assert.equal(Accounts.nextProfileId("gemini", "Work", {}), "")
  assert.equal(Accounts.nextProfileId("claude", "  ", {}), "")
  assert.deepEqual(Accounts.normalizeProfiles({ [id]: { provider: "claude", name: "Work" } }), { [id]: { provider: "claude", name: "Work" } })
})

test("profile store round-trips and fails closed", () => {
  const profiles = { "codex-0123456789": { provider: "codex", name: "Work", path: "/a/b" } }
  assert.deepEqual(Accounts.parseProfileStore(Accounts.serializeProfileStore(profiles)), profiles)
  assert.deepEqual(Accounts.parseProfileStore(""), {})
  assert.deepEqual(Accounts.parseProfileStore("{not json"), {})
  assert.deepEqual(Accounts.parseProfileStore("x".repeat(Accounts.MAX_PROFILE_STORE_BYTES + 1)), {})
})

test("profile commands select the matching CLI directory without interpolating labels", () => {
  const path = "/home/user's/data"
  assert.match(Accounts.commandForProfile("claude-work", "claude", path, false),
    /export CLAUDE_CONFIG_DIR='\/home\/user'\\''s\/data\/agent-usage-plus-accounts\/claude-work\/claude'\nexec claude$/)
  assert.match(Accounts.commandForProfile("claude-work", "claude", path, false), /^unset [^\n]*ANTHROPIC_API_KEY/)
  assert.match(Accounts.commandForProfile("codex-work", "codex", path, true), /codex login -c cli_auth_credentials_store=file$/)
  assert.equal(Accounts.commandForProfile("codex-work", "claude", path, false), "")
  assert.equal(Accounts.commandForProfile("claude-$(whoami)", "claude", path, false), "")
})

test("account drafts merge with unrelated live changes and keep discovery ids stable", () => {
  const current = {
    "claude-work": { provider: "claude", name: "Work" },
    "codex-first": { provider: "codex", name: "First", path: "/accounts/first" }
  }
  const imported = { provider: "codex", name: "_Work", path: "/accounts/second" }
  let n = 0
  const counter = () => ((n++ % 10) === 9 ? (Math.floor(n / 10) % 16) / 16 : 0)
  const added = Accounts.newProfiles(current, [current["codex-first"], imported, imported,
    { provider: "claude", name: "仕事" }, { provider: "codex", name: "_Work" }], counter)
  assert.equal(Object.keys(added).length, 3)
  for (const id of Object.keys(added)) assert.match(id, /^(claude|codex)-[0-9a-f]{10}$/)
  assert.deepEqual(Object.values(added).map((p) => p.name), ["_Work", "仕事", "_Work"])
  assert.deepEqual(Accounts.normalizeProfiles(added), added)
  const edits = { ...added, "codex-first": null }
  const external = { provider: "claude", name: "Lab" }
  const merged = Accounts.applyEdits({ ...current, "claude-lab": external }, edits)
  assert.deepEqual(merged, { "claude-work": current["claude-work"], "claude-lab": external, ...added })
  assert.equal(current["codex-first"].name, "First")
  assert.deepEqual(Accounts.newProfiles(merged, [imported]), {})
})

test("launch account falls back to default for removed, missing and foreign profiles", () => {
  const profiles = { "codex-work": { provider: "codex", name: "Work" } }
  const selected = { codex: "codex-work", claude: "codex-work" }
  assert.equal(Accounts.activeId("codex", profiles, {}), "codex")
  assert.equal(Accounts.activeId("codex", profiles, selected), "codex-work")
  assert.equal(Accounts.activeId("claude", profiles, selected), "claude")
  assert.equal(Accounts.activeId("codex", Accounts.applyEdits(profiles, { "codex-work": null }), selected), "codex")
})

test("launch scripts keep ids and CLI paths out of the terminal command line", () => {
  const command = Accounts.commandForProfile("claude-work", "claude", "/d", false, "/home/u/.claude-work", "/home/u")
  const script = Accounts.launchScript(command)
  assert.match(script, /^rm -f -- "\$0"\nunset /)
  assert.match(script, /export CLAUDE_CONFIG_DIR='\/home\/u\/\.claude-work'\nexec claude\n$/)
  // The only exec'd argv is the CLI itself: no env wrapper carrying the path.
  assert.ok(!/exec env/.test(script))
  assert.equal(Accounts.launchScript(""), "")
  const invocation = Accounts.launchInvocation("/run/user/1000/agent-usage-plus-launch.aB3xYz")
  assert.equal(invocation, "bash /run/user/1000/agent-usage-plus-launch.aB3xYz")
  assert.ok(!invocation.includes("claude-work"))
  assert.equal(Accounts.launchInvocation("/tmp/x; rm -rf ~"), "")
  assert.equal(Accounts.launchInvocation(""), "")
})

test("legacy label-derived ids are re-keyed with every id-keyed setting", () => {
  const profiles = {
    "claude-acme-work": { provider: "claude", name: "Acme work" },
    "codex-0123456789": { provider: "codex", name: "Already opaque" }
  }
  const plan = Accounts.legacyRekeyPlan(profiles)
  assert.deepEqual(Object.keys(plan), ["claude-acme-work"])
  assert.match(plan["claude-acme-work"], /^claude-[0-9a-f]{10}$/)
  const next = plan["claude-acme-work"]
  assert.deepEqual(Object.keys(Accounts.remapKeys(profiles, plan)), [next, "codex-0123456789"])
  assert.deepEqual(Accounts.remapValues({ claude: "claude-acme-work", codex: "codex" }, plan), { claude: next, codex: "codex" })
  assert.deepEqual(Accounts.remapList(["claude", "claude-acme-work"], plan), ["claude", next])
  assert.deepEqual(Accounts.legacyRekeyPlan(Accounts.remapKeys(profiles, plan)), {})
})

test("account directory rename script takes its data only from the environment", () => {
  const { execFileSync } = require("node:child_process")
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path")
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-rekey-"))
  try {
    fs.mkdirSync(path.join(root, "claude-acme-work", "claude"), { recursive: true })
    const run = (plan) => execFileSync("python3", ["-c", Accounts.RENAME_ACCOUNT_DIRS],
      { env: { ...process.env, AGENT_USAGE_PLUS_RENAMES: JSON.stringify({ root, plan }) }, stdio: "pipe" })
    run({ "claude-acme-work": "claude-00000000aa", "codex-missing": "codex-00000000bb" })
    assert.ok(fs.existsSync(path.join(root, "claude-00000000aa", "claude")))
    assert.ok(!fs.existsSync(path.join(root, "claude-acme-work")))
    fs.mkdirSync(path.join(root, "claude-x"))
    assert.throws(() => run({ "claude-x": "claude-00000000aa" }))
    assert.ok(fs.existsSync(path.join(root, "claude-x")))
    assert.ok(!Accounts.RENAME_ACCOUNT_DIRS.includes("acme"))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
