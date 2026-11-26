export function PrimaryCoordinationSwitch({ checked, disabled, routingVersion = 2, onChange }: {
  checked: boolean; disabled?: boolean; routingVersion?: 1 | 2; onChange: (enabled: boolean) => void;
}) {
  return <label className="composer-coordination-switch" title={checked
    ? "每条消息先由主 Agent 处理，并协调你选中的成员"
    : routingVersion === 2 ? "只选一位其他成员时直接发给他；选多位其他成员时由第一位协调，也可为本轮改选。留空、选中主 Agent 或 @所有人 时由主 Agent 处理。" : "只选其他成员时分别直发；留空、选中主 Agent 或 @所有人 时由主 Agent 处理"}>
    <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={event => onChange(event.currentTarget.checked)}/>
    <span className="composer-switch-track" aria-hidden="true"/>主 Agent 全程协调
  </label>;
}
