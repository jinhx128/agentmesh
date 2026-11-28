import type { AdapterInvocationAgent } from "../adapters/invocation.js";
import { prepareAdapterInvocation } from "../adapters/invocation.js";
import type { RoomSessionDirective } from "../adapters/room-capabilities.js";

const denied = [{ action: "*", resource: "*", effect: "deny" }];
/** V2 has no --pure. Keep native tools unavailable; runtime owns all effects. */
export const openCode2Environment = {
  OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_FILEWATCHER: "1",
  OPENCODE_CONFIG_CONTENT: JSON.stringify({
    autoupdate: false, share: "disabled", snapshots: false,
    // V2 keeps the skill meta-tool visible even when every skill is denied.
    // Disable its plugin too, otherwise models can loop on failed skill loads.
    plugins: ["-opencode.tool.skill"],
    permissions: denied,
    agents: { agentmesh: { mode: "primary", permissions: denied } },
    policies: ["tool.use", "mcp.use", "skill.use", "plugin.use", "websearch.use"].map(action => ({ action, resource: "*", effect: "deny" })),
  }),
};

/** Opt-in for newly invited members; existing native bindings keep their fingerprint. */
export const openCode2IsolatedEnvironment = {
  ...openCode2Environment,
  OPENCODE_CONFIG_CONTENT: JSON.stringify({
    ...JSON.parse(openCode2Environment.OPENCODE_CONFIG_CONTENT),
    warming: false,
    plugins: ["-opencode.tool.skill", "-opencode.config.instruction", "-opencode.config.reference", "-opencode.config.skill", "-opencode.warming"],
    agents: { agentmesh: { mode: "primary", permissions: denied,
      system: "You are an AgentMesh conversation member. Use only this session and the context explicitly supplied by the runtime. Native tools are unavailable." } },
  }),
};

export function prepareOpenCode2Invocation(agent: AdapterInvocationAgent, prompt: string, session?: RoomSessionDirective) {
  const effort = agent.reasoning_effort;
  const model = agent.model + (effort && effort !== "none" ? `#${effort}` : "");
  return prepareAdapterInvocation({ ...agent, model, reasoning_effort: undefined,
    args: ["run", "--standalone", "--format", "json", "--archived", "--title", "AgentMesh", "--agent", "agentmesh",
      ...(session?.mode === "resume" ? ["--session", session.sessionId] : [])],
  }, { prompt });
}

/** Unlike V1, V2 run --session creates a missing ID. Verify before any prompt. */
export function openCode2SessionCheck(command: string, cwd: string, session: RoomSessionDirective) {
  if (session.mode !== "resume") return undefined;
  return {
    command: [command, "api", "--standalone", "GET", `/api/session/${encodeURIComponent(session.sessionId)}`],
    acceptsOutput(stdout: string): boolean {
      try {
        const value = JSON.parse(stdout);
        return value?.data?.id === session.sessionId && value?.data?.location?.directory === cwd;
      } catch { return false; }
    },
  };
}

/** Only recognize the native, tool-free rejected step. Model text and stderr are never used as authority. */
export function openCodeProviderRejection(stdout: string, expectedSessionId?: string):
  { code: 'PROVIDER_QUOTA_EXHAUSTED' | 'PROVIDER_ACCESS_DENIED'; sessionId: string } | undefined {
  const lines = stdout.trim().split(/\r?\n/);
  if (lines.length !== 2) return;
  try {
    const start = JSON.parse(lines[0]), end = JSON.parse(lines[1]);
    const sessionId = start?.sessionID;
    if (typeof sessionId !== 'string' || !/^ses_[A-Za-z0-9]{1,128}$/.test(sessionId) || expectedSessionId !== undefined && sessionId !== expectedSessionId
        || start.type !== 'step_start' || start.part?.type !== 'step-start' || start.part.sessionID !== sessionId
        || end?.type !== 'error' || end.sessionID !== sessionId || end.error?.type !== 'provider.auth' || ![401, 403].includes(end.error.status)) return;
    const body = end.error.response?.body;
    const exhausted = typeof body === 'string' && /本周期的配额已用完/.test(body);
    return { sessionId, code: exhausted ? 'PROVIDER_QUOTA_EXHAUSTED' : 'PROVIDER_ACCESS_DENIED' };
  } catch { return; }
}
