#!/usr/bin/env node

import fs from "node:fs";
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
    const telemetryPath = options.telemetry || process.env.COMPANY_TELEMETRY_PATH;
    if (!telemetryPath) {
      throw new ReportInputError("Set COMPANY_TELEMETRY_PATH or pass --telemetry <path>.");
    }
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
    models: path.join(companyDirectory, "config", "models.example.yaml"),
    policy: path.join(companyDirectory, "config", "policy.v1.example.yaml"),
    pricing: path.join(companyDirectory, "config", "pricing.example.yaml")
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
    `  --telemetry <path>     Telemetry JSONL (or COMPANY_TELEMETRY_PATH)\n` +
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
