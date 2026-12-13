import type { StudioApiClient } from "../../api/client.js";
import type { ToolModels, ToolOption } from "./model.js";

export interface ToolCatalogSnapshot {
  tools: ToolOption[];
  models: Record<string, ToolModels>;
  modelErrors: Record<string, string>;
  loading: boolean;
  error?: string;
}

const catalogs = new WeakMap<StudioApiClient, ToolCatalog>();
/** One catalog per application client, including StrictMode effect replays.
 * Startup and explicit refresh always scan; opening a member editor rescans only
 * when the last scan is older than the freshness window (see refreshIfStale). */
export function getToolCatalog(client: StudioApiClient): ToolCatalog {
  let catalog = catalogs.get(client);
  if (!catalog) { catalog = new ToolCatalog(client); catalogs.set(client, catalog); }
  return catalog;
}

class ToolCatalog {
  private snapshot: ToolCatalogSnapshot = { tools: [], models: {}, modelErrors: {}, loading: false };
  private listeners = new Set<() => void>();
  private attempted = false;
  private scannedAt = 0;
  private pending?: Promise<ToolCatalogSnapshot>;
  constructor(private readonly client: StudioApiClient) {}
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  load = () => this.pending ?? (this.attempted ? Promise.resolve(this.snapshot) : this.refresh());
  /** Rescan unless a scan finished within `maxAgeMs`, so a snapshot read before a CLI finished
   * activating (or before the user changed its config) heals when an editor opens, without a
   * scan on every open. Failed scans count too, which keeps a broken tool from being retried in a loop. */
  refreshIfStale = (maxAgeMs = 60_000): Promise<ToolCatalogSnapshot> =>
    this.pending ?? (this.attempted && Date.now() - this.scannedAt < maxAgeMs ? Promise.resolve(this.snapshot) : this.refresh());
  refresh = (): Promise<ToolCatalogSnapshot> => {
    if (this.pending) return this.pending;
    this.attempted = true;
    // Assign before notifying subscribers, and serialize refreshes so a late
    // startup response cannot overwrite a newer manual refresh.
    this.pending = Promise.resolve().then(() => this.scan()).finally(() => { this.scannedAt = Date.now(); this.pending = undefined; });
    this.publish({ ...this.snapshot, loading: true });
    return this.pending;
  };
  private publish(snapshot: ToolCatalogSnapshot) {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
  private async scan(): Promise<ToolCatalogSnapshot> {
    try {
      const { tools } = await this.client.getJson<{ tools: ToolOption[] }>("/api/v1/agents/tools");
      const ids = new Set(tools.filter(tool => tool.supported).map(tool => tool.id));
      const models = Object.fromEntries(Object.entries(this.snapshot.models).filter(([id]) => ids.has(id)));
      const modelErrors: Record<string, string> = {};
      this.publish({ tools, models: { ...models }, modelErrors: { ...modelErrors }, loading: true });
      // Discovery uses bounded worker slots. Sequential model reads avoid
      // rejecting later tools as busy while keeping the UI responsive.
      for (const tool of tools.filter(tool => tool.supported)) {
        try {
          const next = await this.client.getJson<ToolModels>(`/api/v1/agents/tools/${encodeURIComponent(tool.id)}`);
          if (next.diagnostic && models[tool.id]?.models.length) modelErrors[tool.id] = next.diagnostic;
          else models[tool.id] = next;
        } catch { modelErrors[tool.id] = `${tool.name} 模型目录读取失败，可重试或在设置中刷新。`; }
        this.publish({ tools, models: { ...models }, modelErrors: { ...modelErrors }, loading: true });
      }
      this.publish({ tools, models, modelErrors, loading: false });
    } catch { this.publish({ ...this.snapshot, loading: false, error: "工具目录读取失败，请重试或在设置中刷新。" }); }
    return this.snapshot;
  }
}
