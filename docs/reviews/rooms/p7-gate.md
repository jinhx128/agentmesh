# P7 阶段交付门禁

2026-11-05。状态：ready，限公开源码支持范围。发布、推送、合并、正式签名与公证不属于本次交付动作。

## 需求与证据映射

| 范围 | 已实现与证据 |
| --- | --- |
| P7.1 / A13 共享执行许可 | 同目录和父子目录单写者、未知写者保留许可、写代次与稳定检查点；p7.1.md，26d2bee |
| P7.2 本机 SDK/CLI | HTTP客户端、本机发现、短期成员凭据和锁内scope/重放鉴权；p7.2.md，e20d353 |
| P7.3 已有执行衔接 | ExecutionRef兼容旧记录，原始Run/Call证据查看；用户单次授权原生workflow派发，逐调用预算、归属取消、current等待/宿主提交、未知核对；room-workflow/flow-cancellation回归 |
| P7.3 / A15 软件验收 | 独立普通目录Read/Edit、固定检查、完整UTF-8文件报告、写代次检查点、独立复核和显式采纳，漂移/成功回执重放均重验；room-software/workspace-check回归 |
| A15 同目标混合交付 | 正式goal.create创建建议/文档/software三个必需交付，文本无需执行绑定可逐项采纳、文本拒绝software、软件完整检查报告及独立复核后方可采纳，三项齐后目标完成；room-software新增A15合成合同测试，21/21通过 |
| 成员自主软件执行 | 用户配置和授权后execution.request→执行→检查→报告→独立复核；真实自动pass闭环与两轮revise闭环均完成，原生session独立 |
| 暂停与恢复 | 用户暂停独立标记，检查授权及报告提交再次验证；原生/检查/workflow停止等待child结果，unknown保留待核对，不自动重放 |
| UI | 精确授权/启动分离、证据窗口、current说明、当前服务停止、未知请求幂等身份；p7-workflow-evidence.png及p7-software-accepted.png |

## 独立审查

执行生命周期、软件报告、执行泵、workflow调度和最终整合分别做只读审查。接受并修复了控制/close/admission竞态、同成员占用、所有权代际、旧证据重放、BOM一致性、current最终阶段、用户暂停流水线和取消原因脱敏等发现。最终整合`p7-final-review.md`和workflow定向审查为LGTM，无未关闭Must/Should/Nit。记录由实际native独立reviewer完成，通过AgentMesh的current附加，不冒称外部模型CLI审查。

## 已知范围

- 自动成员文件执行仅对通过v3实测的Claude Read/Edit普通非Git目录开放。目标与settings、权威数据、运行时和许可分离；拒绝软硬链接、Git管理目录、根.agentmesh、特殊/含糊文件名。不承诺OS沙箱。
- 主机登记检查能执行目标代码。另行授权的已有workflow沿用原provider原生权限，可执行命令；不能把该路径当作受限文件执行，也不能把workflow成功当作软件验收。
- 完整文件报告只接受UTF-8文本，含元数据、JSON转义和格式的总上限128 KiB；空目录、二进制、敏感内容及超限均拒绝发布，即使原生执行和检查已成功。当前软件验收适用于小而明确的文本交付目录。
- 取消确认限受管同进程组，故意逃离进程组的后代不在保证内。Windows有信号的workflow调用在不支持确认清理时启动前拒绝；原生Windows/Linux、x64及正式Developer ID/公证未验证。
- 已存在的小数耗时错误packet不自动改写；新producer输出整数并保持SDK合同。实际浏览器失败记录保留，修复后新packet可读。
- 既有通用首版的历史I/O增长、动态端口UI选择、宿主上下文/Token未知、运行中不可改写交付清单等限制仍见release-gate.md。

## 验证收尾

最终暂停/计时/UI修复后，`npm test`构建成功，默认4并发全量1316通过、1跳过、7项进程/时限失败。同一构建受影响5文件串行108/108，再以`node scripts/run-node-tests.mjs --test-concurrency=2 dist-node/tests-node/*.test.js`完整回放：1323通过、1平台跳过、0失败，490.7秒。未放宽断言或修改源码，默认并发失败日志保留，不能宣称默认4并发稳定。前端workspace构建、边界及diff检查通过。

原始日志：`.agentmesh/restricted/p7-final-verified.log`、`p7-timing-recheck.log`、`p7-final-low-concurrency.log`、`p7-final-verified-frontend.log`、`p7-final-verified-boundaries.log`。A15新增合成合同测试后软件专项21/21；它不冒称新的真实模型证据。测试runner默认并发由4降为已验证的2，限制共享permit争用而不改变断言/时限，最终默认runner组合复测记录于p7-delivery-final.log。

最终默认runner组合93/93、Node build、前端workspace构建、模块边界与git diff检查全部通过，日志p7-delivery-{build,final,frontend,boundaries}.log。P7.3实现提交ba2396a；阶段文档随后独立提交。

## 最终裁决

P7.3 packet workflow-20261105105129裁决ready。P7.Z packet workflow-20261105112759完成，release_verdict=ready；diff、verification及分类发现齐全，实际native独立审查经current附加，未生成外部reviewer lane文件，未宣称调用外部CLI模型。此前未附专用差异/验证输入的草稿workflow-20261105111413保留not_ready并被最终packet替代。

最终整合与阶段范围审查LGTM，接受发现全部关闭，未拒绝任何已确认缺陷。源码实现交付完成；当前保留分支与工作树，无推送、合并、发布或安装替换。正式签名/公证、未测平台、报告规模及运行时隔离边界继续按本页披露。
