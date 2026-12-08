// Pure, display-ready summaries for the optional API-rate cost data.
//
// Collectors already validate the cost contract before it reaches QML, but
// this module keeps chart preparation defensive and testable: no UI code has
// to sort untrusted rows, divide by zero, or guess what an empty breakdown
// means.

function nonnegative(value) {
  var number = Number(value)
  return isFinite(number) && number >= 0 ? number : 0
}

function boundedPercent(value) {
  var number = Number(value)
  return isFinite(number) && number >= 0 ? Math.min(1, number) : -1
}

function boundedDayCount(value) {
  var number = Number(value)
  return isFinite(number) && number > 0 ? Math.min(100000, Math.floor(number)) : 0
}

function tokenTotal(cost) {
  var accounted = nonnegative(cost && cost.pricedTokens) + nonnegative(cost && cost.unpricedTokens)
  if (accounted > 0) return accounted
  var rows = cost && Array.isArray(cost.byModel) ? cost.byModel : []
  var total = 0
  for (var i = 0; i < rows.length; i++) total += nonnegative(rows[i] && rows[i].tokens)
  return total
}

function recordedDayCount(cost, provider) {
  var declared = boundedDayCount(cost && cost.activeDays)
  if (declared > 0) return declared

  declared = boundedDayCount(provider && provider.activeDays)
  if (declared > 0) return declared

  var recent = provider && Array.isArray(provider.recentDays) ? provider.recentDays : []
  var active = 0
  for (var i = 0; i < recent.length; i++) {
    if (nonnegative(recent[i] && recent[i].messageCount) > 0) active++
  }
  return active
}

function coverageFor(cost) {
  if (!cost || typeof cost !== "object") return -1
  var priced = nonnegative(cost.pricedTokens)
  var unpriced = nonnegative(cost.unpricedTokens)
  var total = priced + unpriced
  return total > 0 ? priced / total : -1
}

function modelRows(cost) {
  var input = cost && Array.isArray(cost.byModel) ? cost.byModel : []
  var rows = []
  for (var i = 0; i < input.length; i++) {
    var entry = input[i] || {}
    var model = String(entry.model || "")
    if (model === "") continue
    rows.push({
      model: model,
      usd: nonnegative(entry.usd),
      tokens: nonnegative(entry.tokens)
    })
  }

  rows.sort(function(a, b) {
    if (b.usd !== a.usd) return b.usd - a.usd
    if (b.tokens !== a.tokens) return b.tokens - a.tokens
    return a.model < b.model ? -1 : (a.model > b.model ? 1 : 0)
  })

  var total = 0
  for (var j = 0; j < rows.length; j++) total += rows[j].usd
  for (var k = 0; k < rows.length; k++) rows[k].share = total > 0 ? rows[k].usd / total : 0
  return rows
}

function dailyRows(cost) {
  var input = cost && Array.isArray(cost.byDay) ? cost.byDay : []
  var rows = []
  for (var i = 0; i < input.length; i++) {
    var entry = input[i] || {}
    var date = String(entry.date || "")
    if (date === "") continue
    var existing = -1
    for (var j = 0; j < rows.length; j++) {
      if (rows[j].date === date) {
        existing = j
        break
      }
    }
    if (existing >= 0) rows[existing].usd += nonnegative(entry.usd)
    else rows.push({ date: date, usd: nonnegative(entry.usd) })
  }

  rows.sort(function(a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0) })
  return rows
}

function summary(cost, provider) {
  var models = modelRows(cost)
  var days = dailyRows(cost)
  var dailyTotalUsd = 0
  var dailyPeakUsd = 0
  var dailyActiveDays = 0
  for (var i = 0; i < days.length; i++) {
    dailyTotalUsd += days[i].usd
    dailyPeakUsd = Math.max(dailyPeakUsd, days[i].usd)
    if (days[i].usd > 0) dailyActiveDays++
  }

  var totalUsd = nonnegative(cost && cost.estimateUsd)
  var recordedDays = recordedDayCount(cost, provider)
  var hasReportedDailyAverage = dailyActiveDays > 0
  var averageDailyUsd = hasReportedDailyAverage
    ? dailyTotalUsd / dailyActiveDays
    : (totalUsd > 0 && recordedDays > 0 ? totalUsd / recordedDays : 0)

  return {
    totalUsd: totalUsd,
    period: String(cost && cost.period || ""),
    models: models,
    days: days,
    // With no byDay matrix, this is the aggregate total used for the
    // recorded-day average, not a claim that every individual day cost the
    // same amount.
    dailyTotalUsd: hasReportedDailyAverage ? dailyTotalUsd : totalUsd,
    dailyPeakUsd: dailyPeakUsd,
    dailyActiveDays: hasReportedDailyAverage ? dailyActiveDays : recordedDays,
    averageDailyUsd: averageDailyUsd,
    averageDailyDays: hasReportedDailyAverage ? dailyActiveDays : recordedDays,
    dailySource: hasReportedDailyAverage ? "reported" : (recordedDays > 0 ? "recorded-days" : "none"),
    hasDailyAverage: hasReportedDailyAverage || (totalUsd > 0 && recordedDays > 0),
    totalTokens: tokenTotal(cost),
    coverage: coverageFor(cost),
    topModel: models.length > 0 ? models[0].model : ""
  }
}

function primaryLimit(provider) {
  var limits = provider && Array.isArray(provider.limits) ? provider.limits : []
  var first = null
  var session = null
  for (var i = 0; i < limits.length; i++) {
    var entry = limits[i] || {}
    var percent = boundedPercent(entry.percent)
    if (percent < 0) continue
    var candidate = {
      percent: percent,
      title: String(entry.title || entry.label || "Limit"),
      resetAt: String(entry.resetsAt || "")
    }
    if (!first) first = candidate
    var title = candidate.title.toLowerCase()
    if (!session && (title === "session" || title.indexOf("session") >= 0)) session = candidate
  }
  return session || first
}

function balanceInfo(provider) {
  var balance = provider && provider.balance
  if (!balance || typeof balance !== "object") return null
  var remaining = Number(balance.remaining)
  if (!isFinite(remaining) || remaining < 0) return null
  var funded = nonnegative(balance.funded)
  return {
    remaining: remaining,
    funded: funded,
    spent: nonnegative(balance.spent),
    currency: String(balance.currency || "USD"),
    usedPercent: funded > 0 ? Math.max(0, Math.min(1, 1 - remaining / funded)) : -1,
    estimated: balance.estimated === true
  }
}

function providerRows(providers) {
  var list = Array.isArray(providers) ? providers : []
  var rows = []
  var total = 0
  for (var i = 0; i < list.length; i++) {
    var provider = list[i] || {}
    var cost = provider.cost
    var estimate = Number(cost && cost.estimateUsd)
    var hasCost = !!cost && typeof cost === "object" && isFinite(estimate) && estimate >= 0
    var limit = primaryLimit(provider)
    var balance = balanceInfo(provider)
    estimate = hasCost ? nonnegative(estimate) : -1
    rows.push({
      providerId: String(provider.providerId || ""),
      providerName: String(provider.providerName || provider.providerId || "Provider"),
      hasCost: hasCost,
      estimateUsd: estimate,
      incomplete: hasCost && cost.incomplete === true,
      period: hasCost ? String(cost.period || "") : "",
      coverage: hasCost ? coverageFor(cost) : -1,
      usageKind: limit ? "subscription" : (balance ? "api-credit" : "none"),
      usageTitle: limit ? limit.title : (balance ? "API credit" : "Usage"),
      usagePercent: limit ? limit.percent : (balance ? balance.usedPercent : -1),
      subscriptionPercent: limit ? limit.percent : -1,
      subscriptionTitle: limit ? limit.title : "",
      subscriptionResetAt: limit ? limit.resetAt : "",
      balanceRemaining: balance ? balance.remaining : -1,
      balanceFunded: balance ? balance.funded : 0,
      balanceSpent: balance ? balance.spent : 0,
      balanceCurrency: balance ? balance.currency : "USD",
      balanceUsedPercent: balance ? balance.usedPercent : -1,
      balanceEstimated: balance ? balance.estimated : false,
      recordedDays: recordedDayCount(cost, provider),
      statusText: String(provider.usageStatusText || "")
    })
    if (hasCost) total += estimate
  }

  for (var j = 0; j < rows.length; j++) {
    rows[j].share = total > 0 && rows[j].hasCost ? rows[j].estimateUsd / total : 0
  }
  return rows
}

var PERIOD_OPTIONS = [
  { value: "today", label: "Today", tip: "Today's API-equivalent usage" },
  { value: "week", label: "Week", tip: "Current week (Mon–today)" },
  { value: "month", label: "Month", tip: "Current calendar month" },
  { value: "all", label: "All", tip: "Full collector period" },
  { value: "custom", label: "Custom", tip: "Custom range from daily history" }
]

function pad2(n) {
  return n < 10 ? "0" + n : String(n)
}

function formatIsoDate(date) {
  return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate())
}

function parseIsoDate(str) {
  var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || "").trim())
  if (!match) return null
  var d = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return isNaN(d.getTime()) ? null : d
}

function daysInMonthFor(date) {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()
}

function inclusiveDaysBetween(startIso, endIso) {
  var s = parseIsoDate(startIso)
  var e = parseIsoDate(endIso)
  if (!s || !e) return 1
  var diff = Math.round((e.getTime() - s.getTime()) / 86400000) + 1
  return diff > 0 ? diff : 1
}

function periodBounds(periodId, days, nowDate, customStart, customEnd) {
  var now = nowDate instanceof Date && !isNaN(nowDate.getTime()) ? nowDate : new Date()
  var todayIso = formatIsoDate(now)
  var daysInMonth = daysInMonthFor(now)

  if (periodId === "today") {
    return { startDate: todayIso, endDate: todayIso, spanDays: 1, daysInMonth: daysInMonth }
  }
  if (periodId === "week") {
    var offset = (now.getDay() + 6) % 7
    var monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset)
    return { startDate: formatIsoDate(monday), endDate: todayIso, spanDays: offset + 1, daysInMonth: daysInMonth }
  }
  if (periodId === "month") {
    var monthStart = now.getFullYear() + "-" + pad2(now.getMonth() + 1) + "-01"
    return { startDate: monthStart, endDate: todayIso, spanDays: Math.max(1, now.getDate()), daysInMonth: daysInMonth }
  }
  if (periodId === "custom") {
    var first = days.length > 0 ? days[0].date : todayIso
    var last = days.length > 0 ? days[days.length - 1].date : todayIso
    var s = String(customStart || "")
    var e = String(customEnd || "")
    if (!parseIsoDate(s) || s < first) s = first
    if (!parseIsoDate(e) || e > last) e = last
    if (s > e) {
      var tmp = s
      s = e
      e = tmp
    }
    return { startDate: s, endDate: e, spanDays: inclusiveDaysBetween(s, e), daysInMonth: daysInMonth }
  }
  return {
    startDate: days.length > 0 ? days[0].date : "",
    endDate: days.length > 0 ? days[days.length - 1].date : "",
    spanDays: days.length,
    daysInMonth: daysInMonth
  }
}

function periodSummary(cost, provider, periodId, options) {
  var opts = options || {}
  var now = opts.now instanceof Date && !isNaN(opts.now.getTime()) ? opts.now : new Date()
  var mode = String(periodId || "all")
  var base = summary(cost, provider)
  var daysInMonth = daysInMonthFor(now)
  var monthPrefix = now.getFullYear() + "-" + pad2(now.getMonth() + 1) + "-"
  var monthToDateUsd = 0
  for (var m = 0; m < base.days.length; m++) {
    if (base.days[m].date.indexOf(monthPrefix) === 0) monthToDateUsd += base.days[m].usd
  }
  var dayOfMonth = Math.max(1, now.getDate())
  var projectedMonthUsd = monthToDateUsd > 0
    ? (monthToDateUsd / dayOfMonth) * daysInMonth
    : (base.hasDailyAverage ? base.averageDailyUsd * daysInMonth : -1)

  if (mode === "all" || (mode !== "today" && mode !== "week" && mode !== "month" && mode !== "custom")) {
    return {
      periodId: "all",
      periodLabel: base.period || "All time",
      hasData: !!cost && typeof cost === "object" && isFinite(Number(cost.estimateUsd)) && Number(cost.estimateUsd) >= 0,
      hasPeriodData: true,
      totalUsd: base.totalUsd,
      days: base.days,
      dailyPeakUsd: base.dailyPeakUsd,
      dailyActiveDays: base.dailyActiveDays,
      averageDailyUsd: base.averageDailyUsd,
      hasDailyAverage: base.hasDailyAverage,
      spanDays: base.dailyActiveDays,
      daysInMonth: daysInMonth,
      projectedMonthUsd: projectedMonthUsd,
      models: base.models,
      coverage: base.coverage,
      totalTokens: base.totalTokens,
      startDate: base.days.length > 0 ? base.days[0].date : "",
      endDate: base.days.length > 0 ? base.days[base.days.length - 1].date : ""
    }
  }

  var bounds = periodBounds(mode, base.days, now, opts.startDate, opts.endDate)
  var labelMap = {
    today: "Today",
    week: "This week",
    month: "This month",
    custom: bounds.startDate && bounds.endDate
      ? (bounds.startDate === bounds.endDate ? bounds.startDate : bounds.startDate + " – " + bounds.endDate)
      : "Custom"
  }

  if (!cost || typeof cost !== "object" || base.days.length === 0) {
    return {
      periodId: mode,
      periodLabel: labelMap[mode] || mode,
      hasData: false,
      hasPeriodData: false,
      totalUsd: 0,
      days: [],
      dailyPeakUsd: 0,
      dailyActiveDays: 0,
      averageDailyUsd: 0,
      hasDailyAverage: false,
      spanDays: bounds.spanDays,
      daysInMonth: bounds.daysInMonth,
      projectedMonthUsd: projectedMonthUsd,
      models: [],
      coverage: base.coverage,
      totalTokens: base.totalTokens,
      startDate: bounds.startDate,
      endDate: bounds.endDate
    }
  }

  var filtered = []
  var totalUsd = 0
  var peakUsd = 0
  var activeDays = 0
  for (var i = 0; i < base.days.length; i++) {
    var row = base.days[i]
    if (row.date >= bounds.startDate && row.date <= bounds.endDate) {
      filtered.push(row)
      totalUsd += row.usd
      if (row.usd > peakUsd) peakUsd = row.usd
      if (row.usd > 0) activeDays++
    }
  }

  return {
    periodId: mode,
    periodLabel: labelMap[mode] || mode,
    hasData: true,
    hasPeriodData: true,
    totalUsd: totalUsd,
    days: filtered,
    dailyPeakUsd: peakUsd,
    dailyActiveDays: activeDays,
    averageDailyUsd: activeDays > 0 ? totalUsd / activeDays : 0,
    hasDailyAverage: activeDays > 0,
    spanDays: bounds.spanDays,
    daysInMonth: bounds.daysInMonth,
    projectedMonthUsd: projectedMonthUsd,
    models: base.models,
    coverage: base.coverage,
    totalTokens: base.totalTokens,
    startDate: bounds.startDate,
    endDate: bounds.endDate
  }
}

function suggestedMonthlyPrice(provider) {
  if (!provider || typeof provider !== "object") return null
  var rawId = String(provider.brand || provider.providerId || "").toLowerCase()
  var baseId = rawId.split("--")[0]
  var tier = String(provider.tierLabel || "").toLowerCase()

  if (baseId === "claude") {
    if (tier.indexOf("20x") >= 0) return { priceUsd: 200, planLabel: "Claude Max 20x" }
    if (tier.indexOf("max") >= 0) return { priceUsd: 100, planLabel: "Claude Max" }
    if (tier.indexOf("free") >= 0) return { priceUsd: 0, planLabel: "Free" }
    return { priceUsd: 20, planLabel: "Claude Pro" }
  }
  if (baseId === "codex") {
    if (tier.indexOf("pro") >= 0) return { priceUsd: 200, planLabel: "ChatGPT Pro" }
    if (tier.indexOf("free") >= 0) return { priceUsd: 0, planLabel: "Free" }
    return { priceUsd: 20, planLabel: "ChatGPT Plus" }
  }
  if (baseId === "cursor") {
    if (tier.indexOf("ultra") >= 0) return { priceUsd: 200, planLabel: "Cursor Ultra" }
    if (tier.indexOf("pro+") >= 0 || tier.indexOf("pro plus") >= 0) return { priceUsd: 60, planLabel: "Cursor Pro+" }
    return { priceUsd: 20, planLabel: "Cursor Pro" }
  }
  if (baseId === "gemini") {
    if (tier.indexOf("ultra") >= 0) return { priceUsd: 250, planLabel: "Google AI Ultra" }
    return { priceUsd: 20, planLabel: "Google AI Pro" }
  }
  if (baseId === "opencode-go" || baseId === "opencode_go") {
    return { priceUsd: 20, planLabel: "OpenCode Go" }
  }
  if (baseId === "devin") {
    if (tier.indexOf("team") >= 0) return { priceUsd: 500, planLabel: "Devin Team" }
    return { priceUsd: 20, planLabel: "Devin Core" }
  }
  return null
}

function subscriptionValue(periodData, monthlyPriceUsd) {
  var p = periodData || {}
  var equivalent = nonnegative(p.totalUsd)
  var projected = Number(p.projectedMonthUsd)
  var hasProjected = isFinite(projected) && projected >= 0
  var rawPrice = monthlyPriceUsd === null || monthlyPriceUsd === undefined || monthlyPriceUsd === ""
    ? -1 : Number(monthlyPriceUsd)

  if (!isFinite(rawPrice) || rawPrice < 0) {
    return {
      hasPrice: false,
      monthlyPriceUsd: -1,
      periodPriceUsd: -1,
      isProrated: false,
      equivalentUsd: equivalent,
      differenceUsd: 0,
      recoveredPercent: -1,
      worthIt: false,
      verdict: "no-price",
      projectedMonthUsd: hasProjected ? projected : -1,
      projectedDifferenceUsd: 0
    }
  }

  var periodId = String(p.periodId || "all")
  var isProrated = periodId === "today" || periodId === "week" || periodId === "custom"
  var daysInMonth = boundedDayCount(p.daysInMonth) || 30
  var spanDays = boundedDayCount(p.spanDays) || 1
  var periodPrice = isProrated ? rawPrice * (spanDays / daysInMonth) : rawPrice
  var difference = equivalent - periodPrice
  var recoveredPercent = periodPrice > 0 ? equivalent / periodPrice : -1
  var worthIt = periodPrice === 0 ? equivalent >= 0 : equivalent >= periodPrice

  return {
    hasPrice: true,
    monthlyPriceUsd: rawPrice,
    periodPriceUsd: periodPrice,
    isProrated: isProrated,
    equivalentUsd: equivalent,
    differenceUsd: difference,
    recoveredPercent: recoveredPercent,
    worthIt: worthIt,
    verdict: worthIt ? "ahead" : "behind",
    projectedMonthUsd: hasProjected ? projected : -1,
    projectedDifferenceUsd: hasProjected ? projected - rawPrice : 0
  }
}

function bucketTotalTokens(bucket) {
  var b = bucket || {}
  return nonnegative(b.inputTokens) + nonnegative(b.outputTokens)
    + nonnegative(b.cacheReadInputTokens) + nonnegative(b.cacheCreationInputTokens)
}

function projectRowsForProvider(provider) {
  return allProviderProjectRows(provider ? [provider] : [])
}

function allProviderProjectRows(providers) {
  var list = Array.isArray(providers) ? providers : []
  var byName = {}
  var order = []

  for (var i = 0; i < list.length; i++) {
    var p = list[i] || {}
    var pid = String(p.providerId || "")
    var pname = String(p.providerName || pid || "Provider")
    var entries = Array.isArray(p.projectUsage) ? p.projectUsage : []

    for (var j = 0; j < entries.length; j++) {
      var entry = entries[j] || {}
      var name = String(entry.project || "").trim()
      if (!name) continue
      var tokens = nonnegative(entry.tokens)
      if (tokens <= 0) continue

      var target = byName[name]
      if (!target) {
        target = byName[name] = {
          project: name,
          tokens: 0,
          estimateUsd: 0,
          hasUsd: false,
          providerMap: {},
          modelMap: {},
          dayMap: {}
        }
        order.push(target)
      }

      target.tokens += tokens
      var usd = Number(entry.estimateUsd)
      var entryHasUsd = isFinite(usd) && usd >= 0
      if (entryHasUsd) {
        target.estimateUsd += usd
        target.hasUsd = true
      }

      if (pid) {
        var prov = target.providerMap[pid]
        if (!prov) {
          prov = target.providerMap[pid] = {
            providerId: pid,
            providerName: pname,
            tokens: 0,
            estimateUsd: -1
          }
        }
        prov.tokens += tokens
        if (entryHasUsd) prov.estimateUsd = (prov.estimateUsd >= 0 ? prov.estimateUsd : 0) + usd
      }

      var bm = entry.byModel && typeof entry.byModel === "object" ? entry.byModel : {}
      for (var m in bm) {
        if (!Object.prototype.hasOwnProperty.call(bm, m)) continue
        var mt = bucketTotalTokens(bm[m])
        if (mt > 0) target.modelMap[m] = (target.modelMap[m] || 0) + mt
      }

      var days = Array.isArray(entry.recentDays) ? entry.recentDays : []
      for (var d = 0; d < days.length; d++) {
        var dr = days[d] || {}
        var ds = String(dr.date || "")
        var dt = nonnegative(dr.tokens)
        if (ds && dt > 0) target.dayMap[ds] = (target.dayMap[ds] || 0) + dt
      }
    }
  }

  var rows = []
  var totalTokens = 0
  var totalUsd = 0
  for (var k = 0; k < order.length; k++) {
    var item = order[k]
    totalTokens += item.tokens
    if (item.hasUsd) totalUsd += item.estimateUsd

    var provList = []
    for (var pk in item.providerMap) provList.push(item.providerMap[pk])
    provList.sort(function(a, b) { return b.tokens - a.tokens })

    var modelList = []
    for (var mk in item.modelMap) modelList.push({ model: mk, tokens: item.modelMap[mk] })
    modelList.sort(function(a, b) { return b.tokens - a.tokens })

    var dayList = []
    var peakDay = 0
    for (var dk in item.dayMap) {
      var dv = item.dayMap[dk]
      if (dv > peakDay) peakDay = dv
      dayList.push({ date: dk, tokens: dv })
    }
    dayList.sort(function(a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0 })

    rows.push({
      project: item.project,
      tokens: item.tokens,
      estimateUsd: item.hasUsd ? item.estimateUsd : -1,
      hasUsd: item.hasUsd,
      providers: provList,
      models: modelList,
      recentDays: dayList,
      peakDayTokens: peakDay,
      share: 0,
      usdShare: 0
    })
  }

  rows.sort(function(a, b) {
    if (b.tokens !== a.tokens) return b.tokens - a.tokens
    return a.project < b.project ? -1 : a.project > b.project ? 1 : 0
  })

  for (var r = 0; r < rows.length; r++) {
    rows[r].share = totalTokens > 0 ? rows[r].tokens / totalTokens : 0
    rows[r].usdShare = totalUsd > 0 && rows[r].hasUsd ? rows[r].estimateUsd / totalUsd : 0
  }

  return rows
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    PERIOD_OPTIONS: PERIOD_OPTIONS,
    coverageFor: coverageFor,
    modelRows: modelRows,
    dailyRows: dailyRows,
    summary: summary,
    periodSummary: periodSummary,
    suggestedMonthlyPrice: suggestedMonthlyPrice,
    subscriptionValue: subscriptionValue,
    projectRowsForProvider: projectRowsForProvider,
    allProviderProjectRows: allProviderProjectRows,
    providerRows: providerRows
  }
}
