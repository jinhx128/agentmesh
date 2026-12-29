import { useEffect, useState } from "react";
import { HelpHint } from "./HelpHint.js";

export type RecordsTab = "history" | "recovery";

const tabs: Array<{ key: RecordsTab; label: string; hint: string }> = [
  { key: "history", label: "运行记录", hint: "本机保存的 Call / Run 运行记录：包含执行状态、耗时、输出与产物，仅读取本机数据。" },
  { key: "recovery", label: "恢复中心", hint: "本机执行许可与残留进程的恢复入口：核对调用证据后释放许可或停止执行进程；刷新只读取证据，不改动工作文件。" },
];

/** Mode switch shared by the record list and the recovery center headers. The views swap, so
 * the parent passes the tab just left as initialTab for the remounted indicator to slide from. */
export function RecordModeTabs({ value, initialTab, onChange }: { value: RecordsTab; initialTab?: RecordsTab; onChange(value: RecordsTab): void }) {
  const [indicatorTab, setIndicatorTab] = useState<RecordsTab>(initialTab ?? value);
  useEffect(() => {
    if (indicatorTab === value) return;
    const frame = requestAnimationFrame(() => setIndicatorTab(value));
    return () => cancelAnimationFrame(frame);
  }, [value, indicatorTab]);
  return <div className="workspace-record-mode-tabs" role="tablist" aria-label="运行记录分类">
    <span className="workspace-record-mode-indicator" data-tab={indicatorTab} aria-hidden="true"/>
    {tabs.map(({ key, label, hint }) =>
      <button type="button" role="tab" key={key} aria-selected={value === key} className={value === key ? "is-active" : ""} onClick={() => onChange(key)}>
        <span>{label}</span>
        <span className="workspace-record-mode-help" onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}><HelpHint title={label} label={hint} width={250}/></span>
      </button>)}
  </div>;
}
