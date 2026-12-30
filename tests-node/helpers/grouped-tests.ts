export type GroupedScenario = readonly [name: string, run: () => unknown];
export interface GroupedScenarioHooks {
  beforeEach?: () => unknown;
  afterEach?: () => unknown;
}

/**
 * Runs multiple related scenarios inside one registered test while keeping
 * per-scenario failure reporting, so consolidating cases does not hide which
 * behavior regressed.
 */
export function groupedScenarios(
  scenarios: readonly GroupedScenario[],
  hooks: GroupedScenarioHooks = {},
): () => Promise<void> {
  return async () => {
    const failures: string[] = [];
    for (const [name, run] of scenarios) {
      try {
        await hooks.beforeEach?.();
        await run();
      } catch (error) {
        const detail = error instanceof Error ? error.stack ?? error.message : String(error);
        failures.push(`${name}:\n${detail}`);
      } finally {
        try {
          await hooks.afterEach?.();
        } catch (error) {
          const detail = error instanceof Error ? error.stack ?? error.message : String(error);
          failures.push(`${name} (afterEach):\n${detail}`);
        }
      }
    }
    if (failures.length > 0) {
      throw new Error(`${failures.length} of ${scenarios.length} grouped scenarios failed:\n${failures.join("\n")}`);
    }
  };
}
