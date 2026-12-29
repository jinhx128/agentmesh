import { FloatingIndicator, List, Stack, Tabs, Text, Title } from "@mantine/core";
import { useCallback, useState, type ReactElement } from "react";

type ManualSectionId = "overview" | "quickstart" | "team" | "records" | "operations";

interface ManualSection {
  id: ManualSectionId;
  label: string;
  title: string;
  items: Array<{ title: string; body: string; details: string[] }>;
}

export const MANUAL_SECTIONS: ManualSection[] = [
  {
    id: "overview",
    label: "入门",
    title: "认识 AgentMesh",
    items: [
      {
        title: "认识界面与核心概念",
        body: "左侧按工作空间查找会话，中间是用户和全部成员的统一消息流，右侧查看文件或 Git 变更。",
        details: [
          "顶栏有两个整页入口：运行记录、设置与使用手册（内含「使用手册」标签）。进入整页视图时右侧文件面板自动收起，返回会话时恢复之前的展开状态。",
          "窗口较窄时，列表与详情自动切换为单栏显示。",
          "工作空间是本地目录和权限范围；会话是一项具体需求；成员是会话内的稳定身份。单人是 1 人会话，团队是 2–5 人会话。",
          "Call 是一次 Agent 调用，Run 是分阶段的工作流运行，详见「运行记录」。",
        ],
      },
      {
        title: "安装与升级",
        body: "在「设置 → 关于 → AgentMesh CLI」查看每份安装的来源、版本和路径。「当前生效」表示新登录终端实际使用的版本。",
        details: [
          "Codex、Claude Code、Antigravity、OpenCode 等 provider CLI 需要单独安装并登录；登录态由各自 CLI 管理，AgentMesh 不保存。",
          "App 内置 CLI 随桌面应用升级，由桌面应用管理，不在设置中单独卸载；npm 版本可以单独更新或卸载。点击「设为默认」会切换 ~/.local/bin/agentmesh 的目标，验证失败会恢复原入口。请在新终端确认，正在运行的任务不受影响。桌面应用和 AgentMesh CLI 卡片右上角的刷新按钮分别检查桌面更新与 CLI 状态。",
          "应用内更新只更新 Desktop；npm 安装的 CLI 仍需单独升级。",
          "Desktop 内置 app-managed runtime；Desktop、CLI、SDK 和外部客户端 Skill 通过认证接口连接同一份本机共享 runtime（共享服务）。",
          "工具权限是协作与文件访问边界，不等于完整 OS 沙箱；高敏感材料应另开会话。",
        ],
      },
      {
        title: "首次启动",
        body: "启动页显示「正在启动 AgentMesh」，进入主界面后即可开始工作。",
        details: [
          "启动失败或超过 30 秒未就绪时，应用会自动退出并重试，处理方式见「退出、删除与恢复」。",
          "启动成功后可随时关闭窗口或重新打开，不会重复创建会话或运行记录。",
        ],
      },
    ],
  },
  {
    id: "quickstart",
    label: "会话与消息",
    title: "从创建会话到发送消息",
    items: [
      {
        title: "创建会话",
        body: "打开工作空间，选择 1–5 位成员，无需选择单人或团队类型；第一位成员自动成为主 Agent，也可手动指定。",
        details: [
          "每位成员分别选择 CLI 工具、模型和思考强度；工具固定到成员身份，模型与强度可在之后调整。",
          "会话标题先取第一条消息的首行；主 Agent 第一次回复时会给出更短的摘要标题。",
          "新建会话里不能直接移除主 Agent；要换人，先把其他成员设为主 Agent，再移除原成员。",
          "成员和会话可以分别设置文件权限：只读、可写工作区或完全访问。",
          "新会话不会继承其他会话的成员 provider 私有记忆；历史、附件和文件权限分别授予。",
        ],
      },
      {
        title: "发送消息与定向成员",
        body: "消息直接进入成员队列，无需选择类型或创建任务卡；`@` 定向成员，slash 命令与按钮使用同一权限和持久回执。",
        details: [
          "接受消息不等于成员已经开始执行；回复、失败和交付结果都会进入同一时间流。",
          "输入 `@` 选择成员，输入 `/` 查看可用控制；在输入法中组合文字时不会误触命令。",
          "打开会话默认选中所有成员；手动清空或只选主 Agent 时由主 Agent 接收。",
          "团队会话的分派与协调规则见「团队协作」；需要回查某次执行时打开「运行记录」。",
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
          "上传中断后可以重试，重新选择同一文件可以续传。",
          "上传成功并有权限配置后才关联消息；源文件不会因上传副本被自动修改。",
          "被撤销或收窄权限的成员不能继续预览、下载、引用或通过受控工具访问该附件。",
        ],
      },
      {
        title: "文件面板与 Git",
        body: "文件面板跟随会话实际执行目录；Git 仓库分别列出状态和 diff。",
        details: [
          "仅扫描工作空间根和直接子目录中的 Git 仓库，较深仓库需另选父目录。",
          "Git 可创建隔离 worktree，预览成果后由用户显式确认再应用到目标分支。",
          "退出应用会保留会话文件。永久删除会话会清理其受管工作树和运行数据，源项目文件保留；non-Git 工作空间不提供内容快照或回滚。",
        ],
      },
    ],
  },
  {
    id: "team",
    label: "团队协作",
    title: "多人会话与协调",
    items: [
      {
        title: "创建团队会话",
        body: "添加 2–5 位成员即可创建团队会话；只添加 1 位成员时是单人会话。",
        details: [
          "新建团队会话始终由主 Agent 全程协调，每条消息先由主 Agent 处理并分工；只 @ 一位非主成员时，由该成员直接回答。",
          "第一位成员默认是主 Agent，创建时也可指定其他成员。",
          "各成员使用自己的工具会话，不共享其他成员或 provider 的私有记忆。",
        ],
      },
      {
        title: "添加成员",
        body: "会话顶部的「添加成员」可以随时添加新成员加入。",
        details: [
          "添加时可以勾选要共享给新成员的聊天记录；未勾选的记录新成员看不到，也不会获得旧文件权限。",
          "新成员使用自己的工具会话，不会继承其他成员的私有记忆。",
          "完全访问会先提示确认；添加后仍可随时收窄或撤销该成员的文件权限。",
        ],
      },
      {
        title: "谁来接收和协调",
        body: "新建团队会话由主 Agent 固定协调；只 @ 一位非主成员时，由该成员直接回答。",
        details: [
          "任意多成员消息先由主 Agent 分工、汇总并补齐结果。",
          "只 @ 一位非主成员：直接发给该成员处理，不经过主 Agent。",
          "选中多位成员（含主 Agent）或 @所有人：由主 Agent 协调。",
          "选中多位其他成员：仍由主 Agent 协调并分派。",
          "开启自主组队后，主 Agent 单轮最多涉及 4 位成员（不含自己）；超出上限的候选会记录为未参与。",
          "打开会话默认选中所有成员；清空选择时由主 Agent 接收。想长期换协调人，请更换主 Agent。",
        ],
      },
      {
        title: "成员设置与主 Agent",
        body: "点击成员头像打开「成员设置」，管理模型、权限和主 Agent 身份。",
        details: [
          "可以把任意成员设为主 Agent，但需先完成或取消当前会话的全部请求；进行中的请求会阻止切换。",
          "修改模型或思考强度在下一个安全回合生效，默认沿用当前工具会话；只有原工具会话无法继续时，才会询问是否新建工具会话（旧工具会话里的私有记忆不会带入，聊天记录保留）。",
        ],
      },
      {
        title: "管理请求",
        body: "每条消息的原请求旁可以暂停、继续或取消，并显示调用与时长预算。",
        details: [
          "默认每条请求最多 8 次调用、累计 5 分钟；额度用尽后可明确增加，未用完的额度不会自动延长。",
          "请求等待补充时，在原消息旁继续输入；补充仍属于原请求，保留原工具会话和队列位置。",
          "结果未核实且进程已确认退出时，可在原消息旁结束整条请求；保留结果与证据，不再生成主汇总。",
          "服务重启后的队列恢复方式见「退出、删除与恢复」。",
        ],
      },
    ],
  },
  {
    id: "records",
    label: "运行记录",
    title: "Call、Run 与产物",
    items: [
      {
        title: "打开、筛选与搜索",
        body: "顶栏「运行记录」汇总所有已登记工作空间的新版与历史 Call / Run。",
        details: [
          "列表显示类型、标题、工作空间、Agent、状态和时间；点击一行在右侧打开详情。",
          "可按「全部 / Call / Run」过滤，并按标题、工作空间、Agent 或 ID 搜索。",
          "列表分页展示，每页可选 50、100 或 200 条，用「上一页 / 下一页」翻页。",
          "有会话正在执行时，运行记录入口会暂时禁用，避免打断正在进行的操作。",
          "选中记录后，用顶部工具栏的详情图标收起或展开详情栏；拖动分隔条调整宽度，双击恢复默认。",
          "窗口较窄时只显示列表或详情，返回列表可重新选择记录。",
          "运行记录只展示本机已登记工作空间的数据，不跨机器同步。",
        ],
      },
      {
        title: "查看 Call 详情",
        body: "Call 是一次 Agent 调用；详情集中展示这次调用的输入、输出和结果。",
        details: [
          "基本信息包括标题、Call ID、用途、Agent、Adapter、模型、状态和开始/完成时间。",
          "结果显示耗时、退出码、错误类型、结果处理状态、Prompt 来源和执行目录。",
          "资源信息包括 Token 用量、对比组和关联的 Run / Call / 文件。未知用量显示未知；Run 存在未计量尝试时显示部分覆盖，不把已知小计当作完整总量。",
          "Prompt 和 Output 按 Markdown 渲染，stderr 以代码块显示；内容过长时标注「已截断」。",
          "记录带告警时在详情中提示；有会话关联时可直接打开关联会话。",
        ],
      },
      {
        title: "查看 Run 详情与产物",
        body: "Run 是由多个阶段组成的工作流运行；详情展示阶段状态、产物和执行流水。",
        details: [
          "基本信息包括运行状态、Run ID、工作流、当前阶段、阶段进度和创建/更新时间。",
          "每个阶段显示状态、耗时、分配的 Agent 和尝试次数。",
          "产物列表可点选预览：Markdown 按 Markdown 渲染，其他类型按代码块显示。",
          "历史 Run 和新版 Run 都能查看产物；产物位于运行目录之外时提示从磁盘查看。",
          "事件流水按时间倒序展示阶段开始、完成、产物写入等关键动作。",
        ],
      },
      {
        title: "删除运行记录",
        body: "运行记录支持单条删除，删除会同时移除记录和对应产物。",
        details: [
          "点击记录行右侧的删除按钮，在确认框中确认。",
          "删除无法恢复；正在运行的记录会被拒绝删除。",
        ],
      },
    ],
  },
  {
    id: "operations",
    label: "退出、删除与恢复",
    title: "退出、删除与恢复",
    items: [
      {
        title: "关闭窗口、退出与停止",
        body: "点击窗口关闭按钮、按 ⌘Q 或从 Dock 选择「退出」时，有会话正在进行会先确认；确认后暂停这些会话再退出，CLI 的 call / run 继续执行。",
        details: [
          "没有会话在进行时直接退出。退出暂停的会话保留队列，下次打开后点「继续」。",
          "退出不影响 CLI 的 call / run。没有进行中的工作和待核对结果时，后台服务会在约 3 秒空闲确认后自动停止；有工作则继续执行，完成后无工作且空闲 5 分钟自动退出。",
          "需要停止时，在「运行记录 → 恢复中心 → 后台服务」选择「停止后台服务并退出」，或在终端运行 agentmesh service stop；停止会取消 CLI 的 call / run 和正在执行的会话。",
          "从桌面入口停止时，会先显示本机进行中和待核对的工作并要求确认；agentmesh service stop 直接停止，不预览。",
          "桌面入口无法确认服务已停止时，应用保持打开并提示核对后台状态；若期间又选择了退出，应用会照常退出，后台服务的状态需重开后核对。",
          "重新打开 Desktop 会重新发现可用 runtime；需要时先核对未完成调用。",
          "「后台服务」卡片显示服务版本、数据版本和启动它的程序路径。若后台服务由其他版本启动，应用会打开提示页，可一键停止旧服务并重试；停止会取消 CLI 的 call / run 和正在执行的会话。",
        ],
      },
      {
        title: "启动失败与自动重试",
        body: "启动页使用中文提示；启动失败或超过 30 秒未就绪时，应用自动退出并重试。",
        details: [
          "重试间隔从 1 秒逐步增加到 30 秒，连续失败不会无限缩短，也不会重置本机数据。",
          "日志位于 `~/Library/Logs/dev.agentmesh.studio/sidecar.log`，可用于排查端口、权限或 runtime 冲突。",
          "反复失败时先退出应用，检查是否有遗留进程占用本机端口，再重新打开。",
        ],
      },
      {
        title: "重启或失败后继续",
        body: "服务重启、启动失败或窗口重开之后，按下面的顺序核对未完成的工作。",
        details: [
          "服务重启后已有队列冻结，需要显式继续；新发送不会顺带解冻旧队列。",
          "已知未启动的失败可以显式重试；已执行但结果未知时先核对执行证据，不能自动重放。",
          "结果未核实且进程已确认退出时，可在原消息旁结束整条请求，保留结果与证据。",
          "重新打开 Desktop 会重新发现可用 runtime；需要时先核对未完成调用和成员状态。",
        ],
      },
      {
        title: "三种删除的区别",
        body: "会话、运行记录和工作空间是三种不同的删除对象，影响范围不同。",
        details: [
          "删除会话：移除该会话的消息、附件和受管工作树，源项目文件保留。",
          "删除运行记录：移除记录和产物，删除后无法恢复；不影响会话与源项目文件。",
          "移除工作空间：只从列表移除，不删除目录和已有数据。",
        ],
      },
      {
        title: "数据位置、备份与旧数据",
        body: "新版会话、Call/Run、正文、附件和运行产物保存在本机；默认根目录为 `~/.local/share/agentmesh`。",
        details: [
          "设置绝对路径 `AGENTMESH_HOME` 可隔离一次安装演练；`AGENTMESH_RUNTIME_DIRECTORY` 可覆盖 runtime 发现目录。",
          "备份覆盖新会话索引和已确认活动记录；未完成或结果未知的执行不能被自动释放或重放。",
          "新版不导入旧 Room 的调度历史，也不会自动删除任何旧数据；已登记工作空间的历史 Call / Run 可在运行记录中查看并手动删除。",
          "旧会话和 provider 私有历史不会自动迁移；需要保留时请自行备份。",
          "旧 `rooms` 命令已移除，返回退出码 2 / REMOVED_COMMAND；旧 Room 调度不再恢复。",
        ],
      },
    ],
  },
];

export function ManualView({ embedded = false }: { embedded?: boolean } = {}): ReactElement {
  const [selectedSectionId, setSelectedSectionId] = useState<ManualSectionId>("overview");
  const [listNode, setListNode] = useState<HTMLDivElement | null>(null);
  const [tabNodes, setTabNodes] = useState<Partial<Record<ManualSectionId, HTMLButtonElement | null>>>({});
  const setTabNode = useCallback((id: ManualSectionId, node: HTMLButtonElement | null) => {
    setTabNodes(current => current[id] === node ? current : { ...current, [id]: node });
  }, []);
  const tabs = (<Tabs className={`manual-section-tabs settings-section-tabs${embedded ? " manual-embedded" : ""}`} value={selectedSectionId} onChange={value => setSelectedSectionId(isManualSection(value) ? value : "overview")} keepMounted={false}>
      <Tabs.List ref={setListNode} aria-label="手册章节" className="settings-tab-list">
        <FloatingIndicator target={tabNodes[selectedSectionId] ?? null} parent={listNode} transitionDuration={200} className="settings-tab-indicator"/>
        {MANUAL_SECTIONS.map(section => <ManualTab value={section.id} label={section.label} onNode={setTabNode} key={section.id}/>) }
      </Tabs.List>
      <div className="settings-body-page settings-manual-page" data-studio-section="react-manual">
        {MANUAL_SECTIONS.map(section => (
          <Tabs.Panel value={section.id} key={section.id}>
            <section className="settings-manual-section">
              {section.items.map(item => (
                <article className="settings-card settings-manual-card settings-manual-item" key={`${section.id}:${item.title}`}>
                  <Title order={4} size="h5" mb={4}>{item.title}</Title>
                  <Text size="sm" mb="sm">{item.body}</Text>
                  <List size="sm">{item.details.map(detail => <List.Item key={detail}>{detail}</List.Item>)}</List>
                </article>
              ))}
            </section>
          </Tabs.Panel>
        ))}
      </div>
    </Tabs>);
  if (embedded)
    return tabs;
  return (<Stack className="workspace-settings-page" gap="md">
    <div className="workspace-settings-heading"><Title order={1}>使用手册</Title><Text size="sm" c="dimmed">工作空间、会话与团队、运行记录、退出与恢复的使用说明。</Text></div>
    {tabs}
  </Stack>);
}

function ManualTab({ value, label, onNode }: { value: ManualSectionId; label: string; onNode: (id: ManualSectionId, node: HTMLButtonElement | null) => void }): ReactElement {
  const ref = useCallback((node: HTMLButtonElement | null) => onNode(value, node), [onNode, value]);
  return <Tabs.Tab value={value} id={`definition-tab-${value}`} ref={ref}>{label}</Tabs.Tab>;
}

function isManualSection(value: string | null): value is ManualSectionId {
  return MANUAL_SECTIONS.some(section => section.id === value);
}
