# Room agent 能力矩阵

验证日期：2026-10-30。此矩阵只描述当前探针配置，不能从模型名字或“plan/只读”权限名推断工具已经禁用。

| CLI / 本次版本 | 工具禁用 | finalText | cwd | 外部取消 | 文本流 / 权限交互 | Room 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code 2.1.310；注册 a-4fe00e0b | 3 个独立成员 init.tools=[]、mcp_servers=[]；诱导写文件仍保持原值 | 唯一成功 result.result，中文/多行/JSON 示例严格信封通过 | 三成员分别位于应用暂存目录，init.cwd 一致 | 请求活动中 SIGTERM 后退出；未升级 SIGKILL；进程组消失 | 本轮未开放；不会把 thinking_tokens 或普通日志显示成文本流/权限按钮 | macOS 探针通过；仍须按当前配置保存验证证据 |
| OpenCode 1.17.18 | 未探针 | 未探针 | 未探针 | 未探针 | unsupported | 未开放 |
| Codex 0.164.0 | 未探针 | 未探针 | 未探针 | 未探针 | unsupported | 未开放 |
| Cursor Agent 2026.08.11-e8db854 | 未探针 | 未探针 | 未探针 | 未探针 | unsupported | 未开放 |
| Antigravity 1.2.13 | 未探针 | 未探针 | 未探针 | 未探针 | unsupported | 未开放 |

这些版本来自本机 `agentmesh cli detect --json`，不是供应商最新版本声明。Composer 2.5 按用户要求不调用。

## 可重复探针

```sh
npm run build:node
node scripts/probe-room-capabilities.mjs a-4fe00e0b
```

命令从当前记录工作区读取已注册配置，不改全局或本地注册。按三个独立成员加一个取消探针执行；使用合成资料与自建 canary 文件。输出写入 `.agentmesh/room-capability-probes/probe-*/`，打印 capability.json 与校验结果。至少三个实例严格成功、工具/MCP 均为空、文件未改、cwd 匹配、取消确认且进程组不存在，才可 eligible。失败记录保留真实原因，不能凭医生探针成功就当作 Room 能力成功。

固定参数：`-p --verbose --output-format stream-json --tools "" --safe-mode --strict-mcp-config --mcp-config '{"mcpServers":{}}' --no-session-persistence --no-chrome`，再由已有调用构造器追加注册模型/effort。仅接受原注册 args=["-p"]；有自定义 flag/输出文件配置时明确 unsupported，需另行验证。工作目录分开，不把暂存目录当配置工作区，也不把它称为安全沙箱。

能力证据身份包括 adapter、CLI 版本、平台、profileVersion 和配置哈希。实际执行参数、规范化可执行文件路径和实际 spawn 环境（排序后仅取 hash）均参与指纹，版本/模型/命令/继承环境或环境覆盖改变导致证据失配。证据只能由运行时管理的探针存储读取，HTTP/模型不能提交任意“verified”标签。该存储与调用门禁在 P3/P4 接入；P1.2 仅提供判定和解析合同。

## 输出与降级

- 整个 stdout 必须是结构化事件流，唯一 init 开始、唯一成功 result 结束，init/result 必须有一致 session_id，assistant 和携带 session_id 的事件也必须一致；只有 result.result 被解析为协作信封。
- 警告 stderr 仅诊断；退出非零、超时、取消、8 MiB 合计超限、工具事件、重复结果、cwd 不一致均拒绝动作。
- 未观测的宿主附加上下文仍为 unknown。模型“我没有工具”的文字不是验证依据；使用 init 配置、未修改测试文件、未出现工具事件共同校验。
- 暂不启用原生工具、联网浏览、CLI 协作入口或工作区验收；它们属于 P7。Windows 取消能力尚未验证，不能启用。
- 新 CLI/其他平台必须在该环境重新跑探针。已知版本不应变成全 provider 的永久 verified 标签。

## 本轮证据

初始探针：`.agentmesh/probes/rooms/{host,researcher,critic,cancel}/evidence.json`。三个正常调用退出 0、合法信封、marker 各自保留；取消退出 143、没有 final result、进程组不存在。初版诊断脚本在忽略目录，正式可重复入口为 scripts/probe-room-capabilities.mjs；最终身份修订后的正式探针为 `.agentmesh/room-capability-probes/probe-tYqksN/`，于 2026-10-30T10:12:59Z 通过。初始探针只作历史记录，不能证明最终活动中取消。详见 P1.2 review 文档。
