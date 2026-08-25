import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import {
  UNKNOWN_COST,
  buildTelemetryEvent,
  calculateExplicitApiCost,
  classifyHttpError,
  deriveRouteMetadata,
  hashSessionId,
  serializeTelemetryEvent,
  telemetryEnabled
} from "../lib/telemetry.mjs";

const require = createRequire(import.meta.url);
const extension = require("../extension/index.cjs");

const pluginConfig = {
  apiVersion: 1,
  models: {
    internal_glm: {
      category: "local",
      modelId: "glm-runtime-id",
      pricing: {
        cacheReadPerMillion: 0,
        cacheWritePerMillion: 0,
        inputPerMillion: 0,
        outputPerMillion: 0
      },
      providerName: "Company Internal",
      selector: "Company Internal/glm-runtime-id"
    },
    claude_sonnet: {
      category: "paid",
      modelId: "claude-sonnet-runtime-id",
      pricing: {
        cacheReadPerMillion: null,
        cacheWritePerMillion: null,
        inputPerMillion: null,
        outputPerMillion: null
      },
      providerName: "Anthropic Paid",
      selector: "Anthropic Paid/claude-sonnet-runtime-id"
    }
  },
  profiles: {
    baseline: "company-baseline-sonnet-only",
    manual: ["company-force-local-glm", "company-force-paid-sonnet"],
    static: "company-v1-static"
  },
  roles: {
    LOCAL_CODE: {
      modelKey: "internal_glm",
      physicalSelector: "Company Internal/glm-runtime-id",
      selector: "Fusion/LOCAL_CODE"
    },
    PAID_BALANCED: {
      modelKey: "claude_sonnet",
      physicalSelector: "Anthropic Paid/claude-sonnet-runtime-id",
      selector: "Fusion/PAID_BALANCED"
    }
  }
};

test("telemetry enabled requires an explicit truthy value", () => {
  assert.equal(telemetryEnabled(undefined), false);
  assert.equal(telemetryEnabled("false"), false);
  assert.equal(telemetryEnabled("true"), true);
  assert.equal(telemetryEnabled("ON"), true);
});

test("extension injects runtime credentials only through the provider auth plugin", async (t) => {
  const previousKey = process.env.TEST_COMPANY_RUNTIME_KEY;
  const previousHeader = process.env.COMPANY_CCR_BEARER_TEST_COMPANY_RUNTIME_KEY;
  const previousTelemetry = process.env.COMPANY_TELEMETRY_ENABLED;
  process.env.TEST_COMPANY_RUNTIME_KEY = "synthetic-runtime-key";
  process.env.COMPANY_TELEMETRY_ENABLED = "false";
  t.after(() => {
    restoreEnv("TEST_COMPANY_RUNTIME_KEY", previousKey);
    restoreEnv("COMPANY_CCR_BEARER_TEST_COMPANY_RUNTIME_KEY", previousHeader);
    restoreEnv("COMPANY_TELEMETRY_ENABLED", previousTelemetry);
  });

  const providerPlugins = [];
  const transforms = [];
  const registration = await extension.setup({
    async openSqliteStore(options) {
      options.migrate({ exec() {} });
      return { exec() { return []; } };
    },
    logger: { warn() {} },
    paths: { dataDir: "/not-read-when-disabled", pluginDataDir: "/not-written-when-disabled" },
    pluginConfig: {
      apiVersion: 1,
      models: {},
      profiles: {},
      providers: [{ apiKeyEnv: "TEST_COMPANY_RUNTIME_KEY", auth: "bearer", name: "Synthetic Provider" }],
      roles: {},
      telemetry: { enabledEnv: "COMPANY_TELEMETRY_ENABLED" }
    },
    registerCoreGatewayProviderPlugin(plugin) { providerPlugins.push(plugin); },
    registerGatewayRequestTransform(transform) { transforms.push(transform); }
  });

  assert.equal(providerPlugins.length, 1);
  assert.deepEqual(providerPlugins[0], {
    auth: {
      headers: {
        authorization: { from: "env.COMPANY_CCR_BEARER_TEST_COMPANY_RUNTIME_KEY" }
      },
      removeHeaders: ["x-api-key", "api-key"],
      strict: true
    },
    key: "company-v1-env-auth-synthetic-provider",
    providerName: "Synthetic Provider"
  });
  assert.equal(transforms.length, 1);
  assert.equal(transforms[0].transform({}), false);
  assert.equal(process.env.COMPANY_CCR_BEARER_TEST_COMPANY_RUNTIME_KEY, "Bearer synthetic-runtime-key");
  assert.equal(JSON.stringify(providerPlugins).includes("synthetic-runtime-key"), false);
  assert.equal(JSON.stringify(transforms).includes("synthetic-runtime-key"), false);
  await registration.stop();
  assert.equal(process.env.COMPANY_CCR_BEARER_TEST_COMPANY_RUNTIME_KEY, previousHeader);
});

test("missing provider credentials report only the environment variable name", async (t) => {
  const previous = process.env.TEST_COMPANY_MISSING_KEY;
  delete process.env.TEST_COMPANY_MISSING_KEY;
  t.after(() => restoreEnv("TEST_COMPANY_MISSING_KEY", previous));
  await assert.rejects(() => extension.setup({
    pluginConfig: {
      apiVersion: 1,
      providers: [{ apiKeyEnv: "TEST_COMPANY_MISSING_KEY", auth: "x-api-key", name: "Synthetic Provider" }]
    },
    registerCoreGatewayProviderPlugin() {
      throw new Error("provider registration must not run");
    }
  }), {
    message: "Missing required environment variable: TEST_COMPANY_MISSING_KEY."
  });
});

test("session hashes are deterministic, salted, and do not reveal the session", () => {
  const session = "private-session-value";
  const first = hashSessionId(session, "salt-a");
  assert.equal(first, hashSessionId(session, "salt-a"));
  assert.notEqual(first, hashSessionId(session, "salt-b"));
  assert.match(first, /^sha256:[a-f0-9]{64}$/);
  assert.equal(first.includes(session), false);
  assert.equal(hashSessionId(undefined, "salt-a"), null);
});

test("route metadata recognizes static roles without storing request content", () => {
  const metadata = deriveRouteMetadata({
    body: {
      messages: [{ content: "do not retain this prompt", role: "user" }],
      model: "Fusion/LOCAL_CODE"
    },
    headers: {
      authorization: "do-not-retain-this-key",
      "x-auth-api-key-id": "profile:company-v1-static",
      "x-ccr-route-reason": "default"
    },
    requestId: "request-1",
    routedModel: "Company Internal/glm-runtime-id",
    sessionId: "private-session"
  }, pluginConfig, "test-salt", { now: "2026-01-02T03:04:05.000Z" });

  assert.deepEqual(metadata, {
    localOrPaid: "local",
    logicalRole: "LOCAL_CODE",
    manualOverride: false,
    modelKey: "internal_glm",
    provider: "Company Internal",
    requestId: "request-1",
    requestedModel: "LOCAL_CODE",
    routeReason: "v1_static_policy",
    sessionHash: hashSessionId("private-session", "test-salt"),
    timestamp: "2026-01-02T03:04:05.000Z"
  });
  const serialized = JSON.stringify(metadata);
  assert.equal(serialized.includes("do not retain"), false);
  assert.equal(serialized.includes("authorization"), false);
  assert.equal(serialized.includes("private-session"), false);
});

test("manual and baseline profiles have explicit safe route reasons", () => {
  const manual = deriveRouteMetadata({
    body: { model: "Company Internal/glm-runtime-id" },
    headers: { "x-auth-api-key-id": "profile:company-force-local-glm" },
    requestId: "request-manual"
  }, pluginConfig, "test-salt");
  assert.equal(manual.manualOverride, true);
  assert.equal(manual.routeReason, "manual_override");
  assert.equal(manual.requestedModel, "internal_glm");

  const baseline = deriveRouteMetadata({
    body: { model: "Anthropic Paid/claude-sonnet-runtime-id" },
    headers: { "x-auth-api-key-id": "profile:company-baseline-sonnet-only" },
    requestId: "request-baseline"
  }, pluginConfig, "test-salt");
  assert.equal(baseline.manualOverride, false);
  assert.equal(baseline.routeReason, "baseline_profile");

  const staticPhysical = deriveRouteMetadata({
    body: { model: "Company Internal/glm-runtime-id" },
    headers: { "x-auth-api-key-id": "profile:company-v1-static" },
    requestId: "request-static-physical"
  }, pluginConfig, "test-salt");
  assert.equal(staticPhysical.logicalRole, "LOCAL_CODE");
  assert.equal(staticPhysical.manualOverride, false);
  assert.equal(staticPhysical.routeReason, "v1_static_policy");
});

test("HTTP errors are classified without retaining raw errors", () => {
  assert.equal(classifyHttpError(200), null);
  assert.equal(classifyHttpError(403), "HTTP_403");
  assert.equal(classifyHttpError(429), "HTTP_429");
  assert.equal(classifyHttpError(503), "HTTP_5XX");
  assert.equal(classifyHttpError(400), "HTTP_4XX");
  assert.equal(classifyHttpError(0), "UNKNOWN");
});

test("cost uses explicit prices, keeps missing paid prices UNKNOWN, and makes local zero", () => {
  const usage = {
    cache_read_tokens: 250_000,
    cache_write_tokens: 100_000,
    input_tokens: 1_000_000,
    output_tokens: 500_000
  };
  assert.equal(calculateExplicitApiCost(usage, {
    cacheReadPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
    inputPerMillion: 3,
    outputPerMillion: 15
  }, "paid"), 10.95);
  assert.equal(calculateExplicitApiCost(usage, {
    cacheReadPerMillion: null,
    cacheWritePerMillion: null,
    inputPerMillion: 3,
    outputPerMillion: 15
  }, "paid"), UNKNOWN_COST);
  assert.equal(calculateExplicitApiCost(usage, undefined, "local"), 0);
});

test("telemetry events export only the privacy-safe schema", () => {
  const secret = "secret-value-that-must-not-appear";
  const metadata = deriveRouteMetadata({
    body: { model: "Fusion/LOCAL_CODE", prompt: secret },
    headers: { authorization: secret, "x-auth-api-key-id": "profile:company-v1-static" },
    requestId: "request-telemetry",
    routedModel: "Company Internal/glm-runtime-id",
    sessionId: secret
  }, pluginConfig, "test-salt", { now: "2026-01-02T03:04:05.000Z" });
  const event = buildTelemetryEvent({
    cache_read_tokens: 30,
    cache_write_tokens: 40,
    created_at: "2026-01-02T03:04:06.000Z",
    duration_ms: 125,
    error: secret,
    headers: { authorization: secret },
    id: 17,
    input_tokens: 10,
    logical_model: "Fusion/LOCAL_CODE",
    model: "glm-runtime-id",
    output_tokens: 20,
    prompt: secret,
    provider: "Company Internal",
    request_id: "request-telemetry",
    status_code: 503,
    url: `https://${secret}.invalid`
  }, metadata, {
    error: secret,
    request_headers: secret,
    response_body_text: secret,
    response_model: "glm-runtime-id",
    route_attempt_count: 2,
    status_code: 503
  }, pluginConfig, "test-salt");
  const serialized = serializeTelemetryEvent({ ...event, prompt: secret, headers: secret, error: secret });
  const parsed = JSON.parse(serialized);

  assert.equal(serialized.includes(secret), false);
  assert.equal(parsed.schema_version, 1);
  assert.equal(parsed.usage_event_id, "usage:17");
  assert.equal(parsed.actual_model, "internal_glm");
  assert.equal(parsed.local_or_paid, "local");
  assert.equal(parsed.estimated_api_cost, 0);
  assert.equal(parsed.error_type, "HTTP_5XX");
  assert.equal(parsed.fallback, true);
  assert.equal(parsed.fallback_reason, "retry_or_model_chain");
  assert.equal("prompt" in parsed, false);
  assert.equal("headers" in parsed, false);
  assert.equal("error" in parsed, false);
  assert.equal("url" in parsed, false);
});

test("unavailable fallback evidence and paid pricing remain explicitly unknown", () => {
  const event = buildTelemetryEvent({
    created_at: "2026-01-02T03:04:06.000Z",
    id: 18,
    logical_model: "Fusion/PAID_BALANCED",
    model: "claude-sonnet-runtime-id",
    request_id: "request-paid",
    status_code: 200
  }, {
    logicalRole: "PAID_BALANCED",
    manualOverride: true,
    modelKey: "claude_sonnet",
    provider: "Anthropic Paid",
    requestId: "request-paid",
    requestedModel: "claude_sonnet",
    routeReason: "manual_override",
    sessionHash: null,
    timestamp: "2026-01-02T03:04:05.000Z"
  }, undefined, pluginConfig, "test-salt");

  assert.equal(event.fallback, null);
  assert.equal(event.fallback_reason, null);
  assert.equal(event.estimated_api_cost, UNKNOWN_COST);
});

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
