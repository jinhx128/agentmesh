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
`resume` is required. Restoring a deleted conversation leaves it paused and does
not replay cancelled work. Invites and provider dispatch are enabled in later
implementation stages; accepting a message is not evidence of model execution.

Independent calls and workflows use `execute(command, args, cwd, { requestId,
configPath, conversationId })`; omit conversationId to keep the record independent.
Use `records("runs" | "calls", workspaceId)` to inspect records and
`artifact(kind, workspaceId, recordId, relativePath)` for a bounded artifact preview.
CLI users can read workflow artifacts with `agentmesh packet read <runId>
--workspace-id <id> --path <relative-artifact>`. Old packet paths are not imported.
Ordinary conversation writes have an explicit 32 MiB budget, with headroom for
control and a separate bounded recovery/deletion allowance. Overflow rejects a
write with `CONVERSATION_LIMIT_REACHED`; history and request receipts are retained.
`show` returns the latest 20 messages and `list` returns summaries; use event pages
or SSE for the full timeline. A known `NOT_SPAWNED` attempt can be explicitly retried
with its original request ID; an unknown outcome cannot.
