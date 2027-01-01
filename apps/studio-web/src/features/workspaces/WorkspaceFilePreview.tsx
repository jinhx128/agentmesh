import { Alert, Button, Group, Text } from "@mantine/core";
import hljs from "highlight.js/lib/common";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { formatFileSize } from "../../app/file-size.js";
import { renderMarkdownBlocks } from "../../app/markdown.js";
import { showStudioError } from "../../app/mutation-feedback.js";
import { ImageZoom } from "./ImageZoom.js";
import { MessageActionButton } from "./MessageActionButton.js";

export interface WorkspaceFilePreviewData {
  path: string;
  size: number;
  hash: string;
  version: string;
  mimeType: string;
  text: string | null;
  data?: string;
  reason?: string;
  truncated: boolean;
  binary: boolean;
}

export const SPREADSHEET_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DOCUMENT_MIMES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);
export interface SpreadsheetSheet { name: string; rows: string[][]; truncated?: boolean }

export function parseSpreadsheetPreview(text: string): SpreadsheetSheet[] {
  const sheets: SpreadsheetSheet[] = [];
  let current: SpreadsheetSheet | undefined;
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (line.startsWith("## ")) {
      current = { name: line.slice(3).trim() || `Sheet ${sheets.length + 1}`, rows: [] };
      sheets.push(current);
    } else if (current && line.length) {
      if (current.rows.length < 2000) current.rows.push(line.split("\t"));
      else current.truncated = true;
    }
  }
  return sheets;
}

function parseDelimitedSheet(text: string, delimiter = ","): Pick<SpreadsheetSheet, "rows" | "truncated"> {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false, truncated = false, rowStarted = false;
  const source = text.replace(/\r\n?/g, "\n");
  for (let index = 0; index < source.length; index++) {
    const character = source[index]!;
    rowStarted = character !== "\n" || rowStarted;
    if (quoted) {
      if (character === '"' && source[index + 1] === '"') { cell += '"'; index++; }
      else if (character === '"') quoted = false;
      else cell += character;
    } else if (character === '"' && !cell) quoted = true;
    else if (character === delimiter) { row.push(cell); cell = ""; }
    else if (character === "\n") {
      if (rows.length < 2000) rows.push([...row, cell]);
      else { truncated = true; break; }
      row = []; cell = ""; rowStarted = false;
    } else cell += character;
  }
  if (!truncated && (cell || row.length || rowStarted)) {
    if (rows.length < 2000) rows.push([...row, cell]);
    else truncated = true;
  }
  return { rows, truncated };
}

export function parseDelimitedPreview(text: string, delimiter = ","): string[][] {
  return parseDelimitedSheet(text, delimiter).rows;
}

const SYNTAX_BY_EXTENSION: Record<string, { id: string; label: string }> = {
  java: { id: "java", label: "Java" }, kt: { id: "kotlin", label: "Kotlin" }, kts: { id: "kotlin", label: "Kotlin" }, groovy: { id: "java", label: "Groovy" },
  py: { id: "python", label: "Python" }, pyw: { id: "python", label: "Python" }, pyi: { id: "python", label: "Python" },
  js: { id: "javascript", label: "JavaScript" }, mjs: { id: "javascript", label: "JavaScript" }, cjs: { id: "javascript", label: "JavaScript" }, jsx: { id: "javascript", label: "JavaScript" },
  ts: { id: "typescript", label: "TypeScript" }, mts: { id: "typescript", label: "TypeScript" }, cts: { id: "typescript", label: "TypeScript" }, tsx: { id: "typescript", label: "TypeScript" },
  html: { id: "xml", label: "HTML" }, htm: { id: "xml", label: "HTML" }, xhtml: { id: "xml", label: "HTML" }, vue: { id: "xml", label: "Vue" }, svelte: { id: "xml", label: "Svelte" },
  xml: { id: "xml", label: "XML" }, svg: { id: "xml", label: "SVG" }, plist: { id: "xml", label: "Property List" },
  css: { id: "css", label: "CSS" }, scss: { id: "scss", label: "SCSS" }, less: { id: "less", label: "Less" },
  json: { id: "json", label: "JSON" }, jsonc: { id: "json", label: "JSON" }, json5: { id: "json", label: "JSON5" },
  yaml: { id: "yaml", label: "YAML" }, yml: { id: "yaml", label: "YAML" }, toml: { id: "ini", label: "TOML" }, ini: { id: "ini", label: "INI" }, conf: { id: "ini", label: "配置" }, properties: { id: "ini", label: "Properties" },
  sh: { id: "bash", label: "Shell" }, bash: { id: "bash", label: "Bash" }, zsh: { id: "bash", label: "Zsh" },
  sql: { id: "sql", label: "SQL" }, go: { id: "go", label: "Go" }, rs: { id: "rust", label: "Rust" }, c: { id: "c", label: "C" }, h: { id: "c", label: "C" },
  cc: { id: "cpp", label: "C++" }, cpp: { id: "cpp", label: "C++" }, cxx: { id: "cpp", label: "C++" }, hpp: { id: "cpp", label: "C++" }, cs: { id: "csharp", label: "C#" },
  php: { id: "php", label: "PHP" }, rb: { id: "ruby", label: "Ruby" }, swift: { id: "swift", label: "Swift" }, lua: { id: "lua", label: "Lua" }, r: { id: "r", label: "R" },
};

function extensionOf(path: string): string {
  const name = path.split("/").at(-1)?.toLowerCase() ?? "";
  return name.includes(".") ? name.split(".").at(-1)! : name;
}
export function syntaxLanguage(path: string): { id: string; label: string } | undefined {
  const language = SYNTAX_BY_EXTENSION[extensionOf(path)];
  return language && hljs.getLanguage(language.id) ? language : undefined;
}

export function FileTabIcon({ path }: { path: string }) {
  const extension = extensionOf(path);
  const kind = ["xlsx", "xls", "csv", "tsv"].includes(extension) ? "sheet"
    : ["docx", "doc"].includes(extension) ? "word"
    : extension === "pdf" ? "pdf"
    : ["png", "jpg", "jpeg", "gif", "webp"].includes(extension) ? "image"
    : extension === "md" || extension === "markdown" ? "markdown"
    : "code";
  return <span className={`workspace-file-tab-type is-${kind}`} aria-hidden="true"><svg width="14" height="14" viewBox="0 0 16 16" fill="none">
    {kind === "sheet" ? <><rect x="2" y="2.5" width="12" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.3"/><path d="M2.5 6h11M2.5 9.5h11M6 3v10M10 3v10" stroke="currentColor" strokeWidth="1.1"/></>
      : <><path d="M4 1.75h5l3 3V14.25H4V1.75Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"/><path d="M9 1.75v3h3" stroke="currentColor" strokeWidth="1.2"/>{kind === "markdown" ? <path d="M5.5 11V8l1.5 1.5L8.5 8v3m1-1 1.2 1.2L12 10" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round"/> : kind === "code" ? <path d="m6 8-1.5 1.5L6 11m4-3 1.5 1.5L10 11" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round"/> : <path d="M6 8h4M6 10.5h3" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round"/>}</>}
  </svg></span>;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function CodePreview({ path, text, size, truncated }: { path: string; text: string; size: number; truncated: boolean }) {
  const extension = extensionOf(path), language = syntaxLanguage(path);
  let body = text;
  if (extension === "json") { try { body = JSON.stringify(JSON.parse(text), null, 2); } catch { /* keep the saved source */ } }
  const highlighted = language && body.length <= 2 * 1024 * 1024
    ? hljs.highlight(body, { language: language.id, ignoreIllegals: true }).value
    : escapeHtml(body);
  const name = path.split("/").at(-1) ?? path;
  const copyDisabled = truncated;
  const copyTitle = copyDisabled ? "文件内容已截断，无法复制完整文件" : "复制文件内容";
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copyContent = async () => {
    if (copyDisabled) return;
    try { await navigator.clipboard.writeText(text); setCopied(true); }
    catch { showStudioError("未能复制文件内容", "请选中正文后复制。"); }
  };
  return <section className="workspace-code-preview" aria-label={`${language?.label ?? "代码"}预览`}>
    <div className="workspace-code-preview-heading">
      <strong title={path}>{name}</strong>
      <div className="workspace-code-preview-meta">
        <span>{formatFileSize(size)}{truncated ? " · 已截断" : ""} · {language?.label ?? "纯文本"} · {text.split("\n").length.toLocaleString()} 行{body.length > 2 * 1024 * 1024 ? " · 已关闭语法着色" : ""}</span>
        <span className="workspace-code-preview-copy"><MessageActionButton action={copied ? "copied" : "copy"} label={copied ? "已复制" : copyTitle} disabled={copyDisabled} onClick={() => void copyContent()}/></span>
      </div>
    </div>
    <pre tabIndex={0}><code className={`hljs${language ? ` language-${language.id}` : ""}`} dangerouslySetInnerHTML={{ __html: highlighted }}/></pre>
  </section>;
}

function DocumentPreview({ text, kind }: { text: string; kind: string }) {
  return <article className="workspace-document-preview" aria-label={`${kind}文档预览`}>
    <div className="workspace-document-page"><span className="workspace-document-kind">{kind}</span>{text}</div>
  </article>;
}

function MarkdownPreview({ text }: { text: string }) {
  return <article className="workspace-document-preview workspace-markdown-preview" aria-label="Markdown 渲染预览"><div className="workspace-document-page">{renderMarkdownBlocks(text, { preserveLineBreaks: true })}</div></article>;
}

function spreadsheetColumn(index: number): string {
  let value = index + 1, label = "";
  while (value > 0) { const remainder = (value - 1) % 26; label = String.fromCharCode(65 + remainder) + label; value = Math.floor((value - 1) / 26); }
  return label;
}

function SpreadsheetGrid({ sheets, showTabs = true }: { sheets: SpreadsheetSheet[]; showTabs?: boolean }) {
  const [activeSheet, setActiveSheet] = useState(0), [selected, setSelected] = useState({ row: 0, column: 0 });
  const sheet = sheets[Math.min(activeSheet, Math.max(0, sheets.length - 1))];
  if (!sheet) return <Text size="sm" c="dimmed">未提取到工作表内容。</Text>;
  const columns = Math.max(1, ...sheet.rows.map(row => row.length));
  const selectedValue = sheet.rows[selected.row]?.[selected.column] ?? "";
  const reference = `${spreadsheetColumn(selected.column)}${selected.row + 1}`;
  return <section className="workspace-spreadsheet" aria-label="表格预览">
    {showTabs && <div className="workspace-spreadsheet-tabs" role="tablist" aria-label="工作表">
      {sheets.map((item, index) => <button key={`${index}:${item.name}`} type="button" role="tab" aria-selected={index === activeSheet} className={index === activeSheet ? "is-active" : ""} onClick={() => { setActiveSheet(index); setSelected({ row: 0, column: 0 }); }}>{item.name}</button>)}
    </div>}
    <div className="workspace-spreadsheet-formula" aria-label={`当前单元格 ${reference}`}><span>{reference}</span><output>{selectedValue}</output></div>
    {sheet.truncated && <p className="workspace-spreadsheet-truncated" role="status">仅显示前 2000 行。</p>}
    <div className="workspace-spreadsheet-scroll">
      <table className="workspace-spreadsheet-grid" aria-label={`${sheet.name} 表格`}>
        <thead><tr><th className="is-corner" aria-hidden="true"/>{Array.from({ length: columns }, (_, column) => <th key={column}>{spreadsheetColumn(column)}</th>)}</tr></thead>
        <tbody>{sheet.rows.map((row, rowIndex) => <tr key={rowIndex} className={rowIndex === 0 ? "is-first-row" : undefined}>
          <th>{rowIndex + 1}</th>
          {Array.from({ length: columns }, (_, column) => {
            const active = selected.row === rowIndex && selected.column === column;
            return <td key={column} className={active ? "is-selected" : undefined}><button type="button" aria-label={`选择单元格 ${spreadsheetColumn(column)}${rowIndex + 1}`} title={row[column] ?? ""} aria-pressed={active} onClick={() => setSelected({ row: rowIndex, column })}>{row[column] ?? ""}</button></td>;
          })}
        </tr>)}</tbody>
      </table>
    </div>
  </section>;
}

function SpreadsheetPreview({ text }: { text: string }) {
  return <SpreadsheetGrid sheets={parseSpreadsheetPreview(text)}/>;
}

function DelimitedPreview({ name, text, delimiter }: { name: string; text: string; delimiter: string }) {
  const sheet = parseDelimitedSheet(text, delimiter);
  return <SpreadsheetGrid sheets={[{ name, ...sheet }]} showTabs={false}/>;
}

export type WorkspaceFilePreviewKind = "image" | "spreadsheet" | "document" | "markdown" | "delimited" | "code" | "unsupported";

export function filePreviewKind(preview: WorkspaceFilePreviewData): WorkspaceFilePreviewKind {
  const extension = extensionOf(preview.path);
  return preview.data ? "image" : preview.mimeType === SPREADSHEET_MIME || extension === "xlsx" ? "spreadsheet"
    : DOCUMENT_MIMES.has(preview.mimeType) || ["pdf", "docx"].includes(extension) ? "document"
    : ["md", "markdown", "mdx"].includes(extension) ? "markdown"
    : ["csv", "tsv"].includes(extension) ? "delimited"
    : preview.text !== null ? "code" : "unsupported";
}

export function filePreviewBodyClass(preview: WorkspaceFilePreviewData): string {
  const kind = filePreviewKind(preview);
  return kind === "spreadsheet" || kind === "delimited" ? " is-spreadsheet" : kind === "code" ? " is-code" : kind === "document" || kind === "markdown" ? " is-document" : "";
}

/** Renders extracted text, spreadsheets, Markdown, highlighted code or images the same way for workspace files and record attachments. */
export function FilePreviewContent({ preview, contentKey }: { preview: WorkspaceFilePreviewData; contentKey?: string }) {
  const kind = filePreviewKind(preview), extension = extensionOf(preview.path);
  return kind === "image" ? <ImageZoom src={`data:${preview.mimeType};base64,${preview.data}`} alt={preview.path} buttonClassName="workspace-file-image-zoom" className="workspace-file-image-zoom-img"/>
    : kind === "spreadsheet" && preview.text !== null ? <SpreadsheetPreview key={contentKey} text={preview.text}/>
    : kind === "delimited" && preview.text !== null ? <DelimitedPreview key={contentKey} name={preview.path.split("/").at(-1) ?? "表格"} text={preview.text} delimiter={extension === "tsv" ? "\t" : ","}/>
    : kind === "markdown" && preview.text !== null ? <MarkdownPreview text={preview.text}/>
    : kind === "document" && preview.text !== null ? <DocumentPreview text={preview.text} kind={extension === "pdf" ? "PDF" : "Word"}/>
    : kind === "code" && preview.text !== null ? <CodePreview key={contentKey} path={preview.path} text={preview.text} size={preview.size} truncated={preview.truncated}/>
    : <Text size="sm" c="dimmed">{preview.reason ?? "暂不支持预览此文件格式。"}</Text>;
}

export interface WorkspaceFilePreviewTab {
  key: string;
  title: string;
  preview: WorkspaceFilePreviewData;
  reference?: () => Promise<void>;
  reveal?: () => Promise<void>;
  revealLabel?: string;
}

export function WorkspaceFilePreview({ tabs, activeKey, onActivate, onClose, onCollapse, headerAction, style }: {
  tabs: WorkspaceFilePreviewTab[];
  activeKey?: string;
  onActivate: (key: string) => void;
  onClose: (key: string) => void;
  onCollapse: () => void;
  /** Panel-level toggle rendered at the right edge of the tab row. */
  headerAction?: ReactNode;
  style?: CSSProperties;
}) {
  const active = tabs.find(tab => tab.key === activeKey) ?? tabs[0];
  const [busy, setBusy] = useState<"reference" | "reveal">(), [referenced, setReferenced] = useState(false), [error, setError] = useState<string>();
  useEffect(() => { setError(undefined); setReferenced(false); }, [active?.key]);
  if (!active)
    return null;
  const run = async (kind: "reference" | "reveal") => {
    const action = kind === "reference" ? active.reference : active.reveal;
    if (!action) return;
    setBusy(kind); setError(undefined);
    try { await action(); if (kind === "reference") setReferenced(true); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(undefined); }
  };
  const preview = active.preview, kind = filePreviewKind(preview);
  return <section className="workspace-file-preview" style={style} aria-label="文件预览">
    <header className="workspace-file-preview-header" data-tauri-drag-region>
      <div className="workspace-file-tabs" role="tablist" aria-label="已打开文件">
        {tabs.map(tab => <div key={tab.key} className={`workspace-file-tab ${tab.key === active.key ? "is-active" : ""}`}>
          <button role="tab" aria-selected={tab.key === active.key} title={tab.preview.path} onClick={() => onActivate(tab.key)}><FileTabIcon path={tab.preview.path}/><span className="workspace-file-tab-title">{tab.title}</span></button>
          <button className="workspace-file-tab-close" aria-label={`关闭 ${tab.title}`} title="关闭标签" onClick={() => onClose(tab.key)}><svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="m2.5 2.5 7 7m0-7-7 7" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round"/></svg></button>
        </div>)}
      </div>
      {headerAction}
    </header>
    {kind !== "code" && <div className="workspace-file-preview-meta"><Text size="xs" truncate title={preview.path}>{preview.path}</Text><Text size="xs">{formatFileSize(preview.size)}{preview.truncated ? " · 已截断" : ""}</Text></div>}
    <div className={`workspace-file-preview-body${filePreviewBodyClass(preview)}`}>
      <FilePreviewContent preview={preview} contentKey={active.key}/>
    </div>
    {error && <Alert color="red">{error}</Alert>}
    <Group className="workspace-file-preview-actions" gap="xs"><Button size="xs" variant="light" loading={busy === "reference"} disabled={!active.reference || !!busy || referenced} onClick={() => void run("reference")}>{referenced ? "已引用" : "引用到消息"}</Button><Button size="xs" variant="subtle" loading={busy === "reveal"} disabled={!active.reveal || !!busy} onClick={() => void run("reveal")}>{active.revealLabel ?? "在文件夹中显示"}</Button></Group>
  </section>;
}
