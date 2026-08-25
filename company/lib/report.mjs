import fs from "node:fs";

export const UNKNOWN = "UNKNOWN";

const TOKEN_FIELDS = [
  ["input", "input_tokens", "inputTokens", "input_per_million", "inputPerMillion"],
  ["output", "output_tokens", "outputTokens", "output_per_million", "outputPerMillion"],
  ["cacheRead", "cache_read_tokens", "cacheReadTokens", "cache_read_per_million", "cacheReadPerMillion"],
  ["cacheWrite", "cache_write_tokens", "cacheWriteTokens", "cache_write_per_million", "cacheWritePerMillion"]
];

export class ReportInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReportInputError";
  }
}

export function readJsonl(filePath, label = "JSONL") {
  let source;
  try {
    source = fs.readFileSync(filePath, "utf8");
  } catch {
    throw new ReportInputError(`Unable to read ${label}.`);
  }
  return parseJsonl(source, label);
}

export function parseJsonl(source, label = "JSONL") {
  const records = [];
  for (const [index, line] of String(source).split(/\r?\n/u).entries()) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      throw new ReportInputError(`${label} line ${index + 1} is not valid JSON.`);
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      throw new ReportInputError(`${label} line ${index + 1} must contain a JSON object.`);
    }
    records.push(record);
  }
  return records;
}

export function createModelCatalog(modelsDefinition, policyDefinition, env = process.env) {
  const rawModels = modelsDefinition?.models;
  if (!rawModels || typeof rawModels !== "object" || Array.isArray(rawModels)) {
    throw new ReportInputError("models config must define models.");
  }

  const models = {};
  const aliases = new Map();
  for (const [key, raw] of Object.entries(rawModels)) {
    if (!raw || raw.enabled === false) continue;
    const category = raw.category === "local" || raw.category === "paid" ? raw.category : "unknown";
    const modelId = nonEmpty(raw.model_id) || nonEmpty(env?.[raw.model_id_env]);
    const providerKey = nonEmpty(raw.provider);
    const providerName = nonEmpty(modelsDefinition.providers?.[providerKey]?.ccr_name);
    models[key] = {
      category,
      displayName: nonEmpty(raw.display_name) || key,
      key,
      modelId: modelId || null,
      provider: providerKey || UNKNOWN,
      providerName: providerName || null
    };
    for (const alias of [key, raw.display_name, modelId, modelId && providerName && `${providerName}/${modelId}`]) {
      addAlias(aliases, alias, key);
    }
  }

  const roleMap = {};
  for (const [role, roleConfig] of Object.entries(policyDefinition?.roles ?? {})) {
    const modelKey = Array.isArray(roleConfig?.candidates)
      ? roleConfig.candidates.find((candidate) => models[candidate])
      : undefined;
    if (!modelKey) continue;
    roleMap[role] = modelKey;
    addAlias(aliases, role, modelKey);
    addAlias(aliases, `Fusion/${role}`, modelKey);
  }
  return { aliases, models, roleMap };
}

export function aggregateReport(records, options) {
  const catalog = options?.catalog;
  if (!catalog?.models || !(catalog.aliases instanceof Map)) {
    throw new ReportInputError("A model catalog is required.");
  }
  const { events, duplicatesSkipped } = normalizeEvents(records, options);
  const modelStats = Object.fromEntries(Object.keys(catalog.models).map((key) => [key, emptyModelStats()]));
  const unknownModelStats = emptyModelStats();
  const statusCounts = { http403: 0, http429: 0, http5xx: 0 };
  const categoryStats = {
    local: { calls: 0, tokens: 0 },
    paid: { calls: 0, tokens: 0 },
    unknown: { calls: 0, tokens: 0 }
  };
  const latencies = [];
  const timestamps = [];
  let totalTokens = 0;
  let manualSonnetOverrides = 0;
  let manualOpusOverrides = 0;
  let missingTokenUsageCalls = 0;
  let totalOnlyTokenUsageCalls = 0;

  for (const event of events) {
    const modelKey = identifyModel(event.raw, catalog);
    const model = modelKey ? catalog.models[modelKey] : null;
    const stats = modelKey ? modelStats[modelKey] : unknownModelStats;
    stats.calls += 1;
    addTokenUsage(stats, event.tokens, event.totalTokens);
    const eventTokens = event.totalTokens;
    totalTokens += eventTokens;
    if (event.tokenUsageStatus === "MISSING") missingTokenUsageCalls += 1;
    if (event.tokenUsageStatus === "TOTAL_ONLY") totalOnlyTokenUsageCalls += 1;

    const category = model?.category === "local" || model?.category === "paid"
      ? model.category
      : normalizeCategory(event.raw.local_or_paid ?? event.raw.localOrPaid);
    categoryStats[category].calls += 1;
    categoryStats[category].tokens += eventTokens;

    if (event.latency !== null) latencies.push(event.latency);
    if (event.timestamp !== null) timestamps.push(event.timestamp);
    classifyHttpStatus(event.raw, statusCounts);

    if (asBoolean(event.raw.manual_override ?? event.raw.manualOverride)) {
      if (modelKey === "claude_sonnet") manualSonnetOverrides += 1;
      if (modelKey === "claude_opus") manualOpusOverrides += 1;
    }
  }

  const pricing = normalizePricing(options.pricing);
  const actualCost = sumActualCost(events, catalog, pricing);
  const baseline = resolveBaseline(options.baselineName, options.pricing);
  const baselineCost = baseline === null
    ? UNKNOWN
    : sumCost(events, catalog, pricing, (event) => baselineModelForEvent(event.raw, baseline), false);
  const estimatedSaving = knownNumber(actualCost) && knownNumber(baselineCost)
    ? baselineCost - actualCost
    : UNKNOWN;
  const savingPercent = knownNumber(estimatedSaving) && knownNumber(baselineCost) && baselineCost > 0
    ? (estimatedSaving / baselineCost) * 100
    : UNKNOWN;
  const taskKpis = summarizeTaskKpis(options.evalResults, events);
  const successfulTasks = taskKpis.successful;
  const evalEvents = taskKpis.attributionCases
    ? eventsForEvalCases(events, taskKpis.attributionCases)
    : null;
  const evalActualCost = evalEvents && evalEvents.length > 0
    ? sumActualCost(evalEvents, catalog, pricing)
    : UNKNOWN;
  const costPerSuccessfulTask = knownNumber(evalActualCost) && successfulTasks > 0
    ? evalActualCost / successfulTasks
    : UNKNOWN;

  for (const stats of [...Object.values(modelStats), unknownModelStats]) {
    stats.callRatio = ratio(stats.calls, events.length);
    stats.tokenRatio = missingTokenUsageCalls === 0 ? ratio(stats.totalTokens, totalTokens) : UNKNOWN;
  }

  return {
    schemaVersion: 1,
    period: {
      from: timestamps.length ? new Date(Math.min(...timestamps)).toISOString() : UNKNOWN,
      to: timestamps.length ? new Date(Math.max(...timestamps)).toISOString() : UNKNOWN
    },
    totalCalls: events.length,
    totalTokens,
    duplicatesSkipped,
    models: modelStats,
    unknownModel: unknownModelStats,
    localCallRatio: ratio(categoryStats.local.calls, events.length),
    localTokenRatio: missingTokenUsageCalls === 0 ? ratio(categoryStats.local.tokens, totalTokens) : UNKNOWN,
    paidCallRatio: ratio(categoryStats.paid.calls, events.length),
    paidTokenRatio: missingTokenUsageCalls === 0 ? ratio(categoryStats.paid.tokens, totalTokens) : UNKNOWN,
    unknownCallRatio: ratio(categoryStats.unknown.calls, events.length),
    unknownTokenRatio: missingTokenUsageCalls === 0 ? ratio(categoryStats.unknown.tokens, totalTokens) : UNKNOWN,
    missingTokenUsageCalls,
    totalOnlyTokenUsageCalls,
    actualAnthropicApiCost: actualCost,
    baseline: options.baselineName || "sonnet_only",
    estimatedBaselineCost: baselineCost,
    estimatedSaving,
    savingPercent,
    averageLatencyMs: average(latencies),
    medianLatencyMs: median(latencies),
    statusCounts,
    manualSonnetOverrides,
    manualOpusOverrides,
    evaluatedTasks: taskKpis.total,
    successfulTasks,
    taskSuccessRate: taskKpis.total > 0 ? ratio(successfulTasks, taskKpis.total) : UNKNOWN,
    averageTaskCompletionTimeMs: average(taskKpis.durations),
    evalAnthropicApiCost: evalActualCost,
    costPerSuccessfulTask
  };
}

export function formatReport(report, catalog) {
  const lines = [
    `Period: ${report.period.from} — ${report.period.to}`,
    `Total calls: ${report.totalCalls}`,
    `Total tokens: ${report.totalTokens}`,
    `Duplicate telemetry events skipped: ${report.duplicatesSkipped}`,
    ""
  ];
  for (const [key, stats] of Object.entries(report.models)) {
    const label = catalog?.models?.[key]?.displayName || key;
    lines.push(`${label} calls: ${stats.calls} (${formatPercent(stats.callRatio)})`);
    lines.push(`${label} tokens: ${stats.totalTokens} (${formatPercent(stats.tokenRatio)})`);
  }
  if (report.unknownModel.calls > 0) {
    lines.push(`Unknown model calls: ${report.unknownModel.calls} (${formatPercent(report.unknownModel.callRatio)})`);
    lines.push(`Unknown model tokens: ${report.unknownModel.totalTokens} (${formatPercent(report.unknownModel.tokenRatio)})`);
  }
  lines.push(
    "",
    `Local Call Ratio: ${formatPercent(report.localCallRatio)}`,
    `Local Token Ratio: ${formatPercent(report.localTokenRatio)}`,
    `Paid Call Ratio: ${formatPercent(report.paidCallRatio)}`,
    `Paid Token Ratio: ${formatPercent(report.paidTokenRatio)}`,
    `Missing token usage calls: ${report.missingTokenUsageCalls}`,
    `Total-only token usage calls: ${report.totalOnlyTokenUsageCalls}`,
    "",
    `Actual Anthropic API Cost: ${formatCost(report.actualAnthropicApiCost)}`,
    `Estimated Baseline Cost (${report.baseline}): ${formatCost(report.estimatedBaselineCost)}`,
    `Estimated Saving: ${formatCost(report.estimatedSaving)}`,
    `Saving %: ${formatPercent(report.savingPercent)}`,
    `Task Success Rate: ${report.successfulTasks}/${report.evaluatedTasks} (${formatPercent(report.taskSuccessRate)})`,
    `Average task completion time: ${formatMilliseconds(report.averageTaskCompletionTimeMs)}`,
    `Eval Anthropic API Cost: ${formatCost(report.evalAnthropicApiCost)}`,
    `Cost per Successful Task: ${formatCost(report.costPerSuccessfulTask)}`,
    "",
    `Average latency: ${formatMilliseconds(report.averageLatencyMs)}`,
    `Median latency: ${formatMilliseconds(report.medianLatencyMs)}`,
    `403 count: ${report.statusCounts.http403}`,
    `429 count: ${report.statusCounts.http429}`,
    `5xx count: ${report.statusCounts.http5xx}`,
    `Manual Sonnet overrides: ${report.manualSonnetOverrides}`,
    `Manual Opus overrides: ${report.manualOpusOverrides}`
  );
  return `${lines.join("\n")}\n`;
}

function normalizeEvents(records, options) {
  const seenIds = new Set();
  const events = [];
  let duplicatesSkipped = 0;
  const from = parseBoundary(options?.from, "from");
  const to = parseBoundary(options?.to, "to");
  if (from !== null && to !== null && from > to) {
    throw new ReportInputError("Report period 'from' must not be later than 'to'.");
  }

  for (const [index, raw] of records.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ReportInputError(`Telemetry record ${index + 1} must be an object.`);
    }
    if (raw.schema_version !== undefined && raw.schema_version !== 1) {
      throw new ReportInputError(`Telemetry record ${index + 1} has an unsupported schema_version.`);
    }
    const usageEventId = nonEmpty(raw.usage_event_id ?? raw.usageEventId);
    if (usageEventId && usageEventId !== UNKNOWN && seenIds.has(usageEventId)) {
      duplicatesSkipped += 1;
      continue;
    }
    if (usageEventId && usageEventId !== UNKNOWN) seenIds.add(usageEventId);
    const timestamp = parseTimestamp(raw.timestamp, index);
    if ((from !== null && timestamp !== null && timestamp < from) ||
        (to !== null && timestamp !== null && timestamp > to)) {
      continue;
    }
    const tokens = Object.fromEntries(TOKEN_FIELDS.map(([name, snake, camel]) => [
      name,
      nonNegativeNumber(raw[snake] ?? raw[camel], `Telemetry record ${index + 1} ${snake}`, 0)
    ]));
    const componentTokenTotal = totalTokenUsage(tokens);
    const rawTotalTokens = raw.total_tokens ?? raw.totalTokens;
    const reportedTotalTokens = rawTotalTokens === null || rawTotalTokens === undefined || rawTotalTokens === UNKNOWN
      ? 0
      : nonNegativeNumber(rawTotalTokens, `Telemetry record ${index + 1} total_tokens`);
    const explicitTokenUsageStatus = nonEmpty(raw.token_usage_status ?? raw.tokenUsageStatus)?.toUpperCase();
    if (
      explicitTokenUsageStatus &&
      explicitTokenUsageStatus !== "OBSERVED" &&
      explicitTokenUsageStatus !== "TOTAL_ONLY" &&
      explicitTokenUsageStatus !== "MISSING"
    ) {
      throw new ReportInputError(`Telemetry record ${index + 1} token_usage_status is invalid.`);
    }
    const inferredTokenUsageStatus = componentTokenTotal > 0
      ? "OBSERVED"
      : reportedTotalTokens > 0 ? "TOTAL_ONLY" : "MISSING";
    let tokenUsageStatus = explicitTokenUsageStatus ?? inferredTokenUsageStatus;
    if (tokenUsageStatus === "OBSERVED" && componentTokenTotal === 0) tokenUsageStatus = inferredTokenUsageStatus;
    if (tokenUsageStatus === "TOTAL_ONLY" && reportedTotalTokens === 0) tokenUsageStatus = "MISSING";
    const totalTokens = tokenUsageStatus === "TOTAL_ONLY" ? reportedTotalTokens : componentTokenTotal;
    const latencyValue = raw.latency_ms ?? raw.latencyMs;
    const latency = latencyValue === null || latencyValue === undefined
      ? null
      : nonNegativeNumber(latencyValue, `Telemetry record ${index + 1} latency_ms`);
    events.push({ latency, raw, timestamp, tokenUsageStatus, tokens, totalTokens });
  }
  return { duplicatesSkipped, events };
}

function normalizePricing(definition) {
  const rawPricing = definition?.pricing ?? definition?.models ?? definition ?? {};
  const pricing = {};
  for (const [modelKey, raw] of Object.entries(rawPricing)) {
    pricing[modelKey] = {};
    for (const [, , , snake, camel] of TOKEN_FIELDS) {
      const value = raw?.[snake] ?? raw?.[camel];
      pricing[modelKey][camel] = Number.isFinite(value) && value >= 0 ? Number(value) : null;
    }
  }
  return pricing;
}

function resolveBaseline(name, definition) {
  const selected = name || "sonnet_only";
  const baseline = definition?.baselines?.[selected];
  if (!baseline || typeof baseline !== "object") return null;
  if (baseline.strategy === "model" && nonEmpty(baseline.model)) {
    return { model: baseline.model, strategy: "model" };
  }
  if (baseline.strategy === "role_map" && baseline.roles && typeof baseline.roles === "object") {
    return { roles: baseline.roles, strategy: "role_map" };
  }
  return null;
}

function baselineModelForEvent(raw, baseline) {
  if (baseline.strategy === "model") return baseline.model;
  const role = nonEmpty(raw.logical_role ?? raw.logicalRole);
  return role && nonEmpty(baseline.roles[role]) ? baseline.roles[role] : null;
}

function sumActualCost(events, catalog, pricing) {
  let sum = 0;
  for (const event of events) {
    const modelKey = identifyModel(event.raw, catalog);
    const model = modelKey ? catalog.models[modelKey] : null;
    const category = model?.category === "local" || model?.category === "paid"
      ? model.category
      : normalizeCategory(event.raw.local_or_paid ?? event.raw.localOrPaid);
    if (category === "local") continue;
    if (category !== "paid") return UNKNOWN;
    if (event.tokenUsageStatus !== "OBSERVED") return UNKNOWN;

    const snakePresent = Object.hasOwn(event.raw, "estimated_api_cost");
    const camelPresent = Object.hasOwn(event.raw, "estimatedApiCost");
    if (snakePresent || camelPresent) {
      const historicalCost = event.raw.estimated_api_cost ?? event.raw.estimatedApiCost;
      if (!Number.isFinite(historicalCost) || historicalCost < 0) return UNKNOWN;
      sum += Number(historicalCost);
      continue;
    }

    const fallback = sumCost([event], catalog, pricing, () => modelKey, true);
    if (!knownNumber(fallback)) return UNKNOWN;
    sum += fallback;
  }
  return sum;
}

function sumCost(events, catalog, pricing, selectModel, actualOnly) {
  let sum = 0;
  for (const event of events) {
    const modelKey = selectModel(event);
    const model = modelKey ? catalog.models[modelKey] : null;
    if (actualOnly && model?.category === "local") continue;
    if (!model) {
      const category = normalizeCategory(event.raw.local_or_paid ?? event.raw.localOrPaid);
      if (actualOnly && category === "local") continue;
      return UNKNOWN;
    }
    if (model.category === "local") continue;
    if (event.tokenUsageStatus !== "OBSERVED") return UNKNOWN;
    const modelPricing = pricing[modelKey];
    if (!modelPricing || TOKEN_FIELDS.some(([, , , , priceName]) => !Number.isFinite(modelPricing[priceName]))) {
      return UNKNOWN;
    }
    for (const [tokenName, , , , priceName] of TOKEN_FIELDS) {
      const tokens = event.tokens[tokenName];
      if (tokens === 0) continue;
      const price = modelPricing[priceName];
      sum += (tokens * price) / 1_000_000;
    }
  }
  return sum;
}

function identifyModel(raw, catalog) {
  for (const value of [raw.model_key, raw.modelKey, raw.actual_model, raw.actualModel]) {
    const normalized = normalizeAlias(value);
    if (!normalized || normalized === "unknown") continue;
    const direct = catalog.aliases.get(normalized);
    if (direct) return direct;
    for (const [key, model] of Object.entries(catalog.models)) {
      if (model.modelId && normalized.endsWith(`/${model.modelId.toLowerCase()}`)) return key;
    }
  }
  return null;
}

function classifyHttpStatus(raw, counts) {
  const codeValue = raw.status_code ?? raw.statusCode;
  const code = typeof codeValue === "string" && /^\d{3}$/u.test(codeValue)
    ? Number(codeValue)
    : Number.isInteger(codeValue) ? codeValue : null;
  const errorType = nonEmpty(raw.error_type ?? raw.errorType)?.toUpperCase();
  if (code === 403 || errorType === "HTTP_403") counts.http403 += 1;
  if (code === 429 || errorType === "HTTP_429") counts.http429 += 1;
  if ((code !== null && code >= 500 && code <= 599) || errorType === "HTTP_5XX") counts.http5xx += 1;
}

function summarizeTaskKpis(evalResults, events) {
  if (Array.isArray(evalResults) && evalResults.length > 0) {
    const attributionCases = evalResults.map(evalResultAttribution);
    return {
      attributionCases: attributionCases.every(Boolean) ? attributionCases : null,
      durations: evalResults
        .map((result) => result?.duration_ms ?? result?.durationMs)
        .filter((value) => Number.isFinite(value) && value >= 0)
        .map(Number),
      successful: evalResults.filter((result) => result?.success === true).length,
      total: evalResults.length
    };
  }
  const tasks = new Map();
  for (const event of events) {
    const taskId = nonEmpty(event.raw.task_id ?? event.raw.taskId);
    if (taskId && typeof (event.raw.task_success ?? event.raw.taskSuccess) === "boolean") {
      tasks.set(taskId, event.raw.task_success ?? event.raw.taskSuccess);
    }
  }
  return {
    attributionCases: null,
    durations: [],
    successful: [...tasks.values()].filter(Boolean).length,
    total: tasks.size
  };
}

function evalResultAttribution(result) {
  const startedAt = Date.parse(result?.started_at ?? result?.startedAt);
  const completedAt = Date.parse(result?.completed_at ?? result?.completedAt);
  const runId = correlationUuid(result?.run_id ?? result?.runId);
  const caseId = correlationUuid(result?.case_id ?? result?.caseId);
  if (
    !Number.isFinite(startedAt) ||
    !Number.isFinite(completedAt) ||
    startedAt > completedAt ||
    !runId ||
    !caseId
  ) return null;
  return { caseId, completedAt, runId, startedAt };
}

function eventsForEvalCases(events, attributionCases) {
  const matched = [];
  for (const attribution of attributionCases) {
    const caseEvents = events.filter((event) =>
      event.timestamp !== null &&
      event.timestamp >= attribution.startedAt &&
      event.timestamp <= attribution.completedAt &&
      correlationUuid(event.raw.eval_run_id ?? event.raw.evalRunId) === attribution.runId &&
      correlationUuid(event.raw.eval_case_id ?? event.raw.evalCaseId) === attribution.caseId
    );
    if (caseEvents.length === 0) return null;
    matched.push(...caseEvents);
  }
  return matched;
}

function emptyModelStats() {
  return {
    calls: 0,
    callRatio: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    tokenRatio: 0
  };
}

function addTokenUsage(stats, tokens, totalTokens) {
  stats.inputTokens += tokens.input;
  stats.outputTokens += tokens.output;
  stats.cacheReadTokens += tokens.cacheRead;
  stats.cacheWriteTokens += tokens.cacheWrite;
  stats.totalTokens += totalTokens;
}

function totalTokenUsage(tokens) {
  return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
}

function normalizeCategory(value) {
  return value === "local" || value === "paid" ? value : "unknown";
}

function asBoolean(value) {
  return value === true || value === 1 || value === "true";
}

function parseBoundary(value, label) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new ReportInputError(`Report period '${label}' is invalid.`);
  return parsed;
}

function parseTimestamp(value, index) {
  if (value === null || value === undefined || value === UNKNOWN) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new ReportInputError(`Telemetry record ${index + 1} timestamp is invalid.`);
  return parsed;
}

function nonNegativeNumber(value, label, missing = undefined) {
  if (value === null || value === undefined || value === UNKNOWN) {
    if (missing !== undefined) return missing;
    throw new ReportInputError(`${label} is required.`);
  }
  if (!Number.isFinite(value) || value < 0) throw new ReportInputError(`${label} must be a non-negative number.`);
  return Number(value);
}

function addAlias(aliases, alias, modelKey) {
  const normalized = normalizeAlias(alias);
  if (normalized) aliases.set(normalized, modelKey);
}

function normalizeAlias(value) {
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : null;
}

function correlationUuid(value) {
  const normalized = normalizeAlias(value);
  return normalized && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(normalized)
    ? normalized
    : null;
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function ratio(value, total) {
  return total > 0 ? (value / total) * 100 : 0;
}

function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : UNKNOWN;
}

function median(values) {
  if (!values.length) return UNKNOWN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function knownNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function formatCost(value) {
  return knownNumber(value) ? `$${value.toFixed(6)}` : UNKNOWN;
}

function formatPercent(value) {
  return knownNumber(value) ? `${value.toFixed(2)}%` : UNKNOWN;
}

function formatMilliseconds(value) {
  return knownNumber(value) ? `${value.toFixed(2)} ms` : UNKNOWN;
}
