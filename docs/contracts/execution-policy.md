# Execution Policy Contract

`schema_version`: 1

Execution policy separates soft run defaults from execution controls. Run creation
freezes the resolved values into the packet so dispatch, retry, resume, Studio,
and later readers do not reinterpret historical runs from the current config.

## Config Shape

```toml
[run_defaults]
adapter_timeout_secs = 300

[execution_policy]
max_fanout_concurrency = 3
max_retry_attempts = 1
require_user_gate = true
allow_auto_dispatch = false
```

Fields (defaults are materialized into the resolved config when a key is absent):

- `[run_defaults]`
  - `adapter_timeout_secs`: default timeout in seconds (1–3600) for a single
    adapter invocation when neither the CLI nor the stage/agent config sets one;
    defaults to `900`.
- `[execution_policy]`
  - `max_fanout_concurrency`: maximum concurrent agent invocations allowed in
    one fanout stage (integer 1–10); defaults to `3`.
  - `max_retry_attempts`: hard upper bound for retries after the first attempt;
    may be zero; defaults to `1`.
  - `require_user_gate`: when any layer sets true, the run must be user-gated;
    defaults to `false`.
  - `allow_auto_dispatch`: when any layer sets false, dispatch/retry/resume must
    not invoke agents automatically; defaults to `true`.

Removed fields are rejected with an explicit error (no silent ignore):
`execution_policy.max_adapter_timeout_secs`, `execution_policy.max_dispatch_timeout_secs`,
`run_defaults.dispatch_timeout_secs`, and `run_defaults.event_page_size`. There is
no configurable hard timeout cap. Agent config, workflow fallback, and create-time
`--timeout-seconds` use 30–3600 seconds; `run_defaults.adapter_timeout_secs` and
dispatch `--timeout-secs` use 1–3600 seconds.

## Merge Rules

Config layer order is user -> explicit overlay. Project auto-discovery
(`.agentmesh/config.toml`, `agentmesh.toml`) was removed.

- `run_defaults` are soft defaults; higher layers replace lower-layer values.
- `execution_policy` numeric limits use the stricter value; smaller wins.
- `require_user_gate` is true if any layer sets it true.
- `allow_auto_dispatch` is false if any layer sets it false.

## Timeout Resolution

Run creation freezes each invocation timeout into
`status.json.stage_invocations[].timeout_seconds` and records the source in
`status.json.timeout_provenance` (`cli`, `workflow_fallback`, `agent`,
`run_default`, `system_default`, `current`):

`CLI explicit timeout > workflow fallback timeout > agent timeout_seconds > run_defaults.adapter_timeout_secs > system default (900s)`

Dispatch/retry/resume accept `--timeout-secs` as an explicit override for that
call. It must be an integer between 1 and 3600; otherwise the command fails.
When omitted, dispatch uses the timeout frozen in the packet.

## Packet Fields

Every new run with any execution config records
`status.json.resolved_execution_policy` (defaulting `max_fanout_concurrency` to
`3` when the config does not set it):

- `source_layers`
- `policy_hash`
- `adapter_timeout_secs`
- `max_fanout_concurrency`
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
- `max_fanout_concurrency` limits concurrent read-only fanout invocations.
  New runs freeze the default (`3`) in the packet; an explicit `1` keeps fanout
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
- `max_retry_attempts` caps retries using packet `stage_timing` attempt counts;
  a missing value defaults to `1`.
- `require_user_gate = true` makes run creation require `--assign decide=current` and
  records `user_gate = true`.

Creation-time resolution writes primary/current/synthesis lanes to
`stage_invocations`, fallback candidates to `stage_fallbacks`, attempts to
`stage_attempts`, and timeout source breadcrumbs to `timeout_provenance`. A
dispatch `--timeout-secs` override must satisfy the 1–3600 bounds before it is
used.

`status.json` records `resolved_execution_policy` for future readers and Studio;
the run detail policy summary UI is not yet rendered.
