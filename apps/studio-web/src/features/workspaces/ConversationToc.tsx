import { Popover } from "@mantine/core";
import { useState, type Ref } from "react";
import type { ConversationTocItem } from "./conversation-toc.js";

export function ConversationToc({ items, activeId, onSelect, navRef }: {
  items: ConversationTocItem[];
  activeId?: string;
  onSelect: (id: string) => void;
  navRef?: Ref<HTMLElement>;
}) {
  const [openId, setOpenId] = useState<string>();
  if (!items.length) return null;
  return <nav ref={navRef} className="conversation-toc" aria-label="我发送的消息目录">
    <ol className="conversation-toc-list">
      {items.map((item, index) => {
        const opened = openId === item.id;
        const active = activeId === item.id;
        const label = `跳到第 ${index + 1} 条我发送的消息：${item.text.slice(0, 60)}`;
        return <li key={item.id} className={`conversation-toc-item${active ? " is-active" : ""}`}>
          <Popover
            opened={opened}
            onChange={next => setOpenId(next ? item.id : current => current === item.id ? undefined : current)}
            position="right"
            offset={10}
            withinPortal
            shadow="none"
            radius={0}
            transitionProps={{ duration: 100 }}
          >
            <Popover.Target>
              <button
                type="button"
                className="conversation-toc-tick"
                aria-label={label}
                aria-current={active ? "true" : undefined}
                onMouseEnter={() => setOpenId(item.id)}
                onMouseLeave={() => setOpenId(current => current === item.id ? undefined : current)}
                onFocus={() => setOpenId(item.id)}
                onBlur={() => setOpenId(current => current === item.id ? undefined : current)}
                onClick={() => onSelect(item.id)}
              >
                <span className="conversation-toc-bar" aria-hidden="true"/>
              </button>
            </Popover.Target>
            <Popover.Dropdown className="conversation-toc-card" role="tooltip">
              <strong className="conversation-toc-card-title">{item.text}</strong>
              {item.summary && <span className="conversation-toc-card-summary">{item.summary}</span>}
            </Popover.Dropdown>
          </Popover>
        </li>;
      })}
    </ol>
  </nav>;
}
