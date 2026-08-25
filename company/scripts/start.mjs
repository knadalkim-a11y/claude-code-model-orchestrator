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
    models: path.join(companyDir, "config", "models.example.yaml"),
    policy: path.join(companyDir, "config", "policy.v1.example.yaml"),
    pricing: path.join(companyDir, "config", "pricing.example.yaml")
  });
  const aliases = {
    baseline: definition.policy.eval_profiles.baseline.id,
    "local-gemma": "company-force-local-gemma",
    "local-glm": "company-force-local-glm",
    opus: "company-force-paid-opus",
    sonnet: "company-force-paid-sonnet",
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
  const profileId = aliases[profileRef] ?? profileRef;
  if (!knownIds.has(profileId)) {
    throw new CompanyConfigError(`Unknown company profile: ${profileRef}`);
  }
  if (agentArgs.length === 0 && profileId === definition.policy.static_profile.id) {
    agentArgs = ["--model", definition.policy.static_profile.start_model];
  }
  return { agentArgs, profileId };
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
    env,
    stdio: "inherit"
  });
  if (result.error) throw new CompanyConfigError("Unable to start the CCR profile.");
  if (result.signal) throw new CompanyConfigError(`CCR profile stopped by signal ${result.signal}.`);
  return result.status ?? 1;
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
