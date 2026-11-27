import { Button, Text, TextInput } from "@mantine/core";
import { useState } from "react";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
import { conversationErrorMessage } from "./errors.js";

const official = "https://registry.npmjs.org";
export function packageSourceOrigin(input: string): string | undefined {
  const value = input.trim();
  if (!/^https:\/\/[^/?#\s\\@]+\/?$/i.test(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && url.hostname !== "0.0.0.0" && url.origin.length <= 300 && !url.username && !url.password) return url.origin;
  } catch { /* Incomplete or invalid address. */ }
  return undefined;
}

export function TrustedPackageSources({ conversation, disabled, onCommand }: {
  conversation: ConversationView; disabled?: boolean; onCommand: (command: ConversationCommand, revision: number) => Promise<void>;
}) {
  const [address, setAddress] = useState(""), [pending, setPending] = useState<string>(), [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const origins = [...new Set(conversation.trustedPackageOrigins ?? [])].filter(origin => origin !== official);
  const input = packageSourceOrigin(address);
  const known = !!input && (input === official || origins.includes(input));
  const update = async (origin: string, trusted: boolean) => {
    if (pending || disabled) return;
    setPending(origin); setError(undefined); setNotice(undefined);
    try {
      await onCommand({ kind: "registry.trust", origin, trusted }, conversation.revision);
      if (trusted) setAddress("");
      setNotice(`${trusted ? "已信任" : "已移除"} ${origin}`);
    } catch (failure) { setError(conversationErrorMessage(failure)); }
    finally { setPending(undefined); }
  };
  return <details className="trusted-package-sources"><summary>工作空间的 npm 下载来源</summary>
    <Text size="xs" c="dimmed">新增包源被拦截时，核对成员回复里的主机，再添加到此工作空间。添加后可以回到原请求重试。</Text>
    <ul><li><span>{official}</span><small>官方源</small></li>{origins.map(origin => <li key={origin}><span>{origin}</span><Button size="compact-xs" variant="subtle" disabled={disabled || !!pending} onClick={() => void update(origin, false)} aria-label={`移除包源 ${origin}`}>移除</Button></li>)}</ul>
    <form onSubmit={event => { event.preventDefault(); if (input && !known) void update(input, true); }}>
      <TextInput label="新增可信包源" placeholder="https://registry.example.com" value={address} autoComplete="off" spellCheck={false} disabled={disabled || !!pending}
        onChange={event => { setAddress(event.currentTarget.value); setError(undefined); setNotice(undefined); }}/>
      <Button type="submit" size="compact-sm" variant="light" disabled={disabled || !!pending || !input || known}>信任此来源</Button>
    </form>
    {address.trim() && !input && <Text size="xs" c="dimmed">请输入 HTTPS 来源地址，仅含主机和可选端口。</Text>}
    {known && <Text size="xs" c="dimmed">此来源已受信任。</Text>}
    {error && <Text size="xs" c="red" role="alert">{error}</Text>}
    {notice && <Text size="xs" role="status">{notice}</Text>}
  </details>;
}
