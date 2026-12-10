import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { RoomService } from "../member-sessions/service.js";
import { RoomExecutionService } from "./executions.js";
import { RoomSoftwareService } from "./software.js";
import { activeRoomTurn, RoomCommandError } from "../member-sessions/tasks.js";
import { captureExecutionBoundary } from "../invocations/execution-boundary.js";
import { storageDirectory } from "../fs/transactions.js";
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** Drives only an explicit member request for a user-configured target/check.
 * Every transition is persisted in the normal execution/check references. */
export class RoomExecutionPump {
  private pumping: Promise<void> | null = null;
  lastError: string | null = null;
  constructor(readonly service: RoomService, readonly executions: RoomExecutionService, readonly software: RoomSoftwareService, private readonly configPath?: string) {}
  async configure(roomId:string,input:{taskId:string;expectedRevision:number;target:string;settingsPath:string;registeredCheckId:string;idempotencyKey:string}) {
    const target=realpathSync(input.target),settingsPath=realpathSync(input.settingsPath);
    captureExecutionBoundary({target,authorityPaths:[storageDirectory(this.service.store.workspace,['.agentmesh'],true),settingsPath]});
    if(!this.software.list().some(c=>c.id===input.registeredCheckId))throw new RoomCommandError('先登记固定检查命令');
    const result=await this.service.store.transact(roomId,{idempotencyKey:`execution.configure:${input.idempotencyKey}`,commandHash:hash(input)},state=>{
      const task=state.tasks.find(t=>t.id===input.taskId),goal=state.goals.find(g=>g.id===task?.goalId);
      if(!task||task.revision!==input.expectedRevision||!goal||goal.state!=='active'||state.room.currentGoalId!==goal.id||['done','cancelled','running'].includes(task.state)||state.turns.some(t=>t.taskId===task.id&&(activeRoomTurn(t.state)||t.state==='queued'))||state.executions.some(e=>e.taskId===task.id&&['reserved','running','awaiting_current','interrupted'].includes(e.state)))throw new RoomCommandError('任务不能修改执行配置');
      task.nativeExecution={target,settingsPath,registeredCheckId:input.registeredCheckId};delete task.executionRequest;task.revision++;
      return{events:[{id:randomUUID(),type:'task.changed',actorId:'user',entityId:task.id,goalId:goal.id,message:'用户配置了隔离目录与固定检查；写入及检查仍需精确授权'}],receipt:{status:'accepted',entityId:task.id,entityRevision:task.revision,reason:''}};
    });return result.state.tasks.find(t=>t.id===input.taskId)!;
  }
  pump(roomId:string) { if(this.pumping)return this.pumping;const work=this.advance(roomId);this.pumping=work;void work.finally(()=>{this.pumping=null;}).catch(()=>{});return work; }
  private async advance(roomId:string) {
    this.lastError = null;
    const initial=this.service.store.read(roomId);
    if(initial.room.state!=='open')return;
    for(const task of initial.tasks.filter(t=>t.executionRequest&&t.nativeExecution)) {
      try {
      const state=this.service.store.read(roomId),current=state.tasks.find(t=>t.id===task.id);
      if(!current?.executionRequest||!current.nativeExecution||current.userPaused)continue;
      const request=current.executionRequest,config=current.nativeExecution,goal=state.goals.find(g=>g.id===current.goalId);
      if(!goal||goal.state!=='active'||state.room.currentGoalId!==goal.id||request.goalGeneration!==goal.generation||request.configurationHash!==hash(config)||current.ownerId!==request.memberId)continue;
      if(state.turns.some(t=>(t.taskId===task.id||t.memberId===task.ownerId)&&(activeRoomTurn(t.state)||t.state==='queued'||t.state==='interrupted'&&!t.reconciliation)))continue;
      const startReceipt=state.receipts.find(r=>r.actionId===`execution.start:auto-${request.id}`);
      const execution=startReceipt?state.executions.find(e=>e.id===startReceipt.entityId):null;
      if(!execution){
        if(current.suspended)continue;
        await this.executions.start(roomId,{taskId:task.id,target:config.target,settingsPath:config.settingsPath,prompt:request.prompt,timeoutMs:Math.max(1000,Math.min(600000,goal.budget.activeDurationMs-goal.budget.activeElapsedMs)),idempotencyKey:`auto-${request.id}`,configPath:this.configPath,requestId:request.id});continue;
      }
      if(execution.state!=='succeeded')continue;
      const checkReceipt=state.receipts.find(r=>r.actionId===`software.check:auto-${request.id}`),check=checkReceipt?state.executions.find(e=>e.id===checkReceipt.entityId):null;
      if(!check){await this.software.check(roomId,{executionId:execution.id,registeredCheckId:config.registeredCheckId,idempotencyKey:`auto-${request.id}`});continue;}
      if(check.state==='succeeded'&&!state.artifactVersions.some(v=>v.executionBinding?.executionId===execution.id&&v.executionBinding?.checkResultRef===check.resultRef))await this.software.publishReport(roomId,{executionId:execution.id,checkExecutionId:check.id,idempotencyKey:`auto-${request.id}`});
      } catch { this.lastError = `任务 ${task.id} 的目录执行等待配置、授权或结果核对；其他任务继续处理`; }
    }
  }
}
