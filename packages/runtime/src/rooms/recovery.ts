import { randomUUID } from "node:crypto";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { RoomInvocationStartedSchema } from "../invocations/room.js";
import { RoomCommandError, activeRoomTurn } from "../member-sessions/tasks.js";
import { RoomService } from "../member-sessions/service.js";
import { processOwner, processOwnerIsLive } from "../fs/transactions.js";

type Started = ReturnType<typeof RoomInvocationStartedSchema.parse>;
type ProcessGroupGone = (owner: Started["owner"]) => boolean | Promise<boolean>;
type OwnerStatus = (owner: Started["owner"]) => "live" | "dead" | "unknown";

export interface RoomRecoveryOptions {
  processGroupGone?: ProcessGroupGone;
  ownerStatus?: OwnerStatus;
  signalProcessGroup?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  wait?: () => Promise<void>;
}

export type RoomRecoveryStopResult = "confirmed" | "pending" | "already_settled";

function defaultProcessGroupGone(owner: Started["owner"]): boolean {
  if (owner.host !== os.hostname()) return false;
  try {
    process.kill(-owner.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function defaultOwnerStatus(owner: Started["owner"]): "live" | "dead" | "unknown" {
  if (owner.host !== os.hostname() || owner.start === null) return "unknown";
  try {
    if (!processOwnerIsLive(owner)) return "dead";
    const actual = processOwner(owner.pid);
    return actual.start === null ? "unknown" : actual.start === owner.start ? "live" : "dead";
  } catch {
    return "unknown";
  }
}

function defaultSignalProcessGroup(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try { process.kill(-pid, signal); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") throw error;
  }
}

/**
 * Reconciles local provider ownership after a process restart. Recovery never
 * infers a successful provider result: it either proves the exact process
 * group is gone and freezes the turn as unknown, or retains stopping ownership.
 */
export class RoomRecoveryService {
  private readonly processGroupGone: ProcessGroupGone;
  private readonly ownerStatus: OwnerStatus;
  private readonly signalProcessGroup: NonNullable<RoomRecoveryOptions["signalProcessGroup"]>;
  private readonly wait: NonNullable<RoomRecoveryOptions["wait"]>;

  constructor(readonly service: RoomService, options: RoomRecoveryOptions = {}) {
    this.processGroupGone = options.processGroupGone ?? defaultProcessGroupGone;
    this.ownerStatus = options.ownerStatus ?? defaultOwnerStatus;
    this.signalProcessGroup = options.signalProcessGroup ?? defaultSignalProcessGroup;
    this.wait = options.wait ?? (() => delay(1500));
  }

  async recover(roomId: string): Promise<string[]> {
    const initial = this.service.store.read(roomId);
    const events: string[] = [];
    for (const turn of initial.turns.filter(item => activeRoomTurn(item.state))) {
      const current = this.service.store.read(roomId).turns.find(item => item.id === turn.id);
      if (!current || !activeRoomTurn(current.state)) continue;
      if (!current.invocationStartedRef) {
        events.push(await this.freezeUnknown(roomId, current.id, current.epoch, "重启恢复未发现进程启动证据，执行结果未知"));
        continue;
      }
      const started = this.readStarted(roomId, current.invocationStartedRef);
      const gone = await this.processGroupGone(started.owner);
      if (gone) {
        events.push(await this.freezeUnknown(roomId, current.id, current.epoch, "重启恢复已确认进程组退出，执行结果未知", started));
        continue;
      }
      await this.markStopping(roomId, current.id, current.epoch, started.owner, true);
      if (await this.stopProcessGroup(started.owner)) {
        events.push(await this.freezeUnknown(roomId, current.id, current.epoch, "重启恢复已停止旧进程组，执行结果未知", started));
      }
    }
    return events;
  }

  async stop(roomId: string, turnId: string): Promise<RoomRecoveryStopResult> {
    const state = this.service.store.read(roomId);
    const turn = state.turns.find(item => item.id === turnId);
    if (!turn || ["succeeded", "failed", "cancelled", "interrupted"].includes(turn.state)) return "already_settled";
    if (!turn.invocationStartedRef) {
      if (turn.invocationRef || turn.recoveryRef) {
        await this.freezeUnknown(roomId, turn.id, turn.epoch, "缺少进程启动确认，执行结果未知");
        return "confirmed";
      }
      if (turn.state !== "stopping") await this.markStopping(roomId, turn.id, turn.epoch, null);
      await this.service.confirmTurnStopped(roomId, { turnId: turn.id, epoch: turn.epoch, outcome: "clean", evidence: "未创建进程，已确认停止" });
      return "confirmed";
    }
    const started = this.readStarted(roomId, turn.invocationStartedRef);
    if (turn.state !== "stopping") await this.markStopping(roomId, turn.id, turn.epoch, started.owner);
    if (!(await this.stopProcessGroup(started.owner))) return "pending";
    if (turn.recoveryRef) await this.freezeUnknown(roomId, turn.id, turn.epoch, "重启后已确认旧进程组退出，执行结果仍未知", started);
    else await this.service.confirmTurnStopped(roomId, { turnId: turn.id, epoch: turn.epoch, outcome: "clean", evidence: "已核实原进程身份并确认进程组退出" });
    return "confirmed";
  }

  private async stopProcessGroup(owner: Started["owner"]): Promise<boolean> {
    if (owner.host !== os.hostname()) return false;
    if (await this.processGroupGone(owner)) return true;
    // A reused PID or an unverifiable start identity cannot authorize signals.
    // A surviving group without its original leader remains visibly stopping.
    if (this.ownerStatus(owner) !== "live") return false;
    this.signalProcessGroup(owner.pid, "SIGTERM");
    await this.wait();
    if (await this.processGroupGone(owner)) return true;
    if (this.ownerStatus(owner) !== "live") return false;
    this.signalProcessGroup(owner.pid, "SIGKILL");
    await this.wait();
    return this.processGroupGone(owner);
  }

  private readStarted(roomId: string, ref: string): Started {
    try { return RoomInvocationStartedSchema.parse(JSON.parse(this.service.store.readBlob(roomId, ref).toString("utf8"))); }
    catch { throw new RoomCommandError("回合启动证据损坏，无法安全回收"); }
  }

  private async markStopping(roomId: string, turnId: string, epoch: number, owner: Started["owner"] | null, recovered = false): Promise<void> {
    const reason = "重启恢复等待旧进程退出，执行结果未知";
    const recoveryRef = recovered ? this.service.store.putBlob(roomId, JSON.stringify({ schemaVersion: 1, kind: "room-recovery", turnId, priorEpoch: epoch, owner, reason, recoveredAt: new Date().toISOString() })) : undefined;
    await this.service.store.transact(roomId, { idempotencyKey: `recovery.stopping:${turnId}:${epoch}:${recovered ? "restart" : "control"}`, commandHash: "1".repeat(64) }, state => {
      const turn = state.turns.find(item => item.id === turnId && item.epoch === epoch);
      if (!turn || !activeRoomTurn(turn.state)) return { events: [], receipt: { status: "accepted", entityId: turnId, entityRevision: null, reason: "已由其他收尾路径处理" } };
      turn.state = "stopping";
      if (recoveryRef) { turn.recoveryRef = recoveryRef; turn.interruptionReason = reason; }
      if (turn.taskId && turn.purpose === "execute") {
        const task = state.tasks.find(item => item.id === turn.taskId);
        if (task && task.state !== "running") { task.state = "running"; task.revision++; }
      }
      return { events: [{ id: randomUUID(), type: "turn.changed", actorId: "user", entityId: turn.id, goalId: turn.goalId, message: owner ? `保留进程组 ${owner.pid} 的停止占用` : "回合进入停止确认" }], receipt: { status: "accepted", entityId: turn.id, entityRevision: null, reason: "" } };
    });
  }

  private async freezeUnknown(roomId: string, turnId: string, epoch: number, reason: string, started?: Started): Promise<string> {
    const recoveryRef = this.service.store.putBlob(roomId, JSON.stringify({
      schemaVersion: 1, kind: "room-recovery", turnId, priorEpoch: epoch, reason,
      started: started ?? null, ownerStatus: started ? this.ownerStatus(started.owner) : "unknown", recoveredAt: new Date().toISOString(),
    }));
    const result = await this.service.store.transact(roomId, { idempotencyKey: `recovery.interrupted:${turnId}:${epoch}`, commandHash: "3".repeat(64) }, state => {
      const turn = state.turns.find(item => item.id === turnId && item.epoch === epoch && activeRoomTurn(item.state));
      if (!turn) return { events: [], receipt: { status: "accepted", entityId: turnId, entityRevision: null, reason: "已由其他收尾路径处理" } };
      turn.state = "interrupted";
      turn.epoch++;
      turn.interruptionReason = reason;
      turn.recoveryRef = recoveryRef;
      if (turn.taskId && turn.purpose === "execute") {
        const task = state.tasks.find(item => item.id === turn.taskId);
        if (task && task.state === "running") { task.state = "interrupted"; task.nextStep = "旧回合结果未知，请用户核对后继续或放弃"; task.revision++; }
      }
      const events: import("../member-sessions/store.js").RoomEventDraft[] = [{ id: randomUUID(), type: "turn.changed", actorId: "user", entityId: turn.id, goalId: turn.goalId, message: reason }];
      this.service.settleAfterTurn(state, (type, entityId, message, goalId = turn.goalId) => events.push({ id: randomUUID(), type, actorId: "user", entityId, goalId, message }));
      return { events, receipt: { status: "accepted", entityId: turn.id, entityRevision: null, reason } };
    });
    return result.receipt.entityId ?? turnId;
  }
}
