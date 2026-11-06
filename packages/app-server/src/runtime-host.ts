import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import { ensureRuntimeService, type RuntimeServiceLocation } from "@agentmesh/runtime/src/service/index.js";

export function ensureAppRuntime(options: RuntimeServiceLocation = {}) {
  return ensureRuntimeService({ ...options,
    entrypoint: realpathSync(fileURLToPath(new URL("./runtime-entry.js", import.meta.url))),
    workerEntrypoint: realpathSync(fileURLToPath(new URL("../../cli/src/cli.js", import.meta.url))),
  });
}
