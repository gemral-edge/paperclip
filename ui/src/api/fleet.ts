import type { QueryClient } from "@tanstack/react-query";
import { api } from "./client";

export interface FleetStatus {
  pausable: number;
  fleetPaused: number;
  otherPaused: number;
  running: number;
  queued: number;
  oldestQueuedAt: string | null;
  maxRunning: number;
  /** Issues whose run the pause cancelled and that resume will hand back. */
  pendingRequeue: number;
  /** Agents the button never pauses (server FLEET_PAUSE_EXEMPT_AGENT_IDS). Optional: older servers omit it. */
  exemptAgentNames?: string[];
}

export const fleetApi = {
  status: (companyId: string) => api.get<FleetStatus>(`/companies/${companyId}/fleet/status`),
  pause: (companyId: string) =>
    api.post<{ paused: number; cancelledRuns: number; status: FleetStatus }>(`/companies/${companyId}/fleet/pause`, {}),
  resume: (companyId: string) =>
    api.post<{ resumed: number; requeued: number; status: FleetStatus }>(`/companies/${companyId}/fleet/resume`, {}),
};

/** Pause/resume/cancel touches agents, runs and dashboard counts — refresh every view that shows them. */
export function invalidateAgentRuntimeQueries(queryClient: QueryClient) {
  for (const key of [["agents"], ["live-runs"], ["dashboard"], ["heartbeats"], ["fleet"]]) {
    queryClient.invalidateQueries({ queryKey: key });
  }
}
