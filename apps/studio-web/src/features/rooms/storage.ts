/** Browser persistence is limited to Room drafts, pending request identities
 * and view preferences, plus explicit recovery request identities. Authentication remains owned by the API client. */
export const roomBrowserStorage = {
  getItem(key: string): string | null { check(key); return window.localStorage.getItem(key); },
  setItem(key: string, value: string): void { check(key); window.localStorage.setItem(key, value); },
  removeItem(key: string): void { check(key); window.localStorage.removeItem(key); },
};
function check(key: string) { if (!key.startsWith("agentmesh:room:") && !key.startsWith("agentmesh:recovery:")) throw new Error("浏览器持久化仅用于团队草稿、视图和恢复请求身份"); }
