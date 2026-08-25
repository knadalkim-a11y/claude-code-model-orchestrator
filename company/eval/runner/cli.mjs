#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EvalConfigError,
  appendEvalResults,
  authorizeEvalExecution,
  createEvalPlan,
  executeEvalPlan,
  formatEvalPlan,
  formatEvalSummary,
  loadEvalDataset,
  summarizeEvalResults
} from "./lib.mjs";

const runnerDirectory = path.dirname(fileURLToPath(import.meta.url));

try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(helpText());
  } else {
    const dataset = loadEvalDataset(options.dataset);
    const plan = createEvalPlan(dataset, {
      profiles: options.profiles,
      taskIds: options.taskIds
    });
    const grant = authorizeEvalExecution(plan, {
      allowPaid: options.allowPaid,
      env: process.env,
      execute: options.execute
    });
    if (!options.execute) {
      process.stdout.write(options.json
        ? `${JSON.stringify({ dry_run: true, planned_runs: plan.cases.length, paid_runs: plan.paidRunCount, estimated_max_paid_cost: plan.estimatedMaxPaidCost }, null, 2)}\n`
        : formatEvalPlan(plan));
    } else {
      const results = await executeEvalPlan(plan, grant);
      if (options.output) appendEvalResults(options.output, results);
      const summary = summarizeEvalResults(results);
      process.stdout.write(options.json
        ? `${JSON.stringify({ results, summary }, null, 2)}\n`
        : formatEvalSummary(summary));
      if (results.some((result) => !result.success)) process.exitCode = 1;
    }
  }
} catch (error) {
  const message = error instanceof EvalConfigError ? error.message : "Unable to run company eval.";
  process.stderr.write(`company:eval: ${message}\n`);
  process.exitCode = 1;
}

function parseArguments(argv) {
  const options = {
    dataset: path.resolve(runnerDirectory, "..", "datasets", "tasks.example.yaml"),
    profiles: undefined,
    taskIds: []
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    if (argument === "--execute") {
      options.execute = true;
      continue;
    }
    if (argument === "--allow-paid") {
      options.allowPaid = true;
      continue;
    }
    if (argument === "--json") {
      options.json = true;
      continue;
    }
    if (!["--dataset", "--profile", "--task", "--output"].includes(argument)) {
      throw new EvalConfigError(`Unknown option: ${argument}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new EvalConfigError(`${argument} requires a value.`);
    index += 1;
    if (argument === "--dataset") options.dataset = value;
    if (argument === "--output") options.output = value;
    if (argument === "--task") options.taskIds.push(value);
    if (argument === "--profile") {
      if (!["baseline", "v1", "all"].includes(value)) {
        throw new EvalConfigError("--profile must be baseline, v1, or all.");
      }
      options.profiles = value === "all" ? undefined : [value];
    }
  }
  return options;
}

function helpText() {
  return `Usage: node company/eval/runner/cli.mjs [options]\n\n` +
    `Default behavior is a dry run. Commands run only with --execute.\n\n` +
    `Options:\n` +
    `  --dataset <path>      Eval dataset YAML\n` +
    `  --profile <name>      baseline, v1, or all (default: all)\n` +
    `  --task <task-id>      Select a task; repeat to select multiple\n` +
    `  --execute             Execute the structured command plan\n` +
    `  --allow-paid          First paid-eval opt-in (also needs env opt-in)\n` +
    `  --output <path>       Append redacted result records as JSONL\n` +
    `  --json                Emit machine-readable output\n` +
    `  --help                Show this help\n\n` +
    `Paid execution additionally requires ALLOW_PAID_EVAL=true, positive\n` +
    `MAX_TASKS and MAX_PAID_COST, and an explicit cost estimate for each run.\n`;
}
