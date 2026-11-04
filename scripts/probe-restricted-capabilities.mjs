// Explicit diagnostic operation. Does not enable Room tools or change registration.
import { runRestrictedCapabilityProbe } from "../dist-node/packages/runtime/src/invocations/restricted-probe.js";
const [agentId, settingsPath] = process.argv.slice(2);
if (!agentId || !settingsPath) throw new Error("usage: node scripts/probe-restricted-capabilities.mjs <registered-agent-id> <existing-settings-path>");
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
const result = await runRestrictedCapabilityProbe({ workspace: process.cwd(), agentId, settingsPath, signal: controller.signal });
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.report.eligible ? 0 : 1;
