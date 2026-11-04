const active = new Set<AbortController>();
let requested: NodeJS.Signals | null = null;
const signals = ["SIGINT", "SIGTERM"] as const;
const interrupt = () => stop("SIGINT"), terminate = () => stop("SIGTERM");
function stop(signal: NodeJS.Signals) { requested ??= signal; for (const controller of active) controller.abort(); }

/** Cancel detached providers before honoring process termination. One pair of
 * listeners per host avoids accumulating handlers during fanout. */
export function registerInvocationTermination() {
  const controller = new AbortController();
  if (!active.size) { process.on(signals[0], interrupt); process.on(signals[1], terminate); }
  active.add(controller);
  if (requested) controller.abort();
  return { signal: controller.signal, release: () => {
    active.delete(controller);
    if (!active.size) {
      process.off(signals[0], interrupt); process.off(signals[1], terminate);
      const signal = requested; requested = null;
      if (signal) setImmediate(() => process.kill(process.pid, signal));
    }
  } };
}
