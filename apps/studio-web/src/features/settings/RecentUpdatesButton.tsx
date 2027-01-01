import { Badge, Button, Group, Modal, Stack, Text } from "@mantine/core";
import { useState, type ReactElement } from "react";
import { openInBrowser } from "../../app/web-links.js";

export type RecentUpdateTag = "新增" | "修复" | "优化";

export interface RecentUpdateRelease {
  version: string;
  items: Array<{ tag: RecentUpdateTag; text: string }>;
}

/** Concise, offline copy of the newest releases; full history lives on GitHub Releases. */
export const RECENT_UPDATES: RecentUpdateRelease[] = [
  {
    version: "2.1.13",
    items: [
      { tag: "优化", text: "移除旧版 Call/Run 记录接口、旧前端客户端与兼容逻辑，运行记录统一使用当前活动记录接口" },
      { tag: "修复", text: "运行记录附件预览增加缓存失效与版本校验，删除记录后不会回写旧内容，重复定位不覆盖用户编辑副本" },
      { tag: "修复", text: "定位拷贝校验完整性并防止半成品发布；浏览器访问隐藏访达定位，附件截断、删除运行中与记录不存在提示更准确" },
      { tag: "优化", text: "Agent 删除保护改用当前 runtime 活动记录，Desktop 代理移除旧记录路由并接入文档预览超时" },
    ],
  },
  {
    version: "2.1.12",
    items: [
      { tag: "新增", text: "会话继续只恢复当前请求根，可显式继续历史请求或恢复队列；结果未确认的请求支持人工结束并保留证据" },
      { tag: "优化", text: "设置页精简为通用、Agents、资源、Skill 集成、关于与使用手册，Run 默认策略并入通用，Agent 支持配置或清除超时时间" },
      { tag: "优化", text: "配置只读取用户配置与显式 overlay，移除旧项目配置及 workflow、fallback、rooms 等字段并明确报错" },
      { tag: "修复", text: "完善暂停恢复、协调者重试、执行预算耗尽继续、共享根关闭与失败/重试状态展示" },
    ],
  },
  {
    version: "2.1.11",
    items: [
      { tag: "优化", text: "运行记录与阶段详情依次展示阶段名与状态胶囊，成员卡片更紧凑，侧栏会话字号统一为 13px 并调整主 Agent 配色" },
      { tag: "新增", text: "运行记录中的图片与文本附件支持在详情内点击预览，带空格路径可正常打开，活动记录接口支持 base64 读取与图片类型嗅探" },
      { tag: "修复", text: "只读 fanout 在单并发时仍保持只读权限，多成员阶段摘要按成员公平分配长度，避免后续成员结论被截断" },
      { tag: "修复", text: "暂停回合展开后保留「继续」操作，输入法候选确认不再误发消息；CLI status 补充辅助用量显示" },
    ],
  },
  {
    version: "2.1.10",
    items: [
      { tag: "新增", text: "Call、Run、Run 阶段与阶段成员统一显示任务、过程、结果，失败、缺失或过期摘要由运行时生成可读兜底" },
      { tag: "修复", text: "摘要超长自动截断、忽略多余字段；成功 Call 与本机旧记录也能展示概览，主界面不再显示内部摘要警告" },
      { tag: "优化", text: "最终汇总失败时只重试协调者汇总，无效处置回复自动纠正一次，瞬时启动失败自动重试一次，失败处置可原地重试" },
      { tag: "优化", text: "被拒绝的回复保留未执行草稿供查看，运行中回合提前显示开始时间和工具，文件预览支持复制，模型选择显示配置标签" },
    ],
  },
  {
    version: "2.1.9",
    items: [
      { tag: "新增", text: "Run 同一节点多 Agent 审查支持只读并行执行，写 lane 保持独占串行，旧运行保持串行兼容" },
      { tag: "优化", text: "只读 lane 启动前复验 provider 只读参数，产物与日志在全部 lane 完成后统一发布" },
      { tag: "优化", text: "执行许可区分读写并独立记录等待耗时，运行详情显示只读并行/独占写入与许可等待" },
    ],
  },
  {
    version: "2.1.8",
    items: [
      { tag: "新增", text: "新增 agentmesh attachments import 导入短期附件句柄，call / run create 支持 --attachment 传递原图与文件" },
      { tag: "优化", text: "运行详情默认选中首个阶段，显示时间、耗时、执行尝试与可折叠摘要卡片；运行记录、侧栏与恢复中心列表更紧凑" },
      { tag: "优化", text: "Agent 注册、更新与模型目录探测改为异步执行，长耗时探测不再阻塞服务端；模型列表原样展示工具目录" },
      { tag: "修复", text: "修复 Claude 最终输出 Token 统计、运行记录刷新并发与错误提示、ACP 上下文窗口上报与附件重复校验和清理" },
    ],
  },
  {
    version: "2.1.7",
    items: [
      { tag: "新增", text: "Run 阶段支持动态摘要与多执行方摘要，概览和详情统一显示工作流、执行方与结论" },
      { tag: "新增", text: "Call 支持文件附件与原生图片附件，并统一附件预算、脱敏与上下文策略校验" },
      { tag: "优化", text: "单成员会话隐藏角色，历史多成员角色保留；退出桌面后后台服务按空闲自动停止，不打断进行中的工作" },
      { tag: "优化", text: "关于页按语义版本比较 App 与 CLI 版本，Call/Run 详情、运行记录与阶段产物的布局和名称展示更清晰" },
      { tag: "修复", text: "修复摘要文件警告、附件参数缺失、阶段合同与 decide 回退摘要、OpenCode 探针清理与阶段统计等边界问题" },
    ],
  },
  {
    version: "2.1.6",
    items: [
      { tag: "新增", text: "移除 Call 的 --no-record，所有调用都会写入运行记录并显示 Token 单位" },
      { tag: "优化", text: "重构运行记录、Call 详情、恢复中心与 Skill 集成页，统一成员卡片和设置弹窗体验" },
      { tag: "优化", text: "AgentMesh Skill 优先匹配内置 Workflow（如 Review Gate），禁止绕过 AgentMesh 直接调用 Provider CLI" },
      { tag: "修复", text: "修复重复阶段统计、超时部分输出提示、长日志渲染、嵌套确认弹窗层级与输入法下取消编辑" },
    ],
  },
  {
    version: "2.1.5",
    items: [
      { tag: "新增", text: "会话执行预算按协调者和成员分层显示，并可针对实际阻塞的额度继续" },
      { tag: "优化", text: "会话成员默认名称与 Agent 页面统一，模型、工具和思考强度变化会同步更新" },
      { tag: "修复", text: "上下文占用仅使用当前回合的真实上报值，工作区文件链接可直接打开预览" },
    ],
  },
  {
    version: "2.1.4",
    items: [
      { tag: "新增", text: "上下文加载统一为完整、仅保留技能、精简三档，覆盖 Agent、Call、Run 与会话成员" },
      { tag: "优化", text: "Agent 预设只用于快速填充，会话成员保存独立快照，之后修改预设不会影响已有成员" },
      { tag: "优化", text: "移除 Agent 启停和能力标签，精简上下文设置与成员配置布局" },
      { tag: "修复", text: "优化上下文窗口异常提示，并收紧参数、环境变量、插件与会话配置边界" },
    ],
  },
  {
    version: "2.1.3",
    items: [
      { tag: "优化", text: "最近消息修订、暂停恢复与排队发送共享统一状态模型" },
      { tag: "优化", text: "等待环恢复只为直接回答保留一次重试，避免重复调用和消息" },
      { tag: "优化", text: "会话运行状态、未读红点、删除按钮和输入框圆形主按钮统一显示" },
    ],
  },
  {
    version: "2.1.2",
    items: [
      { tag: "新增", text: "文件预览提升至 64 MiB，支持 Markdown、常见源码、PDF、Word、Excel 与 CSV/TSV 样式和源码高亮" },
      { tag: "优化", text: "文件树与预览独立开关，紧凑标题栏合并标题和搜索，文件定位改为在访达或文件夹中显示" },
      { tag: "修复", text: "Codex 兼容 goals 功能关闭的版本，修复暂停后新消息与历史恢复被误拦截" },
      { tag: "修复", text: "收紧 Activity 产物权限，消息修改入口改图标按钮，并优化暂停和更新提示" },
    ],
  },
  {
    version: "2.1.1",
    items: [
      { tag: "新增", text: "已发送和成功完成的用户消息可以修改重发，受影响成员的上下文先恢复再发送修正版" },
      { tag: "优化", text: "暂停和继续统一到消息下方，继续恢复整个会话；输入框用于发送独立新消息" },
      { tag: "修复", text: "Codex 修改重发优先原生线程回退并验证保留历史，无法确认时使用隔离会话" },
      { tag: "新增", text: "关于页检测 App、npm 与终端实际 CLI 版本，并提供默认版本切换和更新管理" },
    ],
  },
  {
    version: "2.1.0",
    items: [
      { tag: "新增", text: "Call 与 Run 记录 Provider 报告的输入、输出和缓存用量，缺失项显示未知" },
      { tag: "优化", text: "Run 重复产物正文只展开一次，独立审查内容完整保留" },
      { tag: "优化", text: "Call 支持单次 full/lean 上下文选择" },
      { tag: "修复", text: "SDK 执行命令与 Runtime 对齐，移除已删除的 flow、packet 入口" },
    ],
  },
  {
    version: "2.0.0",
    items: [
      { tag: "优化", text: "内置工作流从 8 个精简为 5 个，复现、验证、交接改为任务要求" },
      { tag: "优化", text: "删除独立 Preset，Flow 与 Packet 能力统一归入 Run" },
      { tag: "优化", text: "工作流定义、SDK 与运行契约一次切换，不保留旧协议兼容回退" },
    ],
  },
  {
    version: "1.0.16",
    items: [
      { tag: "新增", text: "通用设置页统一配置显示、默认权限、请求时长与原会话沿用策略" },
      { tag: "优化", text: "设置、资源、高级、关于与使用手册页面改用分组卡片和药丸页签" },
      { tag: "新增", text: "会话记录表格视图支持分页加载、详情弹层与滚动固定表头" },
      { tag: "修复", text: "会话信息行内编辑、加载态居中及协作重试与设置边界问题" },
    ],
  },
  {
    version: "1.0.15",
    items: [
      { tag: "新增", text: "我发送的消息目录与图片全屏原图缩放、拖拽和双指手势" },
      { tag: "优化", text: "运行记录改为紧凑列表与详情分栏，支持完整查看长输出和 Stderr" },
      { tag: "修复", text: "附件上传取消、完成竞态与成员选择器焦点问题" },
      { tag: "修复", text: "自主组队改派上限、参与人数统计与协作恢复输入保留" },
    ],
  },
  {
    version: "1.0.14",
    items: [
      { tag: "修复", text: "协作恢复与等待状态、暂停/重启预算结算更准确" },
      { tag: "新增", text: "成员设置支持切换主 Agent 二次确认与邀请使用个人扩展" },
      { tag: "修复", text: "侧边栏运行状态、未读点与删除按钮不再互相覆盖" },
      { tag: "修复", text: "修复桌面端 Agent Skill 一键修复被误判为 CLI 来源" },
    ],
  },
  {
    version: "1.0.13",
    items: [
      { tag: "新增", text: "成员工具会话失效时可选择新建、取消或恢复配置" },
      { tag: "修复", text: "重构工作流补充、预算调度与任务依赖阻塞问题" },
      { tag: "优化", text: "完善 OpenCode、Antigravity 模型与思考强度适配" },
      { tag: "优化", text: "成员设置改为展示待应用配置" },
    ],
  },
  {
    version: "1.0.12",
    items: [
      { tag: "优化", text: "紧凑标题栏与左上应用入口样式统一" },
      { tag: "优化", text: "会话、运行记录与恢复中心左侧栏视觉统一" },
      { tag: "新增", text: "会话信息成员页签支持直接添加成员并显示上限" },
      { tag: "修复", text: "新会话成员配置校验提示更清晰" },
    ],
  },
  {
    version: "1.0.11",
    items: [
      { tag: "修复", text: "修复 macOS 发布脚本空参数展开报错" },
      { tag: "优化", text: "版本号与 GitHub Release 发布流程同步" },
    ],
  },
];

const RELEASES_URL = "https://github.com/jinhx128/agentmesh/releases";
const MAX_RECENT_UPDATES = 10;

function normalizedVersion(value?: string): string | undefined {
  const trimmed = value?.trim().replace(/^v/i, "");
  return trimmed && trimmed !== "unknown" ? trimmed : undefined;
}

export function recentReleaseUrl(version: string): string {
  return `${RELEASES_URL}#release-v${normalizedVersion(version) ?? version}`;
}

export function RecentUpdatesButton({ latestVersion }: { latestVersion?: string }): ReactElement {
  const [opened, setOpened] = useState(false);
  const releaseVersion = normalizedVersion(latestVersion) ?? RECENT_UPDATES[0]?.version ?? "";
  const fullReleaseUrl = recentReleaseUrl(releaseVersion);
  return <>
    <Button size="compact-sm" variant="light" onClick={() => setOpened(true)} data-studio-section="recent-updates-open">更新日志</Button>
    <Modal
      opened={opened}
      onClose={() => setOpened(false)}
      centered
      size={580}
      title={<Group gap={8} align="center"><SparkleIcon/><Text fw={700}>更新日志</Text></Group>}
      data-studio-section="recent-updates-modal"
    >
      <Stack gap="lg">
        <div className="recent-updates-list">
          {RECENT_UPDATES.slice(0, MAX_RECENT_UPDATES).map(release => (
            <section className="recent-updates-release" key={release.version}>
              <Group justify="space-between" align="center" gap="sm">
                <Text fw={700} size="md">v{release.version}</Text>
                <a
                  className="recent-updates-detail"
                  href={recentReleaseUrl(release.version)}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={openInBrowser}
                >详情<ExternalLinkIcon/></a>
              </Group>
              <Stack gap={7} mt={8}>
                {release.items.map(item => (
                  <Group key={`${release.version}:${item.text}`} gap={8} align="flex-start" wrap="nowrap">
                    <Badge size="xs" variant="light" color="gray" radius="sm" className="recent-updates-tag">{item.tag}</Badge>
                    <Text size="sm" className="recent-updates-item">{item.text}</Text>
                  </Group>
                ))}
              </Stack>
            </section>
          ))}
        </div>
        <Group justify="flex-end" gap="sm" className="recent-updates-actions">
          <Button
            component="a"
            href={fullReleaseUrl}
            target="_blank"
            rel="noopener noreferrer"
            variant="default"
            onClick={openInBrowser}
            data-studio-section="recent-updates-full"
          >查看完整内容</Button>
          <Button onClick={() => setOpened(false)}>知道了</Button>
        </Group>
      </Stack>
    </Modal>
  </>;
}

function SparkleIcon(): ReactElement {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true" focusable="false">
      <path d="M9 2.8 10.7 7l4.2 1.7-4.2 1.7L9 14.6 7.3 10.4 3.1 8.7 7.3 7 9 2.8Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>
      <path d="m14.8 12.4.9 2.2 2.2.9-2.2.9-.9 2.2-.9-2.2-2.2-.9 2.2-.9.9-2.2Z" fill="currentColor"/>
    </svg>
  );
}

function ExternalLinkIcon(): ReactElement {
  return (
    <svg viewBox="0 0 14 14" width="12" height="12" fill="none" aria-hidden="true" focusable="false">
      <path d="M8 2.5h3.5V6M11.2 2.8 6.2 7.8M10 8v2.6a.9.9 0 0 1-.9.9H3.4a.9.9 0 0 1-.9-.9V4.9a.9.9 0 0 1 .9-.9H6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/>
    </svg>
  );
}
