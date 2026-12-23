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

// Sentence punctuation and surrounding parentheses are not part of a pasted URL.
function bareDestination(token: string): string {
  const trimmed = token.replace(/[.,;:!?]+$/, "");
  const balance = (trimmed.match(/\)/g)?.length ?? 0) - (trimmed.match(/\(/g)?.length ?? 0);
  const closing = trimmed.match(/\)+$/)?.[0].length ?? 0;
  return trimmed.slice(0, trimmed.length - Math.min(Math.max(0, balance), closing));
}

export function renderWebLinks(text: string, markdownLabels: boolean, keyPrefix: string, onFileLink?: (href: string) => void): ReactNode[] {
  // Keep inline/fenced code literal in plain user messages as well as in replies.
  const pattern = /```[\s\S]*?(?:```|$)|`[^`\n]*`|\[([^\[\]\n]+)\]\s*\(\s*((?:https?:\/\/|file:\/\/)(?:[^\s()<>]|\([^()\s<>]*\))+)\s*\)|(?:https?:\/\/|file:\/\/)[^\s<>"'`，。；！？、（）【】「」“”]+/gi;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const [token, label, destination] = match;
    if (token.startsWith("`")) continue;
    const raw = destination ?? bareDestination(token);
    let url: URL;
    try { url = new URL(raw); } catch { continue; }
    if (url.protocol === "file:") {
      if (!onFileLink || (url.hostname && url.hostname !== "localhost")) continue;
      const start = destination && !markdownLabels ? match.index + token.lastIndexOf(destination) : match.index;
      nodes.push(text.slice(cursor, start));
      nodes.push(<a key={`${keyPrefix}:${start}`} className="studio-web-link studio-workspace-file-link" href={url.href} title={`打开文件预览：${url.href}`}
        onClick={event => { event.preventDefault(); onFileLink(url.href); }}
        onAuxClick={event => event.preventDefault()}><svg className="workspace-file-link-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 1.75h5l3 3V14.25H4V1.75Z" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round"/><path d="M9 1.75v3h3M5.75 8h4.5M5.75 10.5h4.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/></svg><span>{markdownLabels && label ? label : raw}</span></a>);
      cursor = destination && markdownLabels ? match.index + token.length : start + raw.length;
      continue;
    }
    if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password) continue;
    const start = destination && !markdownLabels ? match.index + token.lastIndexOf(destination) : match.index;
    nodes.push(text.slice(cursor, start));
    nodes.push(<a key={`${keyPrefix}:${start}`} className="studio-web-link" href={url.href} target="_blank" rel="noopener noreferrer" title={url.href}
      onClick={openInBrowser} onAuxClick={openInBrowser}>{markdownLabels && label ? label : raw}</a>);
    cursor = destination && markdownLabels ? match.index + token.length : start + raw.length;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}
