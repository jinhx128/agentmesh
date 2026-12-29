export const WORKFLOW_STAGE_LABELS: Record<string, string> = {
  archive: "归档",
  decide: "决策",
  execute: "执行",
  gate: "门禁",
  plan: "计划",
  review: "审查",
  run: "运行",
  scope: "范围",
  verify: "验证",
};

export const WORKFLOW_STAGE_DESCRIPTIONS: Record<string, string> = {
  archive: "整理归档清单与校验信息",
  decide: "汇总结论并给出最终决定",
  execute: "实现改动并记录变更与验证",
  gate: "汇总构建、测试与安全检查结果",
  plan: "明确实施步骤与验收口径",
  review: "独立审查产物并汇总问题",
  run: "本次运行的输入与元信息",
  scope: "界定改动边界与影响面",
  verify: "进行功能与回归验证，记录结果与残余风险",
};

export function workflowStageLabel(stage: string): string {
  return WORKFLOW_STAGE_LABELS[stage] ?? stage;
}

/** One-line plain-language purpose for a stage node, repeated stages get their follow-up role. */
export function workflowStageDescription(stageType: string, occurrence = 1): string {
  const base = stageType.replace(/_\d+$/, "");
  if (occurrence > 1 && base === "verify") return "针对审查问题的回归验证";
  if (occurrence > 1 && base === "review") return "复审修复结果并给出结论";
  return WORKFLOW_STAGE_DESCRIPTIONS[base] ?? "";
}

export function workflowStageListLabel(stages: string[], separator = " -> "): string {
  return stages.map(workflowStageLabel).join(separator);
}
