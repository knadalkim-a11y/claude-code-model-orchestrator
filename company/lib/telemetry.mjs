import { createHash } from "node:crypto";

export const UNKNOWN_COST = "UNKNOWN";
export const UNKNOWN_VALUE = "UNKNOWN";

export const TELEMETRY_EVENT_FIELDS = Object.freeze([
  "schema_version",
  "usage_event_id",
  "timestamp",
  "request_id",
  "session_hash",
  "eval_run_id",
  "eval_case_id",
  "logical_role",
  "route_reason",
  "manual_override",
  "requested_model",
  "actual_model",
  "model_key",
  "provider",
  "local_or_paid",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "total_tokens",
  "token_usage_status",
  "latency_ms",
  "status",
  "status_code",
  "error_type",
  "fallback",
  "fallback_reason",
  "estimated_api_cost"
]);

const allowedRoles = new Set([
  "LOCAL_FAST",
  "LOCAL_CODE",
  "PAID_BALANCED",
  "PAID_STRONG"
]);

const allowedRouteReasons = new Set([
  "v1_static_policy",
  "manual_override",
  "baseline_profile",
  "ccr_default",
  "ccr_subagent",
  "ccr_native",
  "unclassified"
]);

export function telemetryEnabled(value) {
  return ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

export function hashSessionId(sessionId, salt) {
  const normalizedSessionId = nonEmptyString(sessionId);
  if (!normalizedSessionId) return null;
  const normalizedSalt = nonEmptyString(salt);
  if (!normalizedSalt) throw new Error("A telemetry session hash salt is required.");
  const digest = createHash("sha256")
    .update("company-v1-session\0", "utf8")
    .update(normalizedSalt, "utf8")
    .update("\0", "utf8")
    .update(normalizedSessionId, "utf8")
    .digest("hex");
  return `sha256:${digest}`;
}

export function classifyHttpError(statusCode) {
  const status = integer(statusCode);
  if (status === undefined || status === 0) return "UNKNOWN";
  if (status >= 200 && status < 400) return null;
  if (status === 403) return "HTTP_403";
  if (status === 429) return "HTTP_429";
  if (status >= 500 && status < 600) return "HTTP_5XX";
  if (status >= 400 && status < 500) return "HTTP_4XX";
  return "HTTP_OTHER";
}

export function calculateExplicitApiCost(usage, pricing, category) {
  if (category === "local") return 0;
  if (category !== "paid" || !pricing || typeof pricing !== "object") return UNKNOWN_COST;

  const rates = {
    cacheRead: finiteNonNegative(pricing.cacheReadPerMillion),
    cacheWrite: finiteNonNegative(pricing.cacheWritePerMillion),
    input: finiteNonNegative(pricing.inputPerMillion),
    output: finiteNonNegative(pricing.outputPerMillion)
  };
  if (Object.values(rates).some((rate) => rate === undefined)) return UNKNOWN_COST;

  const amount = (
    tokenCount(usage?.input_tokens ?? usage?.inputTokens) * rates.input +
    tokenCount(usage?.output_tokens ?? usage?.outputTokens) * rates.output +
    tokenCount(usage?.cache_read_tokens ?? usage?.cacheReadTokens) * rates.cacheRead +
    tokenCount(usage?.cache_write_tokens ?? usage?.cacheWriteTokens) * rates.cacheWrite
  ) / 1_000_000;
  return Number.isFinite(amount) ? Math.round(amount * 1e12) / 1e12 : UNKNOWN_COST;
}

export function deriveRouteMetadata(input, pluginConfig, salt, options = {}) {
  const models = configuredModels(pluginConfig);
  const roles = configuredRoles(pluginConfig);
  const requestedValue = nonEmptyString(input?.body?.model);
  const routedValue = nonEmptyString(input?.routedModel);
  const roleMatch = firstDefined(
    resolveConfiguredRole(requestedValue, roles),
    resolveConfiguredRole(routedValue, roles)
  );
  const modelMatch = firstDefined(
    resolveConfiguredModel(routedValue, models),
    resolveConfiguredModel(requestedValue, models),
    roleMatch ? models[roles[roleMatch]?.modelKey] : undefined
  );
  const profileKind = configuredProfileKind(input?.headers, pluginConfig?.profiles);
  const directPhysicalSelection = Boolean(modelMatch && !roleMatch);
  const manualOverride = profileKind === "manual" || (
    profileKind !== "baseline" && directPhysicalSelection
  );
  const logicalRole = roleMatch ?? roleForModelKey(modelMatch?.key, roles) ?? UNKNOWN_VALUE;
  const routeReason = safeRouteReason({
    logicalRole,
    manualOverride,
    nativeReason: headerValue(input?.headers, "x-ccr-route-reason"),
    profileKind
  });
  const requestedModel = roleMatch ?? modelMatch?.key ?? UNKNOWN_VALUE;
  const now = typeof options.now === "function" ? options.now() : options.now ?? new Date().toISOString();

  return {
    evalCaseId: safeCorrelationUuid(options.evalCaseId),
    evalRunId: safeCorrelationUuid(options.evalRunId),
    localOrPaid: modelCategory(modelMatch),
    logicalRole,
    manualOverride,
    modelKey: modelMatch?.key ?? null,
    provider: safeConfiguredValue(modelMatch?.providerName),
    requestId: safeRequestId(input?.requestId, salt),
    requestedModel,
    routeReason,
    sessionHash: hashSessionId(input?.sessionId, salt),
    timestamp: safeTimestamp(now)
  };
}

export function buildTelemetryEvent(usageRow, routeMetadata, requestLogRow, pluginConfig, salt) {
  const models = configuredModels(pluginConfig);
  const roles = configuredRoles(pluginConfig);
  const route = normalizeRouteMetadata(routeMetadata);
  const actualModel = firstDefined(
    resolveConfiguredModel(requestLogRow?.response_model, models),
    resolveConfiguredModel(usageRow?.model, models),
    resolveConfiguredModel(requestLogRow?.resolved_model, models),
    resolveConfiguredModel(requestLogRow?.model, models),
    resolveConfiguredModel(usageRow?.logical_model, models),
    route.modelKey ? models[route.modelKey] : undefined
  );
  const logicalRole = allowedRoles.has(route.logicalRole)
    ? route.logicalRole
    : resolveConfiguredRole(usageRow?.logical_model, roles) ?? roleForModelKey(actualModel?.key, roles) ?? UNKNOWN_VALUE;
  const statusCode = tokenCount(usageRow?.status_code ?? requestLogRow?.status_code);
  const fallback = requestLogRow && typeof requestLogRow === "object"
    ? tokenCount(requestLogRow.route_attempt_count) > 1
    : null;
  const category = modelCategory(actualModel, route.localOrPaid);
  const pricing = actualModel?.key ? pluginConfig?.models?.[actualModel.key]?.pricing : undefined;
  const inputTokens = tokenCount(usageRow?.input_tokens);
  const outputTokens = tokenCount(usageRow?.output_tokens);
  const cacheReadTokens = tokenCount(usageRow?.cache_read_tokens);
  const cacheWriteTokens = tokenCount(usageRow?.cache_write_tokens);
  const reportedTotalTokens = tokenCount(usageRow?.total_tokens);
  const componentTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const tokenUsageStatus = componentTokens > 0
    ? "OBSERVED"
    : reportedTotalTokens > 0 ? "TOTAL_ONLY" : "MISSING";

  const event = {
    schema_version: 1,
    usage_event_id: safeUsageEventId(usageRow?.id),
    timestamp: safeTimestamp(usageRow?.created_at) ?? route.timestamp,
    request_id: safeRequestId(usageRow?.request_id ?? route.requestId, salt),
    session_hash: safeSessionHash(route.sessionHash),
    eval_run_id: route.evalRunId,
    eval_case_id: route.evalCaseId,
    logical_role: logicalRole,
    route_reason: allowedRouteReasons.has(route.routeReason) ? route.routeReason : "unclassified",
    manual_override: route.manualOverride,
    requested_model: safeConfiguredValue(route.requestedModel),
    actual_model: actualModel?.key ?? UNKNOWN_VALUE,
    model_key: actualModel?.key ?? route.modelKey ?? UNKNOWN_VALUE,
    provider: safeConfiguredValue(actualModel?.providerName ?? route.provider),
    local_or_paid: category,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
    total_tokens: reportedTotalTokens || componentTokens,
    token_usage_status: tokenUsageStatus,
    latency_ms: tokenCount(usageRow?.duration_ms),
    status: statusCode >= 200 && statusCode < 400 ? "success" : statusCode > 0 ? "error" : "unknown",
    status_code: statusCode,
    error_type: classifyHttpError(statusCode),
    fallback,
    fallback_reason: fallback === true ? "retry_or_model_chain" : null,
    estimated_api_cost: category === "paid" && tokenUsageStatus !== "OBSERVED"
      ? UNKNOWN_COST
      : calculateExplicitApiCost(usageRow, pricing, category)
  };
  return pickTelemetryFields(event);
}

export function serializeTelemetryEvent(event) {
  return JSON.stringify(pickTelemetryFields(event));
}

export function pickTelemetryFields(event) {
  const picked = {};
  for (const field of TELEMETRY_EVENT_FIELDS) picked[field] = event?.[field] ?? null;
  return picked;
}

function configuredModels(pluginConfig) {
  if (!pluginConfig?.models || typeof pluginConfig.models !== "object" || Array.isArray(pluginConfig.models)) {
    return {};
  }
  return Object.fromEntries(Object.entries(pluginConfig.models).flatMap(([key, raw]) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    return [[key, {
      ...raw,
      key,
      category: raw.category === "local" || raw.category === "paid" ? raw.category : "unknown"
    }]];
  }));
}

function configuredRoles(pluginConfig) {
  if (!pluginConfig?.roles || typeof pluginConfig.roles !== "object" || Array.isArray(pluginConfig.roles)) return {};
  return pluginConfig.roles;
}

function resolveConfiguredRole(value, roles) {
  const normalized = normalizeSelector(value);
  if (!normalized) return undefined;
  for (const [role, config] of Object.entries(roles)) {
    if (!allowedRoles.has(role)) continue;
    const aliases = [role, `Fusion/${role}`, config?.selector];
    if (aliases.some((alias) => normalizeSelector(alias) === normalized)) return role;
  }
  return undefined;
}

function resolveConfiguredModel(value, models) {
  const normalized = normalizeSelector(value);
  if (!normalized) return undefined;
  const parsed = selectorParts(normalized);
  const matches = Object.values(models).filter((model) => {
    if (
      normalizeSelector(model.key) === normalized ||
      normalizeSelector(model.selector) === normalized ||
      normalizeSelector(model.modelId) === normalized
    ) return true;
    const modelId = normalizeSelector(model.modelId);
    if (!modelId || parsed.model !== modelId) return false;
    if (!parsed.provider) return true;
    return parsed.provider === normalizeSelector(model.providerName);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function selectorParts(value) {
  const slash = value.indexOf("/");
  if (slash < 0) return { model: value };
  const providerWithCapability = value.slice(0, slash);
  const capabilityIndex = providerWithCapability.indexOf("::");
  return {
    model: value.slice(slash + 1),
    provider: capabilityIndex >= 0 ? providerWithCapability.slice(0, capabilityIndex) : providerWithCapability
  };
}

function configuredProfileKind(headers, profiles) {
  const apiKeyId = headerValue(headers, "x-auth-api-key-id");
  if (!apiKeyId?.startsWith("profile:")) return "unknown";
  const profileId = apiKeyId.slice("profile:".length);
  if (Array.isArray(profiles?.manual) && profiles.manual.includes(profileId)) return "manual";
  if (profileId === profiles?.baseline) return "baseline";
  if (profileId === profiles?.static) return "static";
  return "unknown";
}

function safeRouteReason({ logicalRole, manualOverride, nativeReason, profileKind }) {
  if (profileKind === "baseline") return "baseline_profile";
  if (manualOverride) return "manual_override";
  if (allowedRoles.has(logicalRole)) return "v1_static_policy";
  const normalized = String(nativeReason ?? "").trim().toLowerCase();
  if (normalized === "default") return "ccr_default";
  if (normalized.startsWith("builtin:") && normalized.includes("subagent")) return "ccr_subagent";
  if (normalized.startsWith("builtin:") || normalized === "custom-router" || normalized.startsWith("rule:")) {
    return "ccr_native";
  }
  return "unclassified";
}

function roleForModelKey(modelKey, roles) {
  if (!modelKey) return undefined;
  return Object.entries(roles).find(([role, config]) =>
    allowedRoles.has(role) && config?.modelKey === modelKey
  )?.[0];
}

function normalizeRouteMetadata(value) {
  return {
    evalCaseId: safeCorrelationUuid(value?.evalCaseId ?? value?.eval_case_id),
    evalRunId: safeCorrelationUuid(value?.evalRunId ?? value?.eval_run_id),
    localOrPaid: value?.localOrPaid ?? value?.local_or_paid ?? "unknown",
    logicalRole: value?.logicalRole ?? value?.logical_role ?? UNKNOWN_VALUE,
    manualOverride: Boolean(value?.manualOverride ?? value?.manual_override),
    modelKey: nonEmptyString(value?.modelKey ?? value?.model_key) ?? null,
    provider: safeConfiguredValue(value?.provider),
    requestId: nonEmptyString(value?.requestId ?? value?.request_id),
    requestedModel: safeConfiguredValue(value?.requestedModel ?? value?.requested_model),
    routeReason: value?.routeReason ?? value?.route_reason ?? "unclassified",
    sessionHash: value?.sessionHash ?? value?.session_hash ?? null,
    timestamp: safeTimestamp(value?.timestamp)
  };
}

function modelCategory(model, fallback) {
  if (model?.category === "local" || model?.category === "paid") return model.category;
  return fallback === "local" || fallback === "paid" ? fallback : "unknown";
}

function safeRequestId(value, salt) {
  const normalized = nonEmptyString(value);
  if (!normalized) return UNKNOWN_VALUE;
  if (/^[a-zA-Z0-9_.:-]{1,128}$/.test(normalized)) return normalized;
  const digest = createHash("sha256")
    .update("company-v1-request\0", "utf8")
    .update(nonEmptyString(salt) ?? "no-salt", "utf8")
    .update("\0", "utf8")
    .update(normalized, "utf8")
    .digest("hex");
  return `sha256:${digest}`;
}

function safeUsageEventId(value) {
  const id = integer(value);
  return id !== undefined && id >= 0 ? `usage:${id}` : UNKNOWN_VALUE;
}

function safeConfiguredValue(value) {
  const normalized = nonEmptyString(value);
  return normalized && /^[a-zA-Z0-9 _.:/-]{1,160}$/.test(normalized) ? normalized : UNKNOWN_VALUE;
}

function safeSessionHash(value) {
  const normalized = nonEmptyString(value);
  return normalized && /^sha256:[a-f0-9]{64}$/.test(normalized) ? normalized : null;
}

function safeCorrelationUuid(value) {
  const normalized = nonEmptyString(value)?.toLowerCase();
  return normalized && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(normalized)
    ? normalized
    : null;
}

function safeTimestamp(value) {
  const normalized = nonEmptyString(value);
  if (!normalized) return null;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    return nonEmptyString(Array.isArray(value) ? value[0] : value);
  }
  return undefined;
}

function normalizeSelector(value) {
  return nonEmptyString(value)?.toLowerCase();
}

function tokenCount(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function integer(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.floor(parsed) : undefined;
}

function finiteNonNegative(value) {
  return Number.isFinite(value) && Number(value) >= 0 ? Number(value) : undefined;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function firstDefined(...values) {
  return values.find((value) => value !== undefined && value !== null);
}
