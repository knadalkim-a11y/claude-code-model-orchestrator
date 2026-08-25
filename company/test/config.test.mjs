import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import {
  CompanyConfigError,
  loadCompanyDefinition,
  materializeCompanyDefinition
} from "../lib/definition.mjs";
import {
  assertGeneratedConfigContainsNoSecrets,
  buildCcrLegacyConfig
} from "../lib/compiler.mjs";
import { COMPANY_PROJECT_ROOT, parseSetupArgs, writeSetupConfig } from "../scripts/setup.mjs";
import { companyRuntimeEnvironment, resolveStartRequest } from "../scripts/start.mjs";

const companyDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const paths = {
  models: path.join(companyDir, "config", "models.example.yaml"),
  policy: path.join(companyDir, "config", "policy.v1.example.yaml"),
  pricing: path.join(companyDir, "config", "pricing.example.yaml")
};
const env = {
  ANTHROPIC_API_KEY: "paid-test-secret",
  ANTHROPIC_OPUS_MODEL_ID: "paid-opus-id",
  ANTHROPIC_SONNET_MODEL_ID: "paid-sonnet-id",
  INTERNAL_GEMMA_MODEL_ID: "local-gemma-id",
  INTERNAL_GLM_MODEL_ID: "local-glm-id",
  INTERNAL_LLM_API_KEY: "internal-test-secret",
  INTERNAL_LLM_BASE_URL: "https://internal.invalid/v1"
};

function compile(testEnv = env) {
  const definition = loadCompanyDefinition(paths);
  const materialized = materializeCompanyDefinition(definition, testEnv);
  const config = buildCcrLegacyConfig(materialized, {
    extensionModulePath: path.join(companyDir, "extension", "index.cjs")
  });
  return { config, definition, materialized };
}

test("logical roles materialize separately from physical model ids", () => {
  const { materialized } = compile();
  assert.equal(materialized.roles.LOCAL_FAST.modelKey, "internal_gemma");
  assert.equal(materialized.roles.LOCAL_CODE.modelKey, "internal_glm");
  assert.equal(materialized.roles.PAID_BALANCED.selector, "Fusion/PAID_BALANCED");
  assert.equal(materialized.roles.LOCAL_CODE.model.selector, "Company Internal/local-glm-id");
});

test("candidate order can swap GLM and Gemma without code changes", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "company-policy-"));
  const policy = yaml.load(fs.readFileSync(paths.policy, "utf8"));
  policy.roles.LOCAL_FAST.candidates = ["internal_glm", "internal_gemma"];
  const policyPath = path.join(temporary, "policy.yaml");
  fs.writeFileSync(policyPath, yaml.dump(policy));
  const definition = loadCompanyDefinition({ ...paths, policy: policyPath });
  const materialized = materializeCompanyDefinition(definition, env);
  assert.equal(materialized.roles.LOCAL_FAST.modelKey, "internal_glm");
});

test("generated config keeps credentials out of persistent provider fields", () => {
  const { config, materialized } = compile();
  assertGeneratedConfigContainsNoSecrets(config, materialized, env);
  assert.ok(config.Providers.every((provider) => provider.api_key === ""));
  const serialized = JSON.stringify(config);
  assert.equal(serialized.includes(env.INTERNAL_LLM_API_KEY), false);
  assert.equal(serialized.includes(env.ANTHROPIC_API_KEY), false);
  assert.equal(config.observability.requestLogBodyCapture, "none");
});

test("static profile uses opusplan aliases without a rewrite rule", () => {
  const { config } = compile();
  const profile = config.profile.profiles.find((item) => item.id === "company-v1-static");
  assert.equal(profile.model, "");
  assert.equal(profile.haikuModel, "Fusion/LOCAL_FAST");
  assert.equal(profile.sonnetModel, "Fusion/LOCAL_CODE");
  assert.equal(profile.opusModel, "Fusion/PAID_STRONG");
  assert.deepEqual(profile.routing.rules, []);
  assert.deepEqual(config.Router.rules, []);
  assert.equal(config.Router.fallback.mode, "off");
});

test("force profiles pin main, tier aliases, and subagents", () => {
  const { config } = compile();
  const profile = config.profile.profiles.find((item) => item.id === "company-force-local-glm");
  assert.equal(profile.model, "Company Internal/local-glm-id");
  assert.equal(profile.haikuModel, profile.model);
  assert.equal(profile.sonnetModel, profile.model);
  assert.equal(profile.opusModel, profile.model);
  assert.equal(profile.env.CLAUDE_CODE_SUBAGENT_MODEL, profile.model);
});

test("missing env errors name variables but never expose adjacent values", () => {
  const definition = loadCompanyDefinition(paths);
  assert.throws(
    () => materializeCompanyDefinition(definition, { INTERNAL_LLM_API_KEY: "must-not-leak" }),
    (error) => {
      assert.ok(error instanceof CompanyConfigError);
      assert.match(error.message, /INTERNAL_LLM_BASE_URL/);
      assert.equal(error.message.includes("must-not-leak"), false);
      return true;
    }
  );
});

test("local endpoint and model literals are rejected", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "company-models-"));
  const models = yaml.load(fs.readFileSync(paths.models, "utf8"));
  models.providers.internal.base_url = "https://should-not-be-committed.invalid";
  delete models.providers.internal.base_url_env;
  const modelsPath = path.join(temporary, "models.yaml");
  fs.writeFileSync(modelsPath, yaml.dump(models));
  assert.throws(
    () => loadCompanyDefinition({ ...paths, models: modelsPath }),
    /must use base_url_env/
  );
});

test("resolved endpoint cannot carry credentials or query secrets", () => {
  const definition = loadCompanyDefinition(paths);
  assert.throws(
    () => materializeCompanyDefinition(definition, {
      ...env,
      INTERNAL_LLM_BASE_URL: "https://example.invalid/v1?api_key=do-not-store"
    }),
    (error) => {
      assert.match(error.message, /INTERNAL_LLM_BASE_URL/);
      assert.equal(error.message.includes("do-not-store"), false);
      return true;
    }
  );
});

test("setup parser rejects missing values and writer refuses SQLite state", () => {
  assert.throws(() => parseSetupArgs(["--models"]), /requires a path/);
  if (process.platform !== "win32") {
    assert.equal(
      parseSetupArgs([], { CCR_INTERNAL_HOME_DIR: "/tmp/company-ccr-home" }).output,
      "/tmp/company-ccr-home/.claude-code-router/config.json"
    );
  }
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "company-setup-"));
  fs.writeFileSync(path.join(temporary, "config.sqlite"), "occupied");
  assert.throws(
    () => writeSetupConfig(path.join(temporary, "config.json"), {}),
    /will not overwrite/
  );
});

test("setup writer creates a private API-key-free bootstrap file", () => {
  const { config } = compile();
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "company-setup-write-"));
  const output = path.join(temporary, "nested", "config.json");
  writeSetupConfig(output, config);
  const serialized = fs.readFileSync(output, "utf8");
  assert.deepEqual(JSON.parse(serialized), config);
  assert.equal(serialized.includes(env.INTERNAL_LLM_API_KEY), false);
  assert.equal(serialized.includes(env.ANTHROPIC_API_KEY), false);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  }
});

test("setup writer never changes permissions on an existing output directory", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX directory mode assertion is not available on Windows.");
    return;
  }
  const { config } = compile();
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "company-setup-existing-parent-"));
  fs.chmodSync(temporary, 0o755);
  writeSetupConfig(path.join(temporary, "config.json"), config);
  assert.equal(fs.statSync(temporary).mode & 0o777, 0o755);
});

test("setup writer refuses to materialize endpoint and model ids inside the public checkout", () => {
  assert.throws(
    () => writeSetupConfig(path.join(COMPANY_PROJECT_ROOT, "generated-company-config.json"), {}),
    /must be written outside this public checkout/u
  );
});

test("setup writer resolves parent symlinks before enforcing the public checkout boundary", (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "company-setup-symlink-"));
  const link = path.join(temporary, "checkout-link");
  try {
    fs.symlinkSync(COMPANY_PROJECT_ROOT, link, process.platform === "win32" ? "junction" : "dir");
  } catch {
    t.skip("Directory symlinks are unavailable on this platform.");
    return;
  }
  assert.throws(
    () => writeSetupConfig(path.join(link, "generated-through-link.json"), {}),
    /must be written outside this public checkout/u
  );
});

test("company start defaults static mode to opusplan and resolves force aliases", () => {
  assert.deepEqual(resolveStartRequest([], {}), {
    agentArgs: ["--model", "opusplan"],
    profileId: "company-v1-static"
  });
  assert.deepEqual(resolveStartRequest(["--profile", "local-glm"], {}), {
    agentArgs: [],
    profileId: "company-force-local-glm"
  });
  assert.deepEqual(resolveStartRequest(["--", "--model", "opusplan"], { COMPANY_CCR_PROFILE: "v1" }), {
    agentArgs: ["--model", "opusplan"],
    profileId: "company-v1-static"
  });
  assert.throws(() => resolveStartRequest(["--profile", "unknown"], {}), /Unknown company profile/);
});

test("company start uses the same local policy profile ids as setup", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "company-start-policy-"));
  const policy = yaml.load(fs.readFileSync(paths.policy, "utf8"));
  policy.static_profile.id = "custom-v1-static";
  policy.eval_profiles.v1.profile = "custom-v1-static";
  policy.manual_profiles.find((profile) => profile.model === "internal_glm").id = "custom-force-glm";
  const policyPath = path.join(temporary, "policy.yaml");
  fs.writeFileSync(policyPath, yaml.dump(policy));
  const startEnv = { COMPANY_POLICY_CONFIG: policyPath };

  assert.deepEqual(resolveStartRequest([], startEnv), {
    agentArgs: ["--model", "opusplan"],
    profileId: "custom-v1-static"
  });
  assert.deepEqual(resolveStartRequest(["--profile", "local-glm"], startEnv), {
    agentArgs: [],
    profileId: "custom-force-glm"
  });
});

test("company start forces gateway payload logging off", () => {
  const original = {
    GATEWAY_LOG_ENABLED: "true",
    GATEWAY_LOG_LEVEL: "debug",
    INTERNAL_LLM_API_KEY: "synthetic-key"
  };
  const runtime = companyRuntimeEnvironment(original);
  assert.equal(runtime.GATEWAY_LOG_ENABLED, "false");
  assert.equal(runtime.GATEWAY_LOG_LEVEL, "silent");
  assert.equal(runtime.INTERNAL_LLM_API_KEY, "synthetic-key");
  assert.equal(original.GATEWAY_LOG_ENABLED, "true");
});
