export function CoordinatorAutoParticipationSwitch({ checked, disabled, disabledHint, onChange }: {
  checked: boolean; disabled?: boolean; disabledHint?: string; onChange: (enabled: boolean) => void;
}) {
  return <label className="composer-coordination-switch" title={disabled && disabledHint ? disabledHint : checked
    ? "被选成员是候选：简单问题可由协调者直接回答，或只邀请部分成员参与"
    : "开启后，协调者按问题复杂度决定实际参与成员；即使选择了所有人，简单问题也可能只由协调者回答或邀请一位成员"}>
    <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={event => onChange(event.currentTarget.checked)}/>
    <span className="composer-switch-track" aria-hidden="true"/>协调者自主组队
  </label>;
}
