import assert from "node:assert/strict";
import test from "node:test";
import {
  UNKNOWN,
  ReportInputError,
  aggregateReport,
  createModelCatalog,
  formatReport,
  parseJsonl
} from "../lib/report.mjs";

const modelsDefinition = {
  providers: {
    anthropic: { ccr_name: "Anthropic Paid" },
    internal: { ccr_name: "Company Internal" }
  },
  models: {
    internal_glm: {
      category: "local",
      display_name: "Internal GLM",
      enabled: true,
      model_id: "glm-test",
      provider: "internal"
    },
    internal_gemma: {
      category: "local",
      display_name: "Internal Gemma",
      enabled: true,
      model_id: "gemma-test",
      provider: "internal"
    },
    claude_sonnet: {
      category: "paid",
      display_name: "Claude Sonnet",
      enabled: true,
      model_id: "sonnet-test",
      provider: "anthropic"
    },
    claude_opus: {
      category: "paid",
      display_name: "Claude Opus",
      enabled: true,
      model_id: "opus-test",
      provider: "anthropic"
    }
  }
};

const policyDefinition = {
  roles: {
    LOCAL_FAST: { candidates: ["internal_gemma"] },
    LOCAL_CODE: { candidates: ["internal_glm"] },
    PAID_BALANCED: { candidates: ["claude_sonnet"] },
    PAID_STRONG: { candidates: ["claude_opus"] }
  }
};

const pricingDefinition = {
  pricing: {
    internal_glm: zeroPricing(),
    internal_gemma: zeroPricing(),
    claude_sonnet: price(2, 4, 1, 3),
    claude_opus: price(10, 20, 5, 6)
  },
  baselines: {
    sonnet_only: { model: "claude_sonnet", strategy: "model" },
    role_map: {
      strategy: "role_map",
      roles: {
        LOCAL_FAST: "internal_gemma",
        LOCAL_CODE: "internal_glm",
        PAID_BALANCED: "claude_sonnet",
        PAID_STRONG: "claude_sonnet"
      }
    }
  }
};

const evalRunId = "11111111-1111-4111-8111-111111111111";
const evalCaseOne = "22222222-2222-4222-8222-222222222222";
const evalCaseTwo = "33333333-3333-4333-8333-333333333333";

test("aggregates model, category, latency, error, override, baseline, and success KPIs", () => {
  const catalog = createModelCatalog(modelsDefinition, policyDefinition, {});
  const records = [
    event("usage:1", "internal_glm", "LOCAL_CODE", {
      eval_case_id: evalCaseOne,
      eval_run_id: evalRunId,
      input_tokens: 1_000_000,
      latency_ms: 100,
      estimated_api_cost: 0
    }),
    event("usage:2", "internal_gemma", "LOCAL_FAST", {
      eval_case_id: evalCaseOne,
      eval_run_id: evalRunId,
      output_tokens: 1_000_000,
      latency_ms: 300,
      status_code: 403,
      error_type: "HTTP_403",
      estimated_api_cost: 0
    }),
    event("usage:3", "claude_sonnet", "PAID_BALANCED", {
      eval_case_id: evalCaseOne,
      eval_run_id: evalRunId,
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cache_read_tokens: 1_000_000,
      cache_write_tokens: 1_000_000,
      latency_ms: 200,
      status_code: 429,
      error_type: "HTTP_429",
      manual_override: true,
      estimated_api_cost: 10
    }),
    event("usage:4", "claude_opus", "PAID_STRONG", {
      eval_case_id: evalCaseTwo,
      eval_run_id: evalRunId,
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      latency_ms: 400,
      status_code: 503,
      error_type: "HTTP_5XX",
      manual_override: true,
      estimated_api_cost: 30,
      timestamp: "2026-08-25T00:01:02.000Z"
    }),
    event("usage:1", "internal_glm", "LOCAL_CODE", {
      input_tokens: 999_000_000,
      estimated_api_cost: 0
    })
  ];

  const report = aggregateReport(records, {
    baselineName: "sonnet_only",
    catalog,
    evalResults: [
      {
        case_id: evalCaseOne,
        completed_at: "2026-08-25T00:00:04.500Z",
        duration_ms: 1000,
        profile: "v1",
        run_id: evalRunId,
        started_at: "2026-08-25T00:00:00.000Z",
        success: true
      },
      {
        case_id: evalCaseTwo,
        completed_at: "2026-08-25T00:01:03.000Z",
        duration_ms: 3000,
        profile: "v1",
        run_id: evalRunId,
        started_at: "2026-08-25T00:01:00.000Z",
        success: false
      }
    ],
    pricing: pricingDefinition
  });

  assert.equal(report.totalCalls, 4);
  assert.equal(report.duplicatesSkipped, 1);
  assert.equal(report.totalTokens, 8_000_000);
  assert.equal(report.models.internal_glm.calls, 1);
  assert.equal(report.models.internal_gemma.calls, 1);
  assert.equal(report.models.claude_sonnet.calls, 1);
  assert.equal(report.models.claude_opus.calls, 1);
  assert.equal(report.localCallRatio, 50);
  assert.equal(report.paidCallRatio, 50);
  assert.equal(report.localTokenRatio, 25);
  assert.equal(report.paidTokenRatio, 75);
  assert.equal(report.actualAnthropicApiCost, 40);
  assert.equal(report.estimatedBaselineCost, 22);
  assert.equal(report.estimatedSaving, -18);
  assert.equal(report.savingPercent, (-18 / 22) * 100);
  assert.equal(report.averageLatencyMs, 250);
  assert.equal(report.medianLatencyMs, 250);
  assert.deepEqual(report.statusCounts, { http403: 1, http429: 1, http5xx: 1 });
  assert.equal(report.manualSonnetOverrides, 1);
  assert.equal(report.manualOpusOverrides, 1);
  assert.equal(report.evaluatedTasks, 2);
  assert.equal(report.successfulTasks, 1);
  assert.equal(report.taskSuccessRate, 50);
  assert.equal(report.averageTaskCompletionTimeMs, 2000);
  assert.equal(report.evalAnthropicApiCost, 40);
  assert.equal(report.costPerSuccessfulTask, 40);
  assert.match(formatReport(report, catalog), /Actual Anthropic API Cost: \$40\.000000/u);
});

test("cost per successful task uses only correlated telemetry inside selected eval windows", () => {
  const catalog = createModelCatalog(modelsDefinition, policyDefinition, {});
  const records = [
    event("usage:1", "claude_sonnet", "PAID_BALANCED", {
      eval_case_id: evalCaseOne,
      eval_run_id: evalRunId,
      input_tokens: 1_000_000,
      estimated_api_cost: 2,
      timestamp: "2026-08-25T00:00:01.000Z"
    }),
    event("usage:2", "claude_opus", "PAID_STRONG", {
      input_tokens: 1_000_000,
      estimated_api_cost: 20,
      timestamp: "2026-08-25T00:00:01.500Z"
    })
  ];
  const report = aggregateReport(records, {
    catalog,
    evalResults: [{
      case_id: evalCaseOne,
      completed_at: "2026-08-25T00:00:02.000Z",
      profile: "v1",
      run_id: evalRunId,
      started_at: "2026-08-25T00:00:00.000Z",
      success: true
    }],
    pricing: pricingDefinition
  });

  assert.equal(report.actualAnthropicApiCost, 22);
  assert.equal(report.evalAnthropicApiCost, 2);
  assert.equal(report.costPerSuccessfulTask, 2);
});

test("cost per successful task stays UNKNOWN without attributable eval timestamps", () => {
  const catalog = createModelCatalog(modelsDefinition, policyDefinition, {});
  const report = aggregateReport([
    event("usage:1", "claude_sonnet", "PAID_BALANCED", {
      input_tokens: 1_000_000,
      estimated_api_cost: 2
    })
  ], {
    catalog,
    evalResults: [{ profile: "v1", success: true }],
    pricing: pricingDefinition
  });

  assert.equal(report.actualAnthropicApiCost, 2);
  assert.equal(report.evalAnthropicApiCost, UNKNOWN);
  assert.equal(report.costPerSuccessfulTask, UNKNOWN);
});

test("preserves UNKNOWN when any paid-token price is not configured", () => {
  const catalog = createModelCatalog(modelsDefinition, policyDefinition, {});
  const pricing = structuredClone(pricingDefinition);
  pricing.pricing.claude_sonnet.output_per_million = null;
  const report = aggregateReport([
    event("usage:1", "claude_sonnet", "PAID_BALANCED", {
      output_tokens: 1,
      estimated_api_cost: UNKNOWN
    })
  ], {
    baselineName: "sonnet_only",
    catalog,
    evalResults: [{ success: true }],
    pricing
  });
  assert.equal(report.actualAnthropicApiCost, UNKNOWN);
  assert.equal(report.estimatedBaselineCost, UNKNOWN);
  assert.equal(report.estimatedSaving, UNKNOWN);
  assert.equal(report.savingPercent, UNKNOWN);
  assert.equal(report.costPerSuccessfulTask, UNKNOWN);
});

test("missing usage makes token ratios and a paid baseline UNKNOWN", () => {
  const catalog = createModelCatalog(modelsDefinition, policyDefinition, {});
  const report = aggregateReport([
    event("usage:1", "internal_glm", "LOCAL_CODE", {
      estimated_api_cost: 0,
      token_usage_status: "MISSING"
    }),
    event("usage:2", "claude_sonnet", "PAID_BALANCED", {
      estimated_api_cost: 2,
      input_tokens: 1_000_000,
      token_usage_status: "OBSERVED"
    })
  ], {
    baselineName: "sonnet_only",
    catalog,
    pricing: pricingDefinition
  });

  assert.equal(report.actualAnthropicApiCost, 2);
  assert.equal(report.missingTokenUsageCalls, 1);
  assert.equal(report.localTokenRatio, UNKNOWN);
  assert.equal(report.paidTokenRatio, UNKNOWN);
  assert.equal(report.models.internal_glm.tokenRatio, UNKNOWN);
  assert.equal(report.models.claude_sonnet.tokenRatio, UNKNOWN);
  assert.equal(report.estimatedBaselineCost, UNKNOWN);
});

test("missing paid usage keeps actual cost UNKNOWN despite a legacy numeric estimate", () => {
  const catalog = createModelCatalog(modelsDefinition, policyDefinition, {});
  const report = aggregateReport([
    event("usage:1", "claude_sonnet", "PAID_BALANCED", {
      estimated_api_cost: 0,
      token_usage_status: "MISSING"
    })
  ], {
    baselineName: "sonnet_only",
    catalog,
    pricing: pricingDefinition
  });

  assert.equal(report.actualAnthropicApiCost, UNKNOWN);
  assert.equal(report.estimatedBaselineCost, UNKNOWN);
});

test("total-only usage contributes token totals while component-based paid cost stays UNKNOWN", () => {
  const catalog = createModelCatalog(modelsDefinition, policyDefinition, {});
  const report = aggregateReport([
    event("usage:1", "claude_sonnet", "PAID_BALANCED", {
      estimated_api_cost: 0,
      token_usage_status: "TOTAL_ONLY",
      total_tokens: 321
    })
  ], {
    baselineName: "sonnet_only",
    catalog,
    pricing: pricingDefinition
  });

  assert.equal(report.totalTokens, 321);
  assert.equal(report.models.claude_sonnet.totalTokens, 321);
  assert.equal(report.totalOnlyTokenUsageCalls, 1);
  assert.equal(report.missingTokenUsageCalls, 0);
  assert.equal(report.paidTokenRatio, 100);
  assert.equal(report.actualAnthropicApiCost, UNKNOWN);
  assert.equal(report.estimatedBaselineCost, UNKNOWN);
});

test("supports configured role_map baselines and Fusion logical aliases", () => {
  const catalog = createModelCatalog(modelsDefinition, policyDefinition, {});
  const report = aggregateReport([
    event("usage:1", "Fusion/PAID_STRONG", "PAID_STRONG", {
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      estimated_api_cost: 30
    })
  ], {
    baselineName: "role_map",
    catalog,
    pricing: pricingDefinition
  });
  assert.equal(report.models.claude_opus.calls, 1);
  assert.equal(report.actualAnthropicApiCost, 30);
  assert.equal(report.estimatedBaselineCost, 6);
});

test("uses the event-time explicit cost for actuals and current config for baselines", () => {
  const catalog = createModelCatalog(modelsDefinition, policyDefinition, {});
  const changedPricing = structuredClone(pricingDefinition);
  changedPricing.pricing.claude_sonnet = price(100, 100, 100, 100);
  const report = aggregateReport([
    event("usage:1", "claude_sonnet", "PAID_BALANCED", {
      input_tokens: 1_000_000,
      estimated_api_cost: 2
    })
  ], {
    baselineName: "sonnet_only",
    catalog,
    pricing: changedPricing
  });
  assert.equal(report.actualAnthropicApiCost, 2);
  assert.equal(report.estimatedBaselineCost, 100);
});

test("rejects malformed JSONL without echoing its contents", () => {
  assert.throws(
    () => parseJsonl('{"authorization":"sensitive"}\nnot-json', "telemetry"),
    (error) => error instanceof ReportInputError &&
      error.message === "telemetry line 2 is not valid JSON." &&
      !error.message.includes("sensitive")
  );
});

test("rejects negative telemetry counters", () => {
  const catalog = createModelCatalog(modelsDefinition, policyDefinition, {});
  assert.throws(
    () => aggregateReport([event("usage:1", "internal_glm", "LOCAL_CODE", { input_tokens: -1 })], {
      catalog,
      pricing: pricingDefinition
    }),
    /must be a non-negative number/u
  );
});

function event(id, modelKey, role, values = {}) {
  return {
    schema_version: 1,
    usage_event_id: id,
    timestamp: `2026-08-25T00:00:0${id.at(-1)}.000Z`,
    logical_role: role,
    model_key: modelKey,
    actual_model: modelKey,
    local_or_paid: modelKey.startsWith("internal_") ? "local" : "paid",
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    latency_ms: 0,
    manual_override: false,
    ...values
  };
}

function price(input, output, cacheRead, cacheWrite) {
  return {
    input_per_million: input,
    output_per_million: output,
    cache_read_per_million: cacheRead,
    cache_write_per_million: cacheWrite
  };
}

function zeroPricing() {
  return price(0, 0, 0, 0);
}
