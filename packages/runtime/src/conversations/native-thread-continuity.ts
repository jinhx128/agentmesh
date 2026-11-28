import type { Conversation } from "@agentmesh/core";
import type { RoomMemberSessionBinding, RoomMemberSessionStore } from "../rooms/member-session.js";
import { MemberSessionBindingError } from "../rooms/member-session.js";
import { readDirectoryIdentity, sameDirectoryIdentity } from "../workspaces/identity.js";
import { attachOriginalClaudeSession } from "./claude-thread-continuity.js";
import { desktopGuiEnvironment } from "./desktop-launch.js";
import { boundedProviderDirectory } from "./native-boundary.js";
import { ensureOpenCodeThreadContinuity } from "./opencode-thread-continuity.js";
import { prepareConversationProvider } from "./provider.js";

type Turn = NonNullable<Conversation["turns"]>[number];
type Provider = Awaited<ReturnType<typeof prepareConversationProvider>>;
interface Resolution {
  provider: Provider;
  original?: {
    matchesOriginal(hash: string): boolean;
    attach(root: string, binding: RoomMemberSessionBinding, signal: AbortSignal): Promise<void>;
  };
}

/** The last launched turn establishes where history lives. A preflight or a
 * permission change does not move it. On migration, identify both the source
 * and the real launch route before opening this member's native ID. */
export async function resolveNativeThread(value: Conversation, turn: Turn, key: string, bounded: boolean,
  sessions: RoomMemberSessionStore, current: Provider): Promise<Resolution> {
  const { toolId } = turn.profile;
  if (!(bounded && toolId === "codex-cli") && toolId !== "opencode-cli" && toolId !== "claude-code-cli") return { provider: current };
  const prior = value.providerSessionBindings.find(b => b.participantId === turn.participantId && b.channel === turn.channel && b.epoch === turn.epoch
    && (turn.channel !== "execution" || b.executionEpoch === turn.executionEpoch));
  if (!prior) return { provider: current };
  const record = sessions.inspectRecovery(value.id, key);
  if (!record.attemptId || !["ready", "blocked"].includes(record.state) || record.owner) return { provider: current };
  const last = value.turns?.find(t => t.id === record.attemptId);
  const migrating = bounded && turn.channel === "control" && last && !last.permissionMode;
  if (migrating && toolId === "codex-cli") return { provider: current }; // The ordinary-to-managed rollout bridge owns this transition.
  const matches = (p: Provider) => sessions.matchesSettledConfig(value.id, key, toolId, p.identityHash, p.matchesLegacyIdentity, p.matchesSettingsRefresh);
  const historyIsolation = !!value.participants.find(p => p.id === turn.participantId)?.historyIsolation;
  const options = { historyIsolation: historyIsolation || bounded, bounded };
  const guiEnv = desktopGuiEnvironment(process.env);
  if (!migrating) {
    if (guiEnv && !matches(current)) {
      const gui = await prepareConversationProvider(turn.profile, { ...options, baseEnv: guiEnv });
      if (matches(gui)) return { provider: gui };
    }
    return { provider: current };
  }
  const mismatch = () => new MemberSessionBindingError("NATIVE_BINDING_IDENTITY_CHANGED", "无法核实原工具会话所属的成员或目录");
  if (last.participantId !== turn.participantId || last.epoch !== turn.epoch || last.channel !== turn.channel
    || last.profileHash !== turn.profileHash || prior.profileHash !== turn.profileHash) throw mismatch();
  try {
    if (!sameDirectoryIdentity({ dev: prior.cwdDev, ino: prior.cwdIno, volumeId: prior.cwdVolumeId, birthtimeMs: prior.cwdBirthtimeMs }, readDirectoryIdentity(prior.cwdPath))) throw mismatch();
  } catch { throw mismatch(); }
  const previousOptions = { historyIsolation, boundedProbes: true };
  let source = await prepareConversationProvider(turn.profile, previousOptions), provider = current;
  if (!matches(source)) {
    if (!guiEnv) return { provider };
    source = await prepareConversationProvider(turn.profile, { ...previousOptions, baseEnv: guiEnv });
    if (!matches(source)) return { provider };
    provider = await prepareConversationProvider(turn.profile, { ...options, baseEnv: guiEnv });
  }
  return { provider, original: {
    matchesOriginal: hash => source.identityHash === hash || source.matchesLegacyIdentity?.(hash) === true || source.matchesSettingsRefresh?.(hash) === true,
    async attach(root, binding, signal) {
      if (binding.cwd !== prior.cwdPath) throw mismatch();
      const state = boundedProviderDirectory(root, toolId, binding.key);
      if (toolId === "claude-code-cli") attachOriginalClaudeSession(state, source.execution.env, binding.cwd, binding.sessionId);
      else await ensureOpenCodeThreadContinuity({ command: provider.agent.command, cwd: binding.cwd, sessionId: binding.sessionId,
        state, sourceEnv: source.execution.env, boundedEnv: provider.execution.env, signal, allowImport: true });
    },
  } };
}
