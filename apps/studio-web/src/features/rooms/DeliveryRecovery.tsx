import { Alert, Button, Group, Loader, Paper, Stack, Text } from '@mantine/core';
import { useCallback } from 'react';
import type { RoomWorkspaceController } from './hooks.js';
import type { RoomNavigate } from './SourceLinks.js';
import { useRoomRead } from './read.js';
export function DeliveryRecovery({messageId,memberId,goalId,revision,controller:c,onOpen}:{messageId:string;memberId:string;goalId:string|null;revision:number;controller:RoomWorkspaceController;onOpen:RoomNavigate}) {
  const {value,error}=useRoomRead(useCallback(()=>c.api.messageDelivery(messageId),[c.api,messageId,revision]));
  if(error)return <Alert color="orange">{error}</Alert>;
  if(!value)return <Loader size="xs"/>;
  const latest=value.attempts.at(-1);
  return <Stack gap="xs"><Alert color={value.code==='none'?'blue':'orange'}>{value.reason}</Alert>
    {value.code==='resource'&&<Text size="sm">设置 → 恢复中心，可查看占用记录；未知启动不能直接释放。</Text>}
    {value.attempts.map(attempt=><Paper withBorder p="xs" key={attempt.turnId}><Text size="xs">尝试 {attempt.attemptId} · {attempt.state}{attempt.unspawned?' · 已确认未启动':''}</Text><Button size="compact-xs" variant="subtle" onClick={()=>onOpen({kind:'turn',id:attempt.turnId})}>查看此尝试的输出、动作与上下文</Button></Paper>)}
    <Group><Button size="xs" variant="light" onClick={()=>onOpen({kind:'member',id:memberId})}>查看成员能力与会话恢复</Button>
      {value.canRetry&&latest&&<Button size="xs" loading={c.busy} onClick={()=>void c.send({type:'turn.retry',turnId:latest.turnId,expectedEpoch:latest.epoch},goalId)}>重试未启动的尝试</Button>}
    </Group><Text size="xs" c="dimmed">重试保留旧记录并创建新尝试；最多连续重试3次。已启动或结果未知的调用须先核对，不会自动重发。</Text>
  </Stack>;
}
