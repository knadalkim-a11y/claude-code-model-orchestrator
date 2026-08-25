# Company V1 telemetry

The company extension exports an append-only JSONL event after CCR records a
usage row. The default file is inside CCR's private plugin data directory:

```text
<CCR data dir>/plugins/company-v1-orchestrator/telemetry.jsonl
```

Set `COMPANY_TELEMETRY_PATH` to an absolute local path when operators need a
stable explicit location for `company:report`. Relative paths are resolved
inside the plugin data directory. Files are created with mode `0600` where the
filesystem supports POSIX permissions.

The exporter joins three local sources by request ID:

- CCR `usage.sqlite`: status, latency, model and token counts
- same-day CCR request log: final model and route attempt count
- plugin-private SQLite: salted session hash and safe routing metadata

Only the allowlisted schema in `company/lib/telemetry.mjs` is serialized. It
does not include prompt/response bodies, source or file content, tool results,
headers, endpoints, API keys, raw session IDs or raw errors. Request-log body
capture is forced to `none` by the generated CCR configuration.

`usage_event_id` lets the report deduplicate an event if append succeeded but
the exporter cursor was not updated before process termination. When the
same-day request-log detail is unavailable, `fallback` remains `null` rather
than claiming `false`. Missing paid rates produce the literal `UNKNOWN`; local
API cost is exactly zero.

`COMPANY_TELEMETRY_SALT` is optional. If it is absent, the extension creates a
random salt in its private SQLite store. Never commit a configured salt or an
exported JSONL file.
