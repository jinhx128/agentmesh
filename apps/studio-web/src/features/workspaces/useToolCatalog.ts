import { useSyncExternalStore } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { getToolCatalog } from "./tool-catalog.js";

export function useToolCatalog(client: StudioApiClient) {
  const catalog = getToolCatalog(client);
  return useSyncExternalStore(catalog.subscribe, catalog.getSnapshot, catalog.getSnapshot);
}
