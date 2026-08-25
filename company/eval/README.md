# Company V1 Eval Runner

The runner measures repository outcomes, not gateway HTTP success. A task passes
only when the configured agent command exits as expected and every configured
build, test, lint, or predefined verification command passes.

The committed dataset and fixture are public, synthetic harness smoke tests.
They use a deterministic local mock agent and make no Claude, Anthropic, CCR, or
internal-model request. They are not evidence that any model is compatible.

## Dry run and synthetic smoke test

Dry run is the default and executes nothing:

```bash
node company/eval/runner/cli.mjs
```

Execute the free synthetic fixture explicitly:

```bash
node company/eval/runner/cli.mjs --execute \
  --output company/eval/results/eval-results.jsonl
```

Each profile/task pair receives a fresh temporary copy. Setup, agent, and
verification processes use structured argv with `shell: false`. The runner does
not interpolate a shell command, retain prompts in result JSONL, or capture
process output. Temporary workspaces are removed after the run.

## Dataset schema

`tasks.example.yaml` demonstrates the version 1 schema. Profiles declare:

- `command.argv`: executable and arguments as a YAML list, never a shell string
- `paid`: whether executing the profile can use a paid API
- `estimated_max_paid_cost_per_task`: explicit admission estimate for paid runs

Supported exact placeholders are `{workspace}`, `{prompt}`, `{profile}`, and
`{task_id}`. Replacement remains one argv element and is never shell-evaluated.

Tasks declare `task_id`, `type`, a local `fixture` or `repository`, `prompt`,
`timeout_ms`, `expected_exit_code`, optional structured `setup_command`, and one
or more `verification_commands`. Supported task types are `bug_fix`,
`compile_error_fix`, `unit_test_fix`, `small_feature`, and `refactoring`.
Verification keys are `build`, `test`, `lint`, and `predefined`.

Never commit a dataset containing internal repositories, prompts, source code,
hostnames, model permission data, or credentials. Keep real datasets untracked.

## Baseline versus V1

Copy the example dataset to an untracked local file. Replace the `baseline` and
`v1` command argv with commands that launch the configured baseline and V1 CCR
profiles. Select one or both profiles:

```bash
node company/eval/runner/cli.mjs --dataset /path/to/tasks.local.yaml \
  --profile baseline

node company/eval/runner/cli.mjs --dataset /path/to/tasks.local.yaml \
  --profile all
```

The command is intentionally configurable because Claude Code and CCR launch
details vary by environment. The runner itself does not call either API.

## Paid execution guard

Any selected profile with `paid: true` requires every control below:

```bash
export ALLOW_PAID_EVAL=true
export MAX_TASKS=5
export MAX_PAID_COST=10

node company/eval/runner/cli.mjs --dataset /path/to/tasks.local.yaml \
  --profile all --execute --allow-paid \
  --output company/eval/results/eval-results.jsonl
```

`MAX_TASKS` limits planned profile/task runs. `MAX_PAID_COST` is an admission
limit over the explicit positive per-run estimates in the dataset. A missing or zero estimate
blocks paid execution. This is not a provider-side hard spending cap: the
configured agent command should also enforce a provider-supported budget limit
where one exists.

Result JSONL contains task/profile identifiers, timing, exit status, and PASS /
FAIL only. Use it with `company:report` and telemetry from the same scoped eval
period to calculate success rate, completion time, and cost per successful task.
