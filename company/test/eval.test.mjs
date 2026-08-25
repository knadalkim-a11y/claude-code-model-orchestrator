import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import yaml from "js-yaml";
import {
  EvalConfigError,
  authorizeEvalExecution,
  createEvalPlan,
  executeEvalPlan,
  formatEvalPlan,
  loadEvalDataset,
  sanitizeEvalVerificationEnvironment,
  summarizeEvalResults,
  validateEvalDataset,
  withEvalCorrelationHeaders
} from "../eval/runner/lib.mjs";

const datasetPath = path.resolve("company/eval/datasets/tasks.example.yaml");

test("example eval defaults to a non-executing Baseline/V1 plan", () => {
  const dataset = loadEvalDataset(datasetPath);
  assert.equal(dataset.synthetic, true);
  const plan = createEvalPlan(dataset);
  assert.deepEqual(plan.profileNames, ["baseline", "v1"]);
  assert.deepEqual(plan.taskIds, ["synthetic-js-bugfix"]);
  assert.equal(plan.cases.length, 2);
  assert.equal(plan.paidRunCount, 0);
  assert.equal(authorizeEvalExecution(plan, { execute: false }), null);
  assert.match(formatEvalPlan(plan), /^DRY RUN/u);
});

test("copied or modified datasets cannot retain the synthetic free-execution exemption", () => {
  const raw = yaml.load(fs.readFileSync(datasetPath, "utf8"));
  const copiedPath = path.resolve("company/eval/datasets/tasks.local.yaml");
  assert.throws(
    () => validateEvalDataset(raw, copiedPath),
    /must set paid: true/u
  );
  assert.throws(
    () => validateEvalDataset(raw, datasetPath, { sourceDigest: "modified" }),
    /must set paid: true/u
  );
});

test("rejects shell command strings and accepts only structured argv", () => {
  const raw = yaml.load(fs.readFileSync(datasetPath, "utf8"));
  raw.profiles.baseline.command = "node mock-agent.mjs";
  assert.throws(
    () => validateEvalDataset(raw, datasetPath),
    (error) => error instanceof EvalConfigError && /must be an object/u.test(error.message)
  );
});

test("paid eval requires dual opt-in and positive task/cost admission guards", () => {
  const dataset = loadEvalDataset(datasetPath);
  dataset.profiles.baseline.paid = true;
  dataset.profiles.baseline.estimatedMaxCostPerTask = 0.25;
  const plan = createEvalPlan(dataset, { profiles: ["baseline"] });

  assert.throws(
    () => authorizeEvalExecution(plan, { execute: true, allowPaid: true, env: {} }),
    /both --allow-paid and ALLOW_PAID_EVAL=true/u
  );
  assert.throws(
    () => authorizeEvalExecution(plan, {
      execute: true,
      allowPaid: true,
      env: { ALLOW_PAID_EVAL: "true", MAX_TASKS: "0", MAX_PAID_COST: "1" }
    }),
    /MAX_TASKS must be a positive integer/u
  );
  assert.throws(
    () => authorizeEvalExecution(plan, {
      execute: true,
      allowPaid: true,
      env: { ALLOW_PAID_EVAL: "true", MAX_TASKS: "1", MAX_PAID_COST: "0.1" }
    }),
    /exceeds MAX_PAID_COST/u
  );
  const grant = authorizeEvalExecution(plan, {
    execute: true,
    allowPaid: true,
    env: { ALLOW_PAID_EVAL: "true", MAX_TASKS: "1", MAX_PAID_COST: "1" }
  });
  assert.ok(grant);
});

test("paid eval refuses unknown cost estimates", () => {
  const dataset = loadEvalDataset(datasetPath);
  dataset.profiles.v1.paid = true;
  const plan = createEvalPlan(dataset, { profiles: ["v1"] });
  assert.equal(plan.estimatedMaxPaidCost, null);
  assert.throws(
    () => authorizeEvalExecution(plan, {
      execute: true,
      allowPaid: true,
      env: { ALLOW_PAID_EVAL: "true", MAX_TASKS: "1", MAX_PAID_COST: "1" }
    }),
    /explicit positive estimated maximum cost/u
  );
});

test("setup and verification environments exclude credentials and private endpoints", () => {
  const sanitized = sanitizeEvalVerificationEnvironment({
    ANTHROPIC_API_KEY: "synthetic-paid-key",
    COMPANY_TELEMETRY_SALT: "synthetic-salt",
    HTTPS_PROXY: "https://proxy.invalid",
    INTERNAL_LLM_API_KEY: "synthetic-local-key",
    INTERNAL_LLM_BASE_URL: "https://internal.invalid",
    PATH: "/safe/bin",
    TEST_DATABASE_URL: "https://database.invalid"
  });
  assert.deepEqual(sanitized, { PATH: "/safe/bin" });
});

test("eval correlation headers preserve unrelated custom headers and replace reserved values", () => {
  const headers = withEvalCorrelationHeaders(
    "X-Unrelated: retained\nX-Company-Eval-Run-Id: stale\nX-Company-Eval-Case-Id: stale",
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222"
  );
  assert.equal(headers, [
    "X-Unrelated: retained",
    "X-Company-Eval-Run-Id: 11111111-1111-4111-8111-111111111111",
    "X-Company-Eval-Case-Id: 22222222-2222-4222-8222-222222222222"
  ].join("\n"));
});

test("executes the public synthetic fixture and records redacted outcomes", async () => {
  const dataset = loadEvalDataset(datasetPath);
  const plan = createEvalPlan(dataset, { profiles: ["baseline"] });
  const grant = authorizeEvalExecution(plan, { execute: true, env: {} });
  const results = await executeEvalPlan(plan, grant, { env: process.env });
  assert.equal(results.length, 1);
  assert.equal(results[0].success, true);
  assert.equal(results[0].status, "PASS");
  assert.match(results[0].run_id, /^[a-f0-9-]{36}$/u);
  assert.match(results[0].case_id, /^[a-f0-9-]{36}$/u);
  assert.equal(results[0].verification.build.exit_code, 0);
  assert.equal(results[0].verification.test.exit_code, 0);
  assert.equal(results[0].verification.lint.exit_code, 0);
  assert.equal(results[0].verification.predefined.exit_code, 0);
  assert.equal("prompt" in results[0], false);
  assert.equal(JSON.stringify(results).includes(dataset.tasks[0].prompt), false);
  assert.equal(summarizeEvalResults(results).profiles.baseline.successRate, 100);
});

test("prompt metacharacters stay in one argv element and are never shell-evaluated", async () => {
  const dataset = loadEvalDataset(datasetPath);
  const marker = path.join(os.tmpdir(), `company-eval-injection-${process.pid}-${Date.now()}`);
  dataset.tasks[0].prompt = `safe prompt; touch ${marker}`;
  const plan = createEvalPlan(dataset, { profiles: ["v1"] });
  const grant = authorizeEvalExecution(plan, { execute: true, env: {} });
  const results = await executeEvalPlan(plan, grant, { env: process.env });
  assert.equal(results[0].success, true);
  assert.equal(fs.existsSync(marker), false);
});

test("enforces a cumulative task timeout", async () => {
  const dataset = loadEvalDataset(datasetPath);
  dataset.tasks[0].setup = null;
  dataset.tasks[0].timeoutMs = 50;
  dataset.profiles.baseline.command = {
    argv: [process.execPath, "-e", "setTimeout(() => {}, 1000)"],
    expectedExitCode: 0
  };
  const plan = createEvalPlan(dataset, { profiles: ["baseline"] });
  const grant = authorizeEvalExecution(plan, { execute: true, env: {} });
  const results = await executeEvalPlan(plan, grant, { env: process.env });
  assert.equal(results[0].success, false);
  assert.equal(results[0].status, "TIMEOUT");
  assert.equal(results[0].agent.timed_out, true);
});
