import { Alert, Box, Group, Switch, Text } from "@mantine/core";
import { useState, type ReactElement } from "react";
import type { StudioGeneralSettings, StudioGeneralSettingsUpdate } from "../../api/general-settings.js";
import { HelpHint } from "../workspaces/HelpHint.js";
import { MemberSelect } from "../workspaces/MemberSelect.js";
import { levelChoices, permissionLevels } from "../workspaces/SessionPermissions.js";

export type GeneralSettingsState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; settings: StudioGeneralSettings };

export interface GeneralSettingsPanelProps {
  state: GeneralSettingsState;
  onSave: (patch: StudioGeneralSettingsUpdate) => Promise<StudioGeneralSettings>;
}

const HELP = {
  folded: "成员回复默认折叠成页签；对所有会话生效。",
  permission: "新建会话默认使用，默认「工作区」；仍可在新建会话或会话中单独调整。",
  duration: "一条消息从发出到最终回复，协调、各成员和汇总合计最多用这么久；单个成员一次可使用请求剩余的运行时间。改动从下一条消息开始生效。",
  rebind: "默认关闭：成员的服务地址、账号或模型变化时，原工具会话不会发往新服务；只换凭据或键顺序变化时会直接沿用。打开后，任何配置变化（工具本身除外）都继续原会话，聊天记录和已授权内容保留。",
};

const DURATIONS = [300000, 600000, 900000, 1800000] as const;
const permissionOptions = levelChoices.map((level) => ({
  value: level,
  label: permissionLevels[level].label,
  note: permissionLevels[level].description,
}));

const optionWithNote = ({ option }: { option: { value: string; label: string; note?: string } }) =>
  <div className="permission-select-option"><span>{option.label}</span>{option.note && <small>{option.note}</small>}</div>;

export function GeneralSettingsPanel({ state, onSave }: GeneralSettingsPanelProps): ReactElement {
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const settings = state.status === "ready" ? state.settings : undefined;

  const save = async (patch: StudioGeneralSettingsUpdate) => {
    setSaving(true);
    setSaveError(undefined);
    try { await onSave(patch); }
    catch (error) { setSaveError(readableError(error, "通用设置保存失败")); }
    finally { setSaving(false); }
  };

  return (
    <Box component="section" className="general-settings-page" data-studio-section="general-settings">
      {state.status === "loading" ? <Alert variant="light">正在读取通用设置…</Alert> : null}
      {state.status === "error" ? <Alert color="red" variant="light" role="alert">通用设置读取失败：{state.message}</Alert> : null}
      {saveError ? <Alert color="red" variant="light" role="alert">{saveError}</Alert> : null}
      {settings ? (
        <>
          <section className="general-settings-group" data-studio-section="general-reply-display">
            <Text component="h2" className="general-settings-group-title">界面显示</Text>
            <div className="general-settings-card">
              <div className="general-setting-row" data-studio-section="general-default-reply-folded">
                <Group className="general-setting-label" gap={6} align="center" wrap="nowrap">
                  <Text size="sm" fw={500}>默认折叠成员回复</Text>
                  <HelpHint title="默认折叠成员回复" label={HELP.folded} width={280}/>
                </Group>
                <Switch
                  size="sm"
                  aria-label="默认折叠成员回复"
                  checked={settings.defaultReplyFolded}
                  disabled={saving}
                  onChange={(event) => void save({ defaultReplyFolded: event.currentTarget.checked })}
                />
              </div>
            </div>
          </section>
          <section className="general-settings-group" data-studio-section="general-session-defaults">
            <Text component="h2" className="general-settings-group-title">会话默认</Text>
            <div className="general-settings-card">
              <div className="general-setting-row" data-studio-section="general-default-permission">
                <Group className="general-setting-label" gap={6} align="center" wrap="nowrap">
                  <Text size="sm" fw={500}>默认权限模式</Text>
                  <HelpHint title="默认权限模式" label={HELP.permission} width={280}/>
                </Group>
                <MemberSelect
                  className="general-setting-select"
                  aria-label="默认权限模式"
                  disabled={saving}
                  value={settings.defaultPermissionMode}
                  data={permissionOptions}
                  renderOption={optionWithNote as never}
                  onChange={(next) => { if (next) void save({ defaultPermissionMode: next as StudioGeneralSettings["defaultPermissionMode"] }); }}
                />
              </div>
              <div className="general-setting-row" data-studio-section="general-request-duration">
                <Group className="general-setting-label" gap={6} align="center" wrap="nowrap">
                  <Text size="sm" fw={500}>每条请求最长运行</Text>
                  <HelpHint title="每条请求最长运行" label={HELP.duration} width={300}/>
                </Group>
                <MemberSelect
                  className="general-setting-select"
                  aria-label="每条请求最长运行"
                  disabled={saving}
                  value={String(settings.requestDurationMs)}
                  data={DURATIONS.map((ms) => ({ value: String(ms), label: `${ms / 60000} 分钟` }))}
                  onChange={(next) => { if (next) void save({ requestDurationMs: Number(next) }); }}
                />
              </div>
              <div className="general-setting-row" data-studio-section="general-rebind-on-route-change">
                <Group className="general-setting-label" gap={6} align="center" wrap="nowrap">
                  <Text size="sm" fw={500}>服务配置变化时沿用原会话</Text>
                  <HelpHint title="服务配置变化" label={HELP.rebind} width={300}/>
                </Group>
                <Switch
                  size="sm"
                  aria-label="服务配置变化时沿用原会话"
                  checked={settings.rebindOnRouteChange}
                  disabled={saving}
                  onChange={(event) => void save({ rebindOnRouteChange: event.currentTarget.checked })}
                />
              </div>
            </div>
          </section>
        </>
      ) : null}
    </Box>
  );
}

function readableError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}
