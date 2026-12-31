import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { formatDurationMs, formatElapsed } from "../apps/studio-web/src/features/workspaces/elapsed.js";
import { MessageProgress } from "../apps/studio-web/src/features/workspaces/MessageProgress.js";
import { roundDuration } from "../apps/studio-web/src/features/workspaces/ConversationTimeline.js";
import { ConversationReplyRound } from "../apps/studio-web/src/features/workspaces/ConversationReplyRound.js";
import { MessageFooter } from "../apps/studio-web/src/features/workspaces/MessageFooter.js";

test("elapsed time is shown as HH:MM:SS and keeps counting hours", () => {
  assert.equal(formatElapsed(0), "00:00:00");
  assert.equal(formatElapsed(187_400), "00:03:07");
  assert.equal(formatElapsed(3_600_000 + 61_000), "01:01:01");
  assert.equal(formatElapsed(100 * 3_600_000), "100:00:00");
  assert.equal(formatElapsed(-5000), "00:00:00");
  assert.equal(formatDurationMs(19_000), "19秒");
  assert.equal(formatDurationMs(1_200), "1.2秒");
  assert.equal(formatDurationMs(60_000), "1分00秒");
  assert.equal(formatDurationMs(540_000), "9分00秒");
  assert.equal(formatDurationMs(3_661_000), "1小时01分01秒");
  assert.equal(formatDurationMs(-1), "未记录");
});

test("a waiting request shows a running timer from when it was sent, and none without a send time", () => {
  const render = (since?: string) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageProgress, { label: "处理中", showLabel: true, since })));
  const html = render(new Date(Date.now() - 65_000).toISOString());
  assert.match(html, /<time class="timeline-elapsed"[^>]*>00:01:0[5-6]<\/time>/);
  assert.match(html, /style="--loader-size:calc\(0\.75rem[^"]*"[^>]*class="[^"]*mantine-Loader-root/,"progress spinner is compact at 12px");
  assert.doesNotMatch(render(), /timeline-elapsed/);
});

test("a finished round reports the total time from sending to its last reply or ended attempt", () => {
  const at = (s: number) => new Date(Date.UTC(2026, 10, 29, 8, 0, s)).toISOString();
  const root = { id: "root", createdAt: at(0), attempts: [{ id: "t1", endedAt: at(70) }], deliveries: [] } as any;
  const reply = { id: "reply", senderParticipantId: "a", createdAt: at(65) } as any;
  const step = { id: "step", executionId: "e1", attempts: [{ id: "t2", endedAt: at(125) }] } as any;
  const lookup = new Map([["root", root], ["reply", reply], ["step", step]]);
  assert.equal(roundDuration({ id: "root", root, replies: [reply], executions: [{ id: "e1" } as any] }, lookup), 125_000);
  assert.equal(roundDuration({ id: "root", root, replies: [reply], executions: [] }, lookup), 70_000);
  assert.equal(roundDuration({ id: "root", root, replies: [], executions: [] }, lookup), undefined, "nothing to time yet");
  assert.equal(roundDuration({ id: "root", root: { ...root, createdAt: undefined }, replies: [reply], executions: [] }, lookup), undefined);
  const round = (replies: any[], final?: string) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationReplyRound, {
    round: { id: "root", root, replies, executions: [], ...(final ? { final: { messageId: final, execution: {} as any } } : {}) }, member: () => "A",
    renderMessage: (m: any, _compact: boolean, duration?: number) => React.createElement("p", {}, `${m.id}${duration === undefined ? "" : " timed " + duration}`),
    messages: lookup, folded: true, roles: {}, statuses: null, superseded: false, duration: 125_000 })));
  const earlier = { ...reply, id: "first" };
  const html = round([earlier, reply]);
  assert.match(html, /<p>first<\/p><p>reply timed 125000<\/p>/, "only the reply that finished the round gets the total");
  assert.doesNotMatch(html, /class="round-duration"/, "no separate line when the reply shows it");
  // When the finishing reply is not on screen (another member's tab), the visible reply carries the total in its meta row.
  const otherTab = round([earlier], "reply");
  assert.match(otherTab, /<p>first timed 125000<\/p>/);
  assert.doesNotMatch(otherTab, /class="round-duration"/, "the total no longer drops below the follow-up status line");
  const footer = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MessageFooter, { message: reply, body: "x", revision: 1, superseded: false, onCommand: async () => {}, duration: 72_000 })));
  assert.match(footer, /<time[^>]*>[^<]+<\/time><span class="round-duration"[^>]*>耗时 1分12秒<\/span>/);
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.timeline-message-tools,\.timeline-message-meta\{[^}]*gap:8px/,"reply meta items use even spacing");
  assert.match(css, /\.timeline-message-meta time,\.timeline-message-meta \.round-duration\{[^}]*font-size:var\(--studio-fs-xs\)[^}]*color:var\(--studio-n-6\)/,"reply duration matches the timestamp style");
  assert.match(css, /\.timeline-message-meta>\.mantine-ActionIcon-root:first-child\{margin-right:-5px\}/,"copy icon padding is compensated so gaps stay visually equal");
  assert.doesNotMatch(css, /\.timeline-message-meta \.round-duration\{[^}]*font-size:inherit/,"reply duration no longer inherits the larger body style");
});

test("a reply-less round keeps the total time on its upper member row", () => {
  const root = { id: "root", createdAt: new Date().toISOString(), attempts: [], deliveries: [], addressedParticipantIds: ["a"] } as any;
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationReplyRound, {
    round: { id: "root", root, replies: [], executions: [{ id: "e", ownerParticipantId: "a", state: "paused", delegations: [] } as any] },
    member: () => "A", renderMessage: () => null, messages: new Map([["root", root]]), folded: true, roles: { primary: "a" }, superseded: false,
    activity: React.createElement("div", { className: "round-activity" }, "详细记录"),
    statuses: React.createElement("div", { className: "pause-status" }, "会话已暂停"), duration: 146_000 })));
  assert.match(html, /<div class="timeline-message-header"><strong title="A">A<\/strong><span class="timeline-message-role">主 Agent<\/span><span class="timeline-message-header-meta"><span class="round-duration"[^>]*>耗时 2分26秒<\/span><\/span><\/div>/);
  assert.doesNotMatch(html, /<p class="round-duration"/, "no dangling time row below the status");
  assert.ok(html.indexOf("round-duration") < html.indexOf("详细记录") && html.indexOf("round-duration") < html.indexOf("会话已暂停"));
});

test("a single reply puts details below the member header and waiting controls below the answer", () => {
  const root = { id: "root", createdAt: new Date().toISOString(), attempts: [], deliveries: [], addressedParticipantIds: ["a"] } as any;
  const reply = { id: "reply", senderParticipantId: "a", createdAt: new Date().toISOString(), text: "请补充" } as any;
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationReplyRound, {
    round: { id: "root", root, replies: [reply], executions: [] }, member: () => "A",
    renderMessage: (m: any, _compact: boolean, _duration?: number, slots?: any) => React.createElement("article", { key: m.id },
      React.createElement("header", null, "头像 名字"), slots?.beforeContent, React.createElement("p", null, m.text), slots?.afterContent),
    messages: new Map([["root", root], ["reply", reply]]), folded: true, roles: {}, superseded: false, statuses: null,
    activity: React.createElement("div", { className: "round-activity" }, "详细记录"),
    followUp: React.createElement("div", { className: "message-execution-status" }, "等待你补充") })));
  assert.ok(html.indexOf("头像 名字") < html.indexOf("详细记录"), "details follow the member header");
  assert.ok(html.indexOf("详细记录") < html.indexOf("请补充"), "details stay above the reply");
  assert.ok(html.indexOf("请补充") < html.indexOf("等待你补充"), "the supplement composer stays at the bottom");
});

test("a working round shows its progress on the same line, after 详细记录", async () => {
  const { RoundActivity } = await import("../apps/studio-web/src/features/workspaces/RoundActivity.js");
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(RoundActivity, { open: false, onToggle() {}, records: () => [], member: id => id },
    React.createElement(MessageProgress, { label: "gpt-6.2-sol协调中", showLabel: true, since: new Date(Date.now() - 16_000).toISOString() }))));
  assert.match(html, /class="round-activity-heading"><button[^>]*class="text-action round-activity-toggle"[\s\S]*?详细记录[\s\S]*?<\/button><div class="timeline-message-progress"[\s\S]*?协调中[\s\S]*?00:00:1[6-7]/);
});

test("before any reply, each member a request waits on shows its avatar, name and what it is doing", async () => {
  const { ConversationTimeline } = await import("../apps/studio-web/src/features/workspaces/ConversationTimeline.js");
  const sent = new Date(Date.now() - 5_000).toISOString();
  const render = (message: any, participants = [{ id: "a", name: "gpt-6.2-sol" }, { id: "b", name: "claude" }]) => {
    const conversation: any = { id: "c", participants, primaryParticipantId: "a", primaryRevision: 0, state: "active", revision: 1, transport: { queue: { frozen: false } } };
    return renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation, messages: [message],
      onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {} } as any)));
  };
  const base = { id: "m", sequence: 1, text: "hello", createdAt: sent, primaryRevision: 0, addressedParticipantIds: ["a"] };
  const running = render({ ...base, status: "running", deliveries: [{ participantId: "a", turnId: "t", state: "running" }] });
  assert.match(running, /class="timeline-message is-agent is-pending"[\s\S]*?<span class="timeline-avatar is-primary"[^>]*>g<\/span>[\s\S]*?<strong[^>]*>gpt-6.2-sol<\/strong><span class="timeline-message-role">主 Agent<\/span>/);
  assert.match(running, /详细记录[\s\S]*?<span>处理中<\/span><time class="timeline-elapsed"[^>]*>00:00:0[5-6]<\/time>/);
  assert.match(render({ ...base, status: "queued" }), /<span>排队中<\/span>/);
  // A coordinated request waits on its coordinator only.
  const coordinated = render({ ...base, addressedParticipantIds: ["a", "b"], status: "running", routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "b", coordinatorSource: "selected" },
    deliveries: [{ participantId: "b", turnId: "t", state: "starting" }] });
  assert.equal((coordinated.match(/is-pending/g) ?? []).length, 1);
  assert.match(coordinated, /<strong[^>]*>claude<\/strong><span class="timeline-message-role">本轮协调者<\/span>[\s\S]*?准备协调/);
  // Several direct recipients each get their own row; only the first carries the log toggle.
  const team = render({ ...base, addressedParticipantIds: ["a", "b"], status: "running", deliveries: [{ participantId: "a", turnId: "t", state: "running" }] });
  assert.equal((team.match(/is-pending/g) ?? []).length, 2); assert.equal((team.match(/详细记录/g) ?? []).length, 1);
  assert.match(team, /<strong[^>]*>claude<\/strong>[\s\S]*?排队中/);
});

test("a single-member round without a reply keeps the member's avatar and name above its progress", () => {
  const root = { id: "root", createdAt: new Date().toISOString(), attempts: [], deliveries: [], addressedParticipantIds: ["a"] } as any;
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationReplyRound, {
    round: { id: "root", root, replies: [], executions: [] }, member: () => "gpt-6.2-sol", renderMessage: () => null,
    messages: new Map([["root", root]]), folded: true, roles: { primary: "a" }, statuses: null, superseded: false,
    activity: React.createElement("div", { className: "round-activity" }, "PROGRESS") })));
  assert.match(html, /is-pending[\s\S]*?>g<\/span>[\s\S]*?gpt-6.2-sol[\s\S]*?主 Agent[\s\S]*?<div class="timeline-message-content"><div class="round-activity">PROGRESS/);
});

test("multi-member round content is indented past the first member avatar, like a single reply", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.timeline-round:has\(> \.reply-tabs\)\{--reply-indent:44px\}/);
  assert.match(css, /\.timeline-round > \.reply-tabs > \.mantine-Tabs-panel\{padding-inline-start:var\(--reply-indent\)\}/);
  assert.match(css, /\.timeline-round > :not\(\.timeline-message\):not\(\.timeline-message-version\):not\(\.reply-tabs\)\{margin-inline-start:var\(--reply-indent\)/);
});

test("image attachments show a labeled thumbnail placeholder; other files keep their name and a readable size", async () => {
  const { AttachmentReference } = await import("../apps/studio-web/src/features/workspaces/AttachmentThumbnail.js");
  const render = (props: any) => renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(AttachmentReference, { id: "a1", cacheKey: "c", onOpen() {}, ...props })));
  const load = async () => ({ mimeType: "image/webp", data: "AAAA" });
  const image = render({ name: "b489d16a.jpg", size: 5499076, mimeType: "image/jpeg", load });
  assert.match(image, /class="timeline-image-reference"[^>]*title="b489d16a.jpg · 5\.2 MB"[^>]*aria-label="图片 b489d16a.jpg 加载中"/);
  assert.match(image, /timeline-image-placeholder/, "placeholder until the thumbnail arrives");
  assert.doesNotMatch(image, /字节/);
  assert.match(render({ name: "notes.pdf", size: 9000, mimeType: "application/pdf", load }), /class="timeline-file-reference"[^>]*>▱ notes.pdf · 9 KB</);
  assert.match(render({ name: "photo.png", size: 10, mimeType: "image/png" }), /timeline-file-reference/, "no loader: shown as a file");
});

test("the attachment thumbnail is a small WebP of the image and nothing for other files", async () => {
  const { attachmentThumbnail } = await import("../packages/runtime/src/workspaces/file-api.js");
  const { default: sharp } = await import("sharp");
  const big = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: { r: 200, g: 80, b: 40 } } }).jpeg().toBuffer();
  const thumb = await attachmentThumbnail("hash-big-" + Date.now(), async () => big);
  assert.equal(thumb?.mimeType, "image/webp");
  const meta = await sharp(Buffer.from(thumb!.data, "base64")).metadata();
  assert.equal(meta.width, 360); assert.equal(meta.height, 180);
  assert.ok(thumb!.data.length < big.length);
  assert.equal(await attachmentThumbnail("hash-text-" + Date.now(), async () => Buffer.from("not an image")), undefined);
});

test("a user message header shows only its recipients; the avatar already says 你", async () => {
  const { ConversationTimeline } = await import("../apps/studio-web/src/features/workspaces/ConversationTimeline.js");
  const conversation: any = { id: "c", participants: [{ id: "a", name: "gpt" }], primaryParticipantId: "a", primaryRevision: 0, state: "active", revision: 1, transport: { queue: { frozen: false } } };
  const message: any = { id: "m", sequence: 1, text: "hello", status: "succeeded", addressedParticipantIds: ["a"], primaryRevision: 0 };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation, messages: [message], onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {} } as any)));
  assert.match(html, /<span class="timeline-avatar[^"]*"[^>]*>你<\/span><div class="timeline-message-header"><span class="timeline-message-role"[^>]*>gpt 接收<\/span>/);
  assert.doesNotMatch(html, /<strong[^>]*>你<\/strong>/);
});

test("in a multi-member round the member name sits under the avatars while the reply stays indented", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.timeline-round > \.reply-tabs > \.mantine-Tabs-panel > \.reply-member-name\{margin-inline-start:calc\(4px - var\(--reply-indent\)\)\}/);
});

test("the attachments list shows image thumbnails and keeps the file icon for other files", async () => {
  const { ConversationInfoFiles } = await import("../apps/studio-web/src/features/workspaces/ConversationInfoFiles.js");
  const conversation: any = { id: "c", workspaceId: "w", participants: [], attachments: [
    { id: "i", name: "photo.jpg", mimeType: "image/jpeg", size: 5499076, permissionRevision: 0 }, { id: "p", name: "notes.pdf", mimeType: "application/pdf", size: 9000, permissionRevision: 0 }] };
  const client: any = { getJson: async () => ({ memberCount: 0, files: [] }) };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationInfoFiles, { client, conversation, onAttachment() {} })));
  assert.equal((html.match(/class="info-file-thumb"/g) ?? []).length, 1);
  assert.equal((html.match(/class="info-file-icon"/g) ?? []).length, 1);
  assert.match(html, /5\.2 MB/);
});

test("member picker keeps help tooltips closed on open and uploads use progress tiles", async () => {
  const { readFileSync } = await import("node:fs");
  const picker = readFileSync("apps/studio-web/src/features/workspaces/ComposerRecipientPicker.tsx", "utf8");
  assert.match(picker, /trapFocus/);
  assert.match(picker, /data-autofocus=\{autoFocusId \? undefined : true\}/);
  assert.match(picker, /data-autofocus=\{id === autoFocusId \? true : undefined\}/);
  const composer = readFileSync("apps/studio-web/src/features/workspaces/AttachmentComposer.tsx", "utf8");
  assert.match(composer, /function UploadingAttachmentPreview/);
  assert.match(composer, /composer-attachment-uploading/);
  assert.match(composer, /composer-upload-ring/);
  assert.doesNotMatch(composer, /正在核对源文件内容并上传/);
  assert.match(composer, /aria-label={`取消上传 \$\{name\}`}/);
  assert.match(composer, /completing\.current\.has\(upload\.key\)/);
  assert.match(composer, /cancelDisabled=\{finishing\.has\(upload\.key\)\}/);
  assert.match(composer, /hashUploadSource\(file, \(\) => cancelled\.current\.has\(preparingKey\) \|\| !alive\.current\)/);
  assert.match(composer, /activePreparing\.current\.add\(fileKey\)/);
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.composer-upload-ring\.is-indeterminate\{animation:composer-upload-spin/);
  assert.match(css, /\.timeline-message-text\{[^}]*padding:13px 12px\}/);
});

test("full-size image viewing, one-line attachment permissions and grouped selection styles stay wired", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.timeline-message\.is-grouped \{ display: grid; grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(css, /\.timeline-message::selection, \.timeline-message ::selection \{ background: rgba\(112, 71, 255, \.22\); color: var\(--studio-n-9\); \}/);
  assert.match(css, /\.timeline-message\.is-grouped > \.timeline-message-content \{ grid-column: 1; grid-row: auto/);
  assert.match(css, /\.composer-attachment-permission-row\{flex-wrap:nowrap/);
  assert.match(css, /\.workspace-app\.is-compact-titlebar \.workspace-topbar\{[^}]*background:#fff/);
  assert.match(css, /\.workspace-navigation\{background:#fff!important/);
  assert.match(css, /\.workspace-settings-page \.settings-sidebar\{[^}]*background:#fff/);
  assert.match(css, /\.workspace-settings-page \.settings-main\{[^}]*background:#fff/);
  const composer = readFileSync("apps/studio-web/src/features/workspaces/AttachmentComposer.tsx", "utf8");
  assert.match(composer, /wrap="nowrap" className="composer-attachment-permission-row"/);
  assert.match(readFileSync("apps/studio-web/src/features/workspaces/HelpHint.tsx", "utf8"), /aria-label=\{label\}/);
  const zoom = readFileSync("apps/studio-web/src/features/workspaces/ImageZoom.tsx", "utf8");
  assert.match(zoom, /const full = fullSrc \?\? src/);
  assert.match(zoom, /imageMimeFromBytes/);
  assert.match(zoom, /credentials: "same-origin"/);
  assert.match(zoom, /URL\.createObjectURL/);
  assert.match(zoom, /const MIN_ZOOM = 0\.5/);
  assert.match(zoom, /const MAX_ZOOM = 8/);
  assert.match(zoom, /addEventListener\("wheel", wheel, \{ passive: false \}\)/);
  assert.match(zoom, /className="image-zoom-controls"/);
  assert.match(zoom, /stageBaseDelta/);
  assert.match(zoom, /pointersRef/);
  assert.match(zoom, /pointerType/);
  assert.match(zoom, /closeOnEscape=\{false\}/);
  assert.match(readFileSync("apps/studio-web/src/features/workspaces/ConversationInfoDialog.tsx", "utf8"), /closeOnEscape=\{!zoomOpen\}/);
  assert.match(css, /\.image-zoom-backdrop img\{[^}]*transform-origin:center/);
  assert.match(css, /\.image-zoom-modal \.mantine-Modal-content\{[^}]*width:100vw[^}]*height:100dvh/);
  assert.match(css, /\.image-zoom-backdrop\{[^}]*display:flex/);
  assert.match(css, /\.image-zoom-backdrop img\{[^}]*flex:none[^}]*max-height:100%/);
  assert.match(zoom, /new ResizeObserver\(reclamp\)/);
  assert.match(zoom, /setResolved\(undefined\)/);
  assert.match(zoom, /current\?\.url === objectUrl \? undefined : current/);
  assert.match(zoom, /width \* scale <= stageWidth \? halfWidth - stageWidth \/ 2 - base\.x/);
  assert.match(zoom, /x = currentX - \(startX - pinch\.startX\) \* ratio/);
  assert.match(zoom, /const base = stageBaseDelta\(stage\)/);
  assert.match(zoom, /event\.ctrlKey \|\| event\.metaKey/);
  assert.match(zoom, /x: viewRef\.current\.x - deltaX, y: viewRef\.current\.y - deltaY/);
  const timeline = readFileSync("apps/studio-web/src/features/workspaces/ConversationTimeline.tsx", "utf8");
  assert.match(timeline, /attachments\/\$\{encodeURIComponent\(id\)\}\/content\?workspaceId=/);
  const files = readFileSync("apps/studio-web/src/features/workspaces/ConversationInfoFiles.tsx", "utf8");
  assert.match(files, /isPreviewableImage\(file\.mimeType\)/);
  assert.match(files, /attachments\/\$\{encodeURIComponent\(file\.id\)\}\/content\?workspaceId=/);
  assert.match(files, /<ImageZoomViewer opened=\{!!zoom\}/);
});

test("returning to background pages refreshes their data and hides stale errors", async () => {
  const { readFileSync } = await import("node:fs");
  const recovery = readFileSync("apps/studio-web/src/features/recovery/RecoveryCenter.tsx", "utf8");
  assert.match(recovery, /if \(visible\) void reload\(\)/);
  const client = readFileSync("apps/studio-web/src/features/workspaces/WorkspaceClient.tsx", "utf8");
  assert.match(client, /visible=\{recordsOpen && !settings && recordsTab === "recovery"\}/);
  assert.match(client, /!fullPage && error &&/);
  assert.match(client, /panel\(openFile, !fullPage && right\)/);
  assert.match(client, /active=\{active\}/);
  const files = readFileSync("apps/studio-web/src/features/workspaces/WorkspaceFilesPanel.tsx", "utf8");
  assert.match(files, /if \(!active\) return;/);
  assert.match(files, /\[key, connectionVersion, reload, active\]/);
  assert.match(files, /expandedRef\.current/);
  const scroll = readFileSync("apps/studio-web/src/features/workspaces/ConversationScrollArea.tsx", "utf8");
  assert.match(scroll, /new ResizeObserver/);
  assert.match(scroll, /tocNav\.current/);
});

test("a single-member conversation shows only the member name without a role label", async () => {
  const { ConversationReplyRound: ReplyRound } = await import("../apps/studio-web/src/features/workspaces/ConversationReplyRound.js");
  const root = { id: "root", createdAt: new Date().toISOString(), attempts: [], deliveries: [], addressedParticipantIds: ["a"] } as any;
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ReplyRound, {
    round: { id: "root", root, replies: [], executions: [] }, member: () => "gpt-6.2-sol", renderMessage: () => null,
    messages: new Map([["root", root]]), folded: true, roles: { primary: "a" }, singleMember: true, statuses: null, superseded: false,
    activity: React.createElement("div", { className: "round-activity" }, "PROGRESS") })));
  assert.match(html, /<strong[^>]*>gpt-6\.2-sol<\/strong>/);
  assert.doesNotMatch(html, /timeline-message-role|会话成员|主 Agent/);

  const { ConversationTimeline } = await import("../apps/studio-web/src/features/workspaces/ConversationTimeline.js");
  const conversation: any = { id: "c", participants: [{ id: "a", name: "OpenCode Deepseek Flash High" }], primaryParticipantId: "a", primaryRevision: 0, state: "active", revision: 1, transport: { queue: { frozen: false } } };
  const reply = { id: "reply", sequence: 2, senderParticipantId: "a", text: "你好哇！", status: "succeeded", addressedParticipantIds: ["a"], createdAt: new Date().toISOString(), primaryRevision: 0 };
  const messageHtml = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(ConversationTimeline, { conversation, messages: [reply],
    onCommand: async () => {}, onEvidence() {}, onRecovery() {}, onAttachment() {} } as any)));
  assert.match(messageHtml, /<strong title="OpenCode Deepseek Flash High">OpenCode Deepseek Flash High<\/strong>/);
  assert.doesNotMatch(messageHtml, /timeline-message-role|会话成员|主 Agent/);
});
