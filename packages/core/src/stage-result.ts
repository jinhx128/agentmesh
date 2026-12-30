/**
 * Picks the displayable stage result: an explicit stage aggregate wins, then a
 * single member summary, otherwise there is no stage-level result yet.
 */
export function stageResultOf<T>(
  status: {
    stage_results?: Record<string, T | undefined>;
    stage_summaries?: Record<string, T[] | undefined>;
  },
  nodeId: string,
): T | undefined {
  const direct = status.stage_results?.[nodeId];
  if (direct !== undefined) {
    return direct;
  }
  const members = status.stage_summaries?.[nodeId];
  return Array.isArray(members) && members.length === 1 ? members[0] : undefined;
}
