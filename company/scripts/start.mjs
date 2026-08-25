#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CompanyConfigError, loadCompanyDefinition } from "../lib/definition.mjs";

const companyDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const projectRoot = path.resolve(companyDir, "..");

export function resolveStartRequest(argv, env = process.env) {
  const definition = loadCompanyDefinition({
    models: resolveConfigPath(env.COMPANY_MODELS_CONFIG, "models.local.yaml", "models.example.yaml"),
    policy: resolveConfigPath(env.COMPANY_POLICY_CONFIG, "policy.v1.local.yaml", "policy.v1.example.yaml"),
    pricing: resolveConfigPath(env.COMPANY_PRICING_CONFIG, "pricing.local.yaml", "pricing.example.yaml")
  });
  const manualProfileByModel = new Map(
    definition.policy.manual_profiles.map((profile) => [profile.model, profile.id])
  );
  const aliases = {
    baseline: definition.policy.eval_profiles.baseline.id,
    "local-gemma": manualProfileByModel.get("internal_gemma"),
    "local-glm": manualProfileByModel.get("internal_glm"),
    opus: manualProfileByModel.get("claude_opus"),
    sonnet: manualProfileByModel.get("claude_sonnet"),
    v1: definition.policy.static_profile.id
  };
  const knownIds = new Set([
    definition.policy.static_profile.id,
    definition.policy.eval_profiles.baseline.id,
    ...definition.policy.manual_profiles.map((profile) => profile.id)
  ]);
  let profileRef = env.COMPANY_CCR_PROFILE?.trim() || "v1";
  let agentArgs = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--profile") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new CompanyConfigError("--profile requires a profile id or alias.");
      profileRef = value;
      index += 1;
      continue;
    }
    if (argument === "--") {
      agentArgs = argv.slice(index + 1);
      break;
    }
    if (argument === "--help" || argument === "-h") return { help: true };
    throw new CompanyConfigError(`Unknown option: ${argument}`);
  }
  const profileId = Object.hasOwn(aliases, profileRef) ? aliases[profileRef] : profileRef;
  if (!profileId) {
    throw new CompanyConfigError(`Company policy does not configure profile alias: ${profileRef}`);
  }
  if (!knownIds.has(profileId)) {
    throw new CompanyConfigError(`Unknown company profile: ${profileRef}`);
  }
  if (agentArgs.length === 0 && profileId === definition.policy.static_profile.id) {
    agentArgs = ["--model", definition.policy.static_profile.start_model];
  }
  return { agentArgs, profileId };
}

function resolveConfigPath(environmentValue, localName, exampleName) {
  if (typeof environmentValue === "string" && environmentValue.trim()) {
    return path.resolve(environmentValue.trim());
  }
  const localPath = path.join(companyDir, "config", localName);
  return fs.existsSync(localPath) ? localPath : path.join(companyDir, "config", exampleName);
}

function printHelp() {
  console.log(`Usage: npm run company:start -- [--profile PROFILE] [-- CLAUDE_ARGS...]\n\nAliases: v1, local-glm, local-gemma, sonnet, opus, baseline\nThe v1 profile defaults to Claude Code --model opusplan.`);
}

export function runStart(argv = process.argv.slice(2), env = process.env) {
  const request = resolveStartRequest(argv, env);
  if (request.help) {
    printHelp();
    return 0;
  }
  const cli = path.join(projectRoot, "packages", "cli", "dist", "main", "cli.js");
  if (!fs.existsSync(cli)) {
    throw new CompanyConfigError("CCR CLI build is missing. Run npm run build:assets first.");
  }
  const result = spawnSync(process.execPath, [cli, request.profileId, "--", ...request.agentArgs], {
    env: companyRuntimeEnvironment(env),
    stdio: "inherit"
  });
  if (result.error) throw new CompanyConfigError("Unable to start the CCR profile.");
  if (result.signal) throw new CompanyConfigError(`CCR profile stopped by signal ${result.signal}.`);
  return result.status ?? 1;
}

export function companyRuntimeEnvironment(env = process.env) {
  const runtimeEnv = { ...env };
  runtimeEnv.GATEWAY_LOG_ENABLED = "false";
  runtimeEnv.GATEWAY_LOG_LEVEL = "silent";
  return runtimeEnv;
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runStart();
  } catch (error) {
    const message = error instanceof CompanyConfigError ? error.message : "Unable to start the company CCR profile.";
    console.error(`FAIL ${message}`);
    process.exitCode = 1;
  }
}
