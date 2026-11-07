export const workTerminal = (state: string) => ["completed", "failed", "cancelled"].includes(state);
export const workLive = (state: string) => ["active", "paused", "waiting_user", "ready_for_user"].includes(state);
