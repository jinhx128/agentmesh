import type { StudioApiClient, StudioApiJsonResponse } from "./client.js";

export interface StudioReviewerSessionClosePayload {
  schema_version: 1;
  status: "closed";
  closed: number;
}

export interface StudioReviewerSessionPurgePayload {
  schema_version: 1;
  status: "purged";
  removed: number;
}

export interface StudioReviewerSessionMutationError {
  error: string;
}

export type StudioReviewerSessionCloseResponse = StudioApiJsonResponse<
  StudioReviewerSessionClosePayload | StudioReviewerSessionMutationError
>;

export type StudioReviewerSessionPurgeResponse = StudioApiJsonResponse<
  StudioReviewerSessionPurgePayload | StudioReviewerSessionMutationError
>;

export function closeStudioReviewerSession(
  client: StudioApiClient,
  sessionRef: string,
): Promise<StudioReviewerSessionCloseResponse> {
  return client.deleteJsonWithStatus<
    StudioReviewerSessionClosePayload | StudioReviewerSessionMutationError
  >(`/api/v1/reviewer-sessions/${encodeURIComponent(sessionRef)}`);
}

export function purgeExpiredStudioReviewerSessions(
  client: StudioApiClient,
): Promise<StudioReviewerSessionPurgeResponse> {
  return client.postJsonWithStatus<
    StudioReviewerSessionPurgePayload | StudioReviewerSessionMutationError
  >("/api/v1/reviewer-sessions/purge-expired", {});
}
