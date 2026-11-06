const args = process.argv.slice(2);

if (args.includes("--sleep")) {
  if (args.includes("--ignore-term")) process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
  await new Promise<void>(() => {});
}
if (args.includes("--stderr")) process.stderr.write("worker-error\n");
if (args.includes("--large")) process.stdout.write("x".repeat(5 * 1024 * 1024));
else process.stdout.write(JSON.stringify({ args, worker: process.env.AGENTMESH_RUNTIME_WORKER ?? null }));
process.exit(args.includes("--fail") ? 7 : 0);
