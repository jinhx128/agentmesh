# Execution Policy Contract

`schema_version`: 1

Execution policy separates soft run defaults from hard local/project safety
limits. Run creation freezes the resolved values into the packet so dispatch,
retry, resume, Studio, and later readers do not reinterpret historical runs from
the current config.

## Config Shape

```toml
[run_defaults]
dispatch_timeout_secs = 600
adapter_timeout_secs = 300
event_page_size = 100
retry_attempts = 1

[execution_policy]
max_fanout_concurrency = 2
max_dispatch_timeout_secs = 900
max_adapter_timeout_secs = 300
max_retry_attempts = 1
require_user_gate = true
allow_auto_dispatch = false
```

Fields:

- `[run_defaults]`
  - `dispatch_timeout_secs`: preferred dispatch operation timeout.
  - `adapter_timeout_secs`: preferred adapter invocation timeout.
  - `event_page_size`: preferred event page size for run readers.
  - `retry_attempts`: preferred retry count; may be zero.
- `[execution_policy]`
  - `max_fanout_concurrency`: maximum concurrent agent invocations allowed in
    one fanout stage.
  - `max_dispatch_timeout_secs`: hard upper bound for dispatch timeout.
  - `max_adapter_timeout_secs`: hard upper bound for adapter invocation timeout.
  - `max_retry_attempts`: hard upper bound for retries after the first attempt;
    may be zero.
  - `require_user_gate`: when any layer sets true, the run must be user-gated.
  - `allow_auto_dispatch`: when any layer sets false, dispatch/retry/resume must
    not invoke agents automatically.

## Merge Rules

Config layer order is user -> project -> explicit overlay.

- `run_defaults` are soft preferences; higher layers replace lower-layer values.
- `execution_policy` numeric limits use the stricter value; smaller wins.
- `require_user_gate` is true if any layer sets it true.
- `allow_auto_dispatch` is false if any layer sets it false.
- Defaults are clamped to policy caps when the resolved policy is written to the
  packet.

## Packet Fields

Every new run records `status.json.resolved_execution_policy` (defaulting
`max_fanout_concurrency` to `2` when the config does not set it):

- `source_layers`
- `policy_hash`
- `dispatch_timeout_secs`
- `adapter_timeout_secs`
- `event_page_size`
- `retry_attempts`
- `max_fanout_concurrency`
- `max_dispatch_timeout_secs`
- `max_adapter_timeout_secs`
- `max_retry_attempts`
- `require_user_gate`
- `allow_auto_dispatch`

Runs with any config layer also record `status.json.config_provenance`:

- `schema_version`
- `resolved_at`
- `layers[]`: `source`, `path`, and `sha256`

## Runtime Behavior

Dispatch/retry/resume read `resolved_execution_policy` from packet status.

- `allow_auto_dispatch = false` rejects automatic agent dispatch.
- `max_adapter_timeout_secs` caps dispatch `--timeout-secs`.
- `max_fanout_concurrency` limits concurrent read-only fanout invocations.
  New runs freeze the default (`2`) in the packet; an explicit `1` keeps fanout
  strictly serial. Write lanes are always an exclusive barrier and do not gain
  concurrency from this field. Legacy packets missing the resolved limit or
  `stage_lane_modes` stay serial and write-only.
- `stage_lane_modes` records each fanout lane as `read` or `write` at creation
  from the configured agent's read-only profile. Uncertified adapters, `full`
  context levels, and fallback chains with a non-read-only candidate remain
  `write`. If dispatch resolves a lane differently at run time (for example a
  configuration change downgrades it to `write`), it updates
  `stage_lane_modes` and emits `stage.lane_modes_resolved`.
- Permit wait time and adapter execution time are separate budgets: the default
  permit wait is 300 seconds and does not consume the adapter timeout or the
  reviewer session retry budget. Wait time is recorded as `permit_wait_ms` on
  successful and failed attempts. A wait that exhausts its deadline is recorded
  with `error_kind = permit_timeout`; nested or identity conflicts use
  `resource_busy`, rather than being reported as an adapter timeout. A failed
  post-settle output publication is recorded as `permit_timeout` /
  `resource_busy` / `publish_failed` with its own attempt entry.
- `max_retry_attempts` caps retries using packet `stage_timing` attempt counts.
- `require_user_gate = true` makes run creation require `--decide current` and
  records `user_gate = true`.

`resolved_execution_policy` is a run-level policy cap. It does not replace the
node-id keyed execution facts introduced by current packet schema. Creation-time resolution
must still write primary/current/synthesis lanes to `stage_invocations`,
fallback candidates to `stage_fallbacks`, attempts to `stage_attempts`, and
timeout source breadcrumbs to `timeout_provenance`. If a CLI timeout override is
accepted for a run, it must respect the relevant execution policy cap before it
is frozen into those per-lane fields.

Studio reads `resolved_execution_policy` through the packet browser summary and
shows a compact execution policy summary in the run detail overview.
