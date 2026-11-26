import { ScrollArea } from "@mantine/core";
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

const historyThreshold = 96;

export function ConversationScrollArea({ messageIds, followVersion, onEarlier, children }: {
    messageIds: string[];
    followVersion: number;
    onEarlier?: () => void;
    children: ReactNode;
}) {
    const viewport = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
    const following = useRef(true), lastTop = useRef(0), touchY = useRef<number | undefined>(undefined);
    const previous = useRef<{ first?: string; height: number; anchor: Element | null; offset: number }>(undefined);
    const scrollToLatest = () => {
        if (viewport.current) {
            viewport.current.scrollTop = viewport.current.scrollHeight;
            lastTop.current = viewport.current.scrollTop;
        }
    };
    const readNearTop = () => {
        if (viewport.current && viewport.current.scrollTop <= historyThreshold) onEarlier?.();
    };
    useLayoutEffect(() => {
        const element = viewport.current, body = content.current;
        if (!element || !body) return;
        const before = previous.current;
        const offset = (anchor: Element) => anchor.getBoundingClientRect().top - body.getBoundingClientRect().top;
        if (before?.first && before.first !== messageIds[0] && messageIds.includes(before.first)) {
            // Rows appended during the same update must not move the reader's anchor.
            following.current = false;
            const shift = before.anchor && body.contains(before.anchor) ? offset(before.anchor) - before.offset : element.scrollHeight - before.height;
            element.scrollTop += shift;
            lastTop.current = element.scrollTop;
        } else if (following.current) scrollToLatest();
        const anchor = body.querySelector('.conversation-timeline > :is(.timeline-message, .timeline-round, .timeline-system, .timeline-message-version)');
        previous.current = { first: messageIds[0], height: element.scrollHeight, anchor, offset: anchor ? offset(anchor) : 0 };
    }, [messageIds]);
    useLayoutEffect(() => {
        following.current = true;
        scrollToLatest();
    }, [followVersion]);
    useEffect(() => {
        if (!viewport.current || !content.current) return;
        const observer = new ResizeObserver(() => {
            if (following.current) scrollToLatest();
            const before = previous.current;
            if (before && viewport.current && content.current) {
                before.height = viewport.current.scrollHeight;
                if (before.anchor) before.offset = before.anchor.getBoundingClientRect().top - content.current.getBoundingClientRect().top;
            }
        });
        observer.observe(viewport.current);
        observer.observe(content.current);
        return () => observer.disconnect();
    }, []);
    return <ScrollArea className="workspace-messages" viewportRef={viewport} viewportProps={{
        onClickCapture: event => { if (event.target instanceof Element && event.target.closest('.reply-tabs [role="tab"]')) following.current = false; },
        tabIndex: 0, style: { overflowAnchor: "none" },
        onWheel: event => { if (event.deltaY < 0) readNearTop(); },
        onKeyDown: event => {
            if (event.target instanceof Element && event.target.closest('.reply-tabs [role="tab"]')) { following.current = false; return; }
            if (["ArrowUp", "PageUp", "Home"].includes(event.key)) readNearTop();
        },
        onTouchStart: event => { touchY.current = event.touches[0]?.clientY; },
        onTouchMove: event => {
            const y = event.touches[0]?.clientY;
            if (y !== undefined && touchY.current !== undefined && y > touchY.current) readNearTop();
            touchY.current = y;
        },
    }} onScrollPositionChange={() => {
        const element = viewport.current;
        if (!element) return;
        if (element.scrollTop < lastTop.current) readNearTop();
        lastTop.current = element.scrollTop;
        following.current = element.scrollHeight - element.clientHeight - element.scrollTop <= 48;
    }}><div ref={content}>{children}</div></ScrollArea>;
}
