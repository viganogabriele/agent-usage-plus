"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")

const CostAnalytics = require("../logic/cost-analytics.js")

test("modelRows ranks model spend and adds chart shares", () => {
  const rows = CostAnalytics.modelRows({
    byModel: [
      { model: "small", usd: 2.25, tokens: 100 },
      { model: "top", usd: 7.25, tokens: 500 },
      { model: "", usd: 100, tokens: 1 },
      { model: "broken", usd: -1, tokens: 0 },
    ],
  })

  assert.deepEqual(rows.map((row) => row.model), ["top", "small", "broken"])
  assert.equal(rows[0].usd, 7.25)
  assert.equal(rows[0].share, 7.25 / 9.5)
  assert.equal(rows[2].usd, 0)
})

test("dailyRows sorts dates, drops blank labels, and combines duplicate days", () => {
  const rows = CostAnalytics.dailyRows({
    byDay: [
      { date: "2026-08-30", usd: 1.5 },
      { date: "2026-08-28", usd: 0.5 },
      { date: "2026-08-28", usd: 0.25 },
      { date: "", usd: 100 },
      { date: "2026-08-29", usd: -1 },
    ],
  })

  assert.deepEqual(rows, [
    { date: "2026-08-28", usd: 0.75 },
    { date: "2026-08-29", usd: 0 },
    { date: "2026-08-30", usd: 1.5 },
  ])
})

test("summary exposes useful totals, active-day average, peak, and price coverage", () => {
  const result = CostAnalytics.summary({
    estimateUsd: 10,
    pricedTokens: 900,
    unpricedTokens: 100,
    byModel: [{ model: "top", usd: 10, tokens: 900 }],
    byDay: [
      { date: "2026-08-28", usd: 0.75 },
      { date: "2026-08-29", usd: 0 },
      { date: "2026-08-30", usd: 1.5 },
    ],
  })

  assert.equal(result.totalUsd, 10)
  assert.equal(result.dailyTotalUsd, 2.25)
  assert.equal(result.dailyPeakUsd, 1.5)
  assert.equal(result.dailyActiveDays, 2)
  assert.equal(result.averageDailyUsd, 1.125)
  assert.equal(result.coverage, 0.9)
  assert.equal(result.totalTokens, 1000)
  assert.equal(result.topModel, "top")
})

test("summary derives avg daily from recorded active days when byDay is unavailable", () => {
  const result = CostAnalytics.summary({
    estimateUsd: 12,
    byModel: [{ model: "top", usd: 12, tokens: 1200 }],
    byDay: [],
  }, { activeDays: 4 })

  assert.equal(result.averageDailyUsd, 3)
  assert.equal(result.averageDailyDays, 4)
  assert.equal(result.dailySource, "recorded-days")
  assert.equal(result.hasDailyAverage, true)
})

test("providerRows keeps every provider and separates plan usage from API estimates", () => {
  const rows = CostAnalytics.providerRows([
    {
      providerId: "claude",
      providerName: "Claude",
      limits: [{ title: "Session", percent: 0.61 }],
      cost: { estimateUsd: 10, incomplete: false },
    },
    {
      providerId: "codex",
      providerName: "Codex",
      limits: [{ title: "Weekly", percent: 0.27 }],
      cost: null,
    },
    {
      providerId: "gemini",
      providerName: "Gemini",
      balance: { remaining: 8.5, funded: 10, spent: 1.5, currency: "USD" },
      cost: { estimateUsd: 2, incomplete: true },
    },
  ])

  assert.deepEqual(rows.map((row) => row.providerId), ["claude", "codex", "gemini"])
  assert.equal(rows[0].share, 10 / 12)
  assert.equal(rows[0].subscriptionPercent, 0.61)
  assert.equal(rows[1].hasCost, false)
  assert.equal(rows[1].subscriptionPercent, 0.27)
  assert.equal(rows[2].balanceRemaining, 8.5)
  assert.ok(Math.abs(rows[2].balanceUsedPercent - 0.15) < 1e-9)
  assert.equal(rows[2].incomplete, true)
})

test("providerRows reports usageKind 'none' for a cost-only provider with no limits or balance", () => {
  const rows = CostAnalytics.providerRows([
    {
      providerId: "openrouter",
      providerName: "OpenRouter",
      cost: { estimateUsd: 4.2, incomplete: false },
    },
  ])

  assert.equal(rows[0].usageKind, "none")
  assert.equal(rows[0].usageTitle, "Usage")
  assert.equal(rows[0].usagePercent, -1)
  assert.equal(rows[0].hasCost, true)
  assert.equal(rows[0].estimateUsd, 4.2)
})

test("periodSummary slices byDay into today, week, month, custom, and all-time windows", () => {
  const now = new Date(2026, 11, 8, 12, 0, 0) // Tue 2026-12-08
  const cost = {
    estimateUsd: 250,
    period: "All time",
    byModel: [{ model: "claude-sonnet-5", usd: 250, tokens: 10000 }],
    byDay: [
      { date: "2026-11-28", usd: 20 },
      { date: "2026-12-01", usd: 15 },
      { date: "2026-12-06", usd: 10 }, // Sunday (previous week)
      { date: "2026-12-07", usd: 30 }, // Monday (this week)
      { date: "2026-12-08", usd: 45 }, // Tuesday (today)
    ],
  }

  const today = CostAnalytics.periodSummary(cost, null, "today", { now })
  assert.equal(today.hasPeriodData, true)
  assert.equal(today.totalUsd, 45)
  assert.equal(today.days.length, 1)
  assert.equal(today.spanDays, 1)

  const week = CostAnalytics.periodSummary(cost, null, "week", { now })
  assert.equal(week.totalUsd, 75) // Dec 7 + Dec 8
  assert.equal(week.days.length, 2)
  assert.equal(week.spanDays, 2) // Mon + Tue

  const month = CostAnalytics.periodSummary(cost, null, "month", { now })
  assert.equal(month.totalUsd, 100) // Dec 1 + 6 + 7 + 8
  assert.equal(month.days.length, 4)
  assert.equal(month.spanDays, 8)
  assert.equal(month.daysInMonth, 31)
  assert.ok(Math.abs(month.projectedMonthUsd - (100 / 8) * 31) < 1e-9)

  const custom = CostAnalytics.periodSummary(cost, null, "custom", {
    now,
    startDate: "2026-11-28",
    endDate: "2026-12-06",
  })
  assert.equal(custom.totalUsd, 45)
  assert.equal(custom.days.length, 3)
  assert.equal(custom.spanDays, 9)

  const all = CostAnalytics.periodSummary(cost, null, "all", { now })
  assert.equal(all.totalUsd, 250)
  assert.equal(all.days.length, 5)
  assert.equal(all.periodLabel, "All time")
})

test("periodSummary reports hasPeriodData false when byDay is unavailable for sub-periods", () => {
  const now = new Date(2026, 11, 8, 12, 0, 0)
  const cost = { estimateUsd: 40, period: "30d", byModel: [], byDay: [] }

  const month = CostAnalytics.periodSummary(cost, { activeDays: 5 }, "month", { now })
  assert.equal(month.hasPeriodData, false)
  assert.equal(month.totalUsd, 0)

  const all = CostAnalytics.periodSummary(cost, { activeDays: 5 }, "all", { now })
  assert.equal(all.hasPeriodData, true)
  assert.equal(all.totalUsd, 40)
})

test("suggestedMonthlyPrice returns tier-aware defaults for subscription providers", () => {
  assert.deepEqual(
    CostAnalytics.suggestedMonthlyPrice({ providerId: "claude--work", brand: "claude", tierLabel: "Max 5x" }),
    { priceUsd: 100, planLabel: "Claude Max" }
  )
  assert.deepEqual(
    CostAnalytics.suggestedMonthlyPrice({ providerId: "claude", tierLabel: "Pro" }),
    { priceUsd: 20, planLabel: "Claude Pro" }
  )
  assert.deepEqual(
    CostAnalytics.suggestedMonthlyPrice({ providerId: "opencode-go" }),
    { priceUsd: 20, planLabel: "OpenCode Go" }
  )
  assert.equal(
    CostAnalytics.suggestedMonthlyPrice({ providerId: "openrouter" }),
    null
  )
})

test("subscriptionValue calculates net difference, recovery %, proration, and month-end projection", () => {
  const ahead = CostAnalytics.subscriptionValue({
    periodId: "month",
    totalUsd: 183.42,
    spanDays: 15,
    daysInMonth: 30,
    projectedMonthUsd: 366.84,
  }, 100)

  assert.equal(ahead.hasPrice, true)
  assert.equal(ahead.isProrated, false)
  assert.equal(ahead.periodPriceUsd, 100)
  assert.ok(Math.abs(ahead.differenceUsd - 83.42) < 1e-9)
  assert.ok(Math.abs(ahead.recoveredPercent - 1.8342) < 1e-9)
  assert.equal(ahead.worthIt, true)
  assert.equal(ahead.verdict, "ahead")
  assert.ok(Math.abs(ahead.projectedDifferenceUsd - 266.84) < 1e-9)

  const behind = CostAnalytics.subscriptionValue({
    periodId: "month",
    totalUsd: 6.80,
    spanDays: 15,
    daysInMonth: 30,
    projectedMonthUsd: 13.60,
  }, 20)

  assert.equal(behind.worthIt, false)
  assert.equal(behind.verdict, "behind")
  assert.ok(Math.abs(behind.differenceUsd - (-13.20)) < 1e-9)
  assert.ok(Math.abs(behind.recoveredPercent - 0.34) < 1e-9)

  const prorated = CostAnalytics.subscriptionValue({
    periodId: "week",
    totalUsd: 30,
    spanDays: 7,
    daysInMonth: 30,
    projectedMonthUsd: 120,
  }, 100)

  assert.equal(prorated.isProrated, true)
  assert.ok(Math.abs(prorated.periodPriceUsd - (100 * 7 / 30)) < 1e-9)
  assert.equal(prorated.worthIt, true)

  const unset = CostAnalytics.subscriptionValue({ periodId: "month", totalUsd: 50 }, -1)
  assert.equal(unset.hasPrice, false)
  assert.equal(unset.verdict, "no-price")
})

test("allProviderProjectRows combines projects across providers with shares, models, and recentDays", () => {
  const rows = CostAnalytics.allProviderProjectRows([
    {
      providerId: "claude",
      providerName: "Claude",
      projectUsage: [
        {
          project: "agent-usage-plus",
          tokens: 1000,
          estimateUsd: 2.5,
          byModel: { "claude-sonnet-5": { inputTokens: 800, outputTokens: 200 } },
          recentDays: [{ date: "2026-12-08", tokens: 1000 }],
        },
      ],
    },
    {
      providerId: "codex",
      providerName: "Codex",
      projectUsage: [
        {
          project: "agent-usage-plus",
          tokens: 500,
          estimateUsd: 1.5,
          byModel: { "gpt-6.2-astra": { inputTokens: 500 } },
          recentDays: [{ date: "2026-12-08", tokens: 500 }],
        },
        {
          project: "other-repo",
          tokens: 500,
          estimateUsd: 1.0,
          byModel: { "gpt-6.2-astra": { inputTokens: 500 } },
          recentDays: [{ date: "2026-12-07", tokens: 500 }],
        },
      ],
    },
  ])

  assert.equal(rows.length, 2)
  assert.equal(rows[0].project, "agent-usage-plus")
  assert.equal(rows[0].tokens, 1500)
  assert.equal(rows[0].estimateUsd, 4.0)
  assert.equal(rows[0].share, 1500 / 2000)
  assert.equal(rows[0].usdShare, 4.0 / 5.0)
  assert.equal(rows[0].providers.length, 2)
  assert.equal(rows[0].models.length, 2)
  assert.deepEqual(rows[0].recentDays, [{ date: "2026-12-08", tokens: 1500 }])
})
