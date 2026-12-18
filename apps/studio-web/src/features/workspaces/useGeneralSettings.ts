import { useSyncExternalStore } from "react";
import { cachedGeneralSettings, subscribeGeneralSettings } from "../../api/general-settings.js";

export function useGeneralSettings() {
  return useSyncExternalStore(subscribeGeneralSettings, cachedGeneralSettings, cachedGeneralSettings);
}
