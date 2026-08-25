#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { formatDoctorReport, runDoctor } from "../lib/doctor.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, "../..");

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(helpText());
  } else {
    const live = args.live || (!args.offline && process.env.COMPANY_DOCTOR_LIVE === "true");
    const report = await runDoctor({
      env: process.env,
      live,
      paths: resolveConfigPaths(args),
      rootDir,
      timeoutMs: args.timeoutMs
    });
    process.stdout.write(formatDoctorReport(report));
    if (report.summary.FAIL > 0) process.exitCode = 1;
  }
} catch {
  process.stderr.write(
    "FAIL                Doctor invocation (CONFIG) - Invalid doctor arguments or configuration paths.\n"
  );
  process.exitCode = 1;
}

function parseArgs(argv) {
  const parsed = {
    help: false,
    live: false,
    offline: false,
    models: undefined,
    policy: undefined,
    pricing: undefined,
    timeoutMs: undefined
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--live") {
      parsed.live = true;
      continue;
    }
    if (arg === "--offline") {
      parsed.offline = true;
      continue;
    }
    if (["--models", "--policy", "--pricing", "--timeout-ms"].includes(arg)) {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error("missing argument");
      index += 1;
      if (arg === "--timeout-ms") parsed.timeoutMs = value;
      if (arg === "--models") parsed.models = value;
      if (arg === "--policy") parsed.policy = value;
      if (arg === "--pricing") parsed.pricing = value;
      continue;
    }
    throw new Error("unknown argument");
  }
  if (parsed.live && parsed.offline) throw new Error("conflicting mode");
  return parsed;
}

function resolveConfigPaths(args) {
  return {
    models: resolveConfigPath(
      args.models,
      process.env.COMPANY_MODELS_CONFIG,
      "models.local.yaml",
      "models.example.yaml"
    ),
    policy: resolveConfigPath(
      args.policy,
      process.env.COMPANY_POLICY_CONFIG,
      "policy.v1.local.yaml",
      "policy.v1.example.yaml"
    ),
    pricing: resolveConfigPath(
      args.pricing,
      process.env.COMPANY_PRICING_CONFIG,
      "pricing.local.yaml",
      "pricing.example.yaml"
    )
  };
}

function resolveConfigPath(argument, environmentValue, localName, exampleName) {
  if (argument) return path.resolve(process.cwd(), argument);
  if (environmentValue?.trim()) return path.resolve(process.cwd(), environmentValue.trim());
  const localPath = path.join(rootDir, "company", "config", localName);
  return fs.existsSync(localPath)
    ? localPath
    : path.join(rootDir, "company", "config", exampleName);
}

function helpText() {
  return `Claude Code Model Orchestrator doctor

Usage:
  node company/scripts/doctor.mjs [--offline|--live] [options]

Options:
  --live                 Opt in to synthetic internal model API calls.
  --offline              Force no model API calls, overriding the environment.
  --models <path>        Models YAML (default: local file, then example).
  --policy <path>        Policy YAML (default: local file, then example).
  --pricing <path>       Pricing YAML (default: local file, then example).
  --timeout-ms <number>  Per-request timeout (250..120000).
  --help                 Show this help.

Environment equivalents:
  COMPANY_DOCTOR_LIVE=true
  COMPANY_DOCTOR_TIMEOUT_MS=30000
  COMPANY_MODELS_CONFIG, COMPANY_POLICY_CONFIG, COMPANY_PRICING_CONFIG

Without live opt-in no model API request is made. Internal-only checks are
reported as UNVERIFIED_INTERNAL, never PASS.
`;
}
