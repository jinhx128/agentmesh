import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ensureAppRuntime } from "@agentmesh/app-server/src/runtime-host.js";
import { ConversationClient } from "@agentmesh/sdk/src/client.js";
import { optionValue, optionValues, positionalArgs } from "../flags.js";

export async function conversationsCommand(args: string[]): Promise<number> {
  const [operation, ...rest] = args;
  const flags: Record<string, string[]> = { upload: ["--file", "--workspace-id", "--permissions-file", "--request-id", "--mime-type"], probe: ["--file"], capability: ["--file"], create: ["--file", "--request-id"], list: ["--workspace-id"], show: ["--workspace-id"], status: ["--workspace-id"], command: ["--file", "--workspace-id", "--request-id", "--expected-revision"], invite: ["--file", "--workspace-id", "--request-id", "--expected-revision"],
    send: ["--workspace-id", "--text", "--request-id", "--participant-id", "--coordinator-id", "--expected-primary-revision", "--intent", "--plan-only"], events: ["--workspace-id", "--after", "--limit", "--follow"],
    pause: ["--workspace-id", "--request-id", "--expected-revision"], resume: ["--workspace-id", "--request-id", "--expected-revision", "--root-message-id", "--queue-only"],
    execution: ["--workspace-id", "--request-id", "--expected-revision", "--execution-id", "--execution-revision", "--action", "--add-calls", "--add-duration-ms", "--add-calls-target"],
    close: ["--workspace-id", "--request-id", "--expected-revision", "--execution-id", "--work-item-id", "--request-revision"],
    delete: ["--workspace-id", "--request-id", "--expected-revision"] };
  let invalid = !Object.hasOwn(flags, operation);
  if (invalid) { console.error("usage: agentmesh conversations create|list|show|send|events|pause|resume|delete"); return 2; }
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith("--")) continue;
    const option = rest[i];
    if (seen.has(option) && !(operation === "send" && option === "--participant-id") && !(operation === "resume" && option === "--root-message-id") || option !== "--json" && !flags[operation]?.includes(option)) invalid = true;
    seen.add(option);
    if (!["--json", "--follow", "--intent", "--plan-only", "--queue-only"].includes(option) && (rest[++i] === undefined || rest[i].startsWith("--"))) invalid = true;
  }
  if (invalid) {
    console.error("usage: agentmesh conversations create|list|show|send|events|pause|resume|delete|invite|command"); return 2;
  }
  const positional = positionalArgs(rest), workspaceId = optionValue(rest, "--workspace-id");
  const profileOperation = ["probe", "capability"].includes(operation);
  const conversationId = positional[0], requestId = optionValue(rest, "--request-id") ?? randomUUID();
  if (operation === "upload" && (!optionValue(rest, "--file") || !optionValue(rest, "--permissions-file"))) { console.error("upload requires --file and --permissions-file"); return 2; }
  if ((operation === "create" || profileOperation) && !optionValue(rest, "--file") || ["invite", "command"].includes(operation) && (!optionValue(rest, "--file") || !workspaceId || !conversationId) || !profileOperation && !["create", "list", "invite", "command"].includes(operation) && (!workspaceId || !conversationId)
      || operation === "send" && !optionValue(rest, "--text") || positional.length > (operation === "create" || operation === "list" || profileOperation ? 0 : 1)) {
    console.error("create requires --file <input.json>; other operations require <conversation-id> --workspace-id <id>; send requires --text <text>"); return 2;
  }
  const revisionText = optionValue(rest, "--expected-revision"), revision = revisionText === undefined ? undefined : Number(revisionText);
  const selected = optionValues(rest, "--participant-id"), primaryText = optionValue(rest, "--expected-primary-revision"), primaryRevision = primaryText === undefined ? undefined : Number(primaryText);
  const resumeRoots = operation === "resume" ? optionValues(rest, "--root-message-id") : [], resumeQueueOnly = operation === "resume" && rest.includes("--queue-only");
  if (resumeRoots.length && resumeQueueOnly) { console.error("resume accepts either --root-message-id or --queue-only, not both"); return 2; }
  if (operation === "send" && (primaryRevision !== undefined && (!Number.isSafeInteger(primaryRevision) || primaryRevision < 0) || selected.length > 1 && primaryRevision === undefined)) {
    console.error("请先查看会话的主成员和协调设置，再提供 --expected-primary-revision <revision>。"); return 2;
  }
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0) || ["pause", "resume", "delete", "invite", "command", "execution", "close"].includes(operation) && revision === undefined) {
    console.error("controls require --expected-revision <nonnegative integer>"); return 2;
  }
  const executionId = optionValue(rest, "--execution-id"), action = optionValue(rest, "--action"), executionRevision = Number(optionValue(rest, "--execution-revision"));
  const addCalls = optionValue(rest, "--add-calls"), addDuration = optionValue(rest, "--add-duration-ms"), addCallsTarget = optionValue(rest, "--add-calls-target");
  const replyText = operation === "execution" ? optionValue(rest, "--text") : undefined;
  if (replyText !== undefined && (action !== "resume" || !replyText.trim())) { console.error("execution --text requires resume and a nonempty reply to a request waiting for the user"); return 2; }
  const workItemId = optionValue(rest, "--work-item-id"), requestRevision = Number(optionValue(rest, "--request-revision"));
  if (operation === "close" && (!!executionId === !!workItemId || !Number.isSafeInteger(requestRevision) || requestRevision < 0)) { console.error("close requires one --execution-id or --work-item-id, --request-revision and --expected-revision; it ends the whole request with unverified results"); return 2; }
  if (operation === "execution" && (!executionId || !["pause", "resume", "cancel"].includes(action ?? "") || !Number.isSafeInteger(executionRevision) || executionRevision < 0
    || (addCalls !== undefined || addDuration !== undefined || addCallsTarget !== undefined) && (action !== "resume" || !Number.isSafeInteger(Number(addCalls)) || Number(addCalls) < 1 || Number(addCalls) > 32 || !Number.isSafeInteger(Number(addDuration)) || Number(addDuration) < 1000 || Number(addDuration) > 1800000
      || addCalls !== undefined && !addCallsTarget?.trim() || addCalls === undefined && addCallsTarget !== undefined))) {
    console.error("execution requires --execution-id, --execution-revision and --action pause|resume|cancel; a resume allowance requires --add-calls 1..32, --add-calls-target coordinator|<participant-id> and --add-duration-ms 1000..1800000"); return 2;
  }
  const client = new ConversationClient(await ensureAppRuntime({ directory: process.env.AGENTMESH_RUNTIME_DIRECTORY }), "cli");
  let result: unknown;
  if (operation === "upload") {
    const file=path.resolve(optionValue(rest,"--file")!),stat=statSync(file);
    if (!stat.isFile() || stat.size>128*1024*1024) { console.error("attachment must be a regular file at most 128 MiB"); return 2; }
    result=await client.uploadAttachment(workspaceId!,conversationId,{name:path.basename(file),mimeType:optionValue(rest,"--mime-type")??"application/octet-stream",bytes:readFileSync(file),requestId},JSON.parse(readFileSync(optionValue(rest,"--permissions-file")!,"utf8")));
  }
  else if (profileOperation) { const profile = JSON.parse(readFileSync(optionValue(rest, "--file")!, "utf8")); result = operation === "probe" ? await client.probe(profile) : await client.capability(profile); }
  else if (operation === "create") result = await client.create(JSON.parse(readFileSync(optionValue(rest, "--file")!, "utf8")), requestId);
  else if (operation === "command") result = await client.command(workspaceId!, conversationId, JSON.parse(readFileSync(optionValue(rest, "--file")!, "utf8")), requestId, revision);
  else if (operation === "invite") result = await client.command(workspaceId!, conversationId, { kind: "invite", ...(JSON.parse(readFileSync(optionValue(rest, "--file")!, "utf8"))) }, requestId, revision);
  else if (operation === "list") result = await client.list(workspaceId);
  else if (operation === "show" || operation === "status") result = await client.show(workspaceId!, conversationId);
  else if (operation === "close") result = await client.command(workspaceId!, conversationId, { kind: "request.close", expectedRequestRevision: requestRevision, ...(executionId ? { executionId } : { workItemId: workItemId! }) }, requestId, revision);
  else if (operation === "execution") result = await client.controlExecution(workspaceId!, conversationId, { executionId: executionId!, action: action as "pause" | "resume" | "cancel", expectedExecutionRevision: executionRevision,
    ...(replyText !== undefined ? { text: replyText } : {}),
    ...(addCalls !== undefined ? { allowance: { calls: Number(addCalls), durationMs: Number(addDuration),
      ...(addCallsTarget?.trim() ? { target: addCallsTarget.trim() === "coordinator" ? { kind: "coordinator" as const } : { kind: "member" as const, participantId: addCallsTarget.trim() } } : {}) } } : {}) }, requestId, revision!);
  else if (operation === "send") result = rest.includes("--intent")
    ? await client.submitIntent(workspaceId!, conversationId, optionValue(rest, "--text")!, requestId, selected.length ? selected : undefined, (await client.show(workspaceId!, conversationId)).revision, { ...(rest.includes("--plan-only") ? { planOnly: true } : {}), routingVersion: 2, coordinatorParticipantId: optionValue(rest, "--coordinator-id"), expectedPrimaryRevision: primaryRevision })
    : await client.send(workspaceId!, conversationId, optionValue(rest, "--text")!, requestId, selected.length ? selected : undefined, { ...(rest.includes("--plan-only") ? { planOnly: true } : {}), routingVersion: 2, coordinatorParticipantId: optionValue(rest, "--coordinator-id"), expectedPrimaryRevision: primaryRevision });
  else if (operation === "events") {
    const after = Number(optionValue(rest, "--after") ?? 0), limit = Number(optionValue(rest, "--limit") ?? 100);
    if (rest.includes("--follow")) {
      for await (const event of client.streamEvents(workspaceId!, conversationId, after)) console.log(JSON.stringify(event));
      return 0;
    }
    result = await client.events(workspaceId!, conversationId, after, limit);
  } else result = await client.command(workspaceId!, conversationId, operation === "resume"
    ? { kind: "resume", ...(resumeQueueOnly ? { target: { kind: "queue" as const } } : resumeRoots.length ? { target: { kind: "roots" as const, rootMessageIds: resumeRoots } } : {}) }
    : { kind: operation as "pause" | "delete" }, requestId, revision);
  console.log(JSON.stringify(result, null, rest.includes("--json") ? undefined : 2)); return 0;
}

export async function openWorkspaceCommand(args: string[]): Promise<number> {
  const positional = positionalArgs(args);
  if (positional.length !== 1 || args.some(a => a.startsWith("--") && a !== "--json")) { console.error("usage: agentmesh workspaces open <path> [--json]"); return 2; }
  const client = new ConversationClient(await ensureAppRuntime({ directory: process.env.AGENTMESH_RUNTIME_DIRECTORY }), "cli");
  console.log(JSON.stringify(await client.openWorkspace(positional[0]))); return 0;
}
export async function readArtifactCommand(args: string[]): Promise<number> {
  const allowed = new Set(["--workspace-id", "--path", "--json"]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]; if (!arg.startsWith("--")) continue;
    if (!allowed.has(arg) || arg !== "--json" && (args[++i] === undefined || args[i].startsWith("--"))) { console.error("unsupported or incomplete artifact option"); return 2; }
  }
  const runId = positionalArgs(args)[0], workspaceId = optionValue(args, "--workspace-id"), relative = optionValue(args, "--path");
  if (!runId || positionalArgs(args).length !== 1 || !workspaceId || !relative) { console.error("usage: agentmesh run read <run> --workspace-id <id> --path <relative-artifact> [--json]"); return 2; }
  const client = new ConversationClient(await ensureAppRuntime({ directory: process.env.AGENTMESH_RUNTIME_DIRECTORY, scope: "read" }), "cli");
  const result = await client.artifact("runs", workspaceId, runId, relative);
  if (args.includes("--json")) console.log(JSON.stringify(result)); else { process.stdout.write(result.text); if (result.truncated) console.error("Artifact preview truncated; request a bounded artifact for further inspection."); }
  return 0;
}
