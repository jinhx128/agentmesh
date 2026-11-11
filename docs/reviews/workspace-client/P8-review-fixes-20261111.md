[Should Fix] apps/studio-web/src/features/agents/AgentLifecyclePanel.tsx:644 — 目录 ready 后，若原强度无效且当前模型仅支持 `none`，`effectiveReasoning` 显示 `none`，但保存校验仍检查原始无效值。已安装的 Mantine Select 对重复选择当前值不触发 `onChange`，因此用户按提示选择 `none` 也无法解除禁保存。应让无效值显示为未选择，或显式接收重新选择；补充目录加载完成后的交互用例，现有静态渲染测试未覆盖此边界。

Summary: 0 Must, 1 Should, 0 Nit
