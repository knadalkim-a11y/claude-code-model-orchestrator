# Internal Claude Code Compatibility Validation

## 상태 규칙

Public/외부 환경에서 endpoint와 credential이 없으면 결과는 `UNVERIFIED` 또는 `UNVERIFIED_INTERNAL`이다. Doctor의 basic HTTP 성공만으로 Claude Code compatibility를 `VERIFIED`로 표시하지 않는다.

Model을 `VERIFIED`로 표시하려면 다음을 모두 남긴다.

1. `company:doctor -- --live`의 해당 model 결과
2. 실제 Claude Code session의 tool loop 결과
3. 아래 checklist와 verification command 결과
4. CCR commit과 Claude Code version

API key, endpoint, hostname, internal model permission/RPM, prompt/source 원문은 이 repository에 commit하지 않는다. 내부 결과는 사내 전용 저장소나 승인된 artifact에 보관한다.

## 준비

```bash
npm ci
npm run build:assets
npm run company:setup -- --check
npm run company:doctor -- --live
```

CCR request body capture가 `none`인지 먼저 확인한다. 공개 가능한 throwaway repository 또는 synthetic fixture를 사용한다. 실제 사내 source를 public issue나 snapshot에 복사하지 않는다.

## GLM milestone

모든 main/subagent 요청을 GLM으로 고정한다.

```bash
npm run company:start -- --profile local-glm
```

실제 repository에서 다음 trajectory를 완료한다.

```text
Read -> Edit -> Bash/Test -> failure 이해 -> 재수정 -> PASS
```

HTTP completion만 성공하고 이 trajectory가 완료되지 않으면 milestone은 완료가 아니다.

## Gemma milestone

모든 요청을 Gemma로 고정한 compatibility 확인:

```bash
npm run company:start -- --profile local-gemma
```

그 다음 V1 Static profile에서 built-in Explore/search task가 `LOCAL_FAST`로 기록되고 작업을 완료하는지 확인한다.

```bash
npm run company:start
```

## 모델별 checklist

GLM과 Gemma 각각 독립적으로 다음을 검사한다.

| # | 항목 | 판정 기준 |
| --- | --- | --- |
| 1 | 일반 응답 | 사용자 질의에 정상 content response |
| 2 | Read | 파일을 읽고 실제 내용을 이해 |
| 3 | Glob | 패턴으로 올바른 파일 집합 탐색 |
| 4 | Grep | 텍스트 검색 결과를 다음 단계에 사용 |
| 5 | Edit | 기존 파일을 정확히 수정 |
| 6 | Write | 새 파일을 요청 범위 내 생성 |
| 7 | Bash | 허용된 명령 실행 및 결과 이해 |
| 8 | Build | project build 실행 및 결과 판정 |
| 9 | Unit Test | unit test 실행 및 결과 판정 |
| 10 | Tool call loop | 여러 tool_use/tool_result turn 유지 |
| 11 | Test failure 이해 | 실패 원인을 output에서 식별 |
| 12 | 재수정 | 실패 원인에 맞는 두 번째 변경 |
| 13 | Test PASS | predefined verification 성공 |
| 14 | 간단한 bug fix | 독립 fixture에서 end-to-end 성공 |
| 15 | 여러 파일 변경 | 관련 파일을 일관되게 변경하고 검증 |

추가 protocol 관측:

- non-stream completion
- SSE content delta와 terminal event
- streaming usage token field
- `stream_options.include_usage` 수용
- single tool call
- parallel tool calls
- incremental JSON arguments
- tool result continuation
- failed tool result 처리
- 403, 429, 5xx classification

## 결과 template

아래 template을 model마다 복사한다. 내부 model ID는 public repository에 commit하지 않는다.

```text
Model:
Date:
CCR commit:
Claude Code version:
Internal model ID: [internal record only]

Basic response:
Read:
Glob:
Grep:
Edit:
Write:
Bash:
Build:
Test:
Multi-turn tool loop:
Bug fix:
Multiple-file change:
Streaming usage:
403 handling:
429 handling:
5xx handling:

Observed failures:
Known limitations:
Recommended logical role:
Evidence location: [internal record only]
Reviewer:
```

각 field는 `PASS`, `FAIL`, `SKIPPED`, `UNVERIFIED_INTERNAL` 중 하나와 짧은 비민감 근거를 기록한다.

## V1 release gate

- GLM coding milestone가 완료되기 전: `GLM: UNVERIFIED`
- Gemma Explore milestone가 완료되기 전: `Gemma: UNVERIFIED`
- Paid model도 동일 CCR/Claude Code 경로에서 실제 검증하지 않았으면 `UNVERIFIED`
- 네 model의 상태를 추측으로 올리지 않는다.
- Compatibility가 낮으면 YAML candidate order만 변경한 뒤 doctor와 checklist를 다시 실행한다.
