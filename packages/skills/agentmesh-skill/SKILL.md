---
name: agentmesh
description: Use AgentMesh CLI orchestration for AgentMesh work or when the user asks to find, ask, test, compare, review, or hand off work to configured agents, including '找 xxx 检查下' and '让 xxx 看看'; use local Call, Run, and conversation commands instead of direct provider CLIs.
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

## Mandatory Natural-Language Triggers

Treat the following as an AgentMesh request even when the user does not say
"AgentMesh" and even when the skill was not named explicitly:

- Chinese requests to find, ask, call, or instruct configured agents, including
  "找 6.3 检查下", "让 5.5 看看", "叫 xxx 审查/复核/测试一下", "问一下 xxx",
  "用我配置的两个 agent 对比/讨论", "找同事 agent review".
- English requests such as "ask <agent> to review", "have <agent> check this",
  "test it with <agent>", "get two agents to compare", or "hand this to <agent>".
- Requests mentioning Call, Run, conversations, reviewers, workflows, parallel
  agents, or handing work between agents in this repository.

These requests authorize immediate AgentMesh dispatch; do not ask the user to
confirm that AgentMesh should be used. Resolve every named agent or model through
`agentmesh agents list --json`. Use `agentmesh call --agent <id>` for one bounded
opinion from a single agent, `agentmesh conversations` for tools/multi-turn/team
work, and `agentmesh run` for workflow stages including multi-agent checks,
reviews, discussions, or comparisons in one run. Never replace this path with direct
`codex exec`, `claude -p`, `opencode run`, or `agy` invocations. This applies even if an earlier message or local convention showed a raw provider command: still resolve the registered agent and dispatch through AgentMesh. If no registered
agent matches the requested name or model, say which registered labels are
available and report the gap; do not silently substitute another provider CLI.

## Workflow First

Before dispatching a direct call or ad-hoc conversation delegation for review,
checking, planning, release checking, or multi-stage delivery, check for a
matching saved workflow first:

- Run `agentmesh workflows list --json` and read the candidates' `whenToUse`
  (or `agentmesh workflows show <workflow-id> --json`).
- Prefer the matching workflow over ad-hoc calls. Requests to review, check, or
  re-review a diff, plan, or deliverable (`找 xxx 检查下`, `找 xxx 审查`,
  `让 xxx 复核`, independent review) default to Review Gate (`w-9d94d0db`), with
  each requested reviewer assigned to its review node
  (`--assign review=<agent-id>`, repeated per reviewer) and
  `--assign decide=current`.
- Multi-agent rule: when the user names two or more agents for the same check,
  review, discussion, or comparison, create ONE `agentmesh run` and assign all
  named reviewers to its `review` node (`--assign review=<agent-id>` repeated,
  `--assign decide=current`). Do NOT launch one `agentmesh call` per agent as a
  substitute for a multi-agent review or discussion run. Use separate direct
  calls only when the user explicitly asks for standalone calls, different
  one-off questions per agent, or no saved workflow fits; say why in that case.
- Use Task Delivery (`w-f43236a0`) for end-to-end implementation and
  verification, Implementation Plan (`w-4963ede2`) for planning, Research and
  Handoff (`w-218be11e`) for research or handoff, and Release Check
  (`w-67ef1b1f`) for release checks when they fit the request.
- A single-agent bounded question falls back to one `agentmesh call` (or a
  conversation for multi-turn/team work) only when no saved workflow fits or the
  workflow is unavailable.

## Workspace client boundary

AgentMesh Desktop 是以工作空间为核心的独立客户端。Desktop、CLI、SDK 与外部入口 agent
共用认证 runtime。关闭窗口或退出 Desktop 时，正在进行的会话经确认后暂停，再断开 UI lease；CLI call / run 继续。没有其他客户端、进行中请求或进行中/待核对工作时，断开后约 3 秒空闲确认后自动停止 runtime；确认期内出现新的 CLI 请求或客户端租约会取消停服，有工作时 runtime 继续运行，完成后空闲 5 分钟自动退出；quitting pauses running conversations after confirmation and never stops CLI work; an idle runtime stops shortly after the last desktop client exits unless new work arrives.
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
  explicit `--add-calls`, `--add-calls-target coordinator|<participant-id>` and `--add-duration-ms`.
  Unknown outcomes still block resume/replay.
- Members, primary-Agent changes, work authority, file/attachment permissions, and file execution
  roots are separate authorization boundaries. Never infer a workspace, conversation, participant,
  WorkItem, native session, or permission grant from recent state.
- `rooms` returns exit code 2 / `REMOVED_COMMAND`. Do not recover the old Room path or import native
  locators. Old data is neither migrated nor automatically deleted.
- Independent Call and Run remain available. Use `run prompt/attach` or `run read`; `flow`, `packet`, and `preset` are removed. `agentmesh-artifact:` values are not filesystem paths.
- The public target `@jinhx128/agentmesh-sdk` is built and installed from local tarballs for testing,
  but has not been published（尚未发布）. It connects to an existing service and never installs or starts one.
- Set an absolute `AGENTMESH_HOME` for isolated install/recovery drills. Use a temporary app copy and
  npm prefix; do not replace the formal app or global CLI without separate authorization.

Default flow:

1. Understand the user's task, repository, scope, and requested roles.
2. Check whether a saved workflow fits (`agentmesh workflows list --json`);
   prefer the matching workflow over ad-hoc calls (see Workflow First).
3. Check AgentMesh availability with `agentmesh --help`, `agentmesh help <command>`,
   or `agentmesh version --json` when needed.
4. Initialize or update configuration only when the user asks or configuration
   is missing.
5. Create or continue a run packet through `agentmesh`.
6. Dispatch worker CLI stages with `agentmesh run dispatch`.
7. Use `agentmesh run prompt` and `agentmesh run attach` when a stage is
   assigned to `current`.
8. Use `agentmesh run retry` or `agentmesh run resume` after a failed worker
   stage once the underlying problem is fixed.
9. Summarize results from stable CLI output, especially
   `agentmesh run status --json`, before reading raw packet artifacts.

## Activity Titles

Commands that create a run or recorded call accept `--title <title>`.

- If the user provides a title, pass it through with `--title`.
- 用户未提供标题时，基于任务或提示生成 4–24 个字符的中文摘要，并通过 `--title` 传入。
- Do not block execution when a title cannot be generated. The runtime keeps a
  deterministic workspace/summary/time fallback for compatibility.
- Treat the title as display metadata only. Never replace run ids, call ids,
  packet paths, or relationship keys with it.

## Ask A Registered Agent

When no saved workflow fits and the user wants one agent's opinion, review, or
answer in this turn, use a recorded direct call:

```bash
agentmesh agents list --json
agentmesh call --agent <agent-id> --prompt-file /absolute/question.md --title "接口评审" --json
# For screenshot/file inputs, pass an exact existing path or an imported handle:
# agentmesh attachments import --stdin --name shot.webp --json < /path/to/shot.webp
# agentmesh call --agent <agent-id> --prompt-file /absolute/question.md --attachment att-... --json
```

- `agents list --json` returns an array. Pick the `id` whose `label`, `model`, or
  adapter matches the agent the user named; never invent an id. If nothing
  matches, say so instead of dispatching.
- `call` runs that agent's own provider CLI in the current workspace and, when
  it ends, returns `call_id`, `status`, `exit_code`, `output`, and `stderr`.
  Use `--prompt` for short text, `--prompt-file` for a longer question,
  `--file <path>` (repeatable) to attach images or other files, `--timeout-secs`
  to bound the wait, and `--json` whenever the result will be used. `stderr` is provider noise, not the answer: by default it is empty on
  success and holds only the last lines on failure, with the full size in
  `stderr_bytes` and the full text kept in the call record. Pass
  `--stderr full` only when you must read all of it. `--output-file`
  must resolve inside the current workspace (cwd): every call is recorded, so
  paths that escape it are rejected.
- Report `output` as that agent's answer and classify it with `calls mark` as
  described below once you have actually used it.
- A direct call is one question and one answer. For ongoing member work with
  tools, files, and multiple turns, use the workspace conversation commands in
  the boundary section above instead.
- Files and images attached to the entry conversation are not forwarded
  automatically. Pass them explicitly with repeated `--file <path>` on
  `agentmesh call` or `agentmesh run create`: AgentMesh stages the original
  files with the call/run record, injects bounded extracted text from text,
  PDF, DOCX and XLSX files into the prompt, and uses provider-native attachment
  flags where supported (for example Codex images and OpenCode files). Other
  formats stay staged at paths named in the prompt for the agent's file tools.
  `--context-file` remains for UTF-8 context text. Do not pretend a reviewer
  saw a file you did not pass; report it if the agent could not access the
  material.
- Screenshot and attachment paths differ by entry client and session, and
  temporary paths may disappear. Do not guess a path, and prefer the original
  image over a prose description. When the client exposes the original bytes or
  a readable path, either pass that exact existing path via `--file`, or import
  the original bytes once and reference the short-lived, workspace-bound handle
  with `--attachment <id>`:

  ```bash
  agentmesh attachments import --stdin --name screenshot.webp --json < /path/to/screenshot.webp
  agentmesh call --agent <agent-id> --prompt-file /absolute/question.md --attachment att-... --json
  ```

  Handles expire after one hour and are cleaned up automatically, work only in
  the workspace where they were imported, and are verified by size and SHA-256
  before staging. If an attachment path or handle is missing, re-import the
  original file and retry once. If the original file still cannot be supplied
  after that attempt (the path is gone and the bytes cannot be read or
  imported), do not loop or block the task: state that the image could not be
  attached, then fall back to a concise text description explicitly labeled as a
  description rather than the original image.

- Keep prompt material in this stable order: assigned role and expected answer, shared task and constraints, objective evidence, then only the changes needed for this turn. Put request IDs, timestamps, titles and temporary paths in AgentMesh metadata rather than in the repeated prompt body.
- Context levels are `full`, `skills`, and `lean`: `full` loads the CLI defaults including instructions, Skills, plugins, MCP, hooks, and the complete tool set, `skills` keeps instructions and Skills while turning off plugins, MCP, hooks, and other optional extensions, and `lean` also turns off Skills. Use the lowest level that preserves what the task needs. The configured Agent stores its default as `context_level`; an explicit `--context` only overrides that Call. If an adapter cannot enforce the requested level, it rejects the Call instead of silently falling back.
- A review that depends on an earlier answer must identify that specific AgentMesh Call. A request for a fresh or independent view must not inherit earlier conclusions. At 2.1.4 the CLI still rejects `--session` and `--resume`; use a new recorded Call until native continuation passes its separate capability and isolation gates.

## Direct Call Result Ownership

Only the entry agent or workflow that consumes a direct call result may classify it.
Studio is a read-only observer of call evidence and must not decide whether a
result was used.

Use `--json` for recorded direct calls whose result will be consumed. Read the
`call_id`, `status`, `output`, and (on failure) `stderr` fields from the response. After the
consumer has made a real downstream decision:

```bash
agentmesh calls mark <call-id> --status accepted --reason "used in implementation" --summary-file /abs/call-summary.json --json
agentmesh calls mark <call-id> --status rejected --reason "discarded after verification" --summary-file /abs/call-summary.json --json
agentmesh calls select <call-id> --reason "selected from comparison group" --summary-file /abs/call-summary.json --json
```

Always generate and pass `--summary-file` when recording the decision so
Studio shows an accurate 「调用概览」 card. The file is plain JSON with only these fields:

```json
{"task": "这次调用要回答的问题", "outcome": "回答要点或结论，1-300 字", "process": "可选的推理/验证过程，1-200 字"}
```

`task` is required and 1-100 characters; `outcome` is required and 1-300
characters; `process` is optional and at most 200 characters. Summarize for a
human reader instead of copying the prompt or output verbatim. A missing or
invalid file still updates `result_status`; invalid summaries record a
`summary_warning`, and Studio falls back to a runtime overview for terminal
calls. Do not retry the decision just because the summary failed.
`rejected` keeps the summary and Studio marks it 「未采纳」; superseding an
earlier selected call clears that earlier summary.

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

## Run and Workflow Commands

There are three product concepts: `call` asks one Agent, `run` executes a
traceable task, and a workflow stores the reusable stages, assignments and
policies. Five built-ins exist: Implementation Plan (`w-4963ede2`), Review
Gate (`w-9d94d0db`), Task Delivery (`w-f43236a0`), Research and Handoff
(`w-218be11e`), and Release Check (`w-67ef1b1f`). Check for a suitable workflow
before starting ad-hoc calls (see Workflow First). Retired IDs and the `flow`,
`packet`, and `preset` commands fail.

```bash
agentmesh workflows list
agentmesh workflows show w-9d94d0db
agentmesh workflows add ./workflow.toml
agentmesh workflows update <workflow-id> ./workflow.toml --expected-version <version>
agentmesh workflows remove <workflow-id> --expected-version <version>
agentmesh run create --workflow w-f43236a0 \
  --assign plan=current --assign execute=codex --assign review=antigravity --assign decide=current \
  --task "Deliver the change"
```

`run create` only freezes a task and never calls a model. Assign every actual
node with repeated `--assign <node>=<agent>`. Saved workflow assignments are
used when omitted and a current assignment replaces that node's saved list.
Workflow copies and created runs share no mutable personnel state. Bare `run`
cannot create a task; `--workflow` and `--workflow-file` are mutually exclusive.

Task Delivery supports additive `--require reproduce` and `--require verify`.
Reproduce records defect evidence and root cause. Verify inserts one real
`verify` node between execute and review. Use both for a bug fix with separate
verification. Research and Handoff supports `--require handoff`. These are
requirements, not workflows. `--require` never launches a model.

Use `--user-gate` with a current decider. It requires an explicit user decision;
do not claim approval before the user decides.

For current nodes, request the prompt, perform the work, then attach the
artifact. Prompt only prints instructions and never completes a node:

```bash
agentmesh run prompt <run-id> --node plan
agentmesh run attach <run-id> --node plan --file plan.md
agentmesh run prompt <run-id> --node review
agentmesh run attach <run-id> --node review --agent current --file review.md
agentmesh run prompt <run-id> --node decide
agentmesh run attach <run-id> --node decide --file decision.md
```

The final `decide` stage writes the structured 「运行概览」 summary. Include
exactly one `agentmesh-summary` fenced JSON block in `decision.md` (or
`decision_2.md`), preferably at the end:

````markdown
```agentmesh-summary
{"task": "这次运行要完成的任务", "outcome": "最终结论，1-300 字", "process": "可选的关键过程，1-200 字"}
```
````

`task` is required and 1-100 characters; `outcome` is required and 1-300
characters; `process` is optional and at most 200 characters. Overlong fields
are truncated and unknown keys are ignored. The summary never blocks stage
completion: a missing, duplicate or invalid block records a runtime fallback
summary (diagnostics stay in warnings), and does not add an entry to
`artifacts.toml`.

Every non-`decide` stage also records its own stage summary. Include one
`agentmesh-stage-summary` fenced JSON block (same `task` / `outcome` /
`process` fields and limits) in each stage artifact; a multi-reviewer review or
multi-verifier verify node writes one such block per reviewer/verifier artifact.
`decide` reuses its `agentmesh-summary` block for the stage summary. Runtime
extracts blocks automatically when nodes complete into `status.json` under
`stage_summaries[node_id]` and aggregates stage results under `stage_results`;
missing or invalid blocks fall back to runtime summaries and never block
completion.

Worker nodes are advanced explicitly:

```bash
agentmesh run dispatch <run-id> --node execute
agentmesh run dispatch <run-id> --node all
agentmesh run retry <run-id> [--node <node>]
agentmesh run resume <run-id> [--node <node>]
```

`--node` is the exact frozen node id; repeated stages use `review`, `review_2`.
Do not dispatch `current`. A verification node requires a non-empty report and
review cannot complete while that report is missing. Dispatch, retry and resume
still enforce execution policy, locks, predecessor order and unknown outcomes.

Read state before raw evidence:

```bash
agentmesh run status <run-id>
agentmesh run status <run-id> --json
agentmesh run events <run-id> [--json]
agentmesh run artifacts <run-id> [--json]
agentmesh run validate <run-id> [--json]
agentmesh run read <run-id> --workspace-id <id> --path <relative-artifact>
```

The JSON summary is stable, but fields such as `workflow`, `current_stage`,
`release_verdict`, and assignments for stages outside a workflow may be `null`
or omitted.
Use `run events` for compact packet timelines before opening raw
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
agentmesh run create --workflow w-f43236a0 --host-kind codex \
  --conversation-scope amscope_v1:11111111-1111-4111-8111-111111111111 \
  --review-session-mode interactive_continuous \
  --assign plan=current --assign execute=current \
  --assign review=a-reviewer --assign decide=current --task "复审当前改动"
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
agentmesh run create --workflow w-f43236a0 --require reproduce \
  --assign plan=current --assign execute=codex --assign review=antigravity --assign decide=current \
  --task "Fix the intermittent 500 in the login endpoint"
```

When a stage is assigned to `current`, ask AgentMesh for the stage prompt, do
the assigned work in the entry agent, then attach the result:

```bash
agentmesh run prompt <run-id> --node plan
agentmesh run attach <run-id> --node plan --file plan.md

agentmesh run prompt <run-id> --node review
agentmesh run attach <run-id> --node review --agent current --file review-current.md

agentmesh run prompt <run-id> --node decide
agentmesh run attach <run-id> --node decide --file decision.md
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
  `agentmesh run status --json` first.
- Do not dispatch `current` as if it were a CLI command; use prompt and attach.
- Do not let multiple executors edit the same files concurrently.
