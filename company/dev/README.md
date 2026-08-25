# Company development helpers

Company tests는 Node built-in `node:test`를 사용하고 실제 Anthropic/internal API를 호출하지 않는다. HTTP behavior는 loopback server 또는 injected `fetch`로 재현한다. Internal endpoint, credential, 사내 prompt/source fixture를 이 directory에 추가하지 않는다.

```bash
npm run company:test
```

Live compatibility는 unit test가 아니라 `company:doctor -- --live`와 `docs/INTERNAL_VALIDATION.md` 절차에서 명시적으로 실행한다.
