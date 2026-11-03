import { readdirSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { roomDirectory } from "@agentmesh/runtime/src/rooms/transactions.js";
import { listStudioRunIndex } from "./packet-browser.js";
import { listStudioCalls } from "./calls-browser.js";

// A fixed, read-only task set. No user-supplied module or executable is loaded.
try {
  let value: unknown;
  if (workerData.kind === "runs") value = listStudioRunIndex(workerData.input);
  else if (workerData.kind === "calls") value = listStudioCalls(workerData.input);
  else if (workerData.kind === "rooms") {
    try {
      value = readdirSync(roomDirectory(workerData.input.workspace, [".agentmesh", "rooms"]))
        .filter(id => id.length <= 160 && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id));
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") value = []; else throw error; }
  } else throw new Error("unknown Studio discovery task");
  parentPort!.postMessage({ ok: true, value });
} catch (error) { parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
parentPort!.close();
