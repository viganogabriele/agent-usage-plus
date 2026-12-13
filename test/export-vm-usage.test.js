"use strict"

const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const test = require("node:test")
const Aggregate = require("../logic/aggregate.js")

test("VM export publishes only aggregate usage and preserves the previous snapshot on failure", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "usage-vm-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, "ccusage"), `#!${process.execPath}
const [provider, mode, ...args] = process.argv.slice(2)
if (mode !== "daily" || !args.includes("--offline") || !args.includes("--no-cost")) process.exit(1)
if (provider === process.env.FAIL_PROVIDER) process.exit(1)
const date = args[args.indexOf("--until") + 1].replace(/^(....)(..)(..)$/, "$1-$2-$3")
const row = { totalTokens: provider === "claude" ? 300 : 500, privateField: "never exported" }
row[provider === "claude" ? "date" : "period"] = date
console.log(JSON.stringify({ daily: [row] }))
`, { mode: 0o700 })
  const exporter = join(__dirname, "../scripts/export-vm-usage")
  const run = (failProvider) => spawnSync(process.execPath, [exporter, dir, "dev"], {
    encoding: "utf8",
    env: { ...process.env, TZ: "UTC", PATH: `${dir}:${process.env.PATH}`, FAIL_PROVIDER: failProvider }
  })
  const ok = run("")
  assert.equal(ok.status, 0, ok.stderr)
  const path = join(dir, "vm-dev.json")
  const raw = readFileSync(path, "utf8")
  const vm = JSON.parse(raw)
  assert.equal(vm.providers.claude.hasPromptStats, false)
  assert.equal(vm.providers.codex.todayTotalTokens, 500)
  assert.doesNotMatch(raw, /privateField|never exported/)

  const desktop = { deviceId: "desktop", providers: { codex: { todayTotalTokens: 25 } } }
  assert.equal(Aggregate.aggregateSnapshots([desktop, vm], 50, vm.usageDate).providers.codex.todayTotalTokens, 525)
  const later = Aggregate.aggregateSnapshots([desktop, vm], 50, "2099-01-01").providers.codex
  assert.equal(later.todayTotalTokens, 25)
  assert.deepEqual(later.recentDays, [{ date: vm.usageDate, messageCount: 500 }])

  assert.equal(run("codex").status, 1)
  assert.equal(readFileSync(path, "utf8"), raw)
  assert.deepEqual(readdirSync(dir).sort(), ["ccusage", "vm-dev.json"])
})
