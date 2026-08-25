# CCR Upstream 동기화

## Remote 역할

```text
origin   -> knadalkim-a11y/claude-code-model-orchestrator
upstream -> musistudio/claude-code-router
```

- `origin`은 company V1 변경을 포함한 개인 GitHub 개발 remote이다.
- `upstream`은 CCR 원본 history와 tags를 가져오는 read-only source이다.
- Git submodule은 사용하지 않는다.

초기 repository에는 단일 README commit만 있었으므로 `upstream/main`을 `--allow-unrelated-histories` merge로 가져왔다. 양쪽 initial history와 CCR의 전체 commit/tag history가 모두 유지된다.

초기 기준:

```text
tag: v3.0.22
commit: 829298cf8bdcc6ddb9120a5a7c790c30227a1937
```

## Upstream fetch

```bash
git remote -v
git fetch upstream --tags --prune
git remote show upstream
```

Upstream default branch가 바뀌었는지 매번 `git remote show upstream`으로 확인한다. 현재 default는 `main`이다.

## Update 정책

Published company branch와 upstream history를 rewrite하지 않는다. `main`에는 upstream을 merge commit으로 반영한다.

```bash
git switch main
git fetch upstream --tags --prune
git log --oneline --decorate main..upstream/main
git merge --no-ff upstream/main
```

그 다음 V1 feature branch에 반영한다.

```bash
git switch feat/v1-static-role-routing
git merge main
```

아직 공유하지 않은 개인 feature branch만 필요할 때 rebase할 수 있다. 이미 push하거나 다른 사람이 사용하는 branch는 merge를 사용한다.

## 충돌 처리 원칙

1. Upstream-owned source의 변경을 먼저 이해한다.
2. `company/` ownership boundary를 우선 보존한다.
3. Root `package.json`의 `company:*` scripts를 다시 확인한다.
4. `.gitignore`의 company local/telemetry 규칙을 다시 확인한다.
5. Core patch가 있으면 patch별로 재적용하지 말고 upstream 변경과 비교해 필요성을 다시 판단한다.
6. API key, endpoint, internal hostname, contract pricing을 conflict resolution에 넣지 않는다.

## Core Patch 확인

```bash
git diff upstream/main -- packages/core packages/cli packages/electron packages/ui
git diff upstream/main -- package.json .gitignore
```

`company/patches/CORE_PATCHES.md`의 각 entry가 현재 diff와 일치해야 한다. Upstream이 같은 기능을 제공하면 company patch를 제거하고 configuration/extension으로 이동한다.

현재 V1 목표는 CCR Core patch `없음`이다. Root npm script와 `.gitignore` integration은 Core runtime patch가 아니지만 upstream merge 시 반드시 검토한다.

## Update 후 테스트

```bash
npm ci
npm run typecheck
npm run build:assets
npm run company:test
npm test
npm run company:doctor -- --offline
```

추가 확인:

- `npm run company:route-explain`
- generated config에 API key가 없는지 secret scan
- Static profile의 model rewrite rule이 비어 있는지
- `/model` physical override가 유지되는지 mock integration test
- request body capture가 `none`인지
- telemetry schema와 CCR `usage.sqlite`/request-log schema가 호환되는지

Internal endpoint가 있는 환경에서만 live doctor와 compatibility checklist를 실행한다. 외부 CI에서는 결과를 `UNVERIFIED_INTERNAL`로 유지한다.

## 사내 GitHub Enterprise로 pull

사내 repository 주소는 문서나 commit에 넣지 않는다. 사용자가 환경별 placeholder를 실제 값으로 바꾼다.

개인 GitHub에서 직접 pull 가능한 환경:

```bash
git clone https://github.com/knadalkim-a11y/claude-code-model-orchestrator.git
```

사내 GHE repository가 personal repository를 pull/mirror하도록 구성할 때 source는 public origin URL을 사용하고 destination은 GHE secret/config에만 저장한다.

Local mirror 예시:

```bash
git clone --mirror https://github.com/knadalkim-a11y/claude-code-model-orchestrator.git
cd claude-code-model-orchestrator.git
git remote add enterprise GHE_REPOSITORY_URL
git push --mirror enterprise
```

정기 mirror 전에 source의 branch protection과 GHE destination policy를 확인한다. `GHE_REPOSITORY_URL`, access token, proxy, internal hostname은 repository 파일이나 shell history에 남기지 않는다.

## Release 추적

Company release에는 다음을 기록한다.

- CCR upstream tag/commit
- Company commit
- Claude Code tested version
- Internal validation date
- GLM/Gemma verification state
- Known Core patches

Internal model ID, endpoint, key, permission/RPM 정보는 public release note에 기록하지 않는다.
