import { ScrollArea } from "@mantine/core";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ConversationToc } from "./ConversationToc.js";
import type { ConversationTocItem } from "./conversation-toc.js";

const historyThreshold = 96;

export function ConversationScrollArea({ messageIds, followVersion, onEarlier, tocItems = [], children }: {
    messageIds: string[];
    followVersion: number;
    onEarlier?: () => void;
    tocItems?: ConversationTocItem[];
    children: ReactNode;
}) {
    const viewport = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
    const following = useRef(true), lastTop = useRef(0), touchY = useRef<number | undefined>(undefined);
    const tabAnchor = useRef<number | undefined>(undefined);
    const previous = useRef<{ first?: string; height: number; anchor: Element | null; offset: number }>(undefined);
    const [activeTocId, setActiveTocId] = useState<string>();
    const tocItemsRef = useRef(tocItems);
    tocItemsRef.current = tocItems;
    const tocNav = useRef<HTMLElement>(null);
    const tocElements = useRef(new Map<string, HTMLElement>());
    const tocKey = tocItems.map(item => item.id).join("|");
    const messageElement = (id: string) => {
        const body = content.current;
        if (!body) return undefined;
        return tocElements.current.get(id) ?? body.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`) ?? undefined;
    };
    const syncActiveToc = () => {
        const viewportElement = viewport.current;
        const items = tocItemsRef.current, nav = tocNav.current;
        if (!viewportElement || !items.length || !nav || nav.getClientRects().length === 0) return;
        const threshold = viewportElement.getBoundingClientRect().top + Math.min(120, viewportElement.clientHeight * 0.3);
        let active = items[0]!.id;
        for (const item of items) {
            const element = tocElements.current.get(item.id);
            if (element && element.getBoundingClientRect().top <= threshold) active = item.id;
        }
        setActiveTocId(current => current === active ? current : active);
    };
    const scrollToToc = (id: string) => {
        const element = messageElement(id), viewportElement = viewport.current;
        if (!element || !viewportElement) return;
        following.current = false;
        tabAnchor.current = undefined;
        const top = element.getBoundingClientRect().top - viewportElement.getBoundingClientRect().top + viewportElement.scrollTop - 16;
        viewportElement.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
        setActiveTocId(id);
    };
    const scrollToLatest = () => {
        if (viewport.current) {
            viewport.current.scrollTop = viewport.current.scrollHeight;
            lastTop.current = viewport.current.scrollTop;
        }
    };
    const preserveTabPosition = (target: EventTarget | null) => {
        if (!(target instanceof Element) || !target.closest('.reply-tabs [role="tab"]')) return;
        const element = viewport.current, body = content.current;
        if (!element || !body) return;
        following.current = false;
        // A shorter panel can otherwise clamp scrollTop before the next layout effect.
        const top = element.scrollTop;
        body.style.minHeight = Math.ceil(top + element.clientHeight) + "px";
        tabAnchor.current = top;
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
            tabAnchor.current = undefined;
            following.current = false;
            const shift = before.anchor && body.contains(before.anchor) ? offset(before.anchor) - before.offset : element.scrollHeight - before.height;
            element.scrollTop += shift;
            lastTop.current = element.scrollTop;
        } else if (following.current) scrollToLatest();
        const anchor = body.querySelector('.conversation-timeline > :is(.timeline-message, .timeline-round, .timeline-system, .timeline-message-version)');
        previous.current = { first: messageIds[0], height: element.scrollHeight, anchor, offset: anchor ? offset(anchor) : 0 };
        const elements = new Map<string, HTMLElement>();
        for (const node of body.querySelectorAll<HTMLElement>("[data-message-id]")) {
            const id = node.dataset.messageId;
            if (id) elements.set(id, node);
        }
        tocElements.current = elements;
    }, [messageIds]);
    useLayoutEffect(() => {
        tabAnchor.current = undefined;
        if (content.current) content.current.style.minHeight = "";
        following.current = true;
        scrollToLatest();
    }, [followVersion]);
    useEffect(() => {
        if (!tocKey) { setActiveTocId(undefined); return; }
        let frame = requestAnimationFrame(syncActiveToc);
        const nav = tocNav.current;
        const observer = nav && typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(syncActiveToc);
        }) : undefined;
        if (nav) observer?.observe(nav);
        return () => { cancelAnimationFrame(frame); observer?.disconnect(); };
    }, [tocKey]);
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
    return <><ScrollArea className="workspace-messages" viewportRef={viewport}
        onPointerDownCapture={() => { tabAnchor.current = undefined; }}
        onWheelCapture={event => { if (event.deltaY) tabAnchor.current = undefined; }}
        onKeyDownCapture={() => { tabAnchor.current = undefined; }} viewportProps={{
        onClickCapture: event => preserveTabPosition(event.target),
        onKeyDownCapture: event => {
            if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) preserveTabPosition(event.target);
        },
        tabIndex: 0, style: { overflowAnchor: "none" },
        onWheel: event => { if (event.deltaY < 0) readNearTop(); },
        onKeyDown: event => {
            if (event.target instanceof Element && event.target.closest('.reply-tabs [role="tab"]')) return;
            if (["ArrowUp", "PageUp", "Home"].includes(event.key)) readNearTop();
        },
        onTouchStart: event => { touchY.current = event.touches[0]?.clientY; },
        onTouchMove: event => {
            const y = event.touches[0]?.clientY;
            if (y !== touchY.current) tabAnchor.current = undefined;
            if (y !== undefined && touchY.current !== undefined && y > touchY.current) readNearTop();
            touchY.current = y;
        },
    }} onScrollPositionChange={() => {
        const element = viewport.current;
        if (!element) return;
        syncActiveToc();
        // WebKit may try to reposition the focused tab after the panel changes.
        if (tabAnchor.current !== undefined) {
            element.scrollTop = tabAnchor.current;
            lastTop.current = element.scrollTop;
            return;
        }
        if (element.scrollTop === lastTop.current) return;
        const movingUp = element.scrollTop < lastTop.current;
        if (movingUp) {
            const body = content.current;
            const floor = Math.ceil(element.scrollTop + element.clientHeight);
            if (body && floor < parseFloat(body.style.minHeight)) {
                body.style.minHeight = element.scrollTop > 0 ? `${floor}px` : "";
            }
            readNearTop();
        }
        lastTop.current = element.scrollTop;
        following.current = !movingUp && element.scrollHeight - element.clientHeight - element.scrollTop <= 48;
    }}><div ref={content}>{children}</div></ScrollArea>
    {tocItems.length > 0 && <ConversationToc items={tocItems} activeId={activeTocId} onSelect={scrollToToc} navRef={tocNav}/>}</>;
}
