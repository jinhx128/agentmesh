import { ScrollArea } from "@mantine/core";
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

export function ConversationScrollArea({ messageIds, followVersion, children }: {
    messageIds: string[];
    followVersion: number;
    children: ReactNode;
}) {
    const viewport = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
    const following = useRef(true), previous = useRef<{ first?: string; height: number }>(undefined);
    const scrollToLatest = () => {
        if (viewport.current)
            viewport.current.scrollTop = viewport.current.scrollHeight;
    };
    useLayoutEffect(() => {
        const element = viewport.current;
        if (!element)
            return;
        const before = previous.current;
        if (before?.first && before.first !== messageIds[0] && messageIds.includes(before.first)) {
            // Prepending history keeps the same message at the same visual position.
            following.current = false;
            element.scrollTop += element.scrollHeight - before.height;
        }
        else if (following.current)
            scrollToLatest();
        previous.current = { first: messageIds[0], height: element.scrollHeight };
    }, [messageIds]);
    useLayoutEffect(() => {
        following.current = true;
        scrollToLatest();
    }, [followVersion]);
    useEffect(() => {
        if (!viewport.current || !content.current)
            return;
        const observer = new ResizeObserver(() => {
            if (following.current)
                scrollToLatest();
            if (previous.current && viewport.current)
                previous.current.height = viewport.current.scrollHeight;
        });
        observer.observe(viewport.current);
        observer.observe(content.current);
        return () => observer.disconnect();
    }, []);
    return <ScrollArea className="workspace-messages" viewportRef={viewport} viewportProps={{ style: { overflowAnchor: "none" } }} onScrollPositionChange={() => {
        const element = viewport.current;
        if (element)
            following.current = element.scrollHeight - element.clientHeight - element.scrollTop <= 48;
    }}><div ref={content}>{children}</div></ScrollArea>;
}
