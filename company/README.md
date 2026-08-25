# Claude Code Model Orchestrator V1

이 directory는 CCR 3.0.22 위에 얹는 company-owned V1이다. 새 Gateway를 구현하지 않고 CCR의 Anthropic Messages endpoint, OpenAI-compatible provider, protocol conversion, streaming, tool calling, model discovery, profile과 usage storage를 재사용한다.

현재 공개 환경 상태는 `READY_FOR_INTERNAL_VALIDATION`이다. GLM, Gemma, Sonnet, Opus 모두 실제 credential/API로 검증하지 않았으므로 `UNVERIFIED`다.

## V1 routing

| Claude Code native signal | Logical role | 기본 model config key |
| --- | --- | --- |
| Explore/background의 Haiku tier | `LOCAL_FAST` | `internal_gemma` |
| `opusplan` execution의 Sonnet tier | `LOCAL_CODE` | `internal_glm` |
| `opusplan` planning의 Opus tier | `PAID_STRONG` | `claude_opus` |
| 명시적 balanced paid 선택 | `PAID_BALANCED` | `claude_sonnet` |

실제 model ID는 code/YAML에 넣지 않고 환경변수에서 읽는다. GLM/Gemma 역할을 바꾸려면 `policy.v1.local.yaml`의 candidate 순서만 바꾼다.

CCR 3.0.22는 request에 semantic `Explore/Execute/Plan` field가 항상 있다고 보장하지 않는다. V1은 prompt classifier나 Hook을 추가하지 않고 Claude Code가 선택한 Haiku/Sonnet/Opus tier를 정적 signal로 사용한다. 자세한 근거와 한계는 [CCR_ANALYSIS.md](docs/CCR_ANALYSIS.md)에 있다.

## Prerequisites

- Git
- Node.js 22 이상과 npm
- Claude Code CLI
- Internal validation에는 사내망, 개인 `INTERNAL_LLM_API_KEY`, model 권한 필요
- Native `better-sqlite3`를 설치할 수 있는 OS build toolchain

Gateway model discovery를 사용하므로 internal validation 때 Claude Code version을 기록한다. 현재 공식 gateway discovery 요구사항과 호환되는 최신 Claude Code를 사용한다.

## Fresh clone setup

```bash
git clone https://github.com/knadalkim-a11y/claude-code-model-orchestrator.git
cd claude-code-model-orchestrator
git remote -v
npm ci
cp .env.example .env
```

`.env`에 개인 환경의 값을 입력한다.

```text
INTERNAL_LLM_BASE_URL=
INTERNAL_LLM_API_KEY=
INTERNAL_GLM_MODEL_ID=
INTERNAL_GEMMA_MODEL_ID=
ANTHROPIC_API_KEY=
ANTHROPIC_SONNET_MODEL_ID=
ANTHROPIC_OPUS_MODEL_ID=
```

- Internal base URL은 credential/query가 없는 OpenAI-compatible base URL이어야 한다.
- 실제 key, endpoint, model ID를 `*.example.yaml`이나 tracked file에 넣지 않는다.
- Root npm의 `company:*` 명령은 repository root의 `.env`를 있으면 자동으로 읽는다.
- `.env`, `*.local.yaml`, telemetry와 eval result는 `.gitignore` 대상이다.

가격을 설정하려면 example을 untracked local file로 복사한다. 빈 paid 가격은 임의 값 대신 `UNKNOWN`으로 유지된다.

```bash
cp company/config/pricing.example.yaml company/config/pricing.local.yaml
```

필요하면 같은 방식으로 `models.local.yaml`, `policy.v1.local.yaml`을 만든다. Company commands는 local file을 example보다 우선한다. 또는 `COMPANY_MODELS_CONFIG`, `COMPANY_POLICY_CONFIG`, `COMPANY_PRICING_CONFIG`에 외부 파일 경로를 지정한다.

먼저 write 없이 검증하고, fresh CCR config에 bootstrap 설정을 쓴다.

```bash
npm run company:setup -- --check
npm run company:setup
npm run build:assets
```

Setup 결과의 provider `api_key`는 비어 있다. Extension이 CCR 시작 시 환경변수를 읽어 인증 header를 process memory에만 등록한다. Key 값을 config/telemetry/log에 출력하지 않는다.

### 기존 CCR SQLite config가 있는 경우

Setup은 기존 `config.sqlite`를 덮어쓰지 않는다. 기존 state와 분리된 V1 store를 쓰려면 `.env`에 absolute directory를 지정한 뒤 setup을 다시 실행한다.

macOS/Linux:

```text
CCR_INTERNAL_HOME_DIR=/absolute/user-owned/path/company-ccr-home
```

Windows:

```text
CCR_INTERNAL_APP_DATA_DIR=C:\absolute\user-owned\company-ccr-app-data
CCR_INTERNAL_USER_DATA_DIR=C:\absolute\user-owned\company-ccr-user-data
```

동일 환경변수가 `company:start`, extension과 report에도 전달되므로 config/usage/telemetry 위치가 일치한다. 기존 SQLite에 수동 merge할 때 provider key를 UI나 SQLite에 저장하지 말고, generated provider/profile/extension 설정만 옮긴다.

## Start Claude Code

V1 Static 정책:

```bash
npm run company:start
```

이는 `Company V1 Static` profile과 Claude Code `--model opusplan`을 사용한다.

모든 main/subagent/background 요청을 한 model로 강제하려면 dedicated profile을 실행한다.

```bash
npm run company:start -- --profile local-glm
npm run company:start -- --profile local-gemma
npm run company:start -- --profile sonnet
npm run company:start -- --profile opus
```

Baseline eval용 Sonnet-only profile:

```bash
npm run company:start -- --profile baseline
```

추가 Claude Code argument는 두 번째 `--` 뒤에 둔다.

```bash
npm run company:start -- --profile v1 -- --model opusplan
```

### Session 안에서 `/model`

Gateway discovery에 나타나는 provider-qualified physical model을 선택하면 main session을 직접 override할 수 있다.

- Internal GLM physical entry: Local GLM main-session override
- Internal Gemma physical entry: Local Gemma main-session override
- Anthropic Sonnet physical entry: Sonnet main-session override
- Anthropic Opus physical entry: Opus main-session override
- `/model opusplan`: V1 Static tier 정책으로 복귀

V1은 model rewrite Router rule을 설치하지 않으므로 명시적 `/model`이 static policy보다 우선한다. `/model`은 main session 선택이며 built-in Explore 같은 subagent까지 반드시 고정하지는 않는다. 전체를 강제할 때는 위 force profile을 새로 실행한다.

## Commands

### Route explain

```bash
npm run company:route-explain
```

Logical role, selected config key, provider, free/paid category와 mapping source만 출력한다. Endpoint나 key 값은 출력하지 않는다.

### Doctor

기본/offline mode는 model API를 호출하지 않는다.

```bash
npm run company:doctor
npm run company:doctor -- --offline
```

Internal network에서만 live probe를 명시적으로 실행한다.

```bash
npm run company:doctor -- --live
```

Live doctor는 enabled local model만 대상으로 다음을 검사한다.

- endpoint HTTP reachability와 model permission
- basic OpenAI Chat completion
- SSE content, terminal event와 usage
- forced single function tool call
- synthetic tool-result continuation
- 403, 429, 5xx/network/timeout/protocol 분류

Paid model은 doctor가 호출하지 않는다. Full Anthropic-to-OpenAI conversion과 실제 `Read -> Edit -> Bash/Test -> 수정 -> PASS`는 [INTERNAL_VALIDATION.md](docs/INTERNAL_VALIDATION.md)의 실제 Claude Code checklist로 검증한다.

### Telemetry and report

`COMPANY_TELEMETRY_ENABLED=true`이면 extension이 body-free JSONL을 쓴다. `COMPANY_TELEMETRY_PATH`가 비어 있으면 CCR plugin data directory의 `telemetry.jsonl`을 사용한다. 운영에서 명확한 위치가 필요하면 absolute path를 지정한다.

```bash
npm run company:report
```

기간과 baseline을 선택할 수 있다.

```bash
npm run company:report -- \
  --from 2026-08-01T00:00:00Z \
  --to 2026-08-31T23:59:59Z \
  --baseline sonnet_only
```

완전히 설정한 기존 정책 baseline은 해당 config name으로 선택한다.

```bash
npm run company:report -- --baseline existing_policy
```

Eval result와 같은 기간의 telemetry를 결합하면 task success와 cost-per-success KPI를 출력한다.

```bash
npm run company:report -- \
  --eval-results company/eval/results/eval-results.jsonl \
  --eval-profile v1
```

출력에는 model별 call/token, Local/Paid call·token ratio, actual/baseline cost, saving, 평균/median latency, 403/429/5xx, Sonnet/Opus manual override, task success rate, completion time와 cost per successful task가 포함된다.

### Eval

Default는 아무 명령도 실행하지 않는 dry run이다.

```bash
npm run company:eval
```

Committed synthetic fixture는 API를 호출하지 않는 runner smoke test다.

```bash
npm run company:eval -- --execute \
  --output company/eval/results/eval-results.jsonl
```

실제 Baseline/V1 비교는 example dataset을 untracked `tasks.local.yaml`로 복사하고 structured `command.argv`, repository/fixture와 verification을 설정한다. Dataset에 internal source/prompt를 commit하지 않는다.

유료 가능 profile을 실행하려면 네 가지 guard가 모두 필요하다.

```bash
export ALLOW_PAID_EVAL=true
export MAX_TASKS=5
export MAX_PAID_COST=10
npm run company:eval -- \
  --dataset company/eval/datasets/tasks.local.yaml \
  --profile all --execute --allow-paid \
  --output company/eval/results/eval-results.jsonl
```

각 paid run에는 dataset의 positive maximum cost estimate도 필요하다. `MAX_PAID_COST`는 admission guard이지 provider-side hard cap은 아니다. 세부 schema는 [eval/README.md](eval/README.md)에 있다.

## Tests

```bash
npm run company:test
npm run typecheck
npm run build:assets
npm test
```

Company tests는 mock `fetch`, loopback-compatible response와 synthetic fixture만 사용한다. 일반 test에서 Anthropic/internal API를 호출하지 않는다.

## Troubleshooting

- `Missing required environment variables`: 변수 이름만 보고 `.env`를 수정한다. 값을 issue/log에 붙이지 않는다.
- `CCR SQLite configuration already exists`: 기존 state를 지우지 말고 위 path override로 격리하거나 설정을 검토해 수동 merge한다.
- Extension이 load되지 않음: 모든 enabled provider의 key env가 있고 absolute extension module path가 현재 clone을 가리키는지 확인한 뒤 setup/restart한다.
- `403`: 개인 key의 model 권한을 내부 운영 절차로 확인한다.
- `429`: 개인 key의 model별 RPM을 확인하고 doctor를 반복 호출하지 않는다.
- `5xx`/network: endpoint를 출력하지 말고 internal service 상태와 network reachability를 확인한다.
- Streaming은 되지만 report token이 0: backend가 `stream_options.include_usage`에 compatible usage event를 반환하는지 확인한다.
- Report file 없음: telemetry가 enabled인지, CCR를 최소 한 번 실행했는지, custom path가 absolute인지 확인한다.
- Paid cost `UNKNOWN`: `pricing.local.yaml`에 네 token category를 모두 입력한다. 계약 단가는 commit하지 않는다.
- Native dependency install 실패: 지원 OS의 C/C++ build prerequisite와 Node ABI를 확인한다.

## Documentation

- [Architecture V1](docs/ARCHITECTURE_V1.md)
- [CCR capability analysis](docs/CCR_ANALYSIS.md)
- [Internal validation checklist](docs/INTERNAL_VALIDATION.md)
- [Upstream sync](docs/UPSTREAM_SYNC.md)
- [V2/V3 roadmap](docs/ROADMAP.md)
- [Core patch ledger](patches/CORE_PATCHES.md)
