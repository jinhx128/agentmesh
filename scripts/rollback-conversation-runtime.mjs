#!/usr/bin/env node
// Rolls data written by the runtime-marked read results (93ca078 and later) back to the shape an older
// binary can read. Run it on the client authority directory and the activity directory before downgrading:
//   node scripts/rollback-conversation-runtime.mjs ~/.local/share/agentmesh/client-v1 <activity-root>
// It needs a build first (npm run build:node) because it reuses the compiled runtime module.
import { statSync } from "node:fs";
import { rollbackRuntimeMarkers } from "../dist-node/packages/runtime/src/maintenance/rollback.js";

const roots = process.argv.slice(2);
if (!roots.length) { console.error("usage: rollback-conversation-runtime.mjs <data-root> [more roots]"); process.exit(2); }
const total = { conversations: 0, messages: 0, receipts: 0, files: 0 };
for (const root of roots) {
  try { if (!statSync(root).isDirectory()) throw new Error("not a directory"); }
  catch (error) { console.error(`cannot use ${root}: ${error.message}`); process.exit(2); }
  try {
    const counts = rollbackRuntimeMarkers(root);
    for (const key of Object.keys(total)) total[key] += counts[key];
  } catch (error) {
    // Never let the operator start the older binary on half-converted data.
    console.error(`rollback failed: ${error.message}`);
    process.exit(1);
  }
}
console.log(JSON.stringify(total));
