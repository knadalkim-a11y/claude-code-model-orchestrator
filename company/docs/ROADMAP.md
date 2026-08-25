# Roadmap after V1

이 문서는 개념만 기록한다. 아래 기능은 V1에 구현하지 않는다.

## V2 — Dynamic Routing

검토할 signal:

```text
logical role
+ Claude Code Hook event
+ tool trajectory
+ local failure count
+ runtime state
-> explicit escalation decision
```

예시:

```text
Local test failure 2회 -> Sonnet
계획 문제 판단 -> Opus로 re-plan
```

V2를 시작하려면 먼저 V1 eval에서 model별 task success, failure taxonomy, latency와 cost evidence가 충분해야 한다. Hook contract, manual override priority, escalation budget, loop prevention과 privacy review가 별도 설계 gate다.

## V3 — Learned Router

검토할 input:

```text
과거 task/eval 데이터
+ model별 성공 확률
+ explicit API cost
+ latency
-> constrained routing policy
```

V3의 success metric은 local call ratio가 아니라 quality constraint 아래 `cost per successful task`다. 학습 데이터 provenance, drift, evaluation leakage, explainability와 rollback이 별도 요구사항이다.

## 명시적으로 보류한 운영 기능

- 사용자 DB와 SSO
- Gateway 사용자 token과 중앙 API key 저장
- 관리자 Web UI와 control plane
- Redis/Kubernetes/multi-gateway scaling
- Local GPU capacity optimization
- Economy/Balanced/Performance 정책
- 범용 사내 agent 지원
- Claude Code plugin packaging

Plugin packaging은 V1 internal validation이 끝나고 setup friction이 측정된 뒤에만 다시 평가한다.
