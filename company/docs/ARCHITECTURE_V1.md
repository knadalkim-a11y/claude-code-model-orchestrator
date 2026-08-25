# Claude Code Model Orchestrator V1 Architecture

## 목표와 경계

V1은 새 Gateway를 만들지 않는다. CCR가 제공하는 Anthropic Messages ingress, provider runtime, OpenAI-compatible 변환, streaming, tool calling, model discovery, profile, logging과 usage database를 그대로 사용한다. Company-owned 코드는 설정을 조립하고, runtime secret을 주입하고, 검증·측정 도구를 제공한다.

V1이 검증하는 질문은 하나다.

> 역할별 정적 모델 배치가 Claude Code 작업 성공률을 유지하면서 Anthropic API 비용을 줄이는가?

Dynamic escalation, prompt classifier, Hook routing, learned router, 사용자 DB, 중앙 key 저장과 control plane은 포함하지 않는다.

## Ownership boundary

| 영역 | 소유자 | V1 역할 |
| --- | --- | --- |
| `packages/core`, `packages/cli`, `packages/ui`, `packages/electron` | CCR upstream | Gateway, protocol conversion, routing/runtime, UI/CLI |
| `company/config` | Company | Logical role, physical model, explicit pricing policy |
| `company/extension` | Company | In-memory provider auth와 privacy-safe request metadata |
| `company/scripts`, `company/lib` | Company | Setup, doctor, report, route explain |
| `company/eval` | Company | Synthetic task runner와 Baseline/V1 비교 |
| `company/docs` | Company | 운영·내부 검증·upstream 유지보수 |
| Root `package.json`, `.gitignore` | 얇은 integration | `company:*` command와 local artifact 제외 |

CCR Core patch는 없다. Root integration은 upstream sync 때 검토하지만 `CORE_PATCHES.md`의 Core patch로 분류하지 않는다.

## Request path

```text
Claude Code
  -> CCR Anthropic Messages endpoint
  -> CCR native profile/model selection
  -> Fusion/<LOGICAL_ROLE> fixed-base alias
  -> configured physical provider/model
  -> CCR protocol conversion and streaming relay
  -> OpenAI-compatible internal API or Anthropic API
```

API key path는 별도다.

```text
user process environment
  -> company extension at CCR startup
  -> in-memory core provider auth plugin
  -> upstream Authorization or x-api-key header
```

Provider의 persistent `api_key`는 항상 비어 있다. Key 값은 company config, SQLite, JSONL, error message 또는 test snapshot에 기록하지 않는다.

## Static role policy

Physical model ID는 code가 아니라 environment-backed model config에서 해석한다.

| Native signal | Logical role | 기본 candidate |
| --- | --- | --- |
| Haiku tier: built-in Explore/background | `LOCAL_FAST` | `internal_gemma`, then `internal_glm` |
| Sonnet tier: `opusplan` execution/main coding | `LOCAL_CODE` | `internal_glm`, then `internal_gemma` |
| Opus tier: `opusplan` planning | `PAID_STRONG` | `claude_opus` |
| Explicit balanced paid selection | `PAID_BALANCED` | `claude_sonnet` |

`models.example.yaml`은 candidate와 physical provider/model을 정의하고 `policy.v1.example.yaml`은 candidate 순서와 tier-to-role mapping을 정의한다. Compatibility 결과에 따라 GLM/Gemma 순서를 바꾸어도 code 변경은 없다.

## 실제 지원 범위와 이상적인 role의 차이

Claude Code는 모든 request에 `Explore`, `Execute`, `Plan`이라는 안정적인 semantic field를 보내지 않는다. CCR 3.0.22에도 해당 세 역할을 직접 판별하는 route가 없다. 따라서 V1은 prompt를 검사하거나 분류하지 않고 Claude Code가 이미 선택하는 model tier를 사용한다.

- Explore/background가 Haiku tier를 쓰는 현재 Claude Code 동작에 `LOCAL_FAST`를 연결한다.
- `opusplan` execution이 Sonnet tier를 쓰는 동작에 `LOCAL_CODE`를 연결한다.
- `opusplan` planning이 Opus tier를 쓰는 동작에 `PAID_STRONG`을 연결한다.
- Custom subagent가 다른 model을 명시하면 해당 명시 선택을 존중한다.

이 방식은 설명 가능하고 무패치이지만, 임의의 third-party subagent를 semantic role로 완벽하게 분류하지 않는다. Internal validation에서 사용한 Claude Code version과 실제 route를 함께 기록해야 한다.

## Manual override precedence

V1은 global/profile model-rewrite rule과 custom router를 만들지 않는다. Static profile의 default `model`도 비워 둔다. 따라서 CCR가 인식하는 explicit physical `/model` 선택이 static policy보다 우선한다.

```text
explicit user /model or force profile
  > native opusplan/tier static mapping
```

Main session만 바꿀 때는 `/model`을 사용하고, built-in subagent/background까지 동일 model로 강제할 때는 dedicated force profile을 새로 실행한다. Static mode 복귀는 `/model opusplan` 또는 Static profile 재실행이다.

## Telemetry data flow

CCR native usage storage를 call/token/status/latency source로 재사용한다. Company extension은 routing 직전에 다음 body-free metadata만 request ID에 연결한다.

- salted anonymous session hash
- logical role
- route reason
- manual override flag
- requested/routed model identifier
- eval에서만 Claude Code custom header로 전달되고 upstream 전에 제거되는 random run/case UUID

Exporter는 `usage.sqlite`와 same-day request logs를 read-only로 읽어 allowlist field만 JSONL에 쓴다. Prompt, response, source code, file content, tool result, arbitrary header, endpoint, raw error는 복사하지 않는다. Request log body capture는 `none`이다.

Request-log exporter가 실행되지 않았거나 fallback detail이 이미 정리된 경우 fallback은 evidence unavailable을 뜻하는 `null`로 남는다. Usage row가 장기 call count의 source of truth다.

## Cost semantics

- Local model API cost는 명시적으로 `0`이다.
- Paid rate는 `pricing` config에 네 token category가 모두 설정된 경우에만 계산한다.
- Paid rate가 비어 있으면 `UNKNOWN`이며 public catalog 값을 임의로 대입하지 않는다.
- Baseline은 named config(`sonnet_only` 또는 완전히 설정된 `role_map`)로만 계산한다.
- Saving은 actual과 baseline이 모두 알려졌을 때만 계산한다.
- Eval의 핵심 KPI는 `correlated selected eval calls의 Anthropic API cost / successful task count`다. Random run/case UUID와 result 시작/완료 timestamp가 모두 일치해야 telemetry를 귀속하며, 격리된 CCR state에서 동시 일반 traffic 없이 실행해야 한다. Correlation/timestamp/event가 없으면 `UNKNOWN`이다.

## Failure behavior

- Missing env: 변수 이름만 포함한 실패, value 미출력
- Internal endpoint 없음: `UNVERIFIED_INTERNAL`, PASS 아님
- Live doctor 403: permission/auth failure
- Live doctor 429: rate-limited failure, connectivity PASS로 승격하지 않음
- Live doctor 5xx: upstream server failure
- Total-only usage: total token KPI는 유지하지만 `token_usage_status=TOTAL_ONLY`로 기록하고 component-priced paid 비용은 `UNKNOWN`
- Missing usage token fields: `token_usage_status=MISSING`으로 기록하고 token ratio와 paid baseline 비용을 `UNKNOWN`으로 유지
- Missing paid price: `UNKNOWN`

## V1 이후 확장성

V1의 분리점은 logical role config, safe request metadata, explicit pricing뿐이다. V2/V3는 이 데이터를 소비할 수 있지만 V1 runtime에는 classifier, dynamic fallback 또는 learned policy abstraction을 넣지 않는다. 개념은 `ROADMAP.md`에만 기록한다.
