# OpenCode强度目录与创建错误反馈

2026-11-13。根`plan.md`为唯一任务状态来源。本次处理用户连续两张截图：OpenCode只显示工具默认、三成员创建返回笼统配置不可用。

## 定位事实

- 本机OpenCode v2.2.6的`api --standalone GET /api/model`与实际runtime认证GET均包含`zz-tokenhub/deepseek-flash`，启用且具备`low/medium/high/xhigh/max`五档；客户端额外的`none`表示工具默认。修复后相同本机目录读取仍包含这五档，脱敏结果`/tmp/am-catalog-feedback-live.json`，无模型调用。
- 原生试用App仍显示仅工具默认。`conversationReasoningEfforts`此前把非零退出、超时、无效JSON等异常静默变成全部`none`，启动目录随后由前端缓存；读取失败和真正没有可选档位无法区分。结合代码和当前后台成功/界面降级结果，可定位到该降级与缓存路径；没有初次扫描的日志，不能声称已确认当时具体是哪一种失败。
- 当前runtime的Antigravity目录GET返回空模型和读取失败诊断；独立、无提示词的ACP初始化成功，`session/new`约20.5秒后返回-32000 `Authentication required`，脱敏记录`/tmp/am-agy-rpc-diagnose.log`。默认环境`agy models`在15.5秒退出1，包含认证失败信息且未列出所选模型，脱敏摘要`/tmp/am-catalog-feedback-agy-native.json`。这是实际认证通路未就绪的证据，不能仅改文案后宣称登录已恢复。
- 原配置验证把任何空目录按模型缺失处理，抛`UNSUPPORTED_PROFILE`，使目录不可读/认证问题被误说成选错模型或强度；创建API还没指出失败成员。

原生只展开查看成员配置，保留三名成员、所选工具/模型/强度和输入草稿，恢复第三位成员后关闭配置；没有点击发送、保存、删除、邀请或更改登录。原错误提示因组件原有打开配置逻辑清除，不意味着创建已成功。

## 修复

1. 强度发现结果增加明确诊断，读取失败保留工具默认但显示刷新入口，不再同时声称模型未提供档位。继续按模型实际目录提供选项，保留原生`xhigh`等值，不增造固定强度列表。
2. 手动刷新出现诊断时保留最后成功的模型/强度选项并显示失败信息。首次启动仍只扫描一次，成员打开/订阅不触发重扫；只有显式刷新再次读取。
3. 空模型目录返回`PROFILE_UNAVAILABLE`，已确认的ACP认证错误只输出受控`PROVIDER_AUTH_REQUIRED`；任意provider输出不穿过API。已知目录缺少所选模型/强度仍按`UNSUPPORTED_PROFILE`拒绝，没有放宽执行或授权校验。
4. 创建失败返回0起始成员索引，前端API客户端仅保留0..31的整数索引，其他错误详情丢弃。界面用本地草稿名称指出成员，切到该配置并提供刷新；文字、附件和成员配置保留，没有自动登录或重发。

## 验证记录

Node构建严格串行。全部测试夹具使用本次临时目录/服务并清理，不接入真实模型或用户会话。

| 范围 | 命令/日志 | 结果 |
| --- | --- | --- |
| 初次红灯 | `npm run build:node`；`node --test --test-name-pattern 'failed OpenCode reasoning\|unreadable model catalog\|agy catalog authentication\|creation validates\|provider authentication errors\|creation feedback identifies' dist-node/tests-node/{conversation-tool-reasoning,conversation-provider-validation,conversation-antigravity,conversation-create-validation,conversation-errors-ui}.test.js` | 构建退出0，测试退出1，7项失败；`/tmp/am-catalog-feedback-red-build.log`、`red.log` |
| 缓存红灯 | 构建后`node --test --test-name-pattern 'degraded metadata' dist-node/tests-node/conversation-tool-catalog.test.js` | 构建退出0，测试退出1，1项失败；`/tmp/am-catalog-feedback-cache-red-build.log`、`cache-red.log` |
| 首轮修复组合 | `node --test dist-node/tests-node/{conversation-tool-reasoning,conversation-provider-validation,conversation-antigravity,conversation-create-validation,conversation-errors-ui,conversation-tool-catalog}.test.js` | 退出0，64/64；`/tmp/am-catalog-feedback-tests.log`，35.5秒 |
| 最终Node构建 | `npm run build:node` | 退出0；`/tmp/am-catalog-feedback-final2-build.log` |
| 最后受影响范围 | `node --test dist-node/tests-node/{conversation-errors-ui,conversation-tool-catalog,conversation-create-validation}.test.js` | 退出0，21/21；`/tmp/am-catalog-feedback-final-tests.log`，含索引边界/错误详情丢弃/首次失败渲染/刷新缓存和真实HTTP成员定位 |
| 既有API客户端 | `node --test --test-name-pattern 'Studio frontend API client owns\|Studio frontend bootstrap uses' dist-node/tests-node/studio.test.js` | 退出0，2/2；`/tmp/am-catalog-feedback-api-tests.log`，涵盖凭据脱敏与启动token/cookie合同 |
| Studio类型 | `npx tsc -p apps/studio-web/tsconfig.json --noEmit` | 退出0；`/tmp/am-catalog-feedback-final-types.log` |
| 最终前端 | `npm run build:studio-frontend` | 退出0；`/tmp/am-catalog-feedback-final-frontend.log` |
| 包边界 | `npm run check:boundaries` | 退出0；`/tmp/am-catalog-feedback-boundaries.log`；后续仅同包UI/断言变化，复用该证据 |
| 差异格式 | `git diff --check` | 退出0 |

组合之间重叠，不累加项数。最后UI/客户端补充后只复验受影响文件，未重新运行64项，更未跑全量。已有启动一次/不重复扫描、真实配置拒绝、受限鉴权/原生会话/取消/权限用例保持通过。未改变OpenCode的`provider/model#variant`调用格式和主协调路由。

## 自审与未完成项

核对受控错误码不会被误认为AgentMesh本地服务401；成员索引不包含provider原始输出或凭据。刷新只发起GET，不重发创建/首条消息；无效配置仍拒绝且不保存半个会话。缓存保留不绕过后端实时验证。

本次源码修复完成，按中文提交保存。实际Antigravity登录恢复、三成员创建与原生更新没有验收，不算通过；用户需要先完成CLI登录再刷新核对。试用App与正式App均未更新，无全量/付费外审/发布推送。回到原P7.Z等独立门禁前先核对该实际试用阻碍，不能以本次定向通过覆盖整体not_ready。

## 2026-11-14 用户授权的试用安装

用户明确暂缓agy，并要求安装。已把源码提交`5db3151`对应的既有通过构建产物更新到`/Users/zz/Applications/AgentMesh Workspace Client Verified.app`；包含此前尚未安装的P10协作与首条默认全员能力。Rust、依赖锁与app-server资源未变，复用既有验证，未重新构建或跑全量。

- 执行`node /tmp/am-catalog-update-20261114.mjs prepare`、`install`，均退出0；按资源摘要只更新frontend、desktop/src、cli、core、runtime、sdk六个目录。备份`/Users/zz/.local/share/agentmesh/app-backups/catalog-20261114-1794586685177`保留；暂存验证后清理。源/暂存/安装摘要一致，其他Resources保持，ad-hoc重签及严格签名校验通过。脚本在替换失败时恢复备份，不触及用户数据。
- 安装前试用App及默认runtime均未运行，OWNER不存在，没有停止其他运行实例。重开后`verify`退出0，认证status/impact响应身份匹配，epoch259、clients1、active0、unknown0；1份既有持久会话记录的成员、消息、附件摘要前后一致。安装证据`/tmp/am-catalog-update-20261114.json`。
- 原生窗口已打开，新会话页面正常加载；未发送消息、创建会话或保存成员配置，未遇系统权限弹窗。安装后认证GET复验OpenCode目录HTTP200，`zz-tokenhub/deepseek-flash`包含`none/low/medium/high/xhigh/max`且无读取失败诊断；退出0，证据`/tmp/am-catalog-update-opencode-20261114.json`。
- 正式App、全局CLI未修改，无发布、推送、外审或模型调用。agy认证恢复和真实三成员创建按用户要求暂缓，不计通过；P7.Z、P9.SYSTEM及真实触控板轻触等独立门禁仍保留。
