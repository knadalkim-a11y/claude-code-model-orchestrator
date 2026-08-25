# CCR 3.0.22 기능 분석

## 분석 기준

- Upstream: `musistudio/claude-code-router`
- Version: `v3.0.22`
- Upstream commit: `829298cf8bdcc6ddb9120a5a7c790c30227a1937`
- 분석 범위: source, current documentation, unit/integration tests, pinned gateway dependency
- 내부 API를 호출하지 않았으므로 GLM과 Gemma의 실제 호환성은 모두 `UNVERIFIED_INTERNAL`이다.

## 결론

V1은 CCR Core patch 없이 구현할 수 있다.

1. OpenAI-compatible internal provider, Anthropic Messages 변환, streaming, tool calling, model discovery와 `/model`은 CCR에서 재사용한다.
2. Logical role은 CCR fixed-base Virtual Model인 `Fusion/LOCAL_FAST`, `Fusion/LOCAL_CODE`, `Fusion/PAID_BALANCED`, `Fusion/PAID_STRONG`으로 표현한다.
3. Static role signal은 Claude Code native `opusplan`과 Haiku/Sonnet/Opus model alias를 사용한다.
4. Persistent CCR provider config에는 API key를 저장하지 않는다. Company extension이 시작할 때 환경변수를 읽고 CCR의 core provider auth plugin을 in-memory로 등록한다.
5. Router rule이나 custom router로 model을 rewrite하지 않는다. 그래야 recognized physical model을 고른 `/model`이 static policy보다 우선한다.
6. Request/response body를 수집하지 않는 company telemetry만 장기 보존한다. CCR native usage/log storage는 token/status source로 재사용한다.

## Build, package manager, CLI

- Root는 npm workspaces monorepo이며 lockfile은 npm lockfile v3이다.
- Node.js 요구 버전은 `>=22`이다.
- 주요 package는 `@claude-code-router/core`, `@musistudio/claude-code-router`, Electron UI이다.
- build:
  - `npm run build:assets`: core/CLI/UI assets
  - `npm run build`: assets와 Electron package
  - `npm run typecheck`: TypeScript validation
- test:
  - `npm test`
  - `npm run test:core`
  - `npm run test:unit -w @claude-code-router/core`
  - `npm run test:integration -w @claude-code-router/core`
- CLI는 server lifecycle과 profile launch를 제공하지만 third-party subcommand registration은 제공하지 않는다. Company commands는 root npm scripts가 Node entrypoint를 실행하도록 추가하는 것이 가장 작은 integration이다.

근거:

- `package.json`
- `packages/core/package.json`
- `packages/cli/src/cli.ts`
- `build/esbuild.config.mjs`
- `build/test.mjs`
- `build/run-tests.mjs`

## Provider와 protocol conversion

CCR provider protocol은 다음을 지원한다.

- `anthropic_messages`
- `openai_chat_completions`
- `openai_responses`
- `gemini_generate_content`
- `gemini_interactions`

Custom endpoint와 custom model ID를 provider config로 등록할 수 있다. Claude Code의 Anthropic Messages 요청이 OpenAI Chat provider로 갈 때 pinned `@the-next-ai/ai-gateway`가 request/response와 tool protocol을 변환한다.

실행 경로:

1. `packages/core/src/gateway/request/pipeline.ts`
2. `packages/core/src/gateway/core-runtime/config-compiler.ts`
3. `packages/core/src/providers/runtime-topology.ts`
4. `packages/core/src/gateway/core-runtime/supervisor.ts`
5. `@the-next-ai/ai-gateway` adapter/streaming runtime

CCR가 이미 제공하는 기능:

- Anthropic Messages ingress
- OpenAI-compatible upstream
- cross-protocol request/response conversion
- SSE relay와 disconnect 처리
- Anthropic tool schema와 OpenAI function tool conversion
- streamed tool argument accumulation
- custom model ID와 provider-qualified selector
- provider/model discovery

주의할 점:

- OpenAI streaming 요청에는 `stream_options.include_usage=true`가 추가된다. Internal endpoint가 이를 수용하는지 검증해야 한다.
- 일부 reasoning 전용 parameter는 OpenAI upstream 전송 전에 제거된다.
- native provider connection check는 짧은 non-stream completion만 검사한다. Streaming, tool generation, tool result continuation은 검사하지 않는다.
- CCR는 unknown custom model의 여러 capabilities를 낙관적으로 advertise한다. Advertised capability는 compatibility evidence가 아니다.

근거:

- `packages/core/src/contracts/app.ts`
- `packages/core/src/providers/runtime-topology.ts`
- `packages/core/src/providers/probe.ts`
- `packages/core/src/gateway/upstream/executor.ts`
- `packages/core/test/unit/config/provider-protocol-capability.test.mjs`
- `packages/core/test/integration/gateway/gateway-client-disconnect.test.mjs`
- `packages/core/test/unit/gateway/sse-utf8-chunk-boundary.test.mjs`

## Model registry와 logical role

CCR physical model의 canonical selector는 `Provider/model-id`이다. 같은 raw model ID가 여러 provider에 있으면 raw ID는 ambiguous하므로 provider-qualified selector를 사용해야 한다.

Virtual Model은 exact alias와 fixed base model을 지원한다. `decorate_only`, 빈 tools, 빈 instructions를 사용하면 protocol conversion이나 tool loop를 새로 구현하지 않고 logical alias만 추가할 수 있다.

V1 mapping:

```text
Fusion/LOCAL_FAST     -> configured physical candidate
Fusion/LOCAL_CODE     -> configured physical candidate
Fusion/PAID_BALANCED  -> configured physical candidate
Fusion/PAID_STRONG    -> configured physical candidate
```

Physical candidate는 company YAML에서 선택하며 code에 model ID를 넣지 않는다. GLM/Gemma의 candidate order를 바꾸면 Core 변경 없이 역할을 교체할 수 있다.

근거:

- `packages/core/src/routing/model-registry.ts`
- `packages/core/src/contracts/app.ts`의 `VirtualModelProfileConfig`
- `packages/core/src/gateway/core-runtime/config-compiler.ts`
- `packages/core/src/gateway/features/model-discovery.ts`

## Routing signal과 override priority

CCR 3.0.22에는 과거 버전의 `default/background/think/long-context` role router가 없다. `legacy-background`, `legacy-thinking` 등은 config migration에서 제거된다. Current route type은 condition, model-prefix, script이다.

현재 실제 priority는 다음과 같다.

```text
CUSTOM_ROUTER_PATH
> CCR subagent model tag
> authenticated profile rules
> global Router.rules
> CLAUDE_CODE_SUBAGENT_MODEL
> recognized client model (/model)
> profile.model
> unchanged/default
```

Model rewrite rule은 manual `/model`보다 먼저 실행될 수 있으므로 V1에는 사용하지 않는다.

Static profile은 `profile.model`을 비우고 다음 alias만 설정한다.

```text
Haiku  -> Fusion/LOCAL_FAST
Sonnet -> Fusion/LOCAL_CODE
Opus   -> Fusion/PAID_STRONG
```

시작할 때 Claude Code native `opusplan`을 명시한다.

```bash
ccr "Company V1 Static" -- --model opusplan
```

Claude Code 공식 동작상 `opusplan`은 Plan Mode에서 Opus, execution에서 Sonnet을 사용하며 Haiku alias는 Explore와 background 기능에 사용된다. `/model`은 startup flag와 environment보다 우선한다.

- [Claude Code model configuration](https://code.claude.com/docs/en/model-config)
- [Claude Code subagents](https://code.claude.com/docs/en/sub-agents)

한계:

- CCR가 Explore/Plan이라는 semantic role을 request field로 받는 것은 아니다.
- Explore는 Claude Code의 built-in Haiku 선택, Plan은 `opusplan`의 Opus 선택에 의존한다.
- Main session의 `/model`은 subagent/background tier까지 강제하지 않는다. 모든 요청을 강제할 때는 dedicated force profile을 사용한다.

## Agent profiles와 manual override

CCR profile은 다음 environment mapping을 생성한다.

- `haikuModel` -> `ANTHROPIC_DEFAULT_HAIKU_MODEL`
- `sonnetModel` -> `ANTHROPIC_DEFAULT_SONNET_MODEL`
- `opusModel` -> `ANTHROPIC_DEFAULT_OPUS_MODEL`
- `model` -> `ANTHROPIC_MODEL`

V1은 다음 profile을 만든다.

- `Company V1 Static`
- `Company Force Local GLM`
- `Company Force Local Gemma`
- `Company Force Paid Sonnet`
- `Company Force Paid Opus`
- `Company Baseline Sonnet Only`

Force profile은 default/Haiku/Sonnet/Opus와 `CLAUDE_CODE_SUBAGENT_MODEL`을 모두 같은 physical selector로 설정한다. Static profile에서는 `/model`로 physical model을 선택할 수 있고 `/model opusplan`으로 static mode에 복귀한다.

근거:

- `packages/core/src/agents/claude-code/environment.ts`
- `packages/core/src/profiles/service.ts`
- `packages/core/src/gateway/claude-code-router-plugin.ts`
- `docs/src/content/docs/en/configuration/agents/claude-code.md`
- `docs/src/content/docs/en/configuration/routing.md`

## Extension/plugin mechanism

Wrapper extension은 explicit permission을 가진 trusted local JavaScript이다. V1에서 사용하는 공식 surface:

- `registerCoreGatewayProviderPlugin`: environment-derived auth header를 in-memory로 등록
- `registerGatewayRequestTransform`: request ID, routed model, session ID로 body-free metadata를 기록하고 eval correlation header를 upstream 전에 제거
- `openSqliteStore`: salted session hash와 exporter cursor 저장
- stop hook: telemetry flush

Extension에는 post-response callback이 없다. 따라서 completion token/status는 CCR native `usage.sqlite`, fallback attempt는 body capture가 꺼진 same-day request log를 exporter가 read-only로 결합한다.

근거:

- `packages/core/src/plugins/service.ts`
- `packages/core/src/plugins/backend-service.ts`
- `packages/core/src/profiles/launch-service.ts`와 `packages/cli/src/cli.ts` (profile launcher가 process environment를 Claude Code child에 전달)
- `docs/src/content/docs/en/configuration/extensions.md`
- [Claude Code environment variables (`ANTHROPIC_CUSTOM_HEADERS`)](https://code.claude.com/docs/en/env-vars)

## Configuration과 secret handling

Native provider schema에는 `api_key_env`, `base_url_env`, `model_id_env`가 없다. 환경변수 interpolation은 legacy JSON source에만 적용되고, 치환된 provider key는 SQLite에 저장될 수 있다. 따라서 `${INTERNAL_LLM_API_KEY}`를 legacy provider config에 넣어서는 안 된다.

V1 처리:

- Setup adapter가 base URL과 model ID만 local CCR config로 materialize한다.
- Provider `api_key`는 persistent config에서 빈 값으로 유지한다.
- API key environment variable 이름만 plugin config에 저장한다.
- Extension이 process environment에서 key를 읽고 auth plugin을 runtime memory에 등록한다.
- Missing variable 오류는 variable 이름만 출력한다.
- Prompt, response, source, tool result, Authorization header는 company telemetry에 저장하지 않는다.

근거:

- `packages/core/src/config/config.ts`
- `packages/core/test/unit/config/config-env-interpolation.test.mjs`
- `packages/core/src/agents/local-providers/shared.ts`
- `packages/core/src/gateway/core-runtime/supervisor.ts`

## Logging, usage, cost

CCR request log는 requested/resolved model, provider, status, latency, token categories, route trace, retry/fallback header를 포함한다. 그러나 current local day만 보존한다.

CCR `usage.sqlite`는 장기 보존되는 call/token/status/latency source이지만 다음 company fields는 없다.

- logical role
- company route reason
- manual override
- salted session hash
- normalized error type
- exact fallback reason

Company extension sidecar와 sanitized JSONL exporter로 이 gap을 채운다.

Privacy requirement:

- CCR request log를 켤 때 `requestLogBodyCapture`는 반드시 `none`이다.
- Company exporter는 allowlist field만 기록한다.
- Raw error message와 arbitrary headers는 복사하지 않는다.

Native cost는 missing price를 public catalog에서 보완하고 unknown/zero를 aggregation에서 구분하지 못한다. Company report는 explicit company pricing만 사용한다.

- Local price: exactly `0`
- Missing paid price: `UNKNOWN`
- Baseline: named config가 없으면 계산하지 않음

근거:

- `packages/core/src/observability/request-log-store.ts`
- `packages/core/src/observability/sensitive-headers.ts`
- `packages/core/src/usage/store.ts`
- `packages/core/src/models/pricing-service.ts`
- `docs/src/content/docs/en/configuration/observability.md`

## Tests와 mock support

CCR tests는 Node built-in test runner를 사용한다. 범용 mock LLM server는 없지만 다음 reusable pattern이 있다.

- `globalThis.fetch` replacement: provider probe/upstream executor tests
- local `node:http` ephemeral server
- `packages/core/test/support/loopback-listener.mjs`
- isolated temporary HOME/config/data directories
- usage/request-log SQLite integration fixtures

Company unit tests는 실제 API를 호출하지 않는다. Live doctor는 명시적으로 실행할 때만 internal endpoint를 호출한다.

## 요구사항별 판단

| 요구사항 | CCR Config로 가능 | Extension 필요 | Core Patch 필요 | 근거 |
| --- | --- | --- | --- | --- |
| 사내 GLM 연결 | 예 | 인증 env 주입 | 아니요 | Custom OpenAI Chat provider와 model ID 지원 |
| 사내 Gemma 연결 | 예 | 인증 env 주입 | 아니요 | Custom OpenAI Chat provider와 model ID 지원 |
| Local/paid model 구분 | 일부 | telemetry annotation | 아니요 | Provider/model metadata에는 company category가 없음 |
| logical role mapping | 예 | setup adapter | 아니요 | Fixed-base Virtual Model exact alias |
| Explore 모델 지정 | 일부 | 아니요 | 아니요 | Claude Code built-in Explore=Haiku; explicit semantic signal은 없음 |
| Main execution 모델 지정 | 예 | 아니요 | 아니요 | `opusplan` execution=Sonnet alias |
| Plan 모델 지정 | 예 | 아니요 | 아니요 | `opusplan` Plan Mode=Opus alias |
| 사용자의 Sonnet override | 예 | telemetry annotation | 아니요 | Recognized physical `/model`이 빈 profile default보다 우선 |
| 사용자의 Opus override | 예 | telemetry annotation | 아니요 | 동일; force profile도 제공 |
| 개인 API Key 환경변수 | 아니요 | 예 | 아니요 | SQLite는 provider env indirection 미지원; runtime auth plugin 사용 |
| telemetry export | 일부 | 예 | 아니요 | Native usage/log + request-transform sidecar/exporter |
| 비용 계산 | 일부 | company report | 아니요 | Explicit pricing과 UNKNOWN semantics를 별도 적용 |
| 403/429/5xx 관측 | 예 | normalized export | 아니요 | Native status와 retry/fallback trace |
| compatibility test | basic만 | company doctor | 아니요 | Native probe는 non-stream ping만 수행 |

## 명시적인 UNVERIFIED 항목

- Internal GLM basic completion
- Internal Gemma basic completion
- Internal endpoint의 `stream_options.include_usage` 지원
- SSE usage와 terminal event
- Single/parallel tool call
- Incremental JSON tool arguments
- Tool result continuation과 error tool result
- Claude Code `Read -> Edit -> Bash/Test -> 수정 -> PASS`
- User별 model permission과 RPM
- Physical internal model ID의 실제 capabilities

이 항목은 공개 환경에서 PASS로 표시하지 않는다.
