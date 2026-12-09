const args = process.argv.slice(2);

if (args.includes("--sleep")) {
  if (args.includes("--ignore-term")) process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
  await new Promise<void>(() => {});
}
// Finishes on its own once the test creates the release file, like a real call that outlives a detaching client.
const release = args[args.indexOf("--wait-for") + 1];
if (args.includes("--wait-for") && release) {
  const { existsSync } = await import("node:fs");
  await new Promise<void>(resolve => { const timer = setInterval(() => { if (existsSync(release)) { clearInterval(timer); resolve(); } }, 20); });
}
if (args.includes("--stderr")) process.stderr.write("worker-error\n");
if (args.includes("--large")) process.stdout.write("x".repeat(5 * 1024 * 1024));
else process.stdout.write(JSON.stringify({ args, worker: process.env.AGENTMESH_RUNTIME_WORKER ?? null }));
process.exit(args.includes("--fail") ? 7 : 0);
