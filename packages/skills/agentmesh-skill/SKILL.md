---
name: agentmesh
description: Use AgentMesh CLI orchestration from entry agents.
---

# AgentMesh Skill

Use AgentMesh Skill when the user wants to configure, check, run, review, hand
off, resume, or inspect AgentMesh work from the current entry agent.

The entry agent is the chat surface the user is using now, such as Codex,
Claude Code, Antigravity CLI, OpenCode, or another coding
assistant. The entry agent can either orchestrate AgentMesh or participate as
the special `current` agent.

## Core Contract

AgentMesh Skill teaches the entry agent to call the local `agentmesh` CLI. The
skill is not a second orchestration engine.

## Workspace client boundary

AgentMesh Desktop 是以工作空间为核心的独立客户端。Desktop、CLI、SDK 与外部入口 agent
共用认证 runtime。关闭窗口或退出 Desktop 时，正在进行的会话经确认后暂停，再断开 UI lease；CLI call / run / flow 继续；quitting pauses running conversations after confirmation and never stops the runtime or CLI work.
Stopping the runtime is an explicit action that cancels in-flight CLI work: Desktop 恢复中心 → 后台服务 shows cross-workspace
impact and asks for confirmation; `agentmesh service stop` stops at once without a preview. Unknown owners or outcomes retain evidence and must never be replayed blindly.

- Use `agentmesh workspaces open` to obtain an explicit workspace UUID. Use `agentmesh conversations`
  for create/list/show/status/send/events and revision-checked lifecycle commands. Create single or team
  conversations with stable request IDs, send messages, read paginated/SSE events, and use
  revision-checked pause/resume/delete commands. Deleted conversations are permanently removed.
- A receipt means durable acceptance, not model completion. Restart freezes existing queues; a new
  CLI launch or new send never resumes them implicitly.
- Ordinary messages go directly to recipient queues without a separate classification model.
  Each member consumes FIFO messages one at a time, without merging. Different members run concurrently
  without a fixed global pair of slots. Tool continuations remain with the originating message.
- New messages use bounded execution receipts, not WorkItem/Goal/Task/Deliverable objects. To control one,
  use `conversations execution` with explicit execution ID and both revisions; extra budget requires
  explicit `--add-calls` and `--add-duration-ms`. Unknown outcomes still block resume/replay.
- Members, primary-Agent changes, work authority, file/attachment permissions, and file execution
  roots are separate authorization boundaries. Never infer a workspace, conversation, participant,
  WorkItem, native session, or permission grant from recent state.
- `rooms` returns exit code 2 / `REMOVED_COMMAND`. Do not recover the old Room path or import native
  locators. Old data is neither migrated nor automatically deleted.
- Independent call/run/flow and private packet artifacts remain available. Use `flow prompt/attach`,
  `packet read`, or the SDK artifact API; `agentmesh-artifact:` values are not filesystem paths.
- The public target `@jinhx128/agentmesh-sdk` is built and installed from local tarballs for testing,
  but has not been published（尚未发布）. It connects to an existing service and never installs or starts one.
- Set an absolute `AGENTMESH_HOME` for isolated install/recovery drills. Use a temporary app copy and
  npm prefix; do not replace the formal app or global CLI without separate authorization.

Default flow:

1. Understand the user's task, repository, scope, and requested roles.
2. Check AgentMesh availability with `agentmesh --help`, `agentmesh help <command>`,
   or `agentmesh version --json` when needed.
3. Initialize or update configuration only when the user asks or configuration
   is missing.
4. Create or continue a run packet through `agentmesh`.
5. Dispatch worker CLI stages with `agentmesh flow dispatch`.
6. Use `agentmesh flow prompt` and `agentmesh flow attach` when a stage is
   assigned to `current`.
7. Use `agentmesh flow retry` or `agentmesh flow resume` after a failed worker
   stage once the underlying problem is fixed.
8. Summarize results from stable CLI output, especially
   `agentmesh flow status --json`, before reading raw packet artifacts.

## Activity Titles

Commands that create a run or recorded call accept `--title <title>`.

- If the user provides a title, pass it through with `--title`.
- 用户未提供标题时，基于任务或提示生成 4–24 个字符的中文摘要，并通过 `--title` 传入。
- Do not block execution when a title cannot be generated. The runtime keeps a
  deterministic workspace/summary/time fallback for compatibility.
- Treat the title as display metadata only. Never replace run ids, call ids,
  packet paths, or relationship keys with it.

## Ask A Registered Agent

When the user wants one agent's opinion, review, or answer in this turn, use a
recorded direct call:

```bash
agentmesh agents list --json
agentmesh call --agent <agent-id> --prompt-file /absolute/question.md --title "接口评审" --json
```

- `agents list --json` returns an array. Pick the `id` whose `label`, `model`, or
  adapter matches the agent the user named; never invent an id. If nothing
  matches, say so instead of dispatching.
- `call` runs that agent's own provider CLI in the current workspace and, when
  it ends, returns `call_id`, `status`, `exit_code`, `output`, and `stderr`.
  Use `--prompt` for short text, `--prompt-file` for a longer question,
  `--timeout-secs` to bound the wait, and `--json` whenever the result will be
  used. `stderr` is provider noise, not the answer: by default it is empty on
  success and holds only the last lines on failure, with the full size in
  `stderr_bytes` and the full text kept in the call record. Pass
  `--stderr full` only when you must read all of it. `--output-file`
  must resolve inside the current workspace (cwd): a recorded call rejects
  paths that escape it, while `--no-record` skips both the check and the record.
- Report `output` as that agent's answer and classify it with `calls mark` as
  described below once you have actually used it.
- A direct call is one question and one answer. For ongoing member work with
  tools, files, and multiple turns, use the workspace conversation commands in
  the boundary section above instead.

## Direct Call Result Ownership

Only the entry agent or workflow that consumes a direct call result may classify it.
Studio is a read-only observer of call evidence and must not decide whether a
result was used.

Use `--json` for recorded direct calls whose result will be consumed. Read the
`call_id`, `status`, `output`, and (on failure) `stderr` fields from the response. After the
consumer has made a real downstream decision:

```bash
agentmesh calls mark <call-id> --status accepted --reason "used in implementation" --json
agentmesh calls mark <call-id> --status rejected --reason "discarded after verification" --json
agentmesh calls select <call-id> --reason "selected from comparison group" --json
```

- Mark `accepted` only when the output materially influences subsequent work.
- Mark `rejected` only after the consumer explicitly discards the output.
- Leave the result `unprocessed` when no decision was made. Invocation success
  alone never implies acceptance.
- For compared calls, pass the same `--comparison-group <id>` to each call and
  use `calls select` only after choosing the final result. Selection records the
  chosen call as accepted and supersedes the previously accepted result in that
  group.
- Never classify a call merely because it appears in Studio or because another
  agent produced it.

## Setup Commands

Use these commands when the user asks to set up a project or register local
agents:

```bash
agentmesh --help
agentmesh help studio
agentmesh version --json
agentmesh update check --json
agentmesh update install --target cli --dry-run --json
agentmesh update install --target desktop --dry-run --json
agentmesh skill show
agentmesh skill export --format markdown
agentmesh skill install --target codex
agentmesh skill install --target claude
agentmesh skill install --target antigravity
agentmesh skill install --target opencode
agentmesh skill verify --target codex
agentmesh skill verify --target codex --json
agentmesh cli detect --json
agentmesh init
agentmesh agents add --adapter codex --model gpt55 --capability plan --capability verify --capability decide
agentmesh agents add --adapter claude --model opus-4.7 --capability execute
agentmesh agents add --adapter antigravity --model current --capability review
agentmesh agents add --adapter opencode --model zhuanzhuan/deepseek-v4-pro --capability plan --capability execute --capability verify --capability review --capability decide
agentmesh agents remove <agent-id>
agentmesh doctor
agentmesh doctor --json
agentmesh doctor --agent <agent-id> --json
```

Agent registration stores invocation metadata. Do not store login state,
tokens, cookies, API keys, or provider session files in AgentMesh.
Agent registration runs a readiness probe before writing config. Use
`--skip-verify` only as an offline setup escape hatch, then run
`agentmesh doctor` before dispatching.
Use `agentmesh cli detect --json` to inspect only the supported provider CLIs
(Codex, Claude Code, Antigravity, and OpenCode) with the same
desktop-safe resolver used by the AgentMesh app and dispatch. This command
reports command path, source, version, and missing state; it is not an auth
probe and does not require every supported provider to be installed.
Use `agentmesh update check --json` when the user asks whether AgentMesh itself
is current. It reports the local CLI/app-managed runtime version, the latest
GitHub release version, and separate CLI/Desktop update options. Use
`agentmesh update install --target cli --dry-run --json` or
`agentmesh update install --target desktop --dry-run --json` to show the exact
update action without mutating the machine. Desktop updates are reported as a
manual DMG download/install action unless the active release channel explicitly
supports an auto-updater.
When registering an agent, do not provide an `agent-id`. AgentMesh generates a
short internal id such as `a-7f3a9c2d`; use the generated id only when later
removing, enabling, disabling, or assigning that registered agent.
When no `--capability` flags are provided, new agents default to
`plan`, `execute`, `verify`, `review`, and `decide`. When `--capability` is
provided, it is the exact capability list, so include `verify` for agents that
should run verify stages.

`agentmesh skill install` requires an explicit host target. The AgentMesh Skill
source stays canonical in the package; each install target writes the expected
global file for that host under the user home directory, so one install covers
every project on the machine.
`agentmesh skill install` verifies written files after installation. Use
`agentmesh skill verify --target <host>` to check an existing host install, or
add `--json` when an entry agent needs machine-readable install status.

Current install targets:

- `--target codex`: `~/.agents/skills/agentmesh/SKILL.md`.
- `--target antigravity`: `~/.agents/skills/agentmesh/SKILL.md`.
- `--target opencode`: `~/.agents/skills/agentmesh/SKILL.md`.
- `--target claude`: `~/.claude/skills/agentmesh/SKILL.md`.

Older AgentMesh versions wrote project-level copies under `<project>/.agents/skills/`
and `<project>/.claude/skills/`. They are no longer written or verified; a
project-level copy shadows the global one for that project, so remove it when
its version metadata falls behind.

If a host has no stable local convention yet, use `agentmesh skill show` or
`agentmesh skill export --format markdown` and place the markdown in that
host's supported rule, skill, extension, or plugin system. Existing different
files require `--force`.
For checkout-local project config outputs, `agentmesh init` keeps `.agentmesh/`
in the project `.gitignore` so local config, workflow drafts, and run packets do
not enter normal project commits by accident. Each teammate should create their
own local AgentMesh config after cloning or pulling the repository. For older
checkouts, replace a legacy `.agentmesh/runs/` ignore line with `.agentmesh/`.
For config outputs outside the current project, gitignore mutation is skipped.

## Workflow Commands

Use `agentmesh run --workflow` to create workflow-backed run packets:

```bash
agentmesh workflows list
agentmesh workflows show w-9d94d0db
agentmesh workflows add ./workflow.toml
agentmesh workflows remove <workflow-id>
agentmesh run --workflow w-7db15660 \
  --plan claude \
  --execute codex \
  --review antigravity \
  --decide claude \
  --task "Fix the intermittent 500 in the login endpoint"
```

Reusable workflow recipes live in `~/.config/agentmesh/workflows/*.toml`. Use
`agentmesh workflows list` before `run --workflow` when the user references a
custom workflow id.

Use Guided Delivery (`w-f43236a0`) for artifact-neutral delivery work. The review stage
reviews the delivered artifact, not only code:

```bash
agentmesh run --workflow w-f43236a0 \
  --plan claude \
  --execute current \
  --review antigravity \
  --review claude \
  --decide current \
  --user-gate \
  --task "Build the export workflow"
```

`--user-gate` requires `--decide current`. In the decide stage, summarize
accepted findings, rejected findings, and items needing user decision; do not
claim final approval until the user explicitly decides.

For stages assigned to `current`, ask AgentMesh for the stage prompt, do the
assigned work in the entry agent, then attach the result:

```bash
agentmesh flow prompt <run-id> --stage plan
agentmesh flow attach <run-id> --stage plan --file plan.md

agentmesh flow prompt <run-id> --stage review
agentmesh flow attach <run-id> --stage review --agent current --file review-current.md

agentmesh flow prompt <run-id> --stage decide
agentmesh flow attach <run-id> --stage decide --file decision.md
```

Worker CLI stages can be advanced through AgentMesh:

```bash
agentmesh flow dispatch <run-id> --stage execute
agentmesh flow dispatch <run-id> --stage all
agentmesh flow retry <run-id>
agentmesh flow retry <run-id> --stage execute
agentmesh flow resume <run-id>
agentmesh flow resume <run-id> --stage review
```

Do not dispatch stages assigned to `current`; use prompt/attach for those.

Use status before loading raw files:

```bash
agentmesh flow status <run-id>
agentmesh flow status <run-id> --json
agentmesh flow events <run-id>
agentmesh flow events <run-id> --json
```

The JSON summary is stable, but fields such as `workflow`, `current_stage`,
`release_verdict`, and assignments for stages outside a workflow may be `null`
or omitted.
Use `flow events` for compact packet timelines before opening raw
`events.jsonl`.

Context pack inputs are available through repeated `--context-file`, optional
`--diff-file`, optional `--verification-file`, repeated `--scope`, and repeated
`--mcp-resource <server-id>:<resource-uri>` when MCP servers are configured.
Use checkout-local `[context_policy]` to keep generated, archival, or bulky
paths out of normal runs. A conservative starting point is `max_files = 12`,
`max_bytes = 262144`, and
`denied_paths = [".agentmesh/runs", "docs/archive", "dist-node", "node_modules"]`.
Bytes are a prompt-cost proxy, not exact model tokens. Use
`--exclude-correction <id>` for active correction records that do not apply to a
specific run.
Do not claim MCP context was attached unless the current CLI help and packet
artifacts prove it.

## Cross-Host Reviewer Session Continuity

Use the same propagated scope workflow for entry hosts `codex`,
`claude-code`, `antigravity`, and `opencode`. When AgentMesh can consume a safe
native host conversation identity, native host conversation identity takes precedence.
Do not copy that native value into a command, packet, or propagated token.

All built-in reviewer providers currently execute fresh-only by default because
the P5 real-review quality gate produced no valid resumed arm. The propagated
scope workflow remains the safe correlation contract for a future re-enabled
adapter, but passing `--review-session-mode interactive_continuous` does not guarantee that a provider session will resume. Treat a hermetic fresh attempt as
the expected safe result while the runtime gate remains closed.

For an ordinary continuous review without native identity, the first review in
the current host conversation creates one opaque `amscope_v1` token and passes
it to the run:

```bash
agentmesh sessions scope create --host codex --json
agentmesh run --workflow w-9d94d0db \
  --host-kind codex \
  --conversation-scope amscope_v1:11111111-1111-4111-8111-111111111111 \
  --review-session-mode interactive_continuous \
  --review a-reviewer --decide current --task "复审当前改动"
```

Read `correlation_token` from the JSON response and substitute it for the
example token; do not persist the raw token in a workspace file or packet.
Keep the token in entry-agent conversation context only. For later ordinary
reviews in that same host conversation, reuse the exact same opaque `amscope_v1` token
and keep the same `--host-kind`. For another supported host, replace only
`--host-kind` with `claude-code`, `antigravity`, or `opencode` (the same value
must be used for `sessions scope create --host`). Never use `claude`; the closed
host enum spells it `claude-code`.
Never copy a provider/native session ID.

If the entry agent no longer has the token, omit `--conversation-scope` and run fresh;
create a new token only for later continuity. AgentMesh and entry agents must not derive or recover a scope from the workspace,
repository path, worktree, previous packets, provider state, or another host
conversation. A missing or invalid scope always degrades to fresh invocation.

Formal review and release gates must use `independent`, even when earlier
ordinary reviews reused a continuous reviewer session. Continuous review is a
latency optimization and its non-hermetic evidence must not silently satisfy a
formal independent gate.

## Current Participant

`current` means the entry agent that is reading this skill. It is a real role
assignment, but it is not an invokable worker CLI adapter.

Examples:

```bash
agentmesh run --workflow w-7db15660 \
  --plan current \
  --execute codex \
  --review antigravity \
  --decide current \
  --task "Fix the intermittent 500 in the login endpoint"
```

When a stage is assigned to `current`, ask AgentMesh for the stage prompt, do
the assigned work in the entry agent, then attach the result:

```bash
agentmesh flow prompt <run-id> --stage plan
agentmesh flow attach <run-id> --stage plan --file plan.md

agentmesh flow prompt <run-id> --stage review
agentmesh flow attach <run-id> --stage review --agent current --file review-current.md

agentmesh flow prompt <run-id> --stage decide
agentmesh flow attach <run-id> --stage decide --file decision.md
```

The entry agent may modify source files only when the user assigns
`execute=current`. If execution belongs to another agent, the entry agent should
orchestrate, inspect status, and summarize; it should not run a parallel
implementation.

## Review And Decision Rules

Reviewers are read-only unless explicitly assigned as executor in another
stage. Treat reviewer output as evidence to verify, not as a vote.

For review aggregation:

- Keep accepted findings, rejected findings, and findings needing user decision
  distinct.
- Verify Must Fix claims against files, tests, or logs before treating them as
  blockers.
- Record residual risk and skipped verification in the final summary.
- For Release Check (`w-67ef1b1f`), inspect `release-summary.md` first. It aggregates diff,
  verification, findings, recent events, skipped evidence, and residual risk.
  The final decision must include exactly one non-fenced verdict line:
  `Verdict: ready`, `Verdict: not_ready`, or `Verdict: needs_decision`.
  Missing, duplicate, or invalid verdict lines fail the `decide` stage.

## Boundaries

- Do not store login state in AgentMesh.
- Do not pretend unavailable worker CLIs were called.
- Do not bypass `agentmesh doctor` errors by fabricating readiness.
- Do not read or copy provider token files, cookies, keychains, or session
  stores.
- Do not load every raw file under `.agentmesh/runs/<run-id>/` by default; use
  `agentmesh flow status --json` first.
- Do not dispatch `current` as if it were a CLI command; use prompt and attach.
- Do not let multiple executors edit the same files concurrently.
