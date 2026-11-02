import { roomBrowserStorage } from "./storage.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { createRoomApi, type RoomCommandInput, type RoomStudioCommand, type RoomHistoryPage, type RoomOverviewPayload } from "../../api/rooms.js";
import { consumeRoomEvents } from "../../api/room-events.js";
import { acknowledgeRoomSubmission, clearRoomSubmission, mergeRoomHistory, prepareRoomSubmission, readRoomSubmission, roomGoalScope, readRoomFilters, saveRoomFilters, type RoomFilterScope, type RoomFilters } from "./model.js";

/** Parents key the views by room and goal, so each mount restores its own filters. */
export function useRoomFilters(scope: RoomFilterScope) {
  const [filters, setFilters] = useState(() => readRoomFilters(roomBrowserStorage, scope));
  const update = (patch: RoomFilters) => {
    const next = { ...filters, ...patch };
    saveRoomFilters(roomBrowserStorage, scope, next);
    setFilters(next);
  };
  return [filters, update] as const;
}

export function useRoomWorkspace(client: StudioApiClient, roomId: string, workspaceId: string, active: boolean) {
  const api = useMemo(() => createRoomApi(client, roomId, workspaceId), [client, roomId, workspaceId]);
  const storageKey = `${workspaceId}:${roomId}`;
  const [data, setData] = useState<RoomOverviewPayload | null>(null), [history, setHistory] = useState<RoomHistoryPage | null>(null);
  const [error, setError] = useState<string | null>(null), [connectionError, setConnectionError] = useState<string | null>(null), [connection, setConnection] = useState("loading"), [busy, setBusy] = useState(false);
  const [unreadAtEntry, setUnreadAtEntry] = useState(0), [pending, setPending] = useState<ReturnType<typeof readRoomSubmission>>(null);
  const generation = useRef(0), snapshotEpoch = useRef(0), sending = useRef(false), historyRef = useRef(history);
  const retain = useCallback((next: RoomHistoryPage | null) => { historyRef.current = next; setHistory(next); }, []);
  const refresh = useCallback(async () => {
    const version = generation.current, epoch = snapshotEpoch.current, next = await api.overview();
    if (version === generation.current && epoch === snapshotEpoch.current) setData(prior => !prior || next.revision >= prior.revision ? next : prior);
    return next;
  }, [api]);
  useEffect(() => {
    const version = ++generation.current;
    try { setPending(readRoomSubmission(roomBrowserStorage, storageKey)); } catch { setError("无法读取上次提交记录，请检查浏览器存储"); }
    if (!active) { setConnection("offline"); return; }
    const controller = new AbortController(); let cursor = 0;
    const current = () => !controller.signal.aborted && version === generation.current;
    const wait = () => new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); controller.signal.removeEventListener("abort", finish); resolve(); };
      const timer = setTimeout(finish, 1500); controller.signal.addEventListener("abort", finish, { once: true });
    });
    const statuses = async () => {
      const messages = historyRef.current?.messages ?? [];
      // Batch loaded message identities; a message's original send event does
      // not repeat when the runtime later claims, responds to or cancels it.
      for (let offset = 0; offset < messages.length; offset += 500) {
        const next = await api.messageStatus(messages.slice(offset, offset + 500).map(m => m.sequence));
        if (!current()) return;
        const prior = historyRef.current;
        if (!prior || next.revision < prior.revision) continue;
        const byId = new Map(next.messages.map(m => [m.id, m.deliveryState]));
        retain({ ...prior, revision: next.revision, messages: prior.messages.map(m => byId.has(m.id) ? { ...m, deliveryState: byId.get(m.id)! } : m) });
      }
    };
    const apply = (page: RoomHistoryPage) => {
      if (!current()) return;
      if (page.roomId !== roomId) throw new Error("事件返回了不同协作群");
      retain(mergeRoomHistory(historyRef.current, page)); cursor = Math.max(cursor, page.cursor);
    };
    void (async () => {
      let needsSnapshot = true;
      while (current()) {
        try {
          const overview = await refresh();
          if (!current()) break;
          if (needsSnapshot) {
            setUnreadAtEntry(overview.overview.unreadChanges); retain(null);
            cursor = Math.max(0, overview.cursor - 200);
            const page = await api.history(cursor); apply(page); needsSnapshot = false;
          }
          await statuses();
          if (!current()) break;
          await consumeRoomEvents(client, api.eventsPath(cursor), controller.signal, async page => {
            apply(page); if (current()) { await refresh(); await statuses(); }
          }, () => { if (current()) { setConnection("live"); setConnectionError(null); } });
          if (current()) setConnection("reconnecting");
        } catch (failure) {
          if (!current()) break;
          setConnection("reconnecting");
          const status = typeof failure === "object" && failure && "status" in failure ? failure.status : null;
          if (status === 409) {
            // A restored backup can legitimately move revision backwards. Fence
            // all earlier requests before replacing both halves of the view.
            snapshotEpoch.current++; setData(null); retain(null); needsSnapshot = true;
          } else {
            setConnectionError(failure instanceof Error ? failure.message : "连接中断，草稿和已有记录已保留");
            if (status === 401 || status === 403 || status === 404) { setConnection("offline"); break; }
          }
        }
        if (current()) await wait();
      }
    })();
    return () => { controller.abort(); generation.current++; };
  }, [api, client, roomId, storageKey, active, refresh, retain]);
  useEffect(() => {
    if (active && data && history && history.cursor >= data.cursor) void api.viewed(data.cursor).catch(() => {});
  }, [active, api, data?.cursor, history?.cursor]);
  const submit = async (request: RoomCommandInput): Promise<boolean> => {
    if (sending.current) return false;
    const version = generation.current;
    sending.current = true; setBusy(true); setError(null);
    try {
      const input = prepareRoomSubmission(roomBrowserStorage, storageKey, request); setPending(input);
      const result = await api.command(input);
      const accepted = result.ok && result.payload.receipt?.status === "accepted";
      if (accepted) {
        acknowledgeRoomSubmission(roomBrowserStorage, storageKey, input);
        window.dispatchEvent(new CustomEvent("agentmesh:room-draft", { detail: storageKey }));
      } else if (result.status < 500) clearRoomSubmission(roomBrowserStorage, storageKey, input.idempotencyKey);
      if (result.status < 500) setPending(null);
      if (!accepted) throw new Error(result.payload.receipt?.reason || result.payload.error || `提交失败（${result.status}）`);
      if (version === generation.current) void refresh().catch(() => setError("操作已提交，正在等待状态重新连接"));
      return true;
    } catch (failure) { if (version === generation.current) setError(failure instanceof Error ? failure.message : "提交结果未确认，请重试原操作"); return false; }
    finally { sending.current = false; setBusy(false); }
  };
  const send = (command: RoomStudioCommand, goalId: string | null = data?.room.currentGoalId ?? null) => submit({ ...roomGoalScope(data?.goals.find(g => g.id === goalId)), command });
  const retry = () => pending ? submit({ goalId: pending.goalId, goalGeneration: pending.goalGeneration, command: pending.command }) : Promise.resolve(false);
  const older = async () => {
    const current = historyRef.current; if (!current?.events.length) return;
    const version = generation.current, epoch = snapshotEpoch.current;
    try { const page = await api.history(Math.max(0, current.events[0].sequence - 201)); if (version === generation.current && epoch === snapshotEpoch.current) retain(mergeRoomHistory(historyRef.current, page)); }
    catch (failure) { if (version === generation.current) setError(failure instanceof Error ? failure.message : "历史加载失败"); }
  };
  return { api, data, history, connection, error: error ?? connectionError, busy, pending, unreadAtEntry, dismissUnread: () => setUnreadAtEntry(0), send, retry, older, refresh, setError };
}
export type RoomWorkspaceController = ReturnType<typeof useRoomWorkspace>;
