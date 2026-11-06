import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const [mode, marker] = process.argv.slice(2);
if (mode === "wait") {
  writeFileSync(marker, String(process.pid));
  process.on("SIGTERM", () => {
    writeFileSync(`${marker}.stopped`, "terminated");
    process.exit(0);
  });
  setInterval(() => {}, 1000);
} else {
  const runtimePid = Number(execFileSync("/bin/ps", ["-p", String(process.ppid), "-o", "ppid="], { encoding: "utf8" }).trim());
  process.stdout.write(JSON.stringify({ providerPid: process.pid, workerPid: process.ppid, runtimePid,
    workerBypassVisible: Boolean(process.env.AGENTMESH_RUNTIME_WORKER), privateAuthorityVisible: Boolean(process.env.AGENTMESH_ACTIVITY_AUTHORITY) }));
}
