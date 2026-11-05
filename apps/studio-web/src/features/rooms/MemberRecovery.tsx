import { roomBrowserStorage } from "./storage.js";
import { StudioApiError } from "../../api/client.js";
import { Alert, Button, Checkbox, Group, Loader, Paper, Stack, Text, Textarea, Title } from "@mantine/core";
import { useCallback, useEffect, useState } from "react";
import { readRecoveryPending, saveRecoveryPending, clearRecoveryPending, type MemberRecoveryView } from "../../api/recovery.js";
import type { RoomWorkspaceController } from "./hooks.js";
export function MemberRecovery({ memberId, controller: c }: { memberId: string; controller: RoomWorkspaceController }) {
  const [view,setView]=useState<MemberRecoveryView|null>(null),[error,setError]=useState<string|null>(null),[evidence,setEvidence]=useState(''),[approved,setApproved]=useState(false),[busy,setBusy]=useState(false);
  const [pending,setPending]=useState<{expectedHash:string;requestId:string;evidence:string;sharePublicHistory:true}|null>(null);
  const scope=`member:${c.data?.workspace.id}:${c.data?.roomId}:${memberId}`;
  const reload=useCallback(async()=>{try{setView(await c.api.memberRecovery(memberId));setError(null);}catch(e){setError(String(e));}},[c.api,memberId]);
  useEffect(()=>{void reload();},[reload]);
  useEffect(()=>{try{const saved=readRecoveryPending(roomBrowserStorage,scope);if(saved?.sharePublicHistory){setPending({...saved,sharePublicHistory:true});setEvidence(saved.evidence);setApproved(true);}}catch(e){setError(String(e));}},[scope]);
  const replace=async()=>{
    if(!view?.hash||!approved||!evidence.trim()||busy)return;
    const input=pending??{expectedHash:view.hash,requestId:crypto.randomUUID(),evidence:evidence.trim(),sharePublicHistory:true as const};setBusy(true);
    try{saveRecoveryPending(roomBrowserStorage,scope,input);setPending(input);await c.api.replaceMemberSession(memberId,input);clearRecoveryPending(roomBrowserStorage,scope,input.requestId);setPending(null);setEvidence('');setApproved(false);await reload();await c.refresh();}catch(e){if(e instanceof StudioApiError&&[400,409,422].includes(e.status??0)){clearRecoveryPending(roomBrowserStorage,scope,input.requestId);setPending(null);}setError(String(e));}finally{setBusy(false);}
  };
  return <Paper withBorder p="sm"><Stack gap="xs"><Group justify="space-between"><Title order={5}>会话恢复</Title><Button size="compact-xs" variant="subtle" disabled={busy} onClick={()=>void reload()}>核对最新证据</Button></Group>
    {error&&<Alert color="red">{error}</Alert>}{!view&&!error&&<Loader size="xs" />}{view&&<><Text size="sm">状态：{view.state} · 绑定版本：{view.epoch??'无'} · 调用：{view.attemptId??'尚无'}</Text><Text size="sm">{view.reason}</Text>
    {(view.canReplace||pending)&&<><Text size="xs">本会话有 {view.publicMessageCount} 条公开消息。新会话按当前上下文上限补读公开内容，原生隐藏记忆不会继承；这不是原会话无缝续接。</Text>
      <Textarea label="核对说明" value={evidence} onChange={e=>setEvidence(e.currentTarget.value)} disabled={!!pending} maxLength={2000}/>
      <Checkbox label="批准用本会话公开历史建立替代会话，保留旧证据" checked={approved} onChange={e=>setApproved(e.currentTarget.checked)} disabled={!!pending}/>
      <Button size="xs" loading={busy} disabled={!approved||!evidence.trim()} onClick={()=>void replace()}>{pending?'重试确认同一恢复请求':'创建替代会话'}</Button>
    </>}</>}
  </Stack></Paper>;
}
