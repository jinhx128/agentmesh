// Studio and this diagnostic command share one runtime probe.
import { runRoomCapabilityProbe } from "../dist-node/packages/runtime/src/invocations/room-probe.js";
const agentId = process.argv[2];
if (!agentId) throw new Error("usage: node scripts/probe-room-capabilities.mjs <registered-agent-id>");
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
const result = await runRoomCapabilityProbe({ workspace: process.cwd(), agentId, signal: controller.signal });
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.report.eligible ? 0 : 1;
