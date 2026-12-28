import type { ReactElement, ReactNode } from "react";
import { renderInlineFileCode, renderWebLinks } from "./web-links.js";

type MarkdownOptions = { preserveLineBreaks?: boolean; onFileLink?: (href: string) => void; severityTags?: boolean };

export function renderMarkdownBlocks(content: string, { preserveLineBreaks = false, onFileLink, severityTags = false }: MarkdownOptions = {}): ReactElement[] {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactElement[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0) {
      index += 1;
      continue;
    }

    const fence = line.match(/^\s*```(.*)$/);
    if (fence) {
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index] ?? "")) {
        codeLines.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) {
        index += 1;
      }
      blocks.push(
        <pre className="artifact-markdown-code" key={`code:${blocks.length}`}>
          <code data-language={fence[1].trim() || undefined}>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      blocks.push(renderMarkdownHeading(heading[1].length, heading[2], `heading:${blocks.length}`, onFileLink, severityTags));
      index += 1;
      continue;
    }

    if (isMarkdownTableStart(lines, index)) {
      const tableRows = [lines[index] ?? ""];
      index += 2;
      while (index < lines.length && isMarkdownTableRow(lines[index] ?? "")) {
        tableRows.push(lines[index] ?? "");
        index += 1;
      }
      blocks.push(renderMarkdownTable(tableRows, `table:${blocks.length}`, onFileLink, severityTags));
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index] ?? "")) {
        items.push((lines[index] ?? "").replace(/^\s*[-*+]\s+/, ""));
        index += 1;
      }
      blocks.push(
        <ul key={`ul:${blocks.length}`}>
          {items.map((item, itemIndex) => (
            <li key={itemIndex}>{renderInlineMarkdown(item, `ul:${blocks.length}:${itemIndex}`, onFileLink, severityTags)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^\s*\d+\.\s+/.test(lines[index] ?? "")) {
        items.push((lines[index] ?? "").replace(/^\s*\d+\.\s+/, ""));
        index += 1;
      }
      blocks.push(
        <ol key={`ol:${blocks.length}`}>
          {items.map((item, itemIndex) => (
            <li key={itemIndex}>{renderInlineMarkdown(item, `ol:${blocks.length}:${itemIndex}`, onFileLink, severityTags)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index] ?? "")) {
        quoteLines.push((lines[index] ?? "").replace(/^\s*>\s?/, ""));
        index += 1;
      }
      blocks.push(
        <blockquote key={`quote:${blocks.length}`}>
          {renderInlineMarkdown(quoteLines.join(" "), `quote:${blocks.length}`, onFileLink, severityTags)}
        </blockquote>,
      );
      continue;
    }

    const paragraphLines: string[] = [];
    while (
      index < lines.length &&
      (lines[index] ?? "").trim().length > 0 &&
      !startsMarkdownBlock(lines, index)
    ) {
      paragraphLines.push((lines[index] ?? "").trim());
      index += 1;
    }
    // Unknown block syntax must still consume a line. This guarantees forward
    // progress when new block recognizers are added independently in the future.
    if (!paragraphLines.length) paragraphLines.push(lines[index++] ?? "");
    blocks.push(
      <p key={`p:${blocks.length}`}>
        {renderInlineMarkdown(paragraphLines.join(preserveLineBreaks ? "\n" : " "), `p:${blocks.length}`, onFileLink, severityTags)}
      </p>,
    );
  }

  return blocks.length > 0 ? blocks : [<p key="empty">{content}</p>];
}

function startsMarkdownBlock(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  return /^\s*```/.test(line)
    || /^#{1,6}\s+/.test(line)
    || /^\s*[-*+]\s+/.test(line)
    || /^\s*\d+\.\s+/.test(line)
    || /^\s*>\s?/.test(line)
    || isMarkdownTableStart(lines, index);
}

function renderMarkdownHeading(level: number, text: string, key: string, onFileLink?: (href: string) => void, severityTags = false): ReactElement {
  const children = renderInlineMarkdown(text, key, onFileLink, severityTags);
  if (level === 1) {
    return <h1 key={key}>{children}</h1>;
  }
  if (level === 2) {
    return <h2 key={key}>{children}</h2>;
  }
  if (level === 3) {
    return <h3 key={key}>{children}</h3>;
  }
  if (level === 4) {
    return <h4 key={key}>{children}</h4>;
  }
  if (level === 5) {
    return <h5 key={key}>{children}</h5>;
  }
  return <h6 key={key}>{children}</h6>;
}

function isMarkdownTableStart(lines: string[], index: number): boolean {
  return isMarkdownTableRow(lines[index] ?? "") && isMarkdownTableDivider(lines[index + 1] ?? "");
}

function isMarkdownTableRow(line: string): boolean {
  return /^\s*\|?.+\|.+\|?\s*$/.test(line);
}

function isMarkdownTableDivider(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function renderMarkdownTable(rows: string[], key: string, onFileLink?: (href: string) => void, severityTags = false): ReactElement {
  const [header = [], ...body] = rows.map(splitMarkdownTableRow);
  return (
    <table key={key}>
      <thead>
        <tr>
          {header.map((cell, index) => (
            <th key={index}>{renderInlineMarkdown(cell, `${key}:h:${index}`, onFileLink, severityTags)}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {body.map((row, rowIndex) => (
          <tr key={rowIndex}>
            {row.map((cell, cellIndex) => (
              <td key={cellIndex}>{renderInlineMarkdown(cell, `${key}:r:${rowIndex}:${cellIndex}`, onFileLink, severityTags)}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function renderInlineMarkdown(text: string, keyPrefix: string, onFileLink?: (href: string) => void, severityTags = false): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*)/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  const plain = (chunk: string, key: string): ReactNode[] => {
    if (!severityTags) return renderWebLinks(chunk, true, key, onFileLink);
    const severity = /^\[(Must Fix|Should Fix|Nit)\]\s*/i.exec(chunk);
    if (!severity) return renderWebLinks(chunk, true, key, onFileLink);
    const kind = severity[1].toLowerCase().replace(/\s+/g, "-");
    return [
      <span key={`${key}:severity`} className={`md-severity is-${kind}`}>{severity[0].trim()}</span>,
      ...renderWebLinks(chunk.slice(severity[0].length), true, key, onFileLink),
    ];
  };
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > cursor) {
      nodes.push(...plain(text.slice(cursor, match.index), `${keyPrefix}:${cursor}`));
    }
    const token = match[0];
    const key = `${keyPrefix}:${nodes.length}`;
    if (token.startsWith("`")) {
      nodes.push(<code key={key}>{renderInlineFileCode(token.slice(1, -1), `${key}:code`, onFileLink)}</code>);
    } else if (token.startsWith("**")) {
      const inner = token.slice(2, -2);
      const severity = severityTags ? /^\[(Must Fix|Should Fix|Nit)\]/i.exec(inner)?.[1].toLowerCase().replace(/\s+/g, "-") : undefined;
      nodes.push(<strong key={key} className={severity ? `md-severity is-${severity}` : undefined}>{renderWebLinks(inner, true, key, onFileLink)}</strong>);
    } else if (token.startsWith("~~")) {
      nodes.push(<del key={key}>{renderWebLinks(token.slice(2, -2), true, key, onFileLink)}</del>);
    } else {
      nodes.push(<em key={key}>{renderWebLinks(token.slice(1, -1), true, key, onFileLink)}</em>);
    }
    cursor = match.index + token.length;
  }
  if (cursor < text.length) {
    nodes.push(...plain(text.slice(cursor), `${keyPrefix}:${cursor}`));
  }
  return nodes;
}
