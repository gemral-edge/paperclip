import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "@/lib/router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AGENT_ROLE_LABELS, type Agent, type AgentRole, type Issue } from "@paperclipai/shared";
import { ApiError } from "../api/client";
import { agentsApi } from "../api/agents";
import { invalidateAgentRuntimeQueries } from "../api/fleet";
import { heartbeatsApi, type LiveRunForIssue } from "../api/heartbeats";
import { issuesApi } from "../api/issues";
import type { TranscriptEntry } from "../adapters";
import { queryKeys } from "../lib/queryKeys";
import { cn, relativeTime } from "../lib/utils";
import { getRecentAssigneeIds, sortAgentsByRecency, trackRecentAssignee } from "../lib/recent-assignees";
import { Check, ChevronDown, ExternalLink, Pause, Play, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Identity } from "./Identity";
import { AgentIcon } from "./AgentIconPicker";
import { RunTranscriptView } from "./transcript/RunTranscriptView";
import { useLiveRunTranscripts } from "./transcript/useLiveRunTranscripts";

// Server caps minCount at 20; 16 matches UnifiedTasksAndActivity on the shared ["liveRuns", companyId, "dashboard"] cache key.
const MIN_DASHBOARD_RUNS = 16;

// "Live" = đang chạy thật. `queued` = đang xếp hàng chờ chỗ (fleet-throttle) — KHÔNG phải live.
function isRunActive(run: LiveRunForIssue): boolean {
  return run.status === "running";
}

/** True when a run can still be stopped/cancelled from the dashboard card. */
export function isRunCancellable(status: string): boolean {
  return status === "queued" || status === "running";
}

export interface CancelRunDeps {
  cancelRun: (runId: string) => Promise<unknown>;
  updateIssue: (id: string, data: Record<string, unknown>) => Promise<unknown>;
  listLiveRunsForIssue: (issueId: string) => Promise<Array<{ id: string; status: string }>>;
}

const defaultCancelRunDeps: CancelRunDeps = {
  cancelRun: (runId) => heartbeatsApi.cancel(runId),
  updateIssue: (id, data) => issuesApi.update(id, data),
  listLiveRunsForIssue: (issueId) => heartbeatsApi.liveRunsForIssue(issueId),
};

/** Cancel a queued/running heartbeat run, mark its linked issue cancelled, and drain promoted wakeups. */
export async function cancelRunAndLinkedIssue(
  run: Pick<LiveRunForIssue, "id" | "issueId">,
  deps: CancelRunDeps = defaultCancelRunDeps,
): Promise<void> {
  await deps.cancelRun(run.id);
  if (!run.issueId) return;

  try {
    await deps.updateIssue(run.issueId, { status: "cancelled" });
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 404)) {
      throw err;
    }
  }

  for (let pass = 0; pass < 5; pass += 1) {
    const remaining = await deps.listLiveRunsForIssue(run.issueId);
    const cancellable = remaining.filter(
      (r) => r.id !== run.id && isRunCancellable(r.status),
    );
    if (cancellable.length === 0) break;
    await Promise.all(cancellable.map((r) => deps.cancelRun(r.id)));
  }
}

export interface ReassignRunDeps {
  updateIssue: (id: string, data: Record<string, unknown>) => Promise<unknown>;
  cancelRun: (runId: string) => Promise<unknown>;
}

const defaultReassignRunDeps: ReassignRunDeps = {
  updateIssue: (id, data) => issuesApi.update(id, data),
  cancelRun: (runId) => heartbeatsApi.cancel(runId),
};

/**
 * Chuyển vé của thẻ run sang agent khác (chị Jennie 07/12): đổi người nhận (server tự đánh thức agent mới,
 * kèm bình luận ghi vết) rồi hủy lượt đang chờ/chạy của agent cũ để 2 agent không cùng làm 1 vé.
 * Lượt cũ đã kết thúc trước khi kịp hủy (404/409) thì bỏ qua — vé đã sang người mới.
 */
export async function reassignRunIssue(
  run: Pick<LiveRunForIssue, "id" | "status" | "issueId">,
  to: { id: string; name: string },
  fromName: string,
  deps: ReassignRunDeps = defaultReassignRunDeps,
): Promise<void> {
  if (!run.issueId) throw new Error("Lượt này không gắn vé nào để chuyển.");
  await deps.updateIssue(run.issueId, {
    assigneeAgentId: to.id,
    assigneeUserId: null,
    comment: `Chuyển vé từ ${fromName} sang ${to.name} (bấm trên bảng điều khiển).`,
  });
  if (!isRunCancellable(run.status)) return;
  try {
    await deps.cancelRun(run.id);
  } catch (err) {
    if (!(err instanceof ApiError && (err.status === 404 || err.status === 409))) throw err;
  }
}

const RUN_FILTERS = [
  { id: "all", label: "Tất cả", match: () => true },
  { id: "running", label: "Đang chạy", match: (s: string) => s === "running" },
  { id: "queued", label: "Xếp hàng", match: (s: string) => s === "queued" },
  { id: "failed", label: "Lỗi", match: (s: string) => s === "failed" || s === "timed_out" },
  { id: "done", label: "Xong", match: (s: string) => s === "succeeded" || s === "cancelled" },
] as const;
type RunFilterId = (typeof RUN_FILTERS)[number]["id"];

function roleLabel(agent: Agent | undefined): string {
  if (!agent) return "Khác";
  return AGENT_ROLE_LABELS[agent.role as AgentRole] ?? agent.role ?? "Khác";
}

interface ActiveAgentsPanelProps {
  companyId: string;
}

export function ActiveAgentsPanel({ companyId }: ActiveAgentsPanelProps) {
  const [filter, setFilter] = useState<RunFilterId>("all");
  const [groupByRole, setGroupByRole] = useState(false);

  const {
    data: liveRuns,
    isLoading: isRunsLoading,
    isError: isRunsError,
    error: runsError,
    refetch: refetchRuns,
  } = useQuery({
    queryKey: [...queryKeys.liveRuns(companyId), "dashboard"],
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId, MIN_DASHBOARD_RUNS),
    refetchInterval: 5_000,
    refetchOnWindowFocus: true,
  });

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    refetchInterval: 15_000,
    refetchOnWindowFocus: true,
  });
  const agentById = useMemo(() => new Map((agents ?? []).map((a) => [a.id, a])), [agents]);

  const allRuns = liveRuns ?? [];
  const counts = useMemo(() => {
    const map = new Map<RunFilterId, number>();
    for (const f of RUN_FILTERS) map.set(f.id, allRuns.filter((r) => f.match(r.status)).length);
    return map;
  }, [allRuns]);
  const activeFilter = RUN_FILTERS.find((f) => f.id === filter) ?? RUN_FILTERS[0];
  // Live now first, then queued, then finished; server order (newest first) kept inside each group.
  const statusRank = (s: string) => (s === "running" ? 0 : s === "queued" ? 1 : 2);
  const runs = allRuns
    .filter((r) => activeFilter.match(r.status))
    .map((r, i) => ({ r, i }))
    .sort((a, b) => statusRank(a.r.status) - statusRank(b.r.status) || a.i - b.i)
    .map(({ r }) => r);

  const groups = useMemo(() => {
    if (!groupByRole) return [{ label: null as string | null, runs }];
    const map = new Map<string, LiveRunForIssue[]>();
    for (const run of runs) {
      const label = roleLabel(agentById.get(run.agentId));
      map.set(label, [...(map.get(label) ?? []), run]);
    }
    return [...map.entries()]
      .sort((a, b) => a[0].localeCompare(b[0], "vi"))
      .map(([label, groupRuns]) => ({ label: label as string | null, runs: groupRuns }));
  }, [groupByRole, runs, agentById]);
  const { data: issues } = useQuery({
    queryKey: queryKeys.issues.list(companyId),
    queryFn: () => issuesApi.list(companyId),
    enabled: runs.length > 0,
  });

  const issueById = useMemo(() => {
    const map = new Map<string, Issue>();
    for (const issue of issues ?? []) {
      map.set(issue.id, issue);
    }
    return map;
  }, [issues]);

  const { transcriptByRun, hasOutputForRun } = useLiveRunTranscripts({
    runs,
    companyId,
    maxChunksPerRun: 120,
  });

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Agents</h3>
        <div className="flex flex-wrap items-center gap-1.5">
          {RUN_FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilter(f.id)}
              className={cn(
                "rounded-full border px-2.5 py-0.5 text-xs tabular-nums transition-colors",
                filter === f.id
                  ? "border-foreground/30 bg-accent text-foreground"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              {f.label} {counts.get(f.id) ?? 0}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setGroupByRole((v) => !v)}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-xs transition-colors",
              groupByRole ? "border-foreground/30 bg-accent text-foreground" : "border-border text-muted-foreground hover:text-foreground",
            )}
          >
            Nhóm theo vai trò
          </button>
        </div>
      </div>
      {isRunsLoading ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:gap-4 xl:grid-cols-4" aria-busy="true">
          {[1, 2, 3, 4].map((n) => (
            <div key={n} className="h-[320px] animate-pulse rounded-xl border border-border bg-background/50" />
          ))}
        </div>
      ) : isRunsError ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          <span>{runsError instanceof Error ? runsError.message : "Không tải được danh sách lượt chạy agent."}</span>
          <button
            type="button"
            onClick={() => void refetchRuns()}
            className="rounded-md border border-destructive/40 px-3 py-1 text-xs font-medium hover:bg-destructive/10 transition-colors"
          >
            Thử lại
          </button>
        </div>
      ) : runs.length === 0 ? (
        <div className="rounded-xl border border-border p-4">
          <p className="text-sm text-muted-foreground">
            {allRuns.length === 0 ? "Chưa có lượt chạy agent gần đây." : `Không có lượt nào ở mục "${activeFilter.label}".`}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {groups.map((group) => (
            <div key={group.label ?? "all"}>
              {group.label && (
                <p className="mb-2 text-xs font-medium text-muted-foreground">
                  {group.label} · {group.runs.length}
                </p>
              )}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:gap-4 xl:grid-cols-4">
                {group.runs.map((run) => (
                  <AgentRunCard
                    key={run.id}
                    run={run}
                    agent={agentById.get(run.agentId)}
                    agents={agents ?? []}
                    companyId={companyId}
                    issue={run.issueId ? issueById.get(run.issueId) : undefined}
                    transcript={transcriptByRun.get(run.id) ?? []}
                    hasOutput={hasOutputForRun(run.id)}
                    isActive={isRunActive(run)}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function AgentPauseToggle({ agent, companyId }: { agent: Agent; companyId: string }) {
  const queryClient = useQueryClient();
  const paused = agent.status === "paused";
  const mutation = useMutation({
    mutationFn: () => (paused ? agentsApi.resume(agent.id, companyId) : agentsApi.pause(agent.id, companyId)),
    onSuccess: () => invalidateAgentRuntimeQueries(queryClient),
  });
  if (agent.status === "terminated" || agent.status === "pending_approval") return null;
  const label = paused ? `${agent.name} đang dừng, bấm để bật lại` : `Tạm dừng ${agent.name}`;
  return (
    <button
      type="button"
      title={mutation.isError ? "Không thực hiện được, bấm thử lại" : label}
      aria-label={label}
      disabled={mutation.isPending}
      onClick={(e) => {
        e.stopPropagation();
        mutation.mutate();
      }}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-1 text-[10px] transition-colors disabled:opacity-50",
        mutation.isError
          ? "border-red-500/40 text-red-600 dark:text-red-400"
          : paused
            ? "border-amber-500/40 text-amber-600 hover:bg-amber-500/10 dark:text-amber-400"
            : "border-border/70 bg-background/70 text-muted-foreground hover:text-foreground",
      )}
    >
      {/* Paused shows a labelled pill, not ▶, so it never looks like the run-now button. */}
      <Pause className="h-2.5 w-2.5" />
      {paused && "Đã dừng"}
    </button>
  );
}

export interface RunNowDeps {
  startNow: (runId: string) => Promise<unknown>;
  wakeupAgent: (
    agentId: string,
    data: {
      source?: "timer" | "assignment" | "on_demand" | "automation";
      triggerDetail?: "manual" | "ping" | "callback" | "system";
      reason?: string | null;
      payload?: Record<string, unknown> | null;
    },
    companyId?: string,
  ) => Promise<{ id?: string; status?: string } | { status: "skipped" }>;
  invokeAgent: (agentId: string, companyId?: string) => Promise<{ id?: string; status?: string }>;
  listLiveRunsForIssue: (issueId: string) => Promise<Array<{ id: string; status: string; agentId: string }>>;
  listLiveRunsForCompany: (
    companyId: string,
    minCount?: number,
  ) => Promise<Array<{ id: string; status: string; agentId: string; issueId?: string | null }>>;
}

const defaultRunNowDeps: RunNowDeps = {
  startNow: (runId) => heartbeatsApi.startNow(runId),
  wakeupAgent: (targetAgentId, data, targetCompanyId) =>
    agentsApi.wakeup(targetAgentId, data, targetCompanyId),
  invokeAgent: (targetAgentId, targetCompanyId) =>
    agentsApi.invoke(targetAgentId, targetCompanyId),
  listLiveRunsForIssue: (issueId) => heartbeatsApi.liveRunsForIssue(issueId),
  listLiveRunsForCompany: (targetCompanyId, minCount) =>
    heartbeatsApi.liveRunsForCompany(targetCompanyId, minCount),
};

function isStaleQueuedRunError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 404) return true;
  if (err.status === 409) {
    const body = err.body as { reason?: string } | null;
    return body?.reason === "not_queued";
  }
  return false;
}

/**
 * Start a dashboard run card immediately, recovering gracefully when a stale tab
 * holds an old queued runId or when wakeup/invoke queues behind the fleet throttle.
 */
export async function runCardNow(
  run: Pick<LiveRunForIssue, "id" | "status" | "issueId">,
  agentId: string,
  companyId: string,
  deps: RunNowDeps = defaultRunNowDeps,
) {
  if (run.status === "queued") {
    try {
      return await deps.startNow(run.id);
    } catch (err) {
      if (!isStaleQueuedRunError(err)) {
        throw err;
      }
      // Thẻ trên UI đã cũ sau khi treo tab > 5 phút: kiểm tra run mới nhất của issue/agent
      const freshRuns = run.issueId
        ? await deps.listLiveRunsForIssue(run.issueId).catch(() => [])
        : await deps.listLiveRunsForCompany(companyId, MIN_DASHBOARD_RUNS).catch(() => []);
      const matchingRuns = run.issueId
        ? freshRuns
        : freshRuns.filter((candidate) => candidate.agentId === agentId);
      const alreadyRunning = matchingRuns.find((candidate) => candidate.status === "running");
      if (alreadyRunning) {
        return alreadyRunning;
      }
      const freshQueued = matchingRuns.find(
        (candidate) => candidate.status === "queued" && candidate.id !== run.id,
      );
      if (freshQueued) {
        return await deps.startNow(freshQueued.id);
      }
      // Không còn run queued/running nào trên server -> chuyển thẳng sang wakeup/invoke bên dưới
    }
  }

  if (run.issueId) {
    const result = await deps.wakeupAgent(
      agentId,
      {
        source: "on_demand",
        triggerDetail: "manual",
        reason: "rerun_from_dashboard",
        payload: { issueId: run.issueId },
      },
      companyId,
    );
    if (!result || !("id" in result) || !result.id) {
      throw new Error("Agent chưa nhận lượt mới (đang bận hoặc không gọi được)");
    }
    if (result.status === "queued") {
      return await deps.startNow(result.id);
    }
    return result;
  }

  const result = await deps.invokeAgent(agentId, companyId);
  if (!result || !("id" in result) || !result.id) {
    throw new Error("Agent chưa nhận lượt mới (đang bận hoặc không gọi được)");
  }
  if (result.status === "queued") {
    return await deps.startNow(result.id);
  }
  return result;
}

/**
 * ▶ on a run card. Queued → start now (past the fleet throttle). Finished → run the same
 * issue again, or a fresh heartbeat when the run had no issue. Hidden while running.
 */
export function RunNowButton({ run, agent, companyId }: { run: LiveRunForIssue; agent: Agent; companyId: string }) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => runCardNow(run, agent.id, companyId),
    onSettled: () => invalidateAgentRuntimeQueries(queryClient),
  });
  const resetMutation = mutation.reset;

  useEffect(() => {
    resetMutation();
  }, [run.id, run.status, resetMutation]);

  if (run.status === "running") return null;
  const paused = agent.status === "paused";
  const label = paused
    ? "Agent đang dừng, bật lại agent trước"
    : run.status === "queued"
      ? "Chạy ngay lượt đang chờ (vượt giới hạn chạy cùng lúc)"
      : run.issueId
        ? "Chạy lại việc này"
        : "Chạy heartbeat ngay";
  const errorText = mutation.error instanceof Error ? mutation.error.message : "Không chạy được, bấm thử lại";
  return (
    <button
      type="button"
      title={mutation.isError ? errorText : label}
      aria-label={label}
      disabled={paused || mutation.isPending}
      onClick={(e) => {
        e.stopPropagation();
        mutation.mutate();
      }}
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-1 text-[10px] transition-colors disabled:opacity-40",
        mutation.isError
          ? "border-red-500/40 text-red-600 dark:text-red-400"
          : "border-cyan-500/40 text-cyan-700 hover:bg-cyan-500/10 dark:text-cyan-300",
      )}
    >
      <Play className="h-2.5 w-2.5" />
    </button>
  );
}

/**
 * Tên agent trên thẻ run = nút mở khung chọn agent để chuyển vé (cùng khuôn ô "Người nhận" của
 * IssueProperties: Popover + ô tìm + danh sách, xác nhận ngay trong khung). Thẻ không gắn vé → tên tĩnh.
 */
export function ReassignAgentSelect({
  run,
  agents,
  issue,
  companyId,
}: {
  run: LiveRunForIssue;
  agents: Agent[];
  issue?: Issue;
  companyId: string;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [pending, setPending] = useState<Agent | null>(null);
  const options = useMemo(
    () =>
      sortAgentsByRecency(
        agents.filter((a) => a.status !== "terminated" || a.id === run.agentId),
        getRecentAssigneeIds(),
      ),
    [agents, run.agentId],
  );
  const mutation = useMutation({
    mutationFn: (to: Agent) => reassignRunIssue(run, { id: to.id, name: to.name }, run.agentName),
    onSuccess: (_data, to) => {
      trackRecentAssignee(to.id);
      setOpen(false);
      invalidateAgentRuntimeQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ["issues"] });
      queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(companyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.activity(companyId) });
    },
  });

  if (!run.issueId || options.length < 2) {
    return <Identity name={run.agentName} size="sm" className="min-w-0 [&>span:last-child]:!text-[11px]" />;
  }

  const issueLabel = issue?.identifier ?? run.issueId.slice(0, 8);
  const errorText = mutation.error instanceof Error ? mutation.error.message : "Không chuyển được, thử lại";
  const q = search.trim().toLowerCase();
  const filtered = q ? options.filter((a) => a.name.toLowerCase().includes(q)) : options;
  const cancelNote = isRunCancellable(run.status)
    ? `Lượt ${run.status === "running" ? "đang chạy" : "đang xếp hàng"} của ${run.agentName} sẽ bị hủy.`
    : null;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (mutation.isPending) return;
        setOpen(next);
        if (!next) {
          setSearch("");
          setPending(null);
          mutation.reset();
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Chuyển vé ${issueLabel} cho agent khác`}
          title={mutation.isSuccess ? "Đã chuyển, đang cập nhật…" : `Bấm để chuyển vé ${issueLabel} cho agent khác`}
          disabled={mutation.isSuccess}
          onClick={(e) => e.stopPropagation()}
          className={cn(
            "group -ml-1 inline-flex min-w-0 max-w-full items-center gap-1 rounded-md px-1 py-0.5 transition-colors disabled:opacity-60",
            open ? "bg-accent" : "hover:bg-accent/60",
          )}
        >
          <Identity name={run.agentName} size="sm" className="min-w-0 [&>span:last-child]:!text-[11px]" />
          <ChevronDown
            className={cn(
              "h-3 w-3 shrink-0 text-muted-foreground/60 transition-transform group-hover:text-foreground",
              open && "rotate-180",
            )}
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={16}
        className="w-64 p-1"
        onClick={(e) => e.stopPropagation()}
      >
        {pending ? (
          <div className="space-y-2 p-2 text-xs">
            <p className="font-medium text-foreground">Chuyển vé {issueLabel}?</p>
            <p className="text-muted-foreground">
              Từ <span className="font-medium text-foreground">{run.agentName}</span> sang{" "}
              <span className="font-medium text-foreground">{pending.name}</span>.
              {cancelNote ? ` ${cancelNote}` : ""}
            </p>
            {mutation.isError && (
              <p role="alert" className="text-red-600 dark:text-red-400">{errorText}</p>
            )}
            <div className="flex justify-end gap-1.5 pt-1">
              <button
                type="button"
                disabled={mutation.isPending}
                onClick={() => { setPending(null); mutation.reset(); }}
                className="rounded-md border border-border px-2.5 py-1 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
              >
                Quay lại
              </button>
              <button
                type="button"
                disabled={mutation.isPending}
                aria-busy={mutation.isPending}
                onClick={() => mutation.mutate(pending)}
                className="rounded-md bg-foreground px-2.5 py-1 font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                {mutation.isPending ? "Đang chuyển…" : "Chuyển vé"}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="mb-1 border-b border-border px-2 pb-1 pt-1">
              <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                Chuyển {issueLabel} cho
              </p>
              <input
                className="mt-1 w-full bg-transparent py-1 text-base outline-none placeholder:text-muted-foreground/50 sm:text-xs"
                placeholder="Tìm agent…"
                aria-label="Tìm agent để chuyển vé"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                autoFocus
              />
            </div>
            <div className="max-h-64 overflow-y-auto overscroll-contain">
              {filtered.length === 0 ? (
                <p className="px-2 py-3 text-center text-xs text-muted-foreground">Không có agent nào khớp.</p>
              ) : (
                filtered.map((a) => {
                  const isCurrent = a.id === run.agentId;
                  return (
                    <button
                      type="button"
                      key={a.id}
                      disabled={isCurrent}
                      onClick={() => setPending(a)}
                      className={cn(
                        "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors",
                        isCurrent ? "cursor-default bg-accent" : "hover:bg-accent/50",
                      )}
                    >
                      <AgentIcon icon={a.icon} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{a.name}</span>
                      {a.status === "paused" && (
                        <span className="shrink-0 rounded bg-amber-500/10 px-1.5 py-[1px] text-[9px] font-medium text-amber-600 dark:text-amber-400">
                          tạm dừng
                        </span>
                      )}
                      {isCurrent && <Check className="h-3 w-3 shrink-0 text-muted-foreground" />}
                    </button>
                  );
                })
              )}
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * Nút Hủy trên thẻ run khi lượt đang `queued` hoặc `running`: hủy lượt chạy và đóng issue liên kết sang `cancelled`.
 */
export function CancelRunButton({
  run,
  issue,
  companyId,
}: {
  run: LiveRunForIssue;
  issue?: Issue;
  companyId: string;
}) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => cancelRunAndLinkedIssue(run),
    onSuccess: () => {
      invalidateAgentRuntimeQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: ["issues"] });
      queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(companyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.activity(companyId) });
    },
  });

  if (!isRunCancellable(run.status)) return null;

  const issueLabel = issue?.identifier ?? (run.issueId ? run.issueId.slice(0, 8) : null);
  const label =
    run.status === "running"
      ? issueLabel
        ? `Hủy lượt đang chạy và hủy issue ${issueLabel}`
        : "Hủy lượt đang chạy"
      : issueLabel
        ? `Hủy lượt xếp hàng và hủy issue ${issueLabel}`
        : "Hủy lượt xếp hàng";
  const errorText = mutation.error instanceof Error ? mutation.error.message : "Không hủy được, bấm thử lại";

  return (
    <button
      type="button"
      title={mutation.isPending ? "Đang hủy…" : mutation.isError ? errorText : label}
      aria-label={mutation.isPending ? "Đang hủy…" : label}
      disabled={mutation.isPending || mutation.isSuccess}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        mutation.mutate();
      }}
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-1 text-[10px] transition-colors disabled:opacity-40",
        mutation.isPending && "animate-pulse",
        mutation.isError
          ? "border-red-500/60 bg-red-500/15 text-red-700 dark:text-red-300"
          : mutation.isSuccess
            ? "border-muted-foreground/30 bg-muted text-muted-foreground"
            : "border-red-500/35 bg-red-500/[0.06] text-red-600 hover:bg-red-500/15 dark:text-red-400",
      )}
    >
      <X className="h-2.5 w-2.5" />
    </button>
  );
}

function AgentRunCard({
  run,
  agent,
  agents,
  companyId,
  issue,
  transcript,
  hasOutput,
  isActive,
}: {
  run: LiveRunForIssue;
  agent?: Agent;
  agents: Agent[];
  companyId: string;
  issue?: Issue;
  transcript: TranscriptEntry[];
  hasOutput: boolean;
  isActive: boolean;
}) {
  const navigate = useNavigate();
  const cardLink = run.issueId
    ? `/issues/${issue?.identifier ?? run.issueId}`
    : `/agents/${run.agentId}`;

  return (
    <div
      className={cn(
        "flex h-[320px] flex-col overflow-hidden rounded-xl border shadow-sm cursor-pointer transition-colors",
        isActive
          ? "border-cyan-500/25 bg-cyan-500/[0.04] shadow-[0_16px_40px_rgba(6,182,212,0.08)] hover:bg-cyan-500/[0.07]"
          : "border-border bg-background/70 hover:bg-accent/30",
      )}
      onClick={() => navigate(cardLink)}
    >
      <div className="border-b border-border/60 px-3 py-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              {isActive ? (
                <span className="relative flex h-2.5 w-2.5 shrink-0">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-cyan-400 opacity-70" />
                  <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-cyan-500" />
                </span>
              ) : (
                <span className="inline-flex h-2.5 w-2.5 shrink-0 rounded-full bg-muted-foreground/35" />
              )}
              <ReassignAgentSelect run={run} agents={agents} issue={issue} companyId={companyId} />
            </div>
            <div className="mt-2 flex items-center gap-2 text-[11px] text-muted-foreground">
              <span>{isActive ? "Live now" : run.status === "queued" ? `Queued ${relativeTime(run.createdAt)}` : run.finishedAt ? `Finished ${relativeTime(run.finishedAt)}` : `Started ${relativeTime(run.createdAt)}`}</span>
              {!isActive && run.status && (
                <span className={cn(
                  "px-1.5 py-[1px] rounded text-[9px] font-medium uppercase tracking-wider",
                  run.status === "succeeded" || run.status === "success" || run.status === "completed" ? "bg-green-500/10 text-green-600 dark:text-green-400" :
                  run.status === "failed" || run.status === "timed_out" || run.status === "error" ? "bg-red-500/10 text-red-600 dark:text-red-400" :
                  run.status === "cancelled" || run.status === "queued" ? "bg-amber-500/10 text-amber-600 dark:text-amber-400" :
                  "bg-muted text-muted-foreground"
                )}>
                  {run.status}
                </span>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {agent && <RunNowButton run={run} agent={agent} companyId={companyId} />}
            <CancelRunButton run={run} issue={issue} companyId={companyId} />
            {agent && <AgentPauseToggle agent={agent} companyId={companyId} />}
            <Link
              to={`/agents/${run.agentId}`}
              title={`Mở trang ${run.agentName}`}
              aria-label={`Mở trang ${run.agentName}`}
              onClick={(e) => e.stopPropagation()}
              className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background/70 px-2 py-1 text-[10px] text-muted-foreground transition-colors hover:text-foreground"
            >
              <ExternalLink className="h-2.5 w-2.5" />
            </Link>
          </div>
        </div>

        {run.issueId && (
          <div className="mt-3 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2 text-xs">
            <Link
              to={`/issues/${issue?.identifier ?? run.issueId}`}
              className={cn(
                "line-clamp-2 hover:underline",
                isActive ? "text-cyan-700 dark:text-cyan-300" : "text-muted-foreground hover:text-foreground",
              )}
              title={issue?.title ? `${issue?.identifier ?? run.issueId.slice(0, 8)} - ${issue.title}` : issue?.identifier ?? run.issueId.slice(0, 8)}
            >
              {issue?.identifier ?? run.issueId.slice(0, 8)}
              {issue?.title ? ` - ${issue.title}` : ""}
            </Link>
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <RunTranscriptView
          entries={transcript}
          density="compact"
          limit={5}
          streaming={isActive}
          collapseStdout
          thinkingClassName="!text-[10px] !leading-4"
          emptyMessage={hasOutput ? "Waiting for transcript parsing..." : isActive ? "Waiting for output..." : run.status === "queued" ? "Queued — waiting for a free run slot." : "No transcript captured."}
        />
      </div>
    </div>
  );
}
