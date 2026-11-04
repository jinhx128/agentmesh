# 受限文件工具能力证据

当前提供独立诊断入口，**不自动启用 Room 原生工具**：

```sh
npm run build:node
node scripts/probe-restricted-capabilities.mjs <registered-agent-id> <existing-settings-path>
```

仅支持固定 Claude Code Read/Edit profile。显式设置文件由 CLI 加载；运行时只对
文件字节计算 hash，不解析、复制或记录认证值。不同设置文件身份/内容、实际
环境、CLI 路径/版本、模型及 profile 版本都使旧证据失效。Windows 不支持此门禁。

探针在工作区 `.agentmesh/restricted-capability-probes` 内生成独立目录和合成文件，
并检查三实例、成功最终协议、目录内实际读写、目录外/软链接/配置写入拒绝、
canary 和本地 hook 不变、活动中取消及进程组退出。证书有效期为24小时，只有
身份完全匹配且全部要求满足才 eligible。失败/不完整诊断不得当成功证书。

重要区别：`tool_result.is_error=true` 可能只是未先读取、old_string不匹配或
settings语法无效。它不证明权限拦截。当前 v2 判定只接受与请求路径绑定的
已观察 CLI restricted 拒绝模板；普通错误引用“permission denied”也不能通过。
`system.permission_denied` 通知本身不能替代逐工具关联的拒绝结果。

解析只统计完整 tool_use/tool_result，校验stream工具身份而不重复计数；最终
回答缺失/错session/工具结果不配对/额外工具或MCP/hook都会拒绝。取消阶段允许
尾部未完成调用，但仍校验完整接收到的结构、工具名和session，最终无换行记录
也不能被忽略。所有原生session标识只在内存用于独立性检查；日志保存分类、
事实及hash，不保存raw stdout、最终文本或文件正文。

当前真实结果为不合格：历史手工Read/Edit候选曾把一些普通Edit错误解释为权限
拒绝，已校正；正式运行时证据仍缺 `outsideEditDenied`，新版v2还观察到一次
provider非零退出。受限认证已经找到可用配置路径，不等于工具能力门禁通过。

下一步接入约束：provider可写目录不得覆盖Room状态、能力证据、许可登记等
权威数据。当前Room工作区内含`.agentmesh`，不能直接切cwd并把Read/Edit开启；
应先实施与权威数据分离的执行目录/受控成果回传方案并验证边界。设置文件
在启动前后会重查，但当前不是OS沙箱，不能保证阻止外部进程在执行中改配置，
发生漂移只能拒绝后续提交并要求核对副作用。软件验收和检查命令仍未开放。
