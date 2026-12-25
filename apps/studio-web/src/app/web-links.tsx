import type { MouseEvent, ReactNode } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { showStudioError } from "./mutation-feedback.js";

export function openInBrowser(event: MouseEvent<HTMLAnchorElement>) {
  if (!isTauri() || (event.button !== 0 && event.button !== 1)) return;
  event.preventDefault();
  void invoke("desktop_open_web_url", { url: event.currentTarget.href }).catch(() => {
    showStudioError("未能打开浏览器", "请检查系统默认浏览器，或复制链接地址后打开。");
  });
}

// Sentence punctuation and surrounding parentheses are not part of a pasted URL or path.
function bareDestination(token: string): string {
  const trimmed = token.replace(/[.,;:!?]+$/, "");
  const balance = (trimmed.match(/\)/g)?.length ?? 0) - (trimmed.match(/\(/g)?.length ?? 0);
  const closing = trimmed.match(/\)+$/)?.[0].length ?? 0;
  return trimmed.slice(0, trimmed.length - Math.min(Math.max(0, balance), closing));
}

/** Converts one exact local filesystem path or file URL into a navigable file URL. */
export function filePreviewHref(value: string): string | undefined {
  const raw = value.trim();
  if (!raw || raw.length > 4096 || /[\r\n]/.test(raw)) return undefined;
  if (/^file:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      return url.protocol === "file:" && (!url.hostname || url.hostname === "localhost") ? url.href : undefined;
    } catch { return undefined; }
  }
  const posix = raw.startsWith("/") && raw.split("/").filter(Boolean).length >= 2;
  const windows = /^[A-Za-z]:[\\/]/.test(raw);
  if (!posix && !windows) return undefined;
  const normalized = windows ? `/${raw.replace(/\\/g, "/")}` : raw;
  try {
    const encoded = normalized.split("/").map((part, index) => index === 0 ? "" : /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)).join("/");
    return new URL(`file://${encoded}`).href;
  } catch { return undefined; }
}

function fileAnchor(label: string, raw: string, href: string, key: string, onFileLink: (href: string) => void): ReactNode {
  return <a key={key} className="studio-web-link studio-workspace-file-link" href={href} title={`打开文件预览：${raw}`}
    onClick={event => { event.preventDefault(); onFileLink(href); }}
    onAuxClick={event => event.preventDefault()}><svg className="workspace-file-link-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 1.75h5l3 3V14.25H4V1.75Z" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round"/><path d="M9 1.75v3h3M5.75 8h4.5M5.75 10.5h4.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/></svg><span>{label}</span></a>;
}

/** Inline code keeps its literal text, but an exact path becomes a workspace preview link. */
export function renderInlineFileCode(content: string, key: string, onFileLink?: (href: string) => void): ReactNode {
  const href = onFileLink ? filePreviewHref(content) : undefined;
  return href && onFileLink ? fileAnchor(content, content.trim(), href, key, onFileLink) : content;
}

const BARE_LOCAL_PATH = /(^|[\s(（\[【「“‘：])((?:\/(?:[^\s<>"'`，。；！？、（）【】「」“”]+\/)+[^\s<>"'`，。；！？、（）【】「」“”]+)|(?:[A-Za-z]:[\\/][^\s<>"'`，。；！？、（）【】「」“”]+))/g;

function appendPlainText(nodes: ReactNode[], text: string, keyPrefix: string, onFileLink?: (href: string) => void): void {
  if (!onFileLink || !text) {
    if (text) nodes.push(text);
    return;
  }
  let cursor = 0;
  for (const match of text.matchAll(BARE_LOCAL_PATH)) {
    const prefix = match[1] ?? "";
    const token = match[2] ?? "";
    const raw = bareDestination(token);
    const start = (match.index ?? 0) + prefix.length;
    const href = filePreviewHref(raw);
    if (!href) continue;
    nodes.push(text.slice(cursor, start));
    nodes.push(fileAnchor(raw, raw, href, `${keyPrefix}:file:${start}`, onFileLink));
    cursor = start + raw.length;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
}

export function renderWebLinks(text: string, markdownLabels: boolean, keyPrefix: string, onFileLink?: (href: string) => void): ReactNode[] {
  // Keep fenced code literal. Inline code stays styled, with an exact local path linkable inside it.
  const pattern = /```[\s\S]*?(?:```|$)|`[^`\n]*`|\[([^\[\]\n]+)\]\s*\(\s*((?:https?:\/\/|file:\/\/)(?:[^\s()<>]|\([^()\s<>]*\))+)\s*\)|(?:https?:\/\/|file:\/\/)[^\s<>"'`，。；！？、（）【】「」“”]+/gi;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const [token, label, destination] = match;
    if (token.startsWith("```")) continue;
    if (token.startsWith("`")) {
      const content = token.slice(1, -1), href = onFileLink ? filePreviewHref(content) : undefined;
      if (!href || !onFileLink) continue;
      appendPlainText(nodes, text.slice(cursor, match.index), keyPrefix, onFileLink);
      nodes.push(<code key={`${keyPrefix}:code:${match.index}`}>{renderInlineFileCode(content, `${keyPrefix}:code-link:${match.index}`, onFileLink)}</code>);
      cursor = match.index + token.length;
      continue;
    }
    const raw = destination ?? bareDestination(token);
    let url: URL;
    try { url = new URL(raw); } catch { continue; }
    if (url.protocol === "file:") {
      if (!onFileLink || (url.hostname && url.hostname !== "localhost")) continue;
      const start = destination && !markdownLabels ? match.index + token.lastIndexOf(destination) : match.index;
      appendPlainText(nodes, text.slice(cursor, start), keyPrefix, onFileLink);
      nodes.push(fileAnchor(markdownLabels && label ? label : raw, raw, url.href, `${keyPrefix}:${start}`, onFileLink));
      cursor = destination && markdownLabels ? match.index + token.length : start + raw.length;
      continue;
    }
    if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password) continue;
    const start = destination && !markdownLabels ? match.index + token.lastIndexOf(destination) : match.index;
    appendPlainText(nodes, text.slice(cursor, start), keyPrefix, onFileLink);
    nodes.push(<a key={`${keyPrefix}:${start}`} className="studio-web-link" href={url.href} target="_blank" rel="noopener noreferrer" title={url.href}
      onClick={openInBrowser} onAuxClick={openInBrowser}>{markdownLabels && label ? label : raw}</a>);
    cursor = destination && markdownLabels ? match.index + token.length : start + raw.length;
  }
  if (cursor < text.length) appendPlainText(nodes, text.slice(cursor), keyPrefix, onFileLink);
  return nodes;
}
