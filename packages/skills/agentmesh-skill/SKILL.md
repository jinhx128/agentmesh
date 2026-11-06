---
name: agentmesh
description: Use AgentMesh CLI orchestration from entry agents.
---

# AgentMesh Skill

Use AgentMesh Skill when the user wants to configure, check, run, review, hand
off, resume, or inspect AgentMesh work from the current entry agent.

The entry agent is the chat surface the user is using now, such as Codex,
Claude Code, Antigravity CLI, Cursor, OpenCode, or another coding
assistant. The entry agent can either orchestrate AgentMesh or participate as
the special `current` agent.

## Core Contract

AgentMesh Skill teaches the entry agent to call the local `agentmesh` CLI. The
skill is not a second orchestration engine.

## Studio 协作群（当前源码，未发布）

用户界面统一称“团队”。成员会话按工作区/团队/成员独立绑定并持续复用，禁止把别的成员或团队的原生 ID 用来续聊。应用重启后正常绑定继续；缺失、未知、取消或配置不匹配不静默新开。公开团队历史以有界快照同步给本次被唤醒的成员，@不广播唤醒全体。开发分支提供“设置→恢复中心”许可诊断及成员详情“会话恢复”；只有可信退出证据允许替代，隐藏记忆不继承，未知启动/绑定丢失仍拒绝强制恢复。消息详情可查看接收attempt，已知未启动失败仅显式重试、连续最多3次；不自动重发未知副作用。团队删除为可恢复移出，使用现有受控archive/restore，保留记录和成果文件。

协作群用于跨目标保留成员、职责、会话、上下文与成果，不局限于编程。Workflow是可复用配方，Run是一次执行且Packet仍保留；不要把Run结束说成记录消失，也不要把持久Room当作复用provider原生session。

- 用户希望长期团队自主讨论、研究、写方案或文档时，引导使用Studio左侧“协作群”→“创建协作群”，分配主持/专员/复核职责，再创建目标与交付清单；无需Git，也不要求用户手动跑CLI推进。
- 当前仅支持通过本机能力验证的Claude Code文本协作。成员中的“验证协作能力”最多发起4次合成调用，可能计费，24小时有效；普通注册/doctor成功不证明Room资格。
- 资料通过“上下文”提供，默认目标级；提升到群知识必须用户明确选择。实际调用快照与下一回合预览不同，来源/宿主上下文/Token未知须明确披露。
- 成果逐项采纳指定版本并完成验收，不能由exit 0或模型自述判定成功。暂停、未知结果核对、继续或放弃均走Studio受控操作；不要直接改Room JSON或重放未知副作用。
- 当前源码提供经本机服务操作的 Room CLI/SDK；先读取 `agentmesh help rooms`，按实际帮助使用命令。已有 Run/Call/workflow 可关联状态并查看原始证据；执行成功不等于任务验收。不要编造私有 token 或绕过服务所有者。
- 软件目标要求独立复核。认证服务完成受限能力验证后，可对用户指定的普通非 Git 目录使用 Read/Edit；用户另行登记固定主机检查并分别授予精确目录写入和检查权限。成员请求执行后生成完整文件报告，检查和采纳绑定稳定检查点，漂移使旧证据失效。主机检查可以执行目标代码，不是操作系统沙箱；任意模型 shell 与 Git 管理目录不在受限能力范围内。
- 已关联 workflow/run 可由用户在任务详情授予精确单次 `workflow.dispatch` 权限后启动，按原 provider 原生权限在群工作区运行，可能写文件或执行命令。它不是受限 Read/Edit 执行；每次 provider 尝试均计预算，停止仅针对本服务拥有的调度。`current` 仍在原宿主 prompt/attach，后续调度需新授权；未知中断先核对，不自动重放。
- 文件报告限完整 UTF-8 文本，含元数据的完整 JSON 上限 128 KiB；空目录、二进制、敏感内容或超限均拒绝发布。配置小而明确的交付目录，不能把检查成功当作报告必定可发布。
- 当前开发能力不属于已发布v0.3.5资产；P0可靠性与P1统一合同/新存储已完成；P2–P6尚未完成，不能据此推定后续能力已开放，正式发布与未测平台不由此推定。配置`rooms.enabled=false`须作用于群自身工作区（见群设置）；默认受管群不读取启动项目配置。优先级为用户→群工作区`.agentmesh/config.toml`→`agentmesh.toml`→显式配置或`AGENTMESH_CONFIG`，新文件需`schema_version=1`。确认界面停用且回合停止/核对后再备份回退，历史可读，旧版不得改写新格式。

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

## Direct Call Result Ownership

Only the entry agent or workflow that consumes a direct call result may classify it.
Studio is a read-only observer of call evidence and must not decide whether a
result was used.

Use `--json` for recorded direct calls whose result will be consumed. Read the
`call_id`, `status`, `output`, and `stderr` fields from the response. After the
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
agentmesh skill install --target cursor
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
(Codex, Claude Code, Cursor Agent, Antigravity, and OpenCode) with the same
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
- `--target cursor`: `~/.agents/skills/agentmesh/SKILL.md`.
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

Use the same propagated scope workflow for entry hosts `codex`, `cursor`,
`claude`, `antigravity`, and `opencode`. When AgentMesh can consume a safe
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
`--host-kind` with `cursor`, `claude`, `antigravity`, or `opencode`.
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
