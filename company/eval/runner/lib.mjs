import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

const TASK_TYPES = new Set([
  "bug_fix",
  "compile_error_fix",
  "unit_test_fix",
  "small_feature",
  "refactoring"
]);
const VERIFICATION_KINDS = ["build", "test", "lint", "predefined"];
const EXECUTION_GRANT = Symbol("company eval execution grant");
const runnerDirectory = path.dirname(fileURLToPath(import.meta.url));
const bundledSyntheticDataset = path.resolve(runnerDirectory, "..", "datasets", "tasks.example.yaml");
const bundledSyntheticFixtureDirectory = path.resolve(runnerDirectory, "..", "fixtures");
const bundledSyntheticDatasetDigest = "de3b733f3c7b97dc38bd8ec31629dbfb020f453f9512e9cef49f444a9dcc1d2a";
const bundledSyntheticFixtureDigest = "db75a34b3212df9db67b69d919919d573ed4895dc26015146dddd31914e362d4";
const evalRunHeader = "X-Company-Eval-Run-Id";
const evalCaseHeader = "X-Company-Eval-Case-Id";

export class EvalConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "EvalConfigError";
  }
}

export function loadEvalDataset(filePath) {
  const absolutePath = path.resolve(filePath);
  let source;
  let raw;
  try {
    source = fs.readFileSync(absolutePath, "utf8");
    raw = yaml.load(source);
  } catch {
    throw new EvalConfigError("Unable to read a valid eval dataset YAML.");
  }
  return validateEvalDataset(raw, absolutePath, { sourceDigest: sha256(source) });
}

export function validateEvalDataset(raw, sourcePath = path.resolve("eval-dataset.yaml"), options = {}) {
  const root = record(raw, "eval dataset");
  if (root.version !== 1) throw new EvalConfigError("Eval dataset version must be 1.");
  if (root.synthetic !== undefined && typeof root.synthetic !== "boolean") {
    throw new EvalConfigError("synthetic must be boolean when configured.");
  }
  const rawProfiles = record(root.profiles, "profiles");
  for (const required of ["baseline", "v1"]) {
    if (!rawProfiles[required]) throw new EvalConfigError(`profiles.${required} is required.`);
  }
  const profiles = {};
  for (const [name, value] of Object.entries(rawProfiles)) {
    safeName(name, `profile ${name}`);
    const profile = record(value, `profiles.${name}`);
    if (typeof profile.paid !== "boolean") throw new EvalConfigError(`profiles.${name}.paid must be boolean.`);
    profiles[name] = {
      command: command(profile.command, `profiles.${name}.command`),
      estimatedMaxCostPerTask: optionalNonNegativeNumber(
        profile.estimated_max_paid_cost_per_task,
        `profiles.${name}.estimated_max_paid_cost_per_task`
      ),
      label: optionalString(profile.label) || name,
      name,
      paid: profile.paid
    };
  }

  if (!Array.isArray(root.tasks) || root.tasks.length === 0) {
    throw new EvalConfigError("tasks must be a non-empty list.");
  }
  const seenTaskIds = new Set();
  const datasetDirectory = path.dirname(path.resolve(sourcePath));
  const tasks = root.tasks.map((value, index) => {
    const label = `tasks.${index}`;
    const task = record(value, label);
    const taskId = safeName(task.task_id, `${label}.task_id`);
    if (seenTaskIds.has(taskId)) throw new EvalConfigError(`Duplicate task_id: ${taskId}`);
    seenTaskIds.add(taskId);
    if (!TASK_TYPES.has(task.type)) throw new EvalConfigError(`${label}.type is unsupported.`);
    const fixture = optionalString(task.fixture);
    const repository = optionalString(task.repository);
    if (Boolean(fixture) === Boolean(repository)) {
      throw new EvalConfigError(`${label} must set exactly one of fixture or repository.`);
    }
    const source = path.resolve(datasetDirectory, fixture || repository);
    try {
      if (!fs.statSync(source).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new EvalConfigError(`${label} source directory is unavailable.`);
    }
    const prompt = requiredString(task.prompt, `${label}.prompt`);
    const timeoutMs = positiveInteger(task.timeout_ms, `${label}.timeout_ms`);
    const expectedExitCode = task.expected_exit_code === undefined
      ? 0
      : integer(task.expected_exit_code, `${label}.expected_exit_code`);
    const verificationRaw = record(task.verification_commands, `${label}.verification_commands`);
    const unknownKinds = Object.keys(verificationRaw).filter((key) => !VERIFICATION_KINDS.includes(key));
    if (unknownKinds.length) throw new EvalConfigError(`${label}.verification_commands has an unsupported key.`);
    const verifications = VERIFICATION_KINDS
      .filter((kind) => verificationRaw[kind] !== undefined)
      .map((kind) => ({ kind, ...command(verificationRaw[kind], `${label}.verification_commands.${kind}`) }));
    if (!verifications.length) throw new EvalConfigError(`${label} requires at least one verification command.`);
    const taskCost = task.estimated_max_paid_cost === undefined || task.estimated_max_paid_cost === null
      ? {}
      : record(task.estimated_max_paid_cost, `${label}.estimated_max_paid_cost`);
    const estimatedMaxPaidCost = {};
    for (const [profileName, value] of Object.entries(taskCost)) {
      if (!profiles[profileName]) throw new EvalConfigError(`${label} has cost for an unknown profile.`);
      estimatedMaxPaidCost[profileName] = optionalNonNegativeNumber(
        value,
        `${label}.estimated_max_paid_cost.${profileName}`
      );
    }
    return {
      estimatedMaxPaidCost,
      expectedExitCode,
      prompt,
      setup: task.setup_command === undefined
        ? null
        : command(task.setup_command, `${label}.setup_command`),
      source,
      sourceKind: fixture ? "fixture" : "repository",
      taskId,
      timeoutMs,
      type: task.type,
      verifications
    };
  });

  const synthetic = isBundledSyntheticDataset(root, sourcePath, profiles, tasks, options.sourceDigest);
  if (!synthetic) {
    const unsafeProfile = Object.values(profiles).find((profile) => profile.paid !== true);
    if (unsafeProfile) {
      throw new EvalConfigError(
        `Non-bundled eval profile ${unsafeProfile.name} must set paid: true so paid execution guards cannot be bypassed.`
      );
    }
  }

  return {
    datasetDirectory,
    profiles,
    sourcePath: path.resolve(sourcePath),
    synthetic,
    tasks,
    version: 1
  };
}

function isBundledSyntheticDataset(root, sourcePath, profiles, tasks, sourceDigest) {
  if (
    root.synthetic !== true ||
    path.resolve(sourcePath) !== bundledSyntheticDataset ||
    sourceDigest !== bundledSyntheticDatasetDigest
  ) return false;
  const expectedAgentArgv = ["node", "mock-agent.mjs", "{workspace}", "{prompt}"];
  const profilesAreSafe = Object.values(profiles).every((profile) =>
    profile.paid === false &&
    profile.command.argv.length === expectedAgentArgv.length &&
    profile.command.argv.every((argument, index) => argument === expectedAgentArgv[index])
  );
  const fixturesAreBundled = tasks.every((task) =>
    task.sourceKind === "fixture" &&
    (task.source === bundledSyntheticFixtureDirectory || task.source.startsWith(`${bundledSyntheticFixtureDirectory}${path.sep}`))
  );
  return profilesAreSafe && fixturesAreBundled && tasks.length === 1 &&
    digestFixtureTree(tasks[0].source) === bundledSyntheticFixtureDigest;
}

function digestFixtureTree(root) {
  const hash = createHash("sha256");
  try {
    const visit = (directory) => {
      const entries = fs.readdirSync(directory, { withFileTypes: true })
        .sort((left, right) => left.name.localeCompare(right.name, "en"));
      for (const entry of entries) {
        const absolute = path.join(directory, entry.name);
        const relative = path.relative(root, absolute).split(path.sep).join("/");
        if (entry.isDirectory()) {
          visit(absolute);
        } else if (entry.isFile()) {
          hash.update(`file:${relative}\0`);
          hash.update(fs.readFileSync(absolute));
          hash.update("\0");
        } else {
          throw new Error("Synthetic fixtures cannot contain links or special files.");
        }
      }
    };
    visit(root);
    return hash.digest("hex");
  } catch {
    return null;
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function createEvalPlan(dataset, options = {}) {
  const profileNames = normalizeSelection(options.profiles, Object.keys(dataset.profiles), "profile");
  const taskIds = normalizeSelection(options.taskIds, dataset.tasks.map((task) => task.taskId), "task");
  const tasksById = new Map(dataset.tasks.map((task) => [task.taskId, task]));
  const cases = [];
  let estimatedMaxPaidCost = 0;
  let paidEstimateKnown = true;
  for (const profileName of profileNames) {
    const profile = dataset.profiles[profileName];
    for (const taskId of taskIds) {
      const task = tasksById.get(taskId);
      const estimate = task.estimatedMaxPaidCost[profileName] ?? profile.estimatedMaxCostPerTask;
      if (profile.paid) {
        if (estimate === null || estimate <= 0) paidEstimateKnown = false;
        else estimatedMaxPaidCost += estimate;
      }
      cases.push({ estimatedMaxPaidCost: estimate, profile, task });
    }
  }
  return {
    cases,
    dataset,
    estimatedMaxPaidCost: paidEstimateKnown ? estimatedMaxPaidCost : null,
    paidRunCount: cases.filter((item) => item.profile.paid).length,
    profileNames,
    taskIds
  };
}

export function authorizeEvalExecution(plan, options = {}) {
  if (options.execute !== true) return null;
  const env = options.env ?? process.env;
  const configuredMaxTasks = parseOptionalPositiveInteger(env.MAX_TASKS, "MAX_TASKS");
  const configuredMaxPaidCost = parseOptionalPositiveNumber(env.MAX_PAID_COST, "MAX_PAID_COST");
  if (configuredMaxTasks !== null && plan.cases.length > configuredMaxTasks) {
    throw new EvalConfigError(`Planned eval runs (${plan.cases.length}) exceed MAX_TASKS (${configuredMaxTasks}).`);
  }
  if (plan.paidRunCount > 0) {
    if (options.allowPaid !== true || env.ALLOW_PAID_EVAL !== "true") {
      throw new EvalConfigError("Paid eval requires both --allow-paid and ALLOW_PAID_EVAL=true.");
    }
    if (configuredMaxTasks === null) {
      throw new EvalConfigError("Paid eval requires a positive MAX_TASKS guard.");
    }
    if (configuredMaxPaidCost === null) {
      throw new EvalConfigError("Paid eval requires a positive MAX_PAID_COST guard.");
    }
    if (plan.estimatedMaxPaidCost === null) {
      throw new EvalConfigError("Paid eval requires an explicit positive estimated maximum cost for every paid run.");
    }
    if (plan.estimatedMaxPaidCost > configuredMaxPaidCost) {
      throw new EvalConfigError(
        `Planned paid cost (${plan.estimatedMaxPaidCost}) exceeds MAX_PAID_COST (${configuredMaxPaidCost}).`
      );
    }
  }
  return Object.freeze({ [EXECUTION_GRANT]: true, plan });
}

export async function executeEvalPlan(plan, grant, options = {}) {
  if (!grant?.[EXECUTION_GRANT] || grant.plan !== plan) {
    throw new EvalConfigError("Eval execution was not explicitly authorized.");
  }
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "company-ccr-eval-"));
  const runId = randomUUID();
  const results = [];
  try {
    for (const [index, item] of plan.cases.entries()) {
      const workspace = path.join(tempRoot, `${String(index + 1).padStart(3, "0")}-${item.profile.name}-${item.task.taskId}`);
      fs.cpSync(item.task.source, workspace, {
        filter: (source) => path.basename(source) !== ".git",
        recursive: true
      });
      results.push(await executeCase(item, workspace, runId, randomUUID(), options.env ?? process.env));
    }
  } finally {
    if (path.basename(tempRoot).startsWith("company-ccr-eval-")) {
      fs.rmSync(tempRoot, { force: true, recursive: true });
    }
  }
  return results;
}

export function appendEvalResults(filePath, results) {
  const absolutePath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  const source = results.map((result) => JSON.stringify(result)).join("\n");
  if (source) {
    fs.appendFileSync(absolutePath, `${source}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(absolutePath, 0o600);
    } catch {
      // Best effort on filesystems that do not expose POSIX permissions.
    }
  }
}

export function summarizeEvalResults(results) {
  const profiles = {};
  for (const result of results) {
    profiles[result.profile] ??= { completed: 0, durationMs: 0, succeeded: 0 };
    profiles[result.profile].completed += 1;
    profiles[result.profile].durationMs += result.duration_ms;
    if (result.success) profiles[result.profile].succeeded += 1;
  }
  for (const profile of Object.values(profiles)) {
    profile.successRate = profile.completed ? (profile.succeeded / profile.completed) * 100 : 0;
    profile.averageDurationMs = profile.completed ? profile.durationMs / profile.completed : 0;
  }
  return { profiles, totalRuns: results.length };
}

export function formatEvalPlan(plan) {
  const estimate = plan.estimatedMaxPaidCost === null ? "UNKNOWN" : plan.estimatedMaxPaidCost;
  return [
    "DRY RUN — no setup, agent, build, test, lint, or verification command was executed.",
    `Profiles: ${plan.profileNames.join(", ")}`,
    `Tasks: ${plan.taskIds.join(", ")}`,
    `Planned runs: ${plan.cases.length}`,
    `Paid runs: ${plan.paidRunCount}`,
    `Estimated maximum paid cost: ${estimate}`,
    "Use --execute to run. Paid profiles additionally require --allow-paid,",
    "ALLOW_PAID_EVAL=true, positive MAX_TASKS/MAX_PAID_COST, and per-run cost estimates."
  ].join("\n") + "\n";
}

export function formatEvalSummary(summary) {
  const lines = [`Completed runs: ${summary.totalRuns}`];
  for (const [name, profile] of Object.entries(summary.profiles)) {
    lines.push(
      `${name}: ${profile.succeeded}/${profile.completed} passed ` +
      `(${profile.successRate.toFixed(2)}%), average ${profile.averageDurationMs.toFixed(2)} ms`
    );
  }
  return `${lines.join("\n")}\n`;
}

async function executeCase(item, workspace, runId, caseId, inheritedEnv) {
  const startedAt = new Date();
  const startedMonotonic = performance.now();
  const deadline = startedMonotonic + item.task.timeoutMs;
  const context = {
    profile: item.profile.name,
    prompt: item.task.prompt,
    task_id: item.task.taskId,
    workspace
  };
  const agentEnvironment = {
    ...inheritedEnv,
    ANTHROPIC_CUSTOM_HEADERS: withEvalCorrelationHeaders(
      inheritedEnv.ANTHROPIC_CUSTOM_HEADERS,
      runId,
      caseId
    ),
    COMPANY_EVAL_CASE_ID: caseId,
    COMPANY_EVAL_PROFILE: item.profile.name,
    COMPANY_EVAL_RUN_ID: runId,
    COMPANY_EVAL_TASK_ID: item.task.taskId
  };
  const verificationEnvironment = sanitizeEvalVerificationEnvironment(agentEnvironment);
  let setup = null;
  let agent = skippedCommand("blocked_by_setup");
  const verification = Object.fromEntries(item.task.verifications.map(({ kind }) => [kind, skippedCommand("blocked_by_agent")]));

  if (item.task.setup) {
    setup = await runWithDeadline(
      expandCommand(item.task.setup, context),
      workspace,
      deadline,
      verificationEnvironment
    );
  }
  const setupPassed = setup === null || commandPassed(setup, item.task.setup.expectedExitCode);
  if (setupPassed) {
    agent = await runWithDeadline(expandCommand(item.profile.command, context), workspace, deadline, agentEnvironment);
  }
  const agentPassed = setupPassed && commandPassed(agent, item.task.expectedExitCode);
  if (agentPassed) {
    for (const check of item.task.verifications) {
      verification[check.kind] = await runWithDeadline(
        expandCommand(check, context),
        workspace,
        deadline,
        verificationEnvironment
      );
    }
  }
  const verificationPassed = item.task.verifications.every((check) =>
    commandPassed(verification[check.kind], check.expectedExitCode)
  );
  const success = agentPassed && verificationPassed;
  const completedAt = new Date(Math.max(Date.now(), startedAt.getTime()));
  return {
    schema_version: 1,
    run_id: runId,
    case_id: caseId,
    task_id: item.task.taskId,
    task_type: item.task.type,
    profile: item.profile.name,
    paid: item.profile.paid,
    estimated_max_paid_cost: item.estimatedMaxPaidCost,
    started_at: startedAt.toISOString(),
    completed_at: completedAt.toISOString(),
    duration_ms: Math.max(0, Math.round(performance.now() - startedMonotonic)),
    success,
    status: success ? "PASS" : commandTimedOut(setup, agent, verification) ? "TIMEOUT" : "FAIL",
    setup: sanitizeCommandResult(setup),
    agent: sanitizeCommandResult(agent),
    verification: Object.fromEntries(
      Object.entries(verification).map(([kind, result]) => [kind, sanitizeCommandResult(result)])
    )
  };
}

export function sanitizeEvalVerificationEnvironment(environment = process.env) {
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !sensitiveEvalEnvironmentName(name)));
}

export function withEvalCorrelationHeaders(existing, runId, caseId) {
  const reservedNames = new Set([evalRunHeader.toLowerCase(), evalCaseHeader.toLowerCase()]);
  const retained = String(existing ?? "").split(/\r?\n/u).filter((line) => {
    const separator = line.indexOf(":");
    if (separator < 0) return line.trim().length > 0;
    return !reservedNames.has(line.slice(0, separator).trim().toLowerCase());
  });
  retained.push(`${evalRunHeader}: ${runId}`, `${evalCaseHeader}: ${caseId}`);
  return retained.join("\n");
}

function sensitiveEvalEnvironmentName(name) {
  const normalized = String(name).toUpperCase();
  return normalized.startsWith("INTERNAL_") ||
    normalized.startsWith("ANTHROPIC_") ||
    normalized.startsWith("COMPANY_CCR_BEARER_") ||
    normalized.startsWith("COMPANY_CCR_X_API_KEY_") ||
    /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?|AUTHORIZATION|SALT)(?:$|_)/u.test(normalized) ||
    /(?:^|_)(?:BASE_URL|ENDPOINT|MODEL_ID|PROXY|URL|URI)$/u.test(normalized);
}

async function runWithDeadline(commandConfig, cwd, deadline, env) {
  const remaining = deadline - performance.now();
  if (remaining <= 0) return { durationMs: 0, exitCode: null, skipped: false, spawnError: false, timedOut: true };
  return runCommand(commandConfig.argv, { cwd, env, timeoutMs: remaining });
}

function runCommand(argv, options) {
  return new Promise((resolve) => {
    const started = performance.now();
    let child;
    let forceKillTimer;
    let settled = false;
    let timedOut = false;
    const detached = process.platform !== "win32";
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: options.cwd,
        detached,
        env: options.env,
        shell: false,
        stdio: "ignore",
        windowsHide: true
      });
    } catch {
      resolve({ durationMs: performance.now() - started, exitCode: null, skipped: false, spawnError: true, timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild(child, detached, "SIGTERM");
      forceKillTimer = setTimeout(() => terminateChild(child, detached, "SIGKILL"), 250);
      forceKillTimer.unref();
    }, options.timeoutMs);
    timer.unref();
    const finish = (exitCode, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceKillTimer);
      resolve({ durationMs: performance.now() - started, exitCode, skipped: false, spawnError, timedOut });
    };
    child.once("error", () => finish(null, true));
    child.once("exit", (code) => finish(code, false));
  });
}

function terminateChild(child, detached, signal) {
  try {
    if (detached && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // The child may have exited between the timeout and termination attempt.
  }
}

function expandCommand(commandConfig, context) {
  return {
    ...commandConfig,
    argv: commandConfig.argv.map((argument) => argument.replace(/\{(workspace|prompt|profile|task_id)\}/gu, (_, key) => context[key]))
  };
}

function sanitizeCommandResult(result) {
  if (result === null) return null;
  return {
    duration_ms: result.durationMs,
    exit_code: result.exitCode,
    skipped: result.skipped,
    spawn_error: result.spawnError,
    timed_out: result.timedOut
  };
}

function skippedCommand(reason) {
  return { durationMs: 0, exitCode: null, reason, skipped: true, spawnError: false, timedOut: false };
}

function commandPassed(result, expectedExitCode) {
  return result && !result.skipped && !result.spawnError && !result.timedOut && result.exitCode === expectedExitCode;
}

function commandTimedOut(setup, agent, verification) {
  return Boolean(setup?.timedOut || agent?.timedOut || Object.values(verification).some((result) => result.timedOut));
}

function command(value, label) {
  const raw = Array.isArray(value) ? { argv: value } : record(value, label);
  if (!Array.isArray(raw.argv) || raw.argv.length === 0) throw new EvalConfigError(`${label}.argv must be a non-empty list.`);
  const argv = raw.argv.map((argument, index) => {
    if (typeof argument !== "string" || !argument || argument.includes("\0")) {
      throw new EvalConfigError(`${label}.argv.${index} must be a non-empty string without NUL bytes.`);
    }
    return argument;
  });
  return {
    argv,
    expectedExitCode: raw.expected_exit_code === undefined
      ? 0
      : integer(raw.expected_exit_code, `${label}.expected_exit_code`)
  };
}

function normalizeSelection(selected, allowed, label) {
  const values = selected === undefined || selected === null || selected.length === 0 ? [...allowed] : [...selected];
  const unique = [...new Set(values)];
  for (const value of unique) {
    if (!allowed.includes(value)) throw new EvalConfigError(`Unknown ${label}: ${value}`);
  }
  if (!unique.length) throw new EvalConfigError(`At least one ${label} must be selected.`);
  return unique;
}

function parseOptionalPositiveInteger(value, label) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw new EvalConfigError(`${label} must be a positive integer.`);
  return number;
}

function parseOptionalPositiveNumber(value, label) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new EvalConfigError(`${label} must be a positive number.`);
  return number;
}

function positiveInteger(value, label) {
  const number = integer(value, label);
  if (number <= 0) throw new EvalConfigError(`${label} must be positive.`);
  return number;
}

function integer(value, label) {
  if (!Number.isInteger(value)) throw new EvalConfigError(`${label} must be an integer.`);
  return Number(value);
}

function optionalNonNegativeNumber(value, label) {
  if (value === undefined || value === null || value === "") return null;
  if (!Number.isFinite(value) || value < 0) throw new EvalConfigError(`${label} must be a non-negative number or blank.`);
  return Number(value);
}

function safeName(value, label) {
  const name = requiredString(value, label);
  if (!/^[a-zA-Z0-9_.-]+$/u.test(name)) throw new EvalConfigError(`${label} contains unsupported characters.`);
  return name;
}

function requiredString(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new EvalConfigError(`${label} is required.`);
  return value.trim();
}

function optionalString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function record(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new EvalConfigError(`${label} must be an object.`);
  return value;
}
