import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";
import {
  asString,
  asNumber,
  asBoolean,
  asStringArray,
  parseObject,
  parseJson,
  buildPaperclipEnv,
  readPaperclipRuntimeSkillEntries,
  joinPromptSections,
  buildInvocationEnvForLogs,
  ensureAbsoluteDirectory,
  ensureCommandResolvable,
  ensurePathInEnv,
  resolveCommandForLogs,
  renderTemplate,
  runChildProcess,
  synthesizeSpawnIdentity,
  writeSpawnContextManifest,
  loadAgentMorningNote,
  formatMorningNotePromptSection,
} from "@paperclipai/adapter-utils/server-utils";
import {
  parseClaudeStreamJson,
  describeClaudeFailure,
  detectClaudeLoginRequired,
  isClaudeMaxTurnsResult,
  isClaudeUnknownSessionError,
  isClaudePromptTooLong,
  isClaudeWeeklyLimitHit,
} from "./parse.js";
import { readClaudeToken, fetchClaudeQuota } from "./quota.js";
import { resolveClaudeDesiredSkillNames } from "./skills.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Create a tmpdir with `.claude/skills/` containing symlinks to skills from
 * the repo's `skills/` directory, so `--add-dir` makes Claude Code discover
 * them as proper registered skills.
 */
async function buildSkillsDir(config: Record<string, unknown>): Promise<string> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-skills-"));
  const target = path.join(tmp, ".claude", "skills");
  await fs.mkdir(target, { recursive: true });
  const availableEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredNames = new Set(
    resolveClaudeDesiredSkillNames(
      config,
      availableEntries,
    ),
  );
  for (const entry of availableEntries) {
    if (!desiredNames.has(entry.key)) continue;
    await fs.symlink(
      entry.source,
      path.join(target, entry.runtimeName),
    );
  }
  return tmp;
}

interface ClaudeExecutionInput {
  runId: string;
  agent: AdapterExecutionContext["agent"];
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  authToken?: string;
}

interface ClaudeRuntimeConfig {
  command: string;
  resolvedCommand: string;
  cwd: string;
  workspaceId: string | null;
  workspaceRepoUrl: string | null;
  workspaceRepoRef: string | null;
  env: Record<string, string>;
  loggedEnv: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
  extraArgs: string[];
}

function buildLoginResult(input: {
  proc: RunProcessResult;
  loginUrl: string | null;
}) {
  return {
    exitCode: input.proc.exitCode,
    signal: input.proc.signal,
    timedOut: input.proc.timedOut,
    stdout: input.proc.stdout,
    stderr: input.proc.stderr,
    loginUrl: input.loginUrl,
  };
}

function hasNonEmptyEnvValue(env: Record<string, string>, key: string): boolean {
  const raw = env[key];
  return typeof raw === "string" && raw.trim().length > 0;
}

function resolveClaudeBillingType(env: Record<string, string>): "api" | "subscription" {
  // Claude uses API-key auth when ANTHROPIC_API_KEY is present; otherwise rely on local login/session auth.
  return hasNonEmptyEnvValue(env, "ANTHROPIC_API_KEY") ? "api" : "subscription";
}

async function buildClaudeRuntimeConfig(input: ClaudeExecutionInput): Promise<ClaudeRuntimeConfig> {
  const { runId, agent, config, context, authToken } = input;

  const command = asString(config.command, "claude");
  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceStrategy = asString(workspaceContext.strategy, "");
  const workspaceId = asString(workspaceContext.workspaceId, "") || null;
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "") || null;
  const workspaceRepoRef = asString(workspaceContext.repoRef, "") || null;
  const workspaceBranch = asString(workspaceContext.branchName, "") || null;
  const workspaceWorktreePath = asString(workspaceContext.worktreePath, "") || null;
  const agentHome = asString(workspaceContext.agentHome, "") || null;
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const runtimeServiceIntents = Array.isArray(context.paperclipRuntimeServiceIntents)
    ? context.paperclipRuntimeServiceIntents.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const runtimeServices = Array.isArray(context.paperclipRuntimeServices)
    ? context.paperclipRuntimeServices.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const runtimePrimaryUrl = asString(context.paperclipRuntimePrimaryUrl, "");
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });

  const envConfig = parseObject(config.env);
  const hasExplicitApiKey =
    typeof envConfig.PAPERCLIP_API_KEY === "string" && envConfig.PAPERCLIP_API_KEY.trim().length > 0;
  // Synthesize full spawn identity from heartbeat context (denormalized
  // upstream by services/heartbeat.ts so we don't re-query DB here). Lets the
  // agent skip "GET /api/agents/me" + "GET /api/issues/{id}" round-trips at
  // every spawn — env vars + manifest file already have the answers.
  const spawnIdentity = synthesizeSpawnIdentity(
    agent as { id: string; companyId: string; name?: string | null; role?: string | null; title?: string | null; icon?: string | null },
    context as unknown as Record<string, unknown>,
    runId,
  );
  const env: Record<string, string> = { ...buildPaperclipEnv(agent, spawnIdentity) };
  env.PAPERCLIP_RUN_ID = runId;

  const wakeTaskId =
    (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
    (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
    null;
  const wakeReason =
    typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
      ? context.wakeReason.trim()
      : null;
  const wakeCommentId =
    (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
    (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
    null;
  const approvalId =
    typeof context.approvalId === "string" && context.approvalId.trim().length > 0
      ? context.approvalId.trim()
      : null;
  const approvalStatus =
    typeof context.approvalStatus === "string" && context.approvalStatus.trim().length > 0
      ? context.approvalStatus.trim()
      : null;
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];

  if (wakeTaskId) {
    env.PAPERCLIP_TASK_ID = wakeTaskId;
  }
  if (wakeReason) {
    env.PAPERCLIP_WAKE_REASON = wakeReason;
  }
  if (wakeCommentId) {
    env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
  }
  if (approvalId) {
    env.PAPERCLIP_APPROVAL_ID = approvalId;
  }
  if (approvalStatus) {
    env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
  }
  if (linkedIssueIds.length > 0) {
    env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  }
  if (effectiveWorkspaceCwd) {
    env.PAPERCLIP_WORKSPACE_CWD = effectiveWorkspaceCwd;
  }
  if (workspaceSource) {
    env.PAPERCLIP_WORKSPACE_SOURCE = workspaceSource;
  }
  if (workspaceStrategy) {
    env.PAPERCLIP_WORKSPACE_STRATEGY = workspaceStrategy;
  }
  if (workspaceId) {
    env.PAPERCLIP_WORKSPACE_ID = workspaceId;
  }
  if (workspaceRepoUrl) {
    env.PAPERCLIP_WORKSPACE_REPO_URL = workspaceRepoUrl;
  }
  if (workspaceRepoRef) {
    env.PAPERCLIP_WORKSPACE_REPO_REF = workspaceRepoRef;
  }
  if (workspaceBranch) {
    env.PAPERCLIP_WORKSPACE_BRANCH = workspaceBranch;
  }
  if (workspaceWorktreePath) {
    env.PAPERCLIP_WORKSPACE_WORKTREE_PATH = workspaceWorktreePath;
  }
  if (agentHome) {
    env.AGENT_HOME = agentHome;
  }
  if (workspaceHints.length > 0) {
    env.PAPERCLIP_WORKSPACES_JSON = JSON.stringify(workspaceHints);
  }
  if (runtimeServiceIntents.length > 0) {
    env.PAPERCLIP_RUNTIME_SERVICE_INTENTS_JSON = JSON.stringify(runtimeServiceIntents);
  }
  if (runtimeServices.length > 0) {
    env.PAPERCLIP_RUNTIME_SERVICES_JSON = JSON.stringify(runtimeServices);
  }
  if (runtimePrimaryUrl) {
    env.PAPERCLIP_RUNTIME_PRIMARY_URL = runtimePrimaryUrl;
  }

  for (const [key, value] of Object.entries(envConfig)) {
    if (typeof value === "string") env[key] = value;
  }

  if (authToken) {
    env.PAPERCLIP_API_KEY = authToken;
  } else if (!hasExplicitApiKey) {
    // Prevent parent process PAPERCLIP_API_KEY from leaking into the agent subprocess.
    env.PAPERCLIP_API_KEY = "";
  }

  // Write the spawn context manifest to cwd so the agent can `cat
  // .paperclip-spawn-context.json` once and skip per-spawn identity API calls
  // (eliminates 3-4 round-trip GET requests every heartbeat). Non-fatal if
  // write fails — env vars carry the same data as fallback.
  await writeSpawnContextManifest(cwd, spawnIdentity, env.PAPERCLIP_API_KEY ?? null);

  const runtimeEnv = ensurePathInEnv({ ...process.env, ...env });
  await ensureCommandResolvable(command, cwd, runtimeEnv);
  const resolvedCommand = await resolveCommandForLogs(command, cwd, runtimeEnv);
  const loggedEnv = buildInvocationEnvForLogs(env, {
    runtimeEnv,
    includeRuntimeKeys: ["HOME", "CLAUDE_CONFIG_DIR"],
    resolvedCommand,
  });

  const timeoutSec = asNumber(config.timeoutSec, 3600);
  const graceSec = asNumber(config.graceSec, 20);
  const extraArgs = (() => {
    const fromExtraArgs = asStringArray(config.extraArgs);
    if (fromExtraArgs.length > 0) return fromExtraArgs;
    return asStringArray(config.args);
  })();

  return {
    command,
    resolvedCommand,
    cwd,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    env,
    loggedEnv,
    timeoutSec,
    graceSec,
    extraArgs,
  };
}

export async function runClaudeLogin(input: {
  runId: string;
  agent: AdapterExecutionContext["agent"];
  config: Record<string, unknown>;
  context?: Record<string, unknown>;
  authToken?: string;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}) {
  const onLog = input.onLog ?? (async () => {});
  const runtime = await buildClaudeRuntimeConfig({
    runId: input.runId,
    agent: input.agent,
    config: input.config,
    context: input.context ?? {},
    authToken: input.authToken,
  });

  const proc = await runChildProcess(input.runId, runtime.command, ["login"], {
    cwd: runtime.cwd,
    env: runtime.env,
    timeoutSec: runtime.timeoutSec,
    graceSec: runtime.graceSec,
    onLog,
  });

  const loginMeta = detectClaudeLoginRequired({
    parsed: null,
    stdout: proc.stdout,
    stderr: proc.stderr,
  });

  return buildLoginResult({
    proc,
    loginUrl: loginMeta.loginUrl,
  });
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;

  const promptTemplate = asString(
    config.promptTemplate,
    "You are agent {{agent.id}} ({{agent.name}}). Continue your Paperclip work.",
  );
  const model = asString(config.model, "");
  const effort = asString(config.effort, "");
  const chrome = asBoolean(config.chrome, false);
  const maxTurns = asNumber(config.maxTurnsPerRun, 0);
  const dangerouslySkipPermissions = asBoolean(config.dangerouslySkipPermissions, false);
  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const instructionsFileDir = instructionsFilePath ? `${path.dirname(instructionsFilePath)}/` : "";
  const commandNotes = instructionsFilePath
    ? [
        `Injected agent instructions via --append-system-prompt-file ${instructionsFilePath} (with path directive appended)`,
      ]
    : [];

  const runtimeConfig = await buildClaudeRuntimeConfig({
    runId,
    agent,
    config,
    context,
    authToken,
  });
  const {
    command,
    resolvedCommand,
    cwd,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    env,
    loggedEnv,
    timeoutSec,
    graceSec,
    extraArgs,
  } = runtimeConfig;
  const effectiveEnv = Object.fromEntries(
    Object.entries({ ...process.env, ...env }).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const billingType = resolveClaudeBillingType(effectiveEnv);
  const skillsDir = await buildSkillsDir(config);

  // When instructionsFilePath is configured, create a combined temp file that
  // includes both the file content and the path directive, so we only need
  // --append-system-prompt-file (Claude CLI forbids using both flags together).
  let effectiveInstructionsFilePath: string | undefined = instructionsFilePath;
  if (instructionsFilePath) {
    try {
      const instructionsContent = await fs.readFile(instructionsFilePath, "utf-8");
      let goalsContent = "";
      try {
        const projectRoot = process.env.PROJECT_ROOT || "C:/Users/Jennie Chu/Desktop/Projects/crypto-pattern-scanner";
        const goalsPath = require("node:path").join(projectRoot, "memory", "goals.md");
        const projectsPath = require("node:path").join(projectRoot, "memory", "projects.md");
        
        if (require("node:fs").existsSync(goalsPath)) {
          goalsContent += `\n# MỤC TIÊU & ĐỊNH HƯỚNG CÔNG TY\n${await fs.readFile(goalsPath, "utf-8")}\n`;
        }
        if (require("node:fs").existsSync(projectsPath)) {
          goalsContent += `\n# DỰ ÁN ĐANG CHẠY\n${await fs.readFile(projectsPath, "utf-8")}\n`;
        }
      } catch (err) {
        // Skip quietly if missing
      }

      const pathDirective = `\nThe above agent instructions were loaded from ${instructionsFilePath}. Resolve any relative file references from ${instructionsFileDir}.`;
      const combinedPath = path.join(skillsDir, "agent-instructions.md");
      await fs.writeFile(combinedPath, goalsContent + "\n" + instructionsContent + pathDirective, "utf-8");
      effectiveInstructionsFilePath = combinedPath;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await onLog(
        "stderr",
        `[paperclip] Warning: could not read agent instructions file "${instructionsFilePath}": ${reason}\n`,
      );
      effectiveInstructionsFilePath = undefined;
    }
  }

  const runtimeSessionParams = parseObject(runtime.sessionParams);
  const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
  const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");

  // Hash-based session invalidation (mirrors gemini-local adapter): when
  // SOUL.md / AGENTS.md / TOOLS.md / HEARTBEAT.md of the agent change,
  // force a fresh session so the model re-reads the updated instructions
  // instead of silently resuming with stale conversation history.
  const instructionsFilePathForHash = (() => {
    const raw = asString((config as Record<string, unknown>).instructionsFilePath, "").trim();
    if (raw) return raw;
    // Fallback: derive from agent slug + agents/ dir if available
    const slug = asString((agent as unknown as Record<string, unknown>).slug, "").trim();
    if (slug) {
      const guess = path.join(cwd, "agents", slug, "AGENTS.md");
      if (existsSync(guess)) return guess;
    }
    return "";
  })();
  const personaDir = instructionsFilePathForHash ? path.dirname(instructionsFilePathForHash) : "";
  const PERSONA_FILE_NAMES = ["SOUL.md", "AGENTS.md", "TOOLS.md", "HEARTBEAT.md"];
  async function computePersonaHash(dir: string): Promise<string> {
    if (!dir) return "";
    const hash = createHash("sha256");
    for (const name of PERSONA_FILE_NAMES) {
      const p = path.join(dir, name);
      try {
        const buf = await fs.readFile(p);
        hash.update(name);
        hash.update("\0");
        hash.update(buf);
        hash.update("\0");
      } catch {
        hash.update(name);
        hash.update("\0MISSING\0");
      }
    }
    return hash.digest("hex");
  }
  const currentPersonaHash = await computePersonaHash(personaDir);
  const savedPersonaHash = asString(runtimeSessionParams.personaHash, "");
  const personaChanged =
    currentPersonaHash.length > 0 &&
    savedPersonaHash.length > 0 &&
    savedPersonaHash !== currentPersonaHash;
  const cwdMatches =
    runtimeSessionCwd.length === 0 || path.resolve(runtimeSessionCwd) === path.resolve(cwd);
  // Timer wakes must always start a fresh session so the agent reads HEARTBEAT.md
  // from the top and runs Pha 0 wake-gate with the new RUN_ID.  Resuming a prior
  // session causes the agent to continue old conversation context (e.g. issue-work
  // from a previous wake) and skip wake-gate entirely — confirmed root-cause of
  // GEM-728 (revenue-growth-officer silent for 6 days 2026-08-17→08-23).
  const isTimerWake =
    typeof context.wakeReason === "string" &&
    context.wakeReason.trim() === "heartbeat_timer";
  const canResumeSession =
    !isTimerWake && runtimeSessionId.length > 0 && cwdMatches && !personaChanged;
  const sessionId = canResumeSession ? runtimeSessionId : null;
  if (runtimeSessionId && !canResumeSession) {
    const reason = isTimerWake
      ? `timer wake (heartbeat_timer) — forcing fresh session so agent runs Pha 0 wake-gate`
      : !cwdMatches
        ? `saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${cwd}"`
        : personaChanged
          ? `persona files changed (${PERSONA_FILE_NAMES.join("/")}) — forcing fresh session so agent re-reads updated instructions`
          : "session cannot be resumed";
    await onLog(
      "stdout",
      `[paperclip] Claude session "${runtimeSessionId}" ${reason}.\n`,
    );
  }
  const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId,
    company: { id: agent.companyId },
    agent,
    run: { id: runId, source: "on_demand" },
    context,
  };
  const renderedPrompt = renderTemplate(promptTemplate, templateData);
  const renderedBootstrapPrompt =
    !sessionId && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
  const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();

  // 2026-04-18 — Explicit wake-focus notice.
  // Observed bug: CEO was woken by an @mention comment on GEM-105 / GEM-172
  // but transcripts showed it checking GEM-174 (the previous task) and
  // reporting "no new work". Root cause: Claude --resume keeps the
  // conversational context from the prior turn, and the agent's HEARTBEAT.md
  // rule ("read wake comment first") is in the system prompt but gets
  // out-weighed by the resumed convo's momentum.
  //
  // Fix: prepend a high-priority turn-level directive to stdin so the LATEST
  // message in the conversation explicitly tells Claude which issue + comment
  // to focus on. Only emitted when we have a real wake target; otherwise the
  // prompt is unchanged.
  // 2026-04-19 — wakeReason/wakeTaskId/wakeCommentId were computed inside
  // buildClaudeRuntimeConfig() and never re-derived here, causing
  // ReferenceError at runtime when the wake-focus block below was evaluated.
  // Mirror the extraction here (same logic as buildClaudeRuntimeConfig).
  const wakeTaskId =
    (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
    (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
    null;
  const wakeReason =
    typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
      ? context.wakeReason.trim()
      : null;
  const wakeCommentId =
    (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
    (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
    null;

  const wakeFocusNotice = (() => {
    if (!wakeReason) return "";
    const isCommentWake =
      wakeReason === "issue_comment_mentioned" ||
      wakeReason === "issue_commented" ||
      wakeReason === "issue_reopened_via_comment";
    const isAssignWake = wakeReason === "issue_assigned";
    if (!isCommentWake && !isAssignWake) return "";
    const taskLine = wakeTaskId ? `Issue ID: ${wakeTaskId}` : "";
    const commentLine = wakeCommentId ? `Comment ID: ${wakeCommentId}` : "";
    const focusLines = [taskLine, commentLine].filter((line) => line.length > 0);
    if (focusLines.length === 0) return "";
    const action = isCommentWake
      ? [
          wakeReason === "issue_comment_mentioned"
            ? "YOU WERE WOKEN BECAUSE A NEW COMMENT MENTIONS YOU."
            : wakeReason === "issue_reopened_via_comment"
              ? "YOU WERE WOKEN BECAUSE THE ISSUE WAS REOPENED VIA A NEW COMMENT."
              : "YOU WERE WOKEN BECAUSE A NEW COMMENT WAS POSTED ON AN ISSUE ASSIGNED TO YOU.",
          "Your first action THIS TURN must be to read that specific comment and respond to its request.",
          "Do NOT scan other issues or report 'no new work' until you have read and addressed this comment.",
          "Do NOT assume the comment is unrelated to your current task — the commenter may be asking you to change approach, clarifying earlier assumptions, or correcting your previous reply.",
          "GET /api/issues/<ID> and GET /api/issues/<ID>/comments, find the wake comment by its Comment ID, then act on it.",
          "ALSO GET /api/issues/<ID>/attachments — the user may have attached screenshots/images/files to the issue or to the wake comment.",
          "Each attachment has `issueCommentId` (matches wake comment when set) and `contentPath` (/api/attachments/<id>/content) — READ the content for any attachment whose issueCommentId matches the wake comment, or whose issueCommentId is null (issue-level attachment).",
          "Images (jpeg/png/webp) downloaded from contentPath MUST be inspected before you respond — do NOT claim you 'don't see' an issue if there are unread attachments.",
          "To inspect an image: curl -H \"Authorization: Bearer $PAPERCLIP_API_KEY\" http://localhost:3100/api/attachments/<id>/content -o /tmp/att-<id>.png, then use the Read tool on that local path (the Read tool reads image bytes directly for jpeg/png/webp).",
        ].join(" ")
      : [
          "YOU WERE WOKEN BECAUSE A NEW ISSUE WAS ASSIGNED TO YOU.",
          "Your first action THIS TURN must be to read that issue and begin working it.",
          "Do NOT continue a previous task until you have read the newly assigned issue.",
          "ALSO GET /api/issues/<ID>/attachments — the reporter may have attached screenshots/files. Each attachment has `contentPath` (/api/attachments/<id>/content); download and inspect images before responding.",
        ].join(" ");
    return [
      "## Wake focus (DO THIS FIRST)",
      ...focusLines,
      `Wake reason: ${wakeReason}`,
      "",
      action,
    ].join("\n");
  })();

  const fallbackSlug = asString((agent as unknown as Record<string, unknown>).slug, "").trim() || null;
  const agentMorningNote = await loadAgentMorningNote({
    cwd,
    instructionsFilePath,
    fallbackSlug,
  });
  const morningNoteSection = agentMorningNote ? formatMorningNotePromptSection(agentMorningNote) : "";
  if (agentMorningNote) {
    commandNotes.push(
      `Auto-injected agent morning note (~${morningNoteSection.length} chars from ${agentMorningNote.filePath})`,
    );
  }

  const prompt = joinPromptSections([
    morningNoteSection,
    renderedBootstrapPrompt,
    sessionHandoffNote,
    wakeFocusNotice,
    renderedPrompt,
  ]);
  const promptMetrics = {
    promptChars: prompt.length,
    bootstrapPromptChars: renderedBootstrapPrompt.length,
    sessionHandoffChars: sessionHandoffNote.length,
    heartbeatPromptChars: renderedPrompt.length,
  };

  const buildClaudeArgs = (resumeSessionId: string | null) => {
    const args = ["--print", "-", "--output-format", "stream-json", "--verbose"];
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    if (dangerouslySkipPermissions) args.push("--dangerously-skip-permissions");
    if (chrome) args.push("--chrome");
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (maxTurns > 0) args.push("--max-turns", String(maxTurns));
    if (effectiveInstructionsFilePath) {
      args.push("--append-system-prompt-file", effectiveInstructionsFilePath);
    }
    args.push("--add-dir", skillsDir);

    // GEMRAL FIX 2026-04-19: Grant read access to Content Center knowledge dir
    // for content/social agents (GEM-183 — social-media-manager couldn't access
    // SOP/framework docs outside its workspace). Adds only if the path exists
    // so non-Jennie dev machines don't break.
    const ccKnowledgeDir = "D:/Claude Projects/App Content Jennie/gem-content-center/knowledge";
    if (existsSync(ccKnowledgeDir)) {
      args.push("--add-dir", ccKnowledgeDir);
    }
    const ccSopDir = "D:/Claude Projects/App Content Jennie/gem-content-center";
    if (existsSync(ccSopDir)) {
      args.push("--add-dir", ccSopDir);
    }

    // GEMRAL FIX 2026-04-19 (Jennie req): Grant phong-thuy-de-vuong project +
    // its web-dashboard (bazi API etc.) so agents working on astrology / bazi
    // features can read code + data without workspace swaps.
    const ptdvRoot = "C:/Users/Jennie Chu/Desktop/Projects/App Phong Thủy Đế Vương";
    if (existsSync(ptdvRoot)) {
      args.push("--add-dir", ptdvRoot);
    }
    const ptdvDashboard = "C:/Users/Jennie Chu/Desktop/Projects/App Phong Thủy Đế Vương/web-dashboard";
    if (existsSync(ptdvDashboard)) {
      args.push("--add-dir", ptdvDashboard);
    }

    // GEMRAL FIX 2026-04-06: Load MCP configs so heartbeat agents get same
    // tools as chat-path agents (which router.ts already handles).
    // Merges project root .mcp.json (defaults like Supabase) with per-agent
    // mcp.json (overrides like CRM MCP). Last config wins on key conflict.
    // Fixes: all heartbeat agents (CTO/CFO/financial/sales-closer/...) had
    // no Supabase MCP access, only CEO worked (via chat path).
    // 1. Project root .mcp.json (provides Supabase HTTP MCP for ALL agents)
    const projectRootMcp = path.join(cwd, ".mcp.json");
    if (existsSync(projectRootMcp)) {
      args.push("--mcp-config", projectRootMcp);
    }
    // 2. Per-agent mcp.json (optional override/extend, e.g. CRM MCP)
    if (instructionsFilePath) {
      const agentDir = path.dirname(instructionsFilePath);
      const agentMcp = path.join(agentDir, "mcp.json");
      if (existsSync(agentMcp)) {
        args.push("--mcp-config", agentMcp);
      }
    }

    if (extraArgs.length > 0) args.push(...extraArgs);
    return args;
  };

  const parseFallbackErrorMessage = (proc: RunProcessResult) => {
    const stderrLine =
      proc.stderr
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) ?? "";

    if ((proc.exitCode ?? 0) === 0) {
      return "Failed to parse claude JSON output";
    }

    return stderrLine
      ? `Claude exited with code ${proc.exitCode ?? -1}: ${stderrLine}`
      : `Claude exited with code ${proc.exitCode ?? -1}`;
  };

  const runAttempt = async (resumeSessionId: string | null) => {
    const args = buildClaudeArgs(resumeSessionId);
    if (onMeta) {
      await onMeta({
        adapterType: "claude_local",
        command: resolvedCommand,
        cwd,
        commandArgs: args,
        commandNotes,
        env: loggedEnv,
        prompt,
        promptMetrics,
        context,
      });
    }

    const proc = await runChildProcess(runId, command, args, {
      cwd,
      env,
      stdin: prompt,
      timeoutSec,
      graceSec,
      onSpawn,
      onLog,
    });

    const parsedStream = parseClaudeStreamJson(proc.stdout);
    const parsed = parsedStream.resultJson ?? parseJson(proc.stdout);
    return { proc, parsedStream, parsed };
  };

  const toAdapterResult = (
    attempt: {
      proc: RunProcessResult;
      parsedStream: ReturnType<typeof parseClaudeStreamJson>;
      parsed: Record<string, unknown> | null;
    },
    opts: { fallbackSessionId: string | null; clearSessionOnMissingSession?: boolean },
  ): AdapterExecutionResult => {
    const { proc, parsedStream, parsed } = attempt;
    const loginMeta = detectClaudeLoginRequired({
      parsed,
      stdout: proc.stdout,
      stderr: proc.stderr,
    });
    const errorMeta =
      loginMeta.loginUrl != null
        ? {
            loginUrl: loginMeta.loginUrl,
          }
        : undefined;

    if (proc.timedOut) {
      return {
        exitCode: proc.exitCode,
        signal: proc.signal,
        timedOut: true,
        errorMessage: `Timed out after ${timeoutSec}s`,
        errorCode: "timeout",
        errorMeta,
        clearSession: Boolean(opts.clearSessionOnMissingSession),
      };
    }

    if (!parsed) {
      return {
        exitCode: proc.exitCode,
        signal: proc.signal,
        timedOut: false,
        errorMessage: parseFallbackErrorMessage(proc),
        errorCode: loginMeta.requiresLogin ? "claude_auth_required" : null,
        errorMeta,
        resultJson: {
          stdout: proc.stdout,
          stderr: proc.stderr,
        },
        clearSession: Boolean(opts.clearSessionOnMissingSession),
      };
    }

    const usage =
      parsedStream.usage ??
      (() => {
        const usageObj = parseObject(parsed.usage);
        return {
          inputTokens: asNumber(usageObj.input_tokens, 0),
          cachedInputTokens: asNumber(usageObj.cache_read_input_tokens, 0),
          outputTokens: asNumber(usageObj.output_tokens, 0),
        };
      })();

    const resolvedSessionId =
      parsedStream.sessionId ??
      (asString(parsed.session_id, opts.fallbackSessionId ?? "") || opts.fallbackSessionId);
    const resolvedSessionParams = resolvedSessionId
      ? ({
        sessionId: resolvedSessionId,
        cwd,
        ...(currentPersonaHash ? { personaHash: currentPersonaHash } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
        ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
      } as Record<string, unknown>)
      : null;
    const clearSessionForMaxTurns = isClaudeMaxTurnsResult(parsed);

    const failed = (proc.exitCode ?? 0) !== 0 || parsed.is_error === true;

    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: false,
      errorMessage: !failed
        ? null
        : describeClaudeFailure(parsed) ?? `Claude exited with code ${proc.exitCode ?? -1}`,
      errorCode: failed && loginMeta.requiresLogin ? "claude_auth_required" : null,
      errorMeta,
      usage,
      sessionId: resolvedSessionId,
      sessionParams: resolvedSessionParams,
      sessionDisplayId: resolvedSessionId,
      provider: "anthropic",
      biller: "anthropic",
      model: parsedStream.model || asString(parsed.model, model),
      billingType,
      costUsd: parsedStream.costUsd ?? asNumber(parsed.total_cost_usd, 0),
      resultJson: parsed,
      summary: parsedStream.summary || asString(parsed.result, ""),
      clearSession: clearSessionForMaxTurns || Boolean(opts.clearSessionOnMissingSession && !resolvedSessionId),
    };
  };

  try {
    const initial = await runAttempt(sessionId ?? null);
    if (initial.proc.timedOut) {
      await onLog(
        "stdout",
        `[paperclip:telemetry] ${JSON.stringify({ event: "timeout", timeoutSec, at: new Date().toISOString() })}\n`,
      );
    }
    if (
      sessionId &&
      !initial.proc.timedOut &&
      (initial.proc.exitCode ?? 0) !== 0 &&
      initial.parsed &&
      isClaudeUnknownSessionError(initial.parsed)
    ) {
      await onLog(
        "stdout",
        `[paperclip] Claude resume session "${sessionId}" is unavailable; retrying with a fresh session.\n`,
      );
      await onLog(
        "stdout",
        `[paperclip:telemetry] ${JSON.stringify({ event: "retry", reason: "unknown_session", sessionId, retryNo: 1, at: new Date().toISOString() })}\n`,
      );
      const retry = await runAttempt(null);
      return toAdapterResult(retry, { fallbackSessionId: null, clearSessionOnMissingSession: true });
    }

    // When a resumed session has grown too large (conversation history overflow),
    // drop the session and retry with a fresh context window so the agent is not
    // permanently stuck.
    if (
      sessionId &&
      !initial.proc.timedOut &&
      (initial.proc.exitCode ?? 0) !== 0 &&
      initial.parsed &&
      isClaudePromptTooLong(initial.parsed)
    ) {
      await onLog(
        "stdout",
        `[paperclip] Claude session "${sessionId}" context is too long; retrying with a fresh session.\n`,
      );
      await onLog(
        "stdout",
        `[paperclip:telemetry] ${JSON.stringify({ event: "retry", reason: "prompt_too_long", sessionId, retryNo: 1, at: new Date().toISOString() })}\n`,
      );
      const retry = await runAttempt(null);
      return toAdapterResult(retry, { fallbackSessionId: null, clearSessionOnMissingSession: true });
    }

    // When Claude Code's weekly usage limit is hit there is no point retrying —
    // the quota won't recover until the billing period resets. Instead, surface
    // a dedicated errorCode so the Paperclip server can either cooldown until
    // resetsAt or fall back to the Antigravity provider.
    if (
      !initial.proc.timedOut &&
      (initial.proc.exitCode ?? 0) !== 0 &&
      initial.parsed &&
      isClaudeWeeklyLimitHit(initial.parsed)
    ) {
      let resetsAt: string | null = null;
      try {
        const token = await readClaudeToken();
        if (token) {
          const windows = await fetchClaudeQuota(token);
          const weeklyWindow = windows.find((w) =>
            /week/i.test(typeof w.label === "string" ? w.label : ""),
          );
          resetsAt = typeof weeklyWindow?.resetsAt === "string" ? weeklyWindow.resetsAt : null;
        }
      } catch {
        // best-effort: quota fetch failing should not block the error response
      }
      await onLog(
        "stdout",
        `[paperclip] Claude weekly usage limit hit. Reset at: ${resetsAt ?? "unknown"}. Consider enabling Antigravity fallback.\n`,
      );
      await onLog(
        "stdout",
        `[paperclip:telemetry] ${JSON.stringify({ event: "weekly_limit_hit", resetsAt, at: new Date().toISOString() })}\n`,
      );
      const base = toAdapterResult(initial, { fallbackSessionId: runtimeSessionId || runtime.sessionId });
      return {
        ...base,
        errorCode: "claude_weekly_limit",
        errorMeta: { ...(base.errorMeta ?? {}), resetsAt },
      };
    }

    return toAdapterResult(initial, { fallbackSessionId: runtimeSessionId || runtime.sessionId });
  } finally {
    fs.rm(skillsDir, { recursive: true, force: true }).catch(() => {});
  }
}
