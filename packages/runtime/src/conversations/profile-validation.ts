import type { ConversationProfile } from "@agentmesh/core";
import { prepareConversationProvider, supportsConversationControlTool } from "./provider.js";

interface ProfileCatalog {
  models: string[];
  reasoningEfforts: string[];
}

export async function validateConversationProfile(
  profile: ConversationProfile,
  discoverCatalog: (toolId: string) => Promise<ProfileCatalog>,
  prepare: (profile: ConversationProfile) => Promise<unknown> = prepareConversationProvider,
): Promise<ConversationProfile> {
  if (!supportsConversationControlTool(profile.toolId))
    throw new Error("UNSUPPORTED_PROFILE");
  const catalog = await discoverCatalog(profile.toolId);
  if (!catalog.models.includes(profile.model) || !catalog.reasoningEfforts.includes(profile.reasoningEffort))
    throw new Error("UNSUPPORTED_PROFILE");
  try {
    await prepare(profile);
  }
  catch {
    throw new Error("UNSUPPORTED_PROFILE");
  }
  return profile;
}
