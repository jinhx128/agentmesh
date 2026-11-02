/** Browser persistence is limited to Room drafts, pending request identities
 * and view preferences. Authentication remains owned by the API client. */
export const roomBrowserStorage = {
  getItem(key: string): string | null { check(key); return window.localStorage.getItem(key); },
  setItem(key: string, value: string): void { check(key); window.localStorage.setItem(key, value); },
  removeItem(key: string): void { check(key); window.localStorage.removeItem(key); },
};
function check(key: string) { if (!key.startsWith("agentmesh:room:")) throw new Error("浏览器持久化仅用于协作群草稿和视图"); }
