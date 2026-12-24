import { isContextLevelSupported, type ConversationProfile } from "@agentmesh/core";
import { prepareConversationProvider, supportsConversationControlTool } from "./provider.js";

interface ProfileCatalog {
  models: string[];
  reasoningEfforts: string[];
  modelReasoningEfforts?: Record<string, string[]>;
  diagnostic?: string;
  diagnosticCode?: string;
}

/** Only these stable codes may cross the HTTP boundary; never return provider output. */
export function conversationProfileFailure(error: unknown): { status: number; code: string } {
  const message = error instanceof Error ? error.message : "";
  const code = message.startsWith("CONTEXT_LEVEL_UNSUPPORTED") ? "CONTEXT_LEVEL_UNSUPPORTED"
    : ["CONTROL_PROVIDER_UNVERIFIED", "UNSUPPORTED_PROFILE", "PROVIDER_UNAVAILABLE", "PROVIDER_AUTH_REQUIRED"].includes(message) ? message : "PROFILE_UNAVAILABLE";
  return { status: ["PROFILE_UNAVAILABLE", "PROVIDER_UNAVAILABLE", "PROVIDER_AUTH_REQUIRED"].includes(code) ? 503 : 400, code };
}

export async function validateConversationProfile(
  profile: ConversationProfile,
  discoverCatalog: (toolId: string) => Promise<ProfileCatalog>,
  prepare: (profile: ConversationProfile) => Promise<unknown> = prepareConversationProvider,
): Promise<ConversationProfile> {
  if (!supportsConversationControlTool(profile.toolId))
    throw new Error("UNSUPPORTED_PROFILE");
  if (!isContextLevelSupported(profile.toolId, "conversation", profile.contextLevel ?? "full"))
    throw new Error("CONTEXT_LEVEL_UNSUPPORTED");
  const catalog = await discoverCatalog(profile.toolId);
  if (!catalog.models.length) throw new Error(catalog.diagnosticCode === "PROVIDER_AUTH_REQUIRED" ? "PROVIDER_AUTH_REQUIRED" : "PROFILE_UNAVAILABLE");
  const efforts = catalog.modelReasoningEfforts
    ? Object.hasOwn(catalog.modelReasoningEfforts, profile.model) ? catalog.modelReasoningEfforts[profile.model] : ["none"]
    : catalog.reasoningEfforts;
  if (catalog.models.includes(profile.model) && !efforts.includes(profile.reasoningEffort) && catalog.diagnostic) throw new Error("PROFILE_UNAVAILABLE");
  if (!catalog.models.includes(profile.model) || !efforts.includes(profile.reasoningEffort))
    throw new Error("UNSUPPORTED_PROFILE");
  try {
    await prepare(profile);
  }
  catch (error) {
    throw new Error(conversationProfileFailure(error).code);
  }
  return profile;
}
