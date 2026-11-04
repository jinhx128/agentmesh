import { readFileSync, writeFileSync } from "node:fs";
import { executeLegacyInvocation, type LegacyInvocationRequest } from "./legacy-call.js";
import { roomProcessOwner, roomProcessOwnerIsLive } from "../rooms/transactions.js";

// stdin is the private request pipe. fd3 preserves the caller's input descriptor
// for provider inheritance; fd4 carries results independently of provider output.
const controller = new AbortController(), parent = roomProcessOwner(process.ppid);
process.once("SIGTERM", () => controller.abort());
process.once("SIGINT", () => controller.abort());
// Session-leader death or terminal hangup must run the same provider cleanup.
process.once("SIGHUP", () => controller.abort());
const monitor = setInterval(() => {
  try { if (process.ppid !== parent.pid || !roomProcessOwnerIsLive(parent)) controller.abort(); }
  catch { controller.abort(); } // Unknown host/identity must stop the provider, not crash its owner.
}, 500);
monitor.unref();
try {
  const request = JSON.parse(readFileSync(0, "utf8")) as LegacyInvocationRequest;
  if (request.stdio.stdin === "inherit") request.stdio.stdin = 3;
  const outcome = await executeLegacyInvocation(request, process.env, controller.signal);
  writeFileSync(4, JSON.stringify({ ok: true, outcome }));
} catch (error) {
  writeFileSync(4, JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
} finally { clearInterval(monitor); }
