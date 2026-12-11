import assert from "node:assert/strict";
import test from "node:test";
import {
  clampFilePreviewWidth,
  clampFilesPanelWidth,
  clampNavigationWidth,
  clampActivityDetailWidth,
  fitWorkspacePaneWidths,
  FILE_PREVIEW_DEFAULT_WIDTH,
  FILE_PREVIEW_MAX_WIDTH,
  FILE_PREVIEW_MIN_WIDTH,
  ACTIVITY_DETAIL_DEFAULT_WIDTH,
  ACTIVITY_DETAIL_MAX_WIDTH,
  ACTIVITY_DETAIL_MIN_WIDTH,
  ACTIVITY_LIST_DEFAULT_WIDTH,
  ACTIVITY_LIST_MAX_WIDTH,
  ACTIVITY_LIST_MIN_WIDTH,
  clampActivityListWidth,
  NAVIGATION_DEFAULT_WIDTH,
  NAVIGATION_MAX_WIDTH,
  NAVIGATION_MIN_WIDTH,
  FILES_PANEL_DEFAULT_WIDTH,
  FILES_PANEL_MAX_WIDTH,
  FILES_PANEL_MIN_WIDTH,
  readPendingUploads,
  readWorkspaceFilePath,
  readWorkspaceLayoutPreferences,
  clearWorkspaceFilePath,
  uploadStorageKey,
  writePendingUploads,
  writeWorkspaceFilePath,
  writeWorkspaceLayoutPreferences,
  type PendingUpload,
} from "../apps/studio-web/src/features/workspaces/storage.js";

function mapStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear() { values.clear(); },
    getItem(key) { return values.get(key) ?? null; },
    key(index) { return [...values.keys()][index] ?? null; },
    removeItem(key) { values.delete(key); },
    setItem(key, value) { values.set(key, String(value)); },
  };
}

function withBrowserStorage(run: () => void): void {
  const localStorage = mapStorage(), sessionStorage = mapStorage();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage, sessionStorage } });
  try {
    run();
  } finally {
    if (previous)
      Object.defineProperty(globalThis, "window", previous);
    else
      Reflect.deleteProperty(globalThis, "window");
  }
}

test("workspace storage restores bounded layout and per-conversation file selection", () => withBrowserStorage(() => {
  assert.deepEqual(readWorkspaceLayoutPreferences(), { navigationClosed: false, navigationWidth: NAVIGATION_DEFAULT_WIDTH, filesWidth: 260, previewWidth: FILE_PREVIEW_DEFAULT_WIDTH });
  writeWorkspaceLayoutPreferences({ navigationClosed: true, navigationWidth: 999, filesWidth: 999, previewWidth: 9999 });
  assert.deepEqual(readWorkspaceLayoutPreferences(), { navigationClosed: true, navigationWidth: NAVIGATION_MAX_WIDTH, filesWidth: 600, previewWidth: FILE_PREVIEW_MAX_WIDTH });
  window.localStorage.setItem("agentmesh.files.width", "not-a-number");
  assert.equal(readWorkspaceLayoutPreferences().filesWidth, FILES_PANEL_DEFAULT_WIDTH);
  window.localStorage.setItem("agentmesh.files.width", "");
  assert.equal(readWorkspaceLayoutPreferences().filesWidth, FILES_PANEL_DEFAULT_WIDTH);
  const key = uploadStorageKey("workspace", "conversation");
  writeWorkspaceFilePath(key, "src/index.ts");
  assert.equal(readWorkspaceFilePath(key), "src/index.ts");
  clearWorkspaceFilePath(key);
  assert.equal(readWorkspaceFilePath(key), undefined);
}));

test("file panel width clamps drag and keyboard input to the persisted bounds", () => {
  assert.equal(clampNavigationWidth(Number.NaN), NAVIGATION_DEFAULT_WIDTH);
  assert.equal(clampNavigationWidth(1), NAVIGATION_MIN_WIDTH);
  assert.equal(clampNavigationWidth(999), NAVIGATION_MAX_WIDTH);
  assert.equal(clampFilesPanelWidth(Number.NaN), FILES_PANEL_DEFAULT_WIDTH);
  assert.equal(clampFilesPanelWidth(120), FILES_PANEL_MIN_WIDTH);
  assert.equal(clampFilesPanelWidth(900), FILES_PANEL_MAX_WIDTH);
  assert.equal(clampFilesPanelWidth(417.5), 417.5);
  assert.equal(clampFilePreviewWidth(Number.NaN), FILE_PREVIEW_DEFAULT_WIDTH);
  assert.equal(clampFilePreviewWidth(100), FILE_PREVIEW_MIN_WIDTH);
  assert.equal(clampFilePreviewWidth(1200), FILE_PREVIEW_MAX_WIDTH);
  assert.equal(clampActivityDetailWidth(Number.NaN), ACTIVITY_DETAIL_DEFAULT_WIDTH);
  assert.equal(clampActivityDetailWidth(100), ACTIVITY_DETAIL_MIN_WIDTH);
  assert.equal(clampActivityDetailWidth(1200), ACTIVITY_DETAIL_MAX_WIDTH);
 assert.equal(clampActivityListWidth(Number.NaN), ACTIVITY_LIST_DEFAULT_WIDTH);
 assert.equal(clampActivityListWidth(100), ACTIVITY_LIST_MIN_WIDTH);
 assert.equal(clampActivityListWidth(1200), ACTIVITY_LIST_MAX_WIDTH);
});

test("workspace panes preserve the conversation minimum without overlap",()=>{
 const fitted=fitWorkspacePaneWidths({navigationWidth:238,previewWidth:480,filesWidth:330},{navigation:true,preview:true,files:true},1024);
 assert.equal(fitted.navigationWidth+fitted.previewWidth+fitted.filesWidth+24+280,1024);
 assert.ok(fitted.navigationWidth>=NAVIGATION_MIN_WIDTH);assert.ok(fitted.previewWidth>=FILE_PREVIEW_MIN_WIDTH);assert.ok(fitted.filesWidth>=FILES_PANEL_MIN_WIDTH);
});

test("workspace storage recovers only valid pending upload records and marks interrupted uploads as waiting", () => withBrowserStorage(() => {
  const key = uploadStorageKey("workspace", "conversation");
  const valid: PendingUpload = { key: "file", requestId: "request", name: "notes.md", size: 8, mimeType: "text/markdown", offset: 3, state: "uploading" };
  window.localStorage.setItem(key, JSON.stringify([valid, { ...valid, key: "bad", size: Number.NaN }, { ...valid, key: "negative", offset: -1 }, { ...valid, key: "overrun", offset: 9 }, { ...valid, key: "bad-hash", contentHash: 7 }]));
  assert.deepEqual(readPendingUploads(key), [{ ...valid, state: "waiting_file" }]);
  const ready: PendingUpload = { ...valid, key: "ready", state: "ready" };
  writePendingUploads(key, [ready]);
  assert.deepEqual(readPendingUploads(key), [ready]);
}));
