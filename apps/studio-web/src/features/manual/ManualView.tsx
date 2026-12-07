import { Badge, Card, Group, List, Paper, Stack, Tabs, Text, Title } from "@mantine/core";
import { useState, type ReactElement } from "react";

type ManualSectionId = "overview" | "setup" | "quickstart" | "rooms" | "concepts" | "operations" | "architecture";

interface ManualSection {
  id: ManualSectionId;
  label: string;
  title: string;
  items: Array<{ title: string; body: string; details: string[] }>;
}

export const MANUAL_SECTIONS: ManualSection[] = [
  {
    id: "overview",
    label: "概览",
    title: "独立工作空间客户端",
    items: [
      {
        title: "从工作空间到交付",
        body: "选中本地目录后，可以直接新建单人或团队会话，交办任务、切换主 Agent、查看成员回复和交付结果。",
        details: [
          "左侧按工作空间分组会话，不再按日期分组。",
          "中间是用户和全部成员的统一消息流；顶部成员条用于成员管理，不创建单聊副本。",
          "右侧可收起文件或 Git 变更面板；非 Git 工作空间直接浏览文件，不制造 diff。",
          "Codex、Claude、Antigravity、OpenCode 等 provider 仍由各自 CLI 管理登录态和模型权限。",
        ],
      },
      {
        title: "入口与共享 runtime",
        body: "Desktop、CLI、SDK 和外部客户端 Skill 是可选入口，它们通过认证代理连接共享 runtime。",
        details: [
          "Desktop 内置 app-managed runtime，不要求另装全局 AgentMesh CLI。",
          "关闭窗口只断开界面，后台工作继续；关闭窗口或选择「退出」会显示正在进行的工作。点「取消」可回到会话，点「停止并退出」会停止本机共享服务。",
          "CLI 和 SDK 可在没有 GUI 时打开工作空间、创建会话、发送消息、读取事件和检查 Call/Run。",
          "公共 SDK 目标 `@jinhx128/agentmesh-sdk` 只连接已运行服务，不启动服务或复制 provider 凭据。",
        ],
      },
    ],
  },
  {
    id: "setup",
    label: "安装",
    title: "安装与升级",
    items: [
      {
        title: "发布版与开发版",
        body: "发布版和当前源码构建必须分别验证；应用内更新不会自动替换 PATH 中的 CLI。",
        details: [
          "Desktop 从独立 App 安装渠道更新，CLI 使用 npm tarball；两者版本不匹配时拒绝连接，而不是猜测兼容。",
          "开发版先串行执行 Node 与前端构建，再准备 sidecar；不要并行运行会删除 `dist-node` 的构建。",
          "安装演练使用独立 App 副本、临时 npm prefix 和新 `AGENTMESH_HOME`，不覆盖正式应用、全局 CLI 或用户数据。",
          "provider CLI 的安装和登录需单独完成；AgentMesh doctor 只检查可用性和鉴权结果。",
        ],
      },
      {
        title: "数据位置",
        body: "新版会话、Call/Run、正文和附件写入 client-v1 authority，runtime 发现记录写入 runtime-v1。",
        details: [
          "默认根目录为 `~/.local/share/agentmesh`；设置绝对路径 `AGENTMESH_HOME` 可隔离一次安装演练。",
          "显式 `AGENTMESH_RUNTIME_DIRECTORY` 仍可覆盖 runtime 发现目录。",
          "备份覆盖新会话索引和已确认活动记录；prepared、starting、unknown 或活动执行不能被自动释放或重放。",
        ],
      },
    ],
  },
  {
    id: "quickstart",
    label: "开始使用",
    title: "从打开目录到发送消息",
    items: [
      {
        title: "创建会话",
        body: "打开工作空间，通过成员标签选择工具和模型；新会话配置 1–5 位成员，无需选择单人或团队类型。",
        details: [
          "第一位成员自动成为主 Agent，也可手动切换。",
          "工具固定到成员身份；模型与思考强度可在下一个安全回合更新。",
          "新会话不会继承其他会话的成员 provider 私有记忆；历史、附件和文件权限分别授予。",
        ],
      },
      {
        title: "发送消息与定向成员",
        body: "消息直接进入成员队列，无需选择类型或创建任务卡；`@` 定向成员，slash 命令与按钮使用同一权限和持久回执。",
        details: [
          "新团队会话默认开启主 Agent 全程协调。关闭后，一条消息只 @ 一位成员就直接发给对方；同一条消息选多位其他成员时，由最先 @ 或最先选中的成员协调。发送前可在“成员”菜单改选本轮协调人，不会切换会话主 Agent。",
          "打开会话时默认选中所有成员。手动清空或只选主 Agent 时，由主 Agent 接收。同时选中主 Agent 和其他成员，或 @所有人，由主 Agent 分工和汇总。切换开关只影响之后发送的消息。",
          "先完成或取消当前会话的全部请求并核对退出，才可切换主 Agent；切换不改投旧消息，下一次回复补齐可见记录。",
          "输入 `@` 选择成员，输入 `/` 查看可用控制；在输入法中组合文字时不会误触命令。",
          "所有成员、交接、结果和失败进入同一时间流，不默认拆成私聊。",
        ],
      },
      {
        title: "修改最后一条消息",
        body: "消息旁点击“修改消息”，在底部调整正文、成员或附件；普通输入草稿会单独保留。",
        details: [
          "点击修改不会停止工作，提交后才停止原请求及分工，确认退出后沿原工具会话发送修正版。",
          "排队消息尽量保留原位置；已执行的消息和回复保留在可展开的旧版本中，文件变更不会回退。",
          "结果未知或版本冲突时保留草稿；未收到回执时使用“核对提交结果”，避免重复发送。",
        ],
      },
      {
        title: "发送文件",
        body: "选择或拖入文件会上传到会话私有副本；发送前可按成员设置只读或可编辑权限。",
        details: [
          "上传分块支持偏移校验、失败重试和重启后重新选择同一文件续传。",
          "上传成功并有权限配置后才关联消息；源文件不会因上传副本被自动修改。",
          "被撤销或收窄权限的成员不能继续预览、下载、引用或通过受控工具访问该附件。",
        ],
      },
    ],
  },
  {
    id: "rooms",
    label: "协作",
    title: "团队协作与交付",
    items: [
      {
        title: "成员协作",
        body: "成员直接处理收到的消息，按需委派或复核；执行回执关联原请求，用户可在消息旁暂停、继续或取消。",
        details: [
          "开启全程协调时，由主 Agent 协调。关闭时，单个 @ 直接交该成员；多人中包含主 Agent 时由主 Agent 协调，否则由首位或手动指定的成员分工和汇总。",
          "协调请求只有冻结主 Agent 能分工，子成员不能另起委派；同成员 FIFO，不同成员在同一请求预算内并行，等待分工时主 Agent 保留本根队首。",
          "授权版本和执行身份限制迟到动作；已接收的原消息不做隐式重投。",
          "主 Agent 实际回复时才增量补齐获准的公开消息与结果，不因单独 @ 其他成员多跑一轮；每回合有总量与因果边界。",
          "请求等待你补充时，在原消息旁输入文字后继续；补充仍属于原请求，保留原工具会话与队列位置。",
          "结果未核实且进程已确认退出时，可在原请求旁结束整条请求；保留结果与证据，不再生成主汇总，未确认退出时禁用。",
        ],
      },
      {
        title: "文件与 Git",
        body: "文件面板跟随会话实际 execution root；Git 仓库分别列出状态和 diff。",
        details: [
          "仅扫描工作空间根和直接子目录中的 Git 仓库，较深仓库需另选父目录。",
          "Git 可创建隔离 worktree，预览成果后由用户显式确认再应用到目标分支。",
          "退出应用会保留会话文件。永久删除会话会清理其受管工作树和运行数据，源项目文件保留。non-Git 工作空间不提供内容快照或回滚。",
        ],
      },
    ],
  },
  {
    id: "concepts",
    label: "对象",
    title: "核心对象与边界",
    items: [
      {
        title: "Workspace、Conversation、Participant",
        body: "工作空间只标识目录和权限范围；会话是具体需求；成员是会话内稳定身份。",
        details: [
          "不存在全局 Team 或 TeamTemplate；单人是 1 人会话，团队是同一引擎下的多人会话。",
          "同一工具或模型可在不同成员或会话中复用，但 provider native session 不共享。",
          "各成员独立排队、逐条回复，不合并消息；不同成员可同时处理各自请求。",
        ],
      },
      {
        title: "消息执行、Run 与 Call",
        body: "执行回执关联原消息，记录工具、成员协作和预算。普通消息不建立WorkItem/Task，Run和Call仍可独立运行。",
        details: [
          "持久队列在同一事务内保存接收和回执；接受消息不等于成员已经执行。",
          "默认每条请求最多8次调用、累计5分钟；原消息旁可暂停、继续、取消，额度用尽后需明确增加额度。",
          "服务重启后已有队列冻结，必须用当前 revision 显式 resume；新 CLI 启动或新发送不会顺带解冻。",
          "已知未启动失败可显式重试；退出或副作用未知时保留 owner 和证据，不能自动重放。",
        ],
      },
    ],
  },
  {
    id: "operations",
    label: "恢复与限制",
    title: "恢复、兼容与已知限制",
    items: [
      {
        title: "关闭、退出与停止",
        body: "点击窗口关闭按钮、按 ⌘Q 或从 Dock 选择「退出」，都会打开退出确认。",
        details: [
          "退出确认会自动显示本机工作状态。点击「停止并退出」会停止共享服务，影响其他窗口和 CLI 正在执行的工作。",
          "若无法确认服务已停止，应用会保持打开并提示核对后台状态。",
          "重新打开 Desktop 会重新发现可用 runtime；需要时先核对 owner、成员绑定和未完成调用。",
        ],
      },
      {
        title: "旧数据与发布边界",
        body: "新版不导入旧 Room、Call、Run 或 provider 私有历史，也不会自动删除旧数据。",
        details: [
          "`rooms` 命令返回退出码 2 / REMOVED_COMMAND；不要恢复旧 Room 调度来隐藏新版缺页。",
          "SDK 构建和安装通过不等于已经公开发布；发布、签名、公证和正式替换仍需单独授权。",
          "工具权限是协作与文件访问边界，不等于完整 OS 沙箱；高敏感材料应另开会话。",
        ],
      },
    ],
  },
  {
    id: "architecture",
    label: "架构",
    title: "当前本地架构",
    items: [
      {
        title: "认证共享 runtime",
        body: "Desktop、CLI 与 SDK 只通过 loopback 认证接口访问同一 runtime；界面不复制业务状态。",
        details: [
          "每个响应校验 instance、epoch、protocol 和 data version，替换 owner 后必须重新发现。",
          "会话与工作对象通过 runtime 事务写入；文件与附件请求复验 workspace、execution root 和 participant 权限。",
          "provider 在独立进程组执行；停止和 unknown 处理以持久许可与退出证据为依据。",
        ],
      },
    ],
  },
];

export function ManualView(): ReactElement {
  const [selectedSectionId, setSelectedSectionId] = useState<ManualSectionId>("overview");
  return (<Stack className="workspace-settings-page" gap="md">
    <div className="workspace-settings-heading"><Title order={1}>使用手册</Title><Text size="sm" c="dimmed">工作空间、会话、协作和交付的使用说明。</Text></div>
    <Tabs className="manual-section-tabs settings-section-tabs" value={selectedSectionId} onChange={value => setSelectedSectionId(isManualSection(value) ? value : "overview")} keepMounted={false}>
      <Tabs.List aria-label="手册章节" grow>
        {MANUAL_SECTIONS.map(section => <Tabs.Tab value={section.id} id={`definition-tab-${section.id}`} key={section.id}>{section.label}</Tabs.Tab>)}
      </Tabs.List>
      <Paper component="section" className="studio-panel" data-studio-section="react-manual" withBorder radius="md" p="lg" mt="md">
        {MANUAL_SECTIONS.map(section => (
          <Tabs.Panel value={section.id} key={section.id}>
            <Stack gap="md">
              <Title order={3} size="h4">{section.title}</Title>
              {section.id === "architecture" ? <ArchitectureDiagram /> : null}
              {section.items.map(item => (
                <Card withBorder radius="md" p="md" key={`${section.id}:${item.title}`}>
                  <Title order={4} size="h5" mb={4}>{item.title}</Title>
                  <Text size="sm" mb="sm">{item.body}</Text>
                  <List size="sm">{item.details.map(detail => <List.Item key={detail}>{detail}</List.Item>)}</List>
                </Card>
              ))}
            </Stack>
          </Tabs.Panel>
        ))}
      </Paper>
    </Tabs>
  </Stack>);
}

function ArchitectureDiagram(): ReactElement {
  return (
    <Card className="manual-architecture-diagram" data-studio-section="manual-architecture-diagram" withBorder radius="md" p="md" aria-label="AgentMesh 架构拓扑">
      <Group justify="space-between" align="center" gap="sm" mb="md"><div><Title order={4} size="h5">架构拓扑</Title><Text size="sm" c="dimmed">认证客户端 → 共享 runtime → provider</Text></div><Badge variant="light">local-first · durable</Badge></Group>
      <Stack gap="xs">
        <Card withBorder p="sm"><Text fw={800}>入口</Text><Text size="sm">Desktop WKWebView · CLI · SDK · 外部客户端 Skill</Text></Card>
        <Card withBorder p="sm"><Text fw={800}>认证 App Server / runtime</Text><Text size="sm">工作空间 · 会话事务 · 队列 · 文件与 Git · Call/Run · 恢复中心</Text></Card>
        <Card withBorder p="sm"><Text fw={800}>Provider CLI</Text><Text size="sm">Codex · Claude · Antigravity · OpenCode · 自定义 command</Text></Card>
        <Card withBorder p="sm"><Text fw={800}>本机数据</Text><Text size="sm">client-v1 authority · runtime-v1 discovery · 用户选择的工作空间</Text></Card>
      </Stack>
    </Card>
  );
}

function isManualSection(value: string | null): value is ManualSectionId {
  return MANUAL_SECTIONS.some(section => section.id === value);
}
