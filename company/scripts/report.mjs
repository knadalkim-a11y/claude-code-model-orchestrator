#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import {
  ReportInputError,
  aggregateReport,
  createModelCatalog,
  formatReport,
  readJsonl
} from "../lib/report.mjs";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const companyDirectory = path.resolve(scriptDirectory, "..");

try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(helpText());
    process.exitCode = 0;
  } else {
    const telemetryPath = resolveTelemetryPath(options.telemetry || process.env.COMPANY_TELEMETRY_PATH);
    const modelsDefinition = readYaml(options.models, "models config");
    const policyDefinition = readYaml(options.policy, "policy config");
    const pricingDefinition = readYaml(options.pricing, "pricing config");
    const catalog = createModelCatalog(modelsDefinition, policyDefinition, process.env);
    let evalResults = [];
    if (options.evalResults) {
      evalResults = readJsonl(options.evalResults, "eval results");
      if (options.evalProfile) {
        evalResults = evalResults.filter((result) => result.profile === options.evalProfile);
      }
    }
    const report = aggregateReport(readJsonl(telemetryPath, "telemetry JSONL"), {
      baselineName: options.baseline,
      catalog,
      evalResults,
      from: options.from,
      pricing: pricingDefinition,
      to: options.to
    });
    process.stdout.write(options.json
      ? `${JSON.stringify(report, null, 2)}\n`
      : formatReport(report, catalog));
  }
} catch (error) {
  const message = error instanceof ReportInputError ? error.message : "Unable to generate company report.";
  process.stderr.write(`company:report: ${message}\n`);
  process.exitCode = 1;
}

function parseArguments(argv) {
  const options = {
    baseline: "sonnet_only",
    models: resolveConfigPath(process.env.COMPANY_MODELS_CONFIG, "models.local.yaml", "models.example.yaml"),
    policy: resolveConfigPath(process.env.COMPANY_POLICY_CONFIG, "policy.v1.local.yaml", "policy.v1.example.yaml"),
    pricing: resolveConfigPath(process.env.COMPANY_PRICING_CONFIG, "pricing.local.yaml", "pricing.example.yaml")
  };
  const valueOptions = new Set([
    "--telemetry", "--models", "--policy", "--pricing", "--baseline",
    "--from", "--to", "--eval-results", "--eval-profile"
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    if (argument === "--json") {
      options.json = true;
      continue;
    }
    if (!valueOptions.has(argument)) throw new ReportInputError(`Unknown option: ${argument}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new ReportInputError(`${argument} requires a value.`);
    index += 1;
    const key = {
      "--telemetry": "telemetry",
      "--models": "models",
      "--policy": "policy",
      "--pricing": "pricing",
      "--baseline": "baseline",
      "--from": "from",
      "--to": "to",
      "--eval-results": "evalResults",
      "--eval-profile": "evalProfile"
    }[argument];
    options[key] = value;
  }
  return options;
}

function resolveConfigPath(environmentValue, localName, exampleName) {
  if (typeof environmentValue === "string" && environmentValue.trim()) {
    return path.resolve(environmentValue.trim());
  }
  const localPath = path.join(companyDirectory, "config", localName);
  return fs.existsSync(localPath) ? localPath : path.join(companyDirectory, "config", exampleName);
}

function resolveTelemetryPath(configuredValue) {
  const pluginDataDirectory = path.join(resolveCcrDataDirectory(), "plugins", "company-v1-orchestrator");
  if (typeof configuredValue === "string" && configuredValue.trim()) {
    const configuredPath = configuredValue.trim();
    return path.isAbsolute(configuredPath)
      ? configuredPath
      : path.resolve(pluginDataDirectory, configuredPath);
  }
  return path.join(pluginDataDirectory, "telemetry.jsonl");
}

function resolveCcrDataDirectory() {
  const explicitData = process.env.CCR_INTERNAL_USER_DATA_DIR?.trim();
  if (explicitData) return path.resolve(explicitData);
  if (process.platform === "win32") {
    const appData = process.env.CCR_INTERNAL_APP_DATA_DIR?.trim() ||
      process.env.APPDATA || process.env.LOCALAPPDATA ||
      (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, "AppData", "Roaming") : os.homedir());
    return path.join(appData, "claude-code-router");
  }
  const runtimeHome = process.env.CCR_INTERNAL_HOME_DIR?.trim() || os.homedir();
  return path.join(runtimeHome, ".claude-code-router", "app-data");
}

function readYaml(filePath, label) {
  try {
    const value = yaml.load(fs.readFileSync(filePath, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value;
  } catch {
    throw new ReportInputError(`Unable to read a valid ${label}.`);
  }
}

function helpText() {
  return `Usage: node company/scripts/report.mjs [options]\n\n` +
    `Options:\n` +
    `  --telemetry <path>     Telemetry JSONL (default: CCR plugin data file)\n` +
    `  --models <path>        Models YAML\n` +
    `  --policy <path>        V1 policy YAML\n` +
    `  --pricing <path>       Explicit pricing and baselines YAML\n` +
    `  --baseline <name>      sonnet_only or a configured role_map baseline\n` +
    `  --from <timestamp>     Inclusive period start\n` +
    `  --to <timestamp>       Inclusive period end\n` +
    `  --eval-results <path>  Eval result JSONL for cost/success KPI\n` +
    `  --eval-profile <name>  Limit eval successes to one profile\n` +
    `  --json                 Emit machine-readable JSON\n` +
    `  --help                 Show this help\n`;
}
