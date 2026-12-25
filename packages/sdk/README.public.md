# AgentMesh SDK

Development build for Node.js >=22, ESM only. This package has not been published.
It connects to the authenticated local service supplied by AgentMesh Desktop or
the separately installed CLI. It does not install, download or start that service.

Build and pack locally from the repository:

```sh
node scripts/build-sdk.mjs
npm pack ./dist-release/sdk
# In a separate consumer project, install the generated tarball.
```

```js
import { discoverService } from "@jinhx128/agentmesh-sdk";
const client = await discoverService({ scope: "service" });
const workspace = await client.openWorkspace("/absolute/business/project");
const created = await client.create({
  workspaceId: workspace.id, title: "New work", mode: "single",
  primaryParticipantIndex: 0,
  participants: [{ profileId: "claude", name: "A", responsibility: "Implementation" }],
}, "stable-create-request");
await client.send(workspace.id, created.conversationId, "Hello", "stable-send-request");
for await (const event of client.streamEvents(workspace.id, created.conversationId, 0)) {
  console.log(event);
  // Persist event.sequence, then reconnect using that cursor after disconnection.
}
```

`discoverService()` defaults to read scope. Request service scope explicitly for
writes. Alternatively construct `ConversationClient` with a trusted local endpoint
and its credentials. Credentials must remain private; never put them in logs.
Only literal `http://127.0.0.1:<port>` endpoints and protocol/data version 1 are
accepted. Instance and epoch are checked on every response; a replacement owner
requires fresh discovery. Missing service prompts you to open Desktop or run
`agentmesh service start`; version conflicts require compatible installed components.

Reuse a requestId only for the same command. Writes are never automatically
replayed. Events can be read in bounded pages or streamed from the last processed
sequence. Service restart freezes existing queues; explicit revision checked
`resume` is required. Deleted conversations are permanently removed. Accepting a
message is not evidence of model execution.

Messages go directly to their recipients without a separate classification model.
Each member has a FIFO queue; tool continuations finish before its next request.
Different members run concurrently without a fixed global pair of slots.
`ConversationView.executions` contains bounded message receipts, not user-managed
tasks. Delegations and reviews share the original request's budget (8 calls and
300000 ms by default); ordinary messages never create WorkItems or Tasks.

```js
const current = await client.show(workspace.id, created.conversationId);
const execution = current.executions.find(e => e.state === "active");
await client.controlExecution(workspace.id, created.conversationId,
  { executionId: execution.id, action: "pause", expectedExecutionRevision: execution.revision },
  "pause-message-1", current.revision);
// Resume with fresh conversation/execution revisions. Budget is never reset.
// An exhausted request needs an explicit allowance that names the role/member bucket:
// { calls: 2, durationMs: 300000, target: { kind: "member", participantId: "..." } }.
```

An unresolved legacy classification can be explicitly delivered to its original
recipients with `deliverMessage(workspaceId, conversationId, messageId, requestId,
expectedRevision)`. Running or unknown attempts still block this operation.
Independent Call/Run execution remains unchanged.

Queued user messages can be changed before any member turn consumes them. Keep
the original message ID and use the conversation revision for conflict checking:

```js
const current = await client.show(workspace.id, created.conversationId);
await client.command(workspace.id, created.conversationId,
  { kind: "message.edit", messageId, text: "Updated request" },
  "stable-edit-request", current.revision);
// For cancellation, read the latest revision and submit:
// { kind: "message.cancel", messageId }
```

Editing retains queue position, recipients and attachments. Cancellation retains
the record and prevents dispatch. Started or unknown execution rejects changes
with `MESSAGE_ALREADY_STARTED`; stale revisions return `REVISION_CONFLICT`.

The unique latest valid public root supports `message.revise`, including after
settled execution, failure or cancellation. A newer queued input makes the older
root ineligible. Capture its message version when editing:

```js
const current = await client.show(workspaceId, conversationId);
const editable = current.messageRevisionStatus?.editable;
if (!editable) throw new Error("No recent public root is currently editable");
const message = current.transport.messages.find(m => m.id === editable.messageId);
if (!message) throw new Error("Refresh the pinned editable message");
await client.command(workspaceId, conversationId, {
  kind: "message.revise", messageId: message.id,
  expectedMessageRevision: message.messageRevision ?? 0,
  text: "Corrected request", participantIds: [current.primaryParticipantId],
  attachmentIds: [], routingVersion: 2, expectedPrimaryRevision: current.primaryRevision,
}, "stable-revision-request", current.revision);
```

`show` normally contains the latest 20 messages and pins the unique editable
root into `messageRevisionStatus.editable` when needed. Preserve the original
message version, displayed primary/routing version and opened impact while
refreshing only the conversation CAS. Submission cancels the old request and
its children, waits for confirmed process exits and reuses the original native
session. Unknown execution blocks resending. Queued corrections retain position
where safe; started requests receive a new ID with `revisionOf`/`supersededBy`.
Existing replies, file changes and external effects remain audit evidence and are
not replayed.
For a lost response, retry the exact saved envelope rather than a new request ID.
See [the revision contract](../../docs/contracts/message-revisions.md) for limits,
permission boundaries and pagination display fields. This feature is not published.

Independent calls and workflows use `execute(command, args, cwd, { requestId,
configPath, conversationId })`; omit conversationId to keep the record independent.
Use `records("runs" | "calls", workspaceId)` to inspect records and
`artifact(kind, workspaceId, recordId, relativePath)` for a bounded artifact preview.
CLI users can read workflow artifacts with `agentmesh packet read <runId>
--workspace-id <id> --path <relative-artifact>`. Old packet paths are not imported.
Ordinary conversation writes have an explicit 32 MiB budget, with headroom for
control and a separate bounded recovery/deletion allowance. Overflow rejects a
write with `CONVERSATION_LIMIT_REACHED`; history and request receipts are retained.
`show` returns the latest 20 messages and `list` returns summaries. `timeline(workspaceId,
conversationId, before?, limit?)` pages through messages and durable system notices
together (default 20, maximum 50), using the returned `nextBefore` cursor. Entries
have a stable `position`; merge overlapping pages by position. Notices record the
operation source and committed state, not an authenticated human identity. Legacy
operations without timestamps are marked `legacy` and carry no invented time or
member snapshots. Notices never enter member queues or model context. `messages`
retains its message-sequence pagination; event pages and SSE retain event-sequence
ordering for protocol consumers. A known `NOT_SPAWNED` attempt can be explicitly retried
with its original request ID; an unknown outcome cannot.


Routing v2 freezes one coordinator per request. Read the primary
revision shown to the caller, then pass the routing options explicitly:

```js
await client.send(workspaceId, conversationId, text, requestId, [b, c], {
  routingVersion: 2, expectedPrimaryRevision: current.primaryRevision,
});
```

With primary coordination disabled, a single recipient receives a direct request, while `[b,c]` uses B as the coordinator if neither is the primary. Pass `coordinatorParticipantId: c` to select C instead. Separate single-recipient messages remain independent. If primary coordination is enabled or the primary is among multiple recipients, the primary coordinates. V1 retains its original routing behavior. Multiple recipients require the
version and primary revision; a stale primary returns PRIMARY_REVISION_CONFLICT.
Attachments and explicit sources must be readable by both the coordinator and
all selected members. Old unversioned stored messages keep their original route.
The primary changes only after every request in this conversation has ended;
primaryChange exposes the runtime guard. PRIMARY_CHANGE_BUSY includes queued,
paused, budget-waiting and unresolved calls. A frozen empty queue is idle.

When waitingReason is user, controlExecution with action:resume may include text.
The reply is public and stays in the original execution, FIFO position, permissions
and native session. It cannot bring later requests into that root's context.

requestClosures exposes whole-root manual closure when trustworthy evidence
confirms all processes have exited. Use client.command with request.close, one
of executionId/workItemId, expectedRequestRevision, a stable requestId and the
conversation revision. It keeps unknown evidence and existing results, produces
no further summary, and never replays a request or recovers a native binding.
See docs/contracts/conversation-coordination.md in the repository for limits,
contextRead, FIFO and permission/causal boundaries. This package remains locally
built and tested; no public release is implied.
