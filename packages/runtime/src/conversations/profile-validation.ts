import type { ConversationProfile } from "@agentmesh/core";
import { prepareConversationProvider, supportsConversationControlTool } from "./provider.js";

interface ProfileCatalog {
  models: string[];
  reasoningEfforts: string[];
  modelReasoningEfforts?: Record<string, string[]>;
}

/** Only these stable codes may cross the HTTP boundary; never return provider output. */
export function conversationProfileFailure(error: unknown): { status: number; code: string } {
  const code = error instanceof Error && ["CONTROL_PROVIDER_UNVERIFIED", "UNSUPPORTED_PROFILE", "PROVIDER_UNAVAILABLE"].includes(error.message)
    ? error.message : "PROFILE_UNAVAILABLE";
  return { status: code === "PROFILE_UNAVAILABLE" || code === "PROVIDER_UNAVAILABLE" ? 503 : 400, code };
}

export async function validateConversationProfile(
  profile: ConversationProfile,
  discoverCatalog: (toolId: string) => Promise<ProfileCatalog>,
  prepare: (profile: ConversationProfile) => Promise<unknown> = prepareConversationProvider,
): Promise<ConversationProfile> {
  if (!supportsConversationControlTool(profile.toolId))
    throw new Error("UNSUPPORTED_PROFILE");
  const catalog = await discoverCatalog(profile.toolId);
  const efforts = catalog.modelReasoningEfforts
    ? Object.hasOwn(catalog.modelReasoningEfforts, profile.model) ? catalog.modelReasoningEfforts[profile.model] : ["none"]
    : catalog.reasoningEfforts;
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
