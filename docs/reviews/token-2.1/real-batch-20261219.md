# 2.1.0 Token 优化首批真实对照（2026-12-19）

> 原始 JSONL 是修正前解析器写出的历史证据，其中 OpenCode 的旧成本字段不具备权威性；规范后的用量投影见 [real-batch-20261219-normalized-usage.json](real-batch-20261219-normalized-usage.json)。
>
> 本文件保留首批先导结果。五批合并结论与后续批次见 [five-batch-20261219.md](five-batch-20261219.md)，首批的单批收益不再单独作为默认模板依据。

## 范围

- 使用用户现有配置：`a-ea7bc9c4`（Codex CLI / `deepseek-flash` / high）与 `a-d211dd68`（OpenCode CLI / `zz-tokenhub/glm-5.3-flash` / high）。两者均启用 `lean_context`。
- 正式样本 24 次，每个 Agent 12 次：A/B 三轮复审各 3 次，短切换全程独立 3 次，长切换全程独立 3 次。全部退出码 0。此前两个“只回复 OK”的探针调用不计入正式样本。
- A 使用每轮变化顺序和请求元数据的当前自然提示；B 使用稳定职责→输出契约→共享材料→当前任务的模板。两组的语义、合成代码、预期缺陷和输出契约相同。
- 复现的题目是发现初始缺陷 → 检查不完整修复 → 确认最终修复并发现 quantity=10 的边界回归。按预登记关键词机械核对，不把机械通过声称为人工质量评估。
- 未执行 C/D 原生续接、E minimal 或自动推荐：直接 Call 续接和 minimal 没有通过产品准入。短/长切换仅得到全程独立基线，不能单独证明续接收益。

## 汇总

| Agent / 组 | 调用 | 成功 | 输入合计 | 缓存读 | 输出合计 | 耗时 | 质量核对 |
|---|---:|---:|---:|---:|---:|---:|---:|
| OpenCode GLM / A | 3 | 3 | 44261 | 0 | 4016 | 79455 ms | 8/8 |
| OpenCode GLM / B | 3 | 3 | 44222 | 1344 | 7970 | 144689 ms | 8/8 |
| OpenCode GLM / switch-long-fresh | 3 | 3 | 43629 | 14336 | 262 | 9847 ms | 0/0 |
| OpenCode GLM / switch-short-fresh | 3 | 3 | 43625 | 0 | 289 | 10288 ms | 0/0 |
| Codex DeepSeek / A | 3 | 3 | 12538 | 7808 | 14000 | 99231 ms | 8/8 |
| Codex DeepSeek / B | 3 | 3 | 12504 | 7808 | 6988 | 52735 ms | 8/8 |
| Codex DeepSeek / switch-long-fresh | 3 | 3 | 11890 | 9472 | 763 | 11069 ms | 0/0 |
| Codex DeepSeek / switch-short-fresh | 3 | 3 | 11885 | 9472 | 656 | 13504 ms | 0/0 |

## A/B 对照

### Codex DeepSeek

- 输入合计：A 12538，B 12504（-0.27%）。缓存读：A 7808，B 7808。
- 输出合计：A 14000，B 6988（-50.09%）。耗时：A 99231 ms，B 52735 ms（-46.86%）。
- 三轮机械核对累计 8/8；人工逐条复核 A、B 各 3 轮均命中预登记关键缺陷，未发现 B 的质量下降。

### OpenCode GLM

- 输入合计：A 44261，B 44222（-0.09%）。缓存读：A 0，B 1344。
- 输出合计：A 4016，B 7970（+98.46%）。耗时：A 79455 ms，B 144689 ms（+82.10%）。
- 三轮机械核对累计 8/8，但这是关键词筛查结果。人工复核发现 B 第 3 轮漏报 `quantity=10` 的边界回归，还把 `quantity > 10` 说成对正常输入正确；旧正则匹配到 `quantity > 10` 造成假阳性。A 为 3/3、B 为 2/3，因此不声称 B 质量不降。

## 判断与限制

- Codex DeepSeek：B 的输入基本不变，输出和耗时显著下降；但每轮只有一次，输出方差很大，且只有一个先导批次。保留为默认稳定模板的候选，不能把本次差异写成统计显著的自动推荐收益。
- OpenCode GLM：B 的输出更多、耗时更长，输入几乎没有减少；已观测到少量缓存读取，但不足以抵消输出增长。本批不切换 GLM 的默认提示方式。
- Codex 未报告费用。OpenCode 输出的 `step_finish.cost` 在这些样本中为 0，但该字段会混用 Provider 报价和本地价格表估算，CLI 输出没有保留来源与费率版本；AgentMesh 不把它记为已核验成本估算，真实账单未知，不能解释为免费。未计算美元节省。
- 所有调用均为 fresh，未验证原生会话续接。不能将本记录解释为 C/D 或自动推荐收益。

## 证据

- 原始结果：[real-batch-20261219.jsonl](real-batch-20261219.jsonl)
- 聚合结果：[real-batch-20261219-summary.json](real-batch-20261219-summary.json)
- 人工质量裁决：[real-batch-20261219-adjudication.json](real-batch-20261219-adjudication.json)
- 本批不执行全量回归；最终检查留给 P6.Z。
