#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CompanyConfigError,
  loadCompanyDefinition,
  materializeCompanyDefinition
} from "../lib/definition.mjs";
import {
  assertGeneratedConfigContainsNoSecrets,
  buildCcrLegacyConfig
} from "../lib/compiler.mjs";

const companyDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const projectRoot = path.resolve(companyDir, "..");

export function parseSetupArgs(argv, env = process.env) {
  const options = {
    check: false,
    force: false,
    models: resolveConfigPath(env.COMPANY_MODELS_CONFIG, "models.local.yaml", "models.example.yaml"),
    output: defaultCcrConfigFile(env),
    policy: resolveConfigPath(env.COMPANY_POLICY_CONFIG, "policy.v1.local.yaml", "policy.v1.example.yaml"),
    pricing: resolveConfigPath(env.COMPANY_PRICING_CONFIG, "pricing.local.yaml", "pricing.example.yaml")
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--check") {
      options.check = true;
      continue;
    }
    if (argument === "--force") {
      options.force = true;
      continue;
    }
    if (["--models", "--output", "--policy", "--pricing"].includes(argument)) {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new CompanyConfigError(`${argument} requires a path.`);
      options[argument.slice(2)] = path.resolve(value);
      index += 1;
      continue;
    }
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    throw new CompanyConfigError(`Unknown option: ${argument}`);
  }
  return options;
}

function resolveConfigPath(environmentValue, localName, exampleName) {
  if (typeof environmentValue === "string" && environmentValue.trim()) {
    return path.resolve(environmentValue.trim());
  }
  const localPath = path.join(companyDir, "config", localName);
  return fs.existsSync(localPath) ? localPath : path.join(companyDir, "config", exampleName);
}

function defaultCcrConfigFile(env) {
  if (process.platform === "win32") {
    const appData = env.CCR_INTERNAL_APP_DATA_DIR?.trim() || env.APPDATA || env.LOCALAPPDATA ||
      (env.USERPROFILE ? path.join(env.USERPROFILE, "AppData", "Roaming") : os.homedir());
    return path.join(appData, "claude-code-router", "config.json");
  }
  const runtimeHome = env.CCR_INTERNAL_HOME_DIR?.trim() || os.homedir();
  return path.join(runtimeHome, ".claude-code-router", "config.json");
}

export function prepareSetup(options, env = process.env) {
  const definition = loadCompanyDefinition(options);
  const materialized = materializeCompanyDefinition(definition, env, { requireCredentials: true });
  const extensionModulePath = path.join(companyDir, "extension", "index.cjs");
  if (!fs.existsSync(extensionModulePath)) {
    throw new CompanyConfigError("Company extension is missing from this checkout.");
  }
  const config = buildCcrLegacyConfig(materialized, { extensionModulePath });
  assertGeneratedConfigContainsNoSecrets(config, materialized, env);
  return { config, materialized };
}

export function writeSetupConfig(output, config, options = {}) {
  const configDirectory = path.dirname(output);
  const sqliteConfig = path.join(configDirectory, "config.sqlite");
  if (fs.existsSync(sqliteConfig)) {
    throw new CompanyConfigError(
      "CCR SQLite configuration already exists. Setup will not overwrite it; use a fresh CCR config directory or import the generated company settings manually."
    );
  }
  if (fs.existsSync(output) && !options.force) {
    throw new CompanyConfigError("CCR config already exists. Re-run with --force only after reviewing that file.");
  }

  fs.mkdirSync(configDirectory, { mode: 0o700, recursive: true });
  try {
    fs.chmodSync(configDirectory, 0o700);
  } catch {
    // Some filesystems do not implement POSIX permission bits.
  }
  const temporary = `${output}.company-${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, output);
    try {
      fs.chmodSync(output, 0o600);
    } catch {
      // Some filesystems do not implement POSIX permission bits.
    }
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // Ignore cleanup failures for a file that may not exist.
    }
    throw error;
  }
}

function printHelp() {
  console.log(`Usage: npm run company:setup -- [options]\n\nOptions:\n  --check             validate without writing\n  --models PATH       models YAML\n  --policy PATH       policy YAML\n  --pricing PATH      pricing YAML\n  --output PATH       legacy CCR config.json target\n  --force             replace an existing JSON target (never SQLite)\n  -h, --help          show help`);
}

export function runSetup(argv = process.argv.slice(2), env = process.env) {
  const options = parseSetupArgs(argv, env);
  if (options.help) {
    printHelp();
    return 0;
  }
  const { config } = prepareSetup(options, env);
  if (options.check) {
    console.log("PASS company configuration and required environment variables are valid.");
    console.log("No file was written.");
    return 0;
  }
  writeSetupConfig(options.output, config, options);
  console.log(`PASS wrote a secret-free CCR bootstrap config to ${options.output}`);
  console.log("CCR will import it into SQLite on first start and archive the JSON file.");
  return 0;
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runSetup();
  } catch (error) {
    const message = error instanceof CompanyConfigError ? error.message : "Company setup failed safely.";
    console.error(`FAIL ${message}`);
    process.exitCode = 1;
  }
}

export const COMPANY_PROJECT_ROOT = projectRoot;
