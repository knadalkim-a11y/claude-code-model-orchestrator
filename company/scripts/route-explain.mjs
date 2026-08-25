#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CompanyConfigError,
  explainCompanyRoles,
  loadCompanyDefinition
} from "../lib/definition.mjs";

const companyDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function optionValue(argv, name, fallback) {
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new CompanyConfigError(`${name} requires a path.`);
  return path.resolve(value);
}

export function routeExplanation(argv = process.argv.slice(2), env = process.env) {
  const definition = loadCompanyDefinition({
    models: optionValue(argv, "--models", path.join(companyDir, "config", "models.example.yaml")),
    policy: optionValue(argv, "--policy", path.join(companyDir, "config", "policy.v1.example.yaml")),
    pricing: optionValue(argv, "--pricing", path.join(companyDir, "config", "pricing.example.yaml"))
  });
  return explainCompanyRoles(definition, env);
}

export function runRouteExplain(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("Usage: npm run company:route-explain -- [--models PATH] [--policy PATH] [--pricing PATH]");
    return 0;
  }
  const rows = routeExplanation(argv, env);
  for (const row of rows) {
    console.log(`Role: ${row.role}`);
    console.log(`Configured model: ${row.modelKey}`);
    console.log(`Provider: ${row.provider}`);
    console.log(`API cost category: ${row.apiCostCategory}`);
    console.log(`Selection source: ${row.selectionSource}`);
    console.log(`Model ID source: ${row.modelIdSource} (${row.resolved ? "resolved" : "not set"})`);
    console.log("");
  }
  console.log("Native signals: Explore/background=Haiku, opusplan execution=Sonnet, opusplan planning=Opus.");
  console.log("Manual /model selection has precedence because V1 installs no model-rewrite route rule.");
  return 0;
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runRouteExplain();
  } catch (error) {
    const message = error instanceof CompanyConfigError ? error.message : "Unable to explain company routing.";
    console.error(`FAIL ${message}`);
    process.exitCode = 1;
  }
}
