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

`usage_event_id` includes a private usage-database epoch so the report can
deduplicate an event if append succeeded but the exporter cursor was not
updated before process termination without colliding after a database reset.
The exporter detects a replaced or reset `usage.sqlite` and restarts its cursor
under a new epoch. When same-day request-log detail is unavailable, `fallback`
remains `null` rather than claiming `false`. Missing paid rates produce the
literal `UNKNOWN`; local API cost is exactly zero.

Normal polling leaves a short window for request-log fallback metadata to
arrive. Graceful stop drains every remaining usage batch without that delay;
the newest calls are therefore exported even when their fallback evidence must
remain `null`.

`token_usage_status` is `OBSERVED` only when CCR persisted component token
evidence. `TOTAL_ONLY` preserves a reported aggregate token count for ratios but
keeps component-priced paid cost `UNKNOWN`. A successful compatible response
without either form is `MISSING`, which makes aggregate token ratios and paid
baseline cost `UNKNOWN`; neither state is treated as evidence of zero paid cost.
Local API cost remains exactly zero by V1 definition.

During eval, the runner supplies random UUID `eval_run_id` and `eval_case_id`
values through Claude Code custom request headers. They contain no task name,
repository, prompt, or user identity. The extension removes both headers before
the inner gateway/upstream request. The report requires those IDs plus the
result time window before attributing calls to cost per successful task.

`COMPANY_TELEMETRY_SALT` is optional. If it is absent, the extension creates a
random salt in its private SQLite store. Never commit a configured salt or an
exported JSONL file.
