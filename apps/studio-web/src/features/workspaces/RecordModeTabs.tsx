export type RecordsTab = "history" | "recovery";

/** Mode switch shared by the record list and the recovery center headers. */
export function RecordModeTabs({ value, onChange }: { value: RecordsTab; onChange(value: RecordsTab): void }) {
  return <div className="workspace-record-mode-tabs" role="tablist" aria-label="运行记录分类">
    {([["history", "运行记录"], ["recovery", "恢复中心"]] as const).map(([key, label]) =>
      <button type="button" role="tab" key={key} aria-selected={value === key} className={value === key ? "is-active" : ""} onClick={() => onChange(key)}>{label}</button>)}
  </div>;
}
