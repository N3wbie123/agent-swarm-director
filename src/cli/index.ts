#!/usr/bin/env node
process.env.NODE_NO_WARNINGS = "1";

/**
 * ASD v2.7.0 Unified Terminal CLI & Internal Hook Runner (src/cli/index.ts)
 *
 * Implements 5 User Commands + 2 Internal Runners:
 * 1. asd sync [--force] [--home <dir>]:
 *    - Calls runAsdSync (installer.ts) to deploy global-only configurations.
 * 2. asd status [--json]:
 *    - Reads active session & tasks from SQLite; renders live progress board.
 *    - Detects unapplied auto-stash and prints warning.
 * 3. asd doctor [--json]:
 *    - Runs fast zero-token diagnostic probe (runAsdDoctor); exits 0 if healthy, 1 on error.
 * 4. asd clean [--pop] [--all]:
 *    - Cleans leftover .asd/wt/* worktrees and runs git worktree prune.
 *    - Deletes orphaned asd/wt-* branches.
 *    - With --pop: restores auto-stashed work and clears stashed_work_sha in SQLite.
 * 5. asd uninstall [--home <dir>]:
 *    - Calls runAsdUninstall (installer.ts) to surgically restore user configurations.
 * 6. asd hook <pre-tool-use|stop> [--harness <id>]:
 *    - Evaluates policy guards and formats output per target harness adapter.
 * 7. asd mcp:
 *    - Starts AsdMcpServer stdio JSON-RPC transport.
 *
 * Invariants:
 * - Erasable TypeScript only (zero enums, type-only imports where applicable).
 * - Zero external runtime npm dependencies.
 */

import * as child_process from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { finalizeSubagentArtifacts } from "../core/spawner.ts";
import { setDriverHarnessSessionId } from "../core/drivers.ts";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import {
  runAsdDoctor,
  runAsdSync,
  runAsdUninstall,
  runAsdUpdate,
} from "../adapters/installer.ts";
import { getAdapter } from "../adapters/registry.ts";
import {
  checkForRemoteUpdate,
  formatTerminalUpdateBanner,
  loadRoutingConfig,
  resolveAsdPaths,
} from "../core/config.ts";
import {
  migrateLegacyDatabases,
  openProjectDb,
  type MigrateLegacyDbResult,
  type SessionRow,
  type SqliteDriver,
  type TaskRow,
} from "../core/db.ts";
import {
  DEFAULT_HARNESS_TOOL_MANIFEST,
  evaluatePreToolUse,
  evaluateStopHook,
  type PreToolUsePayload,
  type StopHookPayload,
} from "../core/policy.ts";
import { redactSecrets } from "../core/redact.ts";
import { resolveOpenCodeCapabilityProfile } from "../core/opencode-profile.ts";
import { getForegroundSessionId, renderProgressBoard } from "../core/render.ts";
import {
  ASD_VERSION,
  type AgentRole,
  type HarnessId,
  type SubagentTransportMode,
} from "../core/types.ts";
import {
  buildSessionDemotion,
  extractHookProjectRoot,
  extractHookSessionInfo,
  linkHarnessSessionToAsdSession,
  recordCliRecentSession,
} from "../core/session-tracker.ts";
import {
  readAsyncDispatchJob,
  waitForAsyncDispatch,
  writeAsyncDispatchJob,
} from "../core/subagent-control.ts";
import { cleanupWorktree, recoverOrphanedTasks, runGit } from "../core/workspace.ts";
import { scanSubagentLogs, type SubagentLogRecord } from "../core/subagent-logs.ts";

// ============================================================================
// CLI Argument Parsing
// ============================================================================

export interface CliArgs {
  command: string;
  subcommand?: string;
  flags: {
    force?: boolean;
    json?: boolean;
    pop?: boolean;
    all?: boolean;
    purgeOrphans?: boolean;
    cleanLegacy?: boolean;
    noUpdateCheck?: boolean;
    help?: boolean;
    version?: boolean;
    noPath?: boolean;
    refreshModels?: boolean;
    noModelProbe?: boolean;
    fromMarkdown?: boolean;
    diff?: boolean;
    print?: boolean;
    async?: boolean;
  };
  options: {
    home?: string;
    harness?: string;
    payload?: string;
    file?: string;
    output?: string;
    projectRoot?: string;
    port?: number;
    session?: string;
    task?: string;
    turn?: number;
    mode?: string;
    track?: "DIRECT" | "LIGHT" | "HEAVY";
    transport?: SubagentTransportMode;
    timeout?: number;
    openCodeSession?: string;
    action?: string;
    title?: string;
    tasks?: string;
    topic?: string;
    proposal?: string;
    proposalFile?: string;
    summary?: string;
    files?: string;
    cmd?: string;
    harnesses?: string;
    roles?: string;
    models?: string;
    count?: number;
  };
  rest: string[];
  parseError?: string;
}

const VALUE_OPTIONS = new Set([
  "--home",
  "--harness",
  "--payload",
  "--file",
  "--output",
  "-o",
  "--session",
  "--session-id",
  "--task",
  "--task-id",
  "--turn",
  "--mode",
  "--track",
  "--transport",
  "--timeout",
  "--open-code-session",
  "--opencode-session",
  "--action",
  "--title",
  "--tasks",
  "--topic",
  "--proposal",
  "--proposal-file",
  "--summary",
  "--files",
  "--harnesses",
  "--roles",
  "--models",
  "--count",
  "--cmd",
  "--verify-cmd",
  "--project",
  "--project-root",
  "--projectRoot",
  "--port",
]);

function parseStrictInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function detectFirstCommandHint(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      return args[i + 1] || "";
    }
    if (VALUE_OPTIONS.has(arg)) {
      i++;
      continue;
    }
    if (arg === "-p") {
      const peek = args[i + 1];
      if (peek && /^\d+$/.test(peek)) {
        i++;
      }
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return "";
}

export function parseCliArgs(args: string[]): CliArgs {
  const flags: CliArgs["flags"] = {};
  const options: CliArgs["options"] = {};
  const positional: string[] = [];
  let parseError: string | undefined;

  const setError = (msg: string) => {
    if (!parseError) parseError = msg;
  };

  const firstCommand = detectFirstCommandHint(args);

  const readOptVal = (arg: string, prefix: string, nextIdx: () => string | undefined): string | undefined => {
    if (arg === prefix) return nextIdx();
    if (arg.startsWith(`${prefix}=`)) return arg.substring(prefix.length + 1);
    return undefined;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const next = () => args[++i];
    if (arg === "--") {
      positional.push(...args.slice(i + 1));
      break;
    } else if (arg === "--help" || arg === "-h") {
      flags.help = true;
    } else if (arg === "--version" || arg === "-v") {
      flags.version = true;
    } else if (arg === "--force") {
      flags.force = true;
    } else if (arg === "--json") {
      flags.json = true;
    } else if (arg === "--pop") {
      flags.pop = true;
    } else if (arg === "--all") {
      flags.all = true;
    } else if (arg === "--purge-orphans") {
      flags.purgeOrphans = true;
    } else if (arg === "--clean-legacy") {
      flags.cleanLegacy = true;
    } else if (arg === "--no-update-check") {
      flags.noUpdateCheck = true;
    } else if (arg === "--no-path" || arg === "--noPath") {
      flags.noPath = true;
    } else if (arg === "--refresh-models" || arg === "--refreshModels") {
      flags.refreshModels = true;
    } else if (arg === "--no-model-probe" || arg === "--noModelProbe") {
      flags.noModelProbe = true;
    } else if (arg === "--from-markdown" || arg === "--from-md") {
      flags.fromMarkdown = true;
    } else if (arg === "--diff") {
      flags.diff = true;
    } else if (arg === "--print") {
      flags.print = true;
    } else if (arg === "--async") {
      flags.async = true;
    } else if (arg === "-p" || arg.startsWith("-p=")) {
      const inlinePort = arg.startsWith("-p=") ? arg.substring(3) : undefined;
      const isPortCmd = firstCommand === "ui" || firstCommand === "dashboard";
      const isPrintCmd = firstCommand === "resume" || firstCommand === "handoff";
      const peek = args[i + 1];
      if (inlinePort !== undefined || isPortCmd || (!isPrintCmd && peek !== undefined && /^\d+$/.test(peek))) {
        const rawPort = inlinePort !== undefined ? inlinePort : next();
        const p = parseStrictInt(rawPort);
        if (p === null || p < 0 || p > 65535) {
          setError(`Invalid --port value '${rawPort ?? ""}': expected integer between 0 and 65535.`);
        } else {
          options.port = p;
        }
      } else {
        flags.print = true;
      }
    } else if (arg === "--home" || arg.startsWith("--home=")) {
      options.home = readOptVal(arg, "--home", next);
    } else if (arg === "--harness" || arg.startsWith("--harness=")) {
      options.harness = readOptVal(arg, "--harness", next);
    } else if (arg === "--payload" || arg.startsWith("--payload=")) {
      options.payload = readOptVal(arg, "--payload", next);
    } else if (arg === "--file" || arg.startsWith("--file=")) {
      options.file = readOptVal(arg, "--file", next);
    } else if (arg === "--output" || arg.startsWith("--output=") || arg === "-o" || arg.startsWith("-o=")) {
      options.output = readOptVal(arg, arg.startsWith("-o") ? "-o" : "--output", next);
    } else if (arg === "--session" || arg.startsWith("--session=") || arg === "--session-id" || arg.startsWith("--session-id=")) {
      options.session = readOptVal(arg, arg.startsWith("--session-id") ? "--session-id" : "--session", next);
    } else if (arg === "--task" || arg.startsWith("--task=") || arg === "--task-id" || arg.startsWith("--task-id=")) {
      options.task = readOptVal(arg, arg.startsWith("--task-id") ? "--task-id" : "--task", next);
    } else if (arg === "--turn" || arg.startsWith("--turn=")) {
      const rawTurn = readOptVal(arg, "--turn", next);
      const t = parseStrictInt(rawTurn);
      if (t === null || t < 1) {
        setError(`Invalid --turn value '${rawTurn ?? ""}': expected positive integer (>= 1).`);
      } else {
        options.turn = t;
      }
    } else if (arg === "--mode" || arg.startsWith("--mode=")) {
      options.mode = readOptVal(arg, "--mode", next);
    } else if (arg === "--track" || arg.startsWith("--track=")) {
      const rawTrack = readOptVal(arg, "--track", next)?.trim().toUpperCase();
      if (rawTrack === "DIRECT" || rawTrack === "LIGHT" || rawTrack === "HEAVY") {
        options.track = rawTrack;
      } else {
        setError(
          `Invalid --track value '${rawTrack ?? ""}': expected DIRECT, LIGHT, or HEAVY.`
        );
      }
    } else if (arg === "--transport" || arg.startsWith("--transport=")) {
      const rawTransport = readOptVal(arg, "--transport", next)?.trim().toLowerCase();
      if (rawTransport === "auto" || rawTransport === "acp" || rawTransport === "cli") {
        options.transport = rawTransport;
      } else {
        setError(
          `Invalid --transport value '${rawTransport ?? ""}': expected auto, acp, or cli.`
        );
      }
    } else if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const rawTimeout = readOptVal(arg, "--timeout", next);
      const ms = parseStrictInt(rawTimeout);
      if (ms === null || ms < 1) {
        setError(
          `Invalid --timeout value '${rawTimeout ?? ""}': expected positive integer milliseconds (>= 1).`
        );
      } else {
        options.timeout = ms;
      }
    } else if (
      arg === "--open-code-session" ||
      arg.startsWith("--open-code-session=") ||
      arg === "--opencode-session" ||
      arg.startsWith("--opencode-session=")
    ) {
      const prefix = arg.startsWith("--opencode-session")
        ? "--opencode-session"
        : "--open-code-session";
      options.openCodeSession = readOptVal(arg, prefix, next);
    } else if (arg === "--action" || arg.startsWith("--action=")) {
      options.action = readOptVal(arg, "--action", next);
    } else if (arg === "--title" || arg.startsWith("--title=")) {
      options.title = readOptVal(arg, "--title", next);
    } else if (arg === "--tasks" || arg.startsWith("--tasks=")) {
      options.tasks = readOptVal(arg, "--tasks", next);
    } else if (arg === "--topic" || arg.startsWith("--topic=")) {
      options.topic = readOptVal(arg, "--topic", next);
    } else if (arg === "--proposal" || arg.startsWith("--proposal=")) {
      options.proposal = readOptVal(arg, "--proposal", next);
    } else if (arg === "--proposal-file" || arg.startsWith("--proposal-file=")) {
      options.proposalFile = readOptVal(arg, "--proposal-file", next);
    } else if (arg === "--summary" || arg.startsWith("--summary=")) {
      options.summary = readOptVal(arg, "--summary", next);
    } else if (arg === "--files" || arg.startsWith("--files=")) {
      options.files = readOptVal(arg, "--files", next);
    } else if (arg === "--harnesses" || arg.startsWith("--harnesses=")) {
      options.harnesses = readOptVal(arg, "--harnesses", next);
    } else if (arg === "--roles" || arg.startsWith("--roles=")) {
      options.roles = readOptVal(arg, "--roles", next);
    } else if (arg === "--models" || arg.startsWith("--models=")) {
      options.models = readOptVal(arg, "--models", next);
    } else if (arg === "--count" || arg.startsWith("--count=")) {
      const rawCount = readOptVal(arg, "--count", next);
      const c = parseStrictInt(rawCount);
      if (c === null || c < 1) {
        setError(`Invalid --count value '${rawCount ?? ""}': expected positive integer (>= 1).`);
      } else {
        options.count = c;
      }
    } else if (arg === "--cmd" || arg.startsWith("--cmd=") || arg === "--verify-cmd" || arg.startsWith("--verify-cmd=")) {
      options.cmd = readOptVal(arg, arg.startsWith("--verify-cmd") ? "--verify-cmd" : "--cmd", next);
    } else if (arg === "--project-root" || arg === "--projectRoot" || arg === "--project") {
      options.projectRoot = next();
    } else if (
      arg.startsWith("--project-root=") ||
      arg.startsWith("--projectRoot=") ||
      arg.startsWith("--project=")
    ) {
      const idx = arg.indexOf("=");
      options.projectRoot = arg.substring(idx + 1);
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const rawPort = readOptVal(arg, "--port", next);
      const p = parseStrictInt(rawPort);
      if (p === null || p < 0 || p > 65535) {
        setError(`Invalid --port value '${rawPort ?? ""}': expected integer between 0 and 65535.`);
      } else {
        options.port = p;
      }
    } else if (arg.startsWith("-") && arg !== "-") {
      setError(`Unknown flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  const command = positional[0] || "";
  const subcommand = positional[1];
  const rest = positional.slice(2);

  return { command, subcommand, flags, options, rest, ...(parseError ? { parseError } : {}) };
}

// ============================================================================
// Stdin Reader Helper
// ============================================================================

export function readStdin(): string {
  if (process.stdin.isTTY) {
    return "";
  }
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    // Fallback to chunked read
  }
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(8192);
  while (true) {
    try {
      const bytesRead = fs.readSync(0, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === "EOF" || code === "EAGAIN" || code === "EWOULDBLOCK") {
        break;
      }
      break;
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readStdinAsync(): Promise<string> {
  if (process.stdin.isTTY) {
    return "";
  }
  return await new Promise<string>((resolve) => {
    let data = "";
    const timer = setTimeout(() => {
      process.stdin.removeAllListeners();
      process.stdin.pause();
      resolve(data);
    }, 500);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      resolve(data);
    });
    process.stdin.resume();
  });
}

// ============================================================================
// Adapter Resolver Helper
// ============================================================================

export { getAdapter };

// ============================================================================
// Latest Session Query Helper
// ============================================================================

export function getLatestSession(db: SqliteDriver): SessionRow | undefined {
  return db.getLatestSession();
}

export function resolveDefaultSession(
  db: SqliteDriver,
  projectRoot: string,
  homeDir?: string
): SessionRow | undefined {
  const paths = resolveAsdPaths(projectRoot, homeDir);
  const fgId = getForegroundSessionId(projectRoot, paths.planMdPath);
  const fgSession = fgId ? db.getSession(fgId) : undefined;
  if (fgSession && fgSession.phase !== "done") {
    return fgSession;
  }
  const latest = db.getLatestSession();
  if (fgSession && (!latest || latest.phase === "done")) {
    return fgSession;
  }
  return latest ?? fgSession;
}

// ============================================================================
// Subagent Log Inspector (`asd logs [taskId]`)
// ============================================================================

export function runAsdLogs(options?: {
  taskId?: string;
  projectRoot?: string;
  homeDir?: string;
}): { found: boolean; record: SubagentLogRecord | null; availableTaskIds: string[] } {
  const projectRoot = path.resolve(options?.projectRoot || process.cwd());
  const records = scanSubagentLogs(projectRoot);
  if (records.length === 0) {
    return { found: false, record: null, availableTaskIds: [] };
  }

  const targetTaskId = options?.taskId?.trim().toUpperCase();
  const availableTaskIds = [...new Set(records.map((r) => r.taskId || r.subSessionId).filter(Boolean))];

  const matched = targetTaskId
    ? records.find(
        (r) =>
          r.taskId.toUpperCase() === targetTaskId ||
          r.subSessionId.toUpperCase() === targetTaskId ||
          r.subSessionId.toUpperCase().includes(targetTaskId)
      ) ?? null
    : records[0] ?? null;

  return {
    found: matched !== null,
    record: matched,
    availableTaskIds,
  };
}

// ============================================================================
// Workspace Cleanup Engine (`asd clean`)
// ============================================================================

export interface CleanResult {
  worktreesRemoved: string[];
  branchesDeleted: string[];
  stashPopped: boolean;
  stashSha?: string;
  purgedSessions?: string[];
  message?: string;
}

export function runAsdClean(options?: {
  pop?: boolean;
  all?: boolean;
  purgeOrphans?: boolean;
  projectRoot?: string;
  homeDir?: string;
}): CleanResult {
  const projectRoot = path.resolve(options?.projectRoot || process.cwd());
  const homeDir = options?.homeDir;
  const worktreesRemoved: string[] = [];
  const branchesDeleted: string[] = [];
  let purgedSessions: string[] = [];
  let stashPopped = false;
  let stashSha: string | undefined;

  // 1. Clean leftover .asd/wt/* worktrees
  const wtBaseDir = path.join(projectRoot, ".asd", "wt");
  if (fs.existsSync(wtBaseDir)) {
    try {
      const entries = fs.readdirSync(wtBaseDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const wtPath = path.join(wtBaseDir, entry.name);
          cleanupWorktree(projectRoot, wtPath, undefined, {
            forceBranchDelete: true,
          });
          worktreesRemoved.push(entry.name);
        }
      }
    } catch {
      // ignore directory read issues
    }
  }

  // Check git worktree list for any lingering worktrees pointing inside .asd/wt
  try {
    const wtListRes = runGit(["worktree", "list", "--porcelain"], {
      cwd: projectRoot,
    });
    if (wtListRes.exitCode === 0) {
      const lines = wtListRes.stdout.split("\n");
      for (const line of lines) {
        if (line.startsWith("worktree ")) {
          const wtPath = line.substring("worktree ".length).trim();
          const normalized = wtPath.replace(/\\/g, "/");
          if (normalized.includes("/.asd/wt/")) {
            cleanupWorktree(projectRoot, wtPath, undefined, {
              forceBranchDelete: true,
            });
            const name = path.basename(wtPath);
            if (!worktreesRemoved.includes(name)) {
              worktreesRemoved.push(name);
            }
          }
        }
      }
    }
  } catch {
    // ignore
  }

  // Prune git worktree metadata
  runGit(["worktree", "prune"], { cwd: projectRoot });

  // 2. Delete orphaned asd/wt-* branches
  try {
    const branchRes = runGit(["branch", "--list", "asd/wt-*"], {
      cwd: projectRoot,
    });
    if (branchRes.exitCode === 0) {
      const lines = branchRes.stdout.split("\n");
      for (const rawLine of lines) {
        const branchName = rawLine.replace(/^\*?\s+/, "").trim();
        if (branchName && branchName.startsWith("asd/wt-")) {
          const delRes = runGit(["branch", "-D", branchName], {
            cwd: projectRoot,
          });
          if (delRes.exitCode === 0) {
            branchesDeleted.push(branchName);
          }
        }
      }
    }
  } catch {
    // ignore
  }

  // 2b. CR-09: Purge remaining prompt.md / output.log on terminal subagent directories
  try {
    const existingLogs = scanSubagentLogs(projectRoot);
    for (const rec of existingLogs) {
      if ((rec.status === "done" || rec.status === "failed") && !rec.artifactsPurged) {
        finalizeSubagentArtifacts({
          projectRoot,
          sessionId: rec.sessionId,
          subSessionId: rec.subSessionId,
        });
      }
    }
  } catch {
    // ignore
  }

  // 2c. Purge cross-project orphaned sessions ONLY when --purge-orphans is explicitly set
  if (options?.purgeOrphans) {
    let db: SqliteDriver | undefined;
    try {
      const paths = resolveAsdPaths(projectRoot, homeDir);
      if (fs.existsSync(paths.dbPath)) {
        db = openProjectDb(projectRoot, homeDir);
        const purged = db.purgeOrphanedSessions({ keepProjectRoot: projectRoot });
        purgedSessions = purged.purgedSessionIds;
      }
    } catch {
      // ignore
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  // 3. When --pop flag is passed: inspect session's stashed_work_sha & restore
  if (options?.pop) {
    let db: SqliteDriver | undefined;
    try {
      const paths = resolveAsdPaths(projectRoot, homeDir);
      if (fs.existsSync(paths.dbPath)) {
        db = openProjectDb(projectRoot, homeDir);
        const session = resolveDefaultSession(db, projectRoot, homeDir);
        if (session && session.stashed_work_sha) {
          stashSha = session.stashed_work_sha;

          let popTarget = "";
          const listRes = runGit(["stash", "list", "--format=%gd %H %s"], {
            cwd: projectRoot,
          });
          if (listRes.exitCode === 0) {
            const lines = listRes.stdout.split("\n");
            for (const l of lines) {
              if (l.includes(stashSha) || l.includes("asd-auto-stash")) {
                const match = l.match(/^(stash@\{\d+\})/);
                if (match && match[1]) {
                  popTarget = match[1];
                  break;
                }
              }
            }
          }

          const popArgs = popTarget
            ? ["stash", "pop", popTarget]
            : ["stash", "pop"];
          const popRes = runGit(popArgs, { cwd: projectRoot });
          if (popRes.exitCode === 0) {
            stashPopped = true;
          } else {
            // Fallback to git stash apply
            const applyArgs = popTarget
              ? ["stash", "apply", popTarget]
              : ["stash", "apply"];
            const applyRes = runGit(applyArgs, { cwd: projectRoot });
            if (applyRes.exitCode === 0) {
              stashPopped = true;
            }
          }

          if (stashPopped) {
            // Clear stashed_work_sha in SQLite session
            db.clearStashedWork(session.session_id);
          }
        }
      }
    } catch {
      // ignore
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  // Clean empty .asd/wt directory if --all is requested
  if (options?.all && fs.existsSync(wtBaseDir)) {
    try {
      const remaining = fs.readdirSync(wtBaseDir);
      if (remaining.length === 0) {
        fs.rmdirSync(wtBaseDir);
      }
    } catch {
      // ignore
    }
  }

  return {
    worktreesRemoved,
    branchesDeleted,
    stashPopped,
    stashSha,
    purgedSessions,
  };
}

// ============================================================================
// Safe Interactive Resume Spawner & Session Handoff / Legacy DB Migration
// ============================================================================

const UNSAFE_RESUME_METACHARS = /[&|;<>`^$%\r\n\0"]/;

export function validateSafeResumeArgs(
  command: string,
  args: string[]
): { ok: boolean; reason?: string } {
  if (!command || UNSAFE_RESUME_METACHARS.test(command)) {
    return {
      ok: false,
      reason: `Unsafe characters detected in resume binary '${command}'`,
    };
  }
  for (const arg of args) {
    if (UNSAFE_RESUME_METACHARS.test(arg)) {
      return {
        ok: false,
        reason: `Unsafe shell metacharacters detected in resume argument '${arg}'`,
      };
    }
  }
  return { ok: true };
}

function resolveWindowsExecutable(command: string): string | null {
  if (path.isAbsolute(command) && fs.existsSync(command)) {
    return command;
  }
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .filter(Boolean);
  const hasExt = path.extname(command).length > 0;
  for (const dir of pathDirs) {
    if (hasExt) {
      const full = path.join(dir, command);
      if (fs.existsSync(full)) return full;
    } else {
      for (const ext of exts) {
        const full = path.join(dir, `${command}${ext}`);
        if (fs.existsSync(full)) return full;
        const lowerFull = path.join(dir, `${command}${ext.toLowerCase()}`);
        if (fs.existsSync(lowerFull)) return lowerFull;
      }
    }
  }
  return null;
}

export function spawnInteractiveResume(
  command: string,
  args: string[],
  cwd: string,
  platform: NodeJS.Platform = process.platform
): { status: number | null; error?: Error } {
  const check = validateSafeResumeArgs(command, args);
  if (!check.ok) {
    const err = new Error(check.reason || "Unsafe resume arguments") as Error & {
      code?: string;
    };
    err.code = "UNSAFE_RESUME_ARGS";
    throw err;
  }

  if (platform !== "win32") {
    const child = child_process.spawnSync(command, args, {
      cwd,
      stdio: "inherit",
      shell: false,
    });
    return { status: child.status, error: child.error };
  }

  const resolved = resolveWindowsExecutable(command);
  const targetBin = resolved || command;
  if (/\.(?:cmd|bat)$/i.test(targetBin)) {
    const quoteToken = (s: string) => (/\s/.test(s) ? `"${s}"` : s);
    const cmdLine = `"${quoteToken(targetBin)} ${args.map(quoteToken).join(" ")}"`;
    const comspec = process.env.ComSpec || "cmd.exe";
    const child = child_process.spawnSync(comspec, ["/d", "/s", "/c", cmdLine], {
      cwd,
      stdio: "inherit",
      shell: false,
      windowsVerbatimArguments: true,
    });
    return { status: child.status, error: child.error };
  }

  const child = child_process.spawnSync(targetBin, args, {
    cwd,
    stdio: "inherit",
    shell: false,
  });
  return { status: child.status, error: child.error };
}

export interface HandoffResult {
  ok: boolean;
  outputPath: string | null;
  sessionId: string | null;
  markdown: string;
}

export function runAsdHandoff(options?: {
  projectRoot?: string;
  homeDir?: string;
  sessionId?: string;
  outputPath?: string;
  writeFile?: boolean;
}): HandoffResult {
  const projectRoot = path.resolve(options?.projectRoot || process.cwd());
  const homeDir = options?.homeDir;
  const paths = resolveAsdPaths(projectRoot, homeDir);

  let session: SessionRow | undefined;
  let tasks: TaskRow[] = [];
  if (fs.existsSync(paths.dbPath)) {
    let db: SqliteDriver | undefined;
    try {
      db = openProjectDb(projectRoot, homeDir);
      session = options?.sessionId
        ? db.getSession(options.sessionId)
        : resolveDefaultSession(db, projectRoot, homeDir);
      if (session) {
        tasks = db.getSessionTasks(session.session_id);
      }
    } finally {
      db?.close();
    }
  }

  const branchRes = runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: projectRoot });
  const headRes = runGit(["rev-parse", "--short", "HEAD"], { cwd: projectRoot });
  const statusRes = runGit(["status", "--short"], { cwd: projectRoot });
  const gitBranch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "unknown";
  const gitHead = headRes.exitCode === 0 ? headRes.stdout.trim() : "unknown";
  const gitDirty = statusRes.exitCode === 0 ? statusRes.stdout.trim() : "";

  const routing = loadRoutingConfig(projectRoot, homeDir);
  const logs = scanSubagentLogs(projectRoot).slice(0, 5);

  const lines: string[] = [
    `# ASD Session Handoff`,
    ``,
    `- **Generated At**: ${new Date().toISOString()}`,
    `- **ASD Version**: v${ASD_VERSION}`,
    `- **Project Root**: \`${projectRoot}\``,
    `- **Git State**: branch \`${gitBranch}\` @ \`${gitHead}\`${gitDirty ? " (dirty working tree)" : " (clean)"}`,
    `- **Session ID**: ${session ? `\`${session.session_id}\` (phase: \`${session.phase}\`, harness: \`${session.main_harness}\`)` : "none"}`,
    ``,
  ];

  if (session) {
    lines.push(renderProgressBoard(session, tasks), ``);
  } else {
    lines.push(`## Session Status`, `No active SQLite session recorded for this project.`, ``);
  }

  if (gitDirty) {
    lines.push(`## Uncommitted Changes`, "```text", gitDirty, "```", ``);
  }

  if (logs.length > 0) {
    lines.push(`## Recent Subagent Runs`);
    for (const rec of logs) {
      lines.push(
        `- **${rec.taskId || rec.subSessionId}** (\`${rec.harness}/${rec.model}\`, role: \`${rec.role}\`): status=\`${rec.status}\``
      );
    }
    lines.push(``);
  }

  lines.push(`## Multi-Harness Routing Summary`);
  for (const [role, route] of Object.entries(routing.agents)) {
    lines.push(`- **${role}**: \`${route.harness}/${route.model}\``);
  }
  lines.push(
    ``,
    `## Resume Instructions`,
    `- Check live board: \`asd status\``,
    session ? `- Resume session Tasks: \`/asd-run\` or \`asd dispatch --session ${session.session_id}\`` : `- Create plan: \`/asd-plan\``,
    session?.harness_session_id ? `- Resume interactive harness CLI: \`asd resume --session ${session.session_id} --print\`` : ``
  );

  const markdown = redactSecrets(lines.filter((l, idx, arr) => !(l === "" && arr[idx - 1] === "")).join("\n") + "\n");
  const shouldWrite = options?.writeFile !== false;
  const resolvedOut = shouldWrite
    ? path.resolve(projectRoot, options?.outputPath || "handoff.md")
    : null;
  if (resolvedOut) {
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, markdown, "utf8");
  }

  return {
    ok: true,
    outputPath: resolvedOut,
    sessionId: session?.session_id ?? null,
    markdown,
  };
}

export function runAsdMigrate(options?: {
  projectRoot?: string;
  homeDir?: string;
  cleanLegacy?: boolean;
}): MigrateLegacyDbResult {
  const projectRoot = path.resolve(options?.projectRoot || process.cwd());
  return migrateLegacyDatabases({
    projectRoot,
    homeDir: options?.homeDir,
    cleanLegacy: options?.cleanLegacy,
  });
}

// ============================================================================
// Help Menu Display
// ============================================================================

export function getCommandHelp(command?: string): string | null {
  switch ((command || "").trim().toLowerCase()) {
    case "debate":
      return `ASD Debate — Cross-model blind adversarial debate (v${ASD_VERSION})

Usage:
  asd debate --topic "<topic>" --proposal "<text>" [options]
  asd debate --topic "<topic>" --proposal-file <path.md> [options]
  asd debate --file <debate.json> [options]
  asd debate schema

Options:
      --topic <text>             Debate topic / title (required unless in JSON payload)
      --proposal <text>          Proposal text (required unless --proposal-file or JSON)
      --proposal-file <path>     Read proposal text from a markdown/text file
      --files <list>             Comma-separated context files: "path[:start-end],..."
      --diff                     Embed 'git diff HEAD' into the debate prompt
      --harnesses <list>         Comma-separated harnesses (claude-code,opencode,codex,antigravity,cursor)
      --roles <list>             Comma-separated routing roles (planner,worker,scout,critic,designer,researcher)
      --models <list>            Comma-separated explicit overrides ("harness:model,...")
      --count <n>                Number of blind reviewers (1-5)
      --task <id>                Planned task ID (alias --task-id); auto-injects non-REJECT acceptance
      --session <id>             Target ASD session ID
      --file <path>              Path to JSON payload file
      --payload <json|->         Inline JSON payload or '-' to read from stdin
      --json                     Output result as JSON

JSON payload (--file / --payload):
  {"topic":"...","proposal":"...","files":["src/a.ts:1-80"],"includeDiff":false,"harnesses":["claude-code","opencode"],"roles":["critic","planner"],"models":["opencode:model"],"count":3,"taskId":"T1.1"}
  Run 'asd debate schema' for the full JSON Schema.`;

    case "plan":
      return `ASD Plan — Create, query, update, sync, or inspect .asd/PLAN.md (v${ASD_VERSION})

Usage:
  asd plan create --file <plan.json> [--title "<title>"] [--track <DIRECT|LIGHT|HEAVY>] [--force]
  asd plan create --payload - < plan.json
  asd plan update --file <plan.json> [--session <id>]
  asd plan get [--session <id>] [--json]
  asd plan sync_from_md [--session <id>]
  asd plan schema

Options:
      --action <act>             create | get | update | sync_from_md | schema
      --file <path>              Path to JSON payload file
      --payload <json|->         Inline JSON payload or '-' to read from stdin
      --tasks <json>             Inline JSON tasks array
      --title <text>             Session goal/title memo
      --track <track>            Default task track (DIRECT|LIGHT|HEAVY)
      --from-markdown            Alias for 'sync_from_md'
      --force                    Take foreground .asd/PLAN.md ownership
      --session <id>             Target ASD session ID
      --json                     Output result as JSON

Run 'asd plan schema' for the full JSON Schema.`;

    case "dispatch":
      return `ASD Dispatch — Claim or spawn wave tasks (v${ASD_VERSION})

Usage:
  asd dispatch --turn <n> --mode <claim_only|parallel_spawn> [options]

Options:
      --turn <n>                 Target wave/turn number (1-based)
      --task <ids>               Comma-separated task IDs to dispatch
      --mode <mode>              claim_only (DIRECT/LIGHT) | parallel_spawn (HEAVY worktrees)
      --transport <auto|acp|cli> Subagent transport (default: auto)
      --async                    Detach parallel_spawn wave into a background worker
      --harness <id>             Override harness selection
      --session <id>             Target ASD session ID
      --file <path>              Path to JSON payload file
      --payload <json|->         Inline JSON payload or '-' to read from stdin
      --json                     Output result as JSON`;

    case "verify":
      return `ASD Verify — Gate verification, boundary check, and commit/merge (v${ASD_VERSION})

Usage:
  asd verify --task <id> [--cmd "<verifyCmd>"] [--files "a.ts,b.ts"] [--summary "<text>"]
  asd verify --file <verify.json>
  asd verify schema

Options:
      --task <id>                Target task ID (alias --task-id)
      --cmd <command>            Explicit verification command override (alias --verify-cmd)
      --files <list>             Comma-separated changed files
      --summary <text>           Completion summary
      --session <id>             Target ASD session ID
      --file <path>              Path to JSON payload file
      --payload <json|->         Inline JSON payload or '-' to read from stdin
      --json                     Output result as JSON

JSON payload (--file / --payload):
  {"taskId":"T1.1","verifyCmd":"npm test","doneClaim":{"summary":"...","changed_files":["src/a.ts"],"key_decisions":[],"risks":[]}}
  Run 'asd verify schema' for the full JSON Schema.`;

    case "handoff":
      return `ASD Handoff — Generate cross-harness session handoff markdown (v${ASD_VERSION})

Usage:
  asd handoff [--output <path>] [--print|-p] [--session <id>] [--json]`;

    case "status":
      return `ASD Status — Display current progress board, telemetry, and warnings (v${ASD_VERSION})

Usage:
  asd status [--session <id>] [--project-root <dir>] [--json]`;

    case "wait":
      return `ASD Wait — Block until a detached 'asd dispatch --async' wave finishes (v${ASD_VERSION})

Usage:
  asd wait [--session <id>] [--timeout <ms>] [--json]`;

    case "sync":
      return `ASD Sync — Sync harness configs/skills globally and install 'asd' CLI shim (v${ASD_VERSION})

Usage:
  asd sync [--force] [--refresh-models] [--no-model-probe] [--no-path] [--home <dir>] [--json]`;

    case "clean":
      return `ASD Clean — Remove leftover worktrees and optionally restore stashed work (v${ASD_VERSION})

Usage:
  asd clean [--pop] [--all] [--purge-orphans] [--session <id>] [--json]`;

    case "resume":
      return `ASD Resume — Demote/resume an active ASD session in interactive CLI (v${ASD_VERSION})

Usage:
  asd resume [--session <id>] [--print|-p] [--json]`;

    case "logs":
      return `ASD Logs — Inspect latest or task-specific subagent prompt/output logs (v${ASD_VERSION})

Usage:
  asd logs [taskId] [--session <id>] [--json]`;

    case "doctor":
      return `ASD Doctor — Fast zero-token environment, harness, and policy check (v${ASD_VERSION})

Usage:
  asd doctor [--home <dir>] [--json]`;

    case "ui":
    case "dashboard":
      return `ASD UI — Launch local web progress dashboard (v${ASD_VERSION})

Usage:
  asd ui [--port|-p <num>] [--json]`;

    case "migrate":
      return `ASD Migrate — Migrate legacy project core.db into global ~/.asd/state/core.db (v${ASD_VERSION})

Usage:
  asd migrate [--clean-legacy] [--json]`;

    case "update":
      return `ASD Update — Pull latest ASD release from GitHub and resync configs (v${ASD_VERSION})

Usage:
  asd update [--home <dir>] [--json]`;

    case "uninstall":
      return `ASD Uninstall — Surgically restore user harness configurations (v${ASD_VERSION})

Usage:
  asd uninstall [--home <dir>] [--json]`;

    default:
      return null;
  }
}

export function printHelp(command?: string): void {
  const subHelp = getCommandHelp(command);
  if (subHelp) {
    console.log(subHelp);
    return;
  }
  console.log(`ASD Multi-Agent Orchestration Harness (v${ASD_VERSION})

Usage:
  asd <command> [options]
  asd <command> --help                   Show command-specific options & payload examples

Commands:
  plan [create|get|update|sync_from_md|schema] Create, query, sync, or inspect .asd/PLAN.md schema
  dispatch [--turn <n>] [--mode <m>] [--async] Dispatch wave tasks (ACP-first + CLI fallback)
  wait [--session <id>] [--timeout <ms>] Wait for a detached 'asd dispatch --async' wave
  verify [schema] --task <id> [--summary <s>]  Verify task boundaries, run tests, and commit/merge
  debate [schema] --topic <t> --proposal <p>   Run zero-timeout cross-model blind debate via CLI
  sync [--force] [--refresh-models]      Sync ASD harnesses globally and install 'asd' CLI to PATH
  update                                 Pull latest ASD release from GitHub and sync configs
  status [--json]                        Display current session progress board, telemetry, and warnings
  resume [--session <id>] [--print|-p]   Demote/resume active ASD session in interactive CLI
  handoff [--output <path>] [--print|-p] Generate cross-harness session handoff markdown (handoff.md)
  migrate [--clean-legacy] [--json]      Migrate legacy local/per-hash core.db into ~/.asd/state/core.db
  logs [taskId] [--json]                 Inspect latest (or task-specific) subagent prompt & output log
  ui [--port|-p <num>] [--json]          Launch lightweight local web dashboard (default port: 3847)
  doctor [--json]                        Verify environment, tools, and policy health
  clean [--pop] [--all] [--purge-orphans] Clean temporary worktrees and restore auto-stash
  uninstall [--home <dir>]               Surgically restore user harness configurations
  hook <pre-tool-use|stop>               Internal hook evaluator for harnesses

Options:
  -h, --help                         Show this help message (or 'asd <command> --help')
  -v, --version                      Show ASD version
      --json                         Output result in JSON format
      --project-root <dir>           Target project root directory (default: cwd)
      --home <dir>                   Custom home directory path
      --harness <id>                 Target harness (claude-code|opencode|codex|antigravity|cursor)
      --harnesses <list>             Comma-separated reviewer harnesses for 'asd debate'
      --roles <list>                 Comma-separated routing roles for 'asd debate'
      --models <list>                Comma-separated 'harness:model' overrides for 'asd debate'
      --count <n>                    Number of blind reviewers for 'asd debate' (1-5)
      --session <id>                 Target session ID
      --task <id>                    Target task ID (or comma-separated IDs for dispatch)
      --turn <num>                   Target wave/turn number for dispatch
      --mode <mode>                  Dispatch mode (parallel_spawn|claim_only)
      --track <track>                Default task track (DIRECT|LIGHT|HEAVY)
      --async                        Detach parallel_spawn wave into a non-blocking background worker
      --transport <auto|acp|cli>     Subagent transport selection (default: auto = ACP primary + CLI fallback)
      --timeout <ms>                 Timeout in milliseconds for 'asd wait'
      --action <act>                 Plan action (create|get|update|sync_from_md|schema)
      --topic <text>                 Debate topic for 'asd debate'
      --proposal <text>              Debate proposal text for 'asd debate'
      --proposal-file <path>         Path to proposal markdown/text file for 'asd debate'
      --diff                         Embed 'git diff HEAD' into 'asd debate' prompt
      --summary <text>               Completion summary for 'asd verify'
      --files <list>                 Comma-separated files (changed files for verify, or path[:start-end] for debate)
      --cmd <command>                Explicit verification command override for 'asd verify'
      --payload <json|->             Inline JSON payload (or '-' to read JSON from stdin)
      --file <path>                  Path to JSON payload file
  -o, --output <path>                Output file path for 'asd handoff' (default: handoff.md)
  -p, --port <num>                   Port for 'asd ui' web dashboard (default: 3847)
  -p, --print                        Print command/markdown to stdout for 'asd resume' / 'asd handoff'
      --force                        Force overwriting existing configurations (sync)
      --refresh-models               Remap unavailable models in routing.jsonc to discovered models (sync)
      --no-model-probe               Skip live harness model discovery during 'asd sync'
      --no-path                      Skip installing 'asd' CLI shim to global PATH (sync)
      --no-update-check              Disable remote/cached version update check (or ASD_NO_UPDATE_CHECK=1)
      --pop                          Restore stashed work (clean)
      --all                          Clean all leftover workspace state (clean)
      --purge-orphans                Purge non-existent cross-project sessions from global DB (clean)
      --clean-legacy                 Remove migrated legacy core.db files after 'asd migrate'
`);
}

// ============================================================================
// Terminal ANSI Formatting Helpers
// ============================================================================

const ANSI_RESET = "\x1b[0m";
const ANSI_YELLOW = "\x1b[33m";
const ANSI_BOLD_YELLOW = "\x1b[1;33m";
const ANSI_BOLD_BRIGHT_CYAN = "\x1b[1;96m";

export function shouldUseTerminalColor(options?: {
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
}): boolean {
  const env = options?.env ?? process.env;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined) {
    return env.FORCE_COLOR !== "0" && env.FORCE_COLOR.toLowerCase() !== "false";
  }
  if ((env.TERM ?? "").toLowerCase() === "dumb") return false;
  return Boolean(options?.isTTY ?? process.stdout.isTTY);
}

function formatAcpBridgeHintLine(hint: string, useColor: boolean): string {
  if (!useColor) return `  - ${hint}`;
  const cmdMatch = /\b(npm\s+(?:install|i)\s+-g\s+.+)$/.exec(hint);
  const cmdPart = cmdMatch ? cmdMatch[1]! : "";
  const bodyPart = cmdMatch ? hint.slice(0, cmdMatch.index) : hint;

  const labelMatch = /^([^:]+:)\s*(.*)$/.exec(bodyPart);
  let formattedBody: string;
  if (labelMatch) {
    const label = `${ANSI_BOLD_YELLOW}${labelMatch[1]!}${ANSI_RESET}`;
    const rest = labelMatch[2]!;
    formattedBody = rest
      ? `${label} ${ANSI_YELLOW}${rest}${ANSI_RESET}`
      : `${label}${bodyPart.endsWith(" ") ? " " : ""}`;
  } else {
    formattedBody = bodyPart ? `${ANSI_YELLOW}${bodyPart}${ANSI_RESET}` : "";
  }

  const formattedCmd = cmdPart
    ? `${ANSI_BOLD_BRIGHT_CYAN}${cmdPart}${ANSI_RESET}`
    : "";
  return `  ${ANSI_YELLOW}-${ANSI_RESET} ${formattedBody}${formattedCmd}`;
}

export function formatAcpBridgeGuidance(
  hints: string[],
  options?: {
    useColor?: boolean;
    leadingNewline?: boolean;
    env?: NodeJS.ProcessEnv;
    isTTY?: boolean;
  }
): string {
  if (!hints || hints.length === 0) return "";
  const useColor =
    options?.useColor ??
    shouldUseTerminalColor({ env: options?.env, isTTY: options?.isTTY });
  const header = useColor
    ? `${ANSI_BOLD_YELLOW}ACP Bridge Setup Guidance (optional):${ANSI_RESET}`
    : "ACP Bridge Setup Guidance (optional):";
  const lines = [
    header,
    ...hints.map((hint) => formatAcpBridgeHintLine(hint, useColor)),
  ];
  return `${options?.leadingNewline ? "\n" : ""}${lines.join("\n")}`;
}

function printAcpBridgeGuidance(
  hints: string[] | undefined,
  options?: { leadingNewline?: boolean }
): void {
  if (!hints || hints.length === 0) return;
  console.log(formatAcpBridgeGuidance(hints, options));
}

// ============================================================================
// Main CLI Router
// ============================================================================

export async function main(
  args: string[] = process.argv.slice(2)
): Promise<number> {
  const parsed = parseCliArgs(args);

  if (parsed.flags.help || parsed.command === "help") {
    const helpTarget = parsed.command === "help" ? parsed.subcommand : parsed.command;
    printHelp(helpTarget);
    return 0;
  }

  if (parsed.parseError) {
    console.error(`Error: ${parsed.parseError}\n\nRun 'asd --help' for usage.`);
    return 1;
  }

  const prevNoUpdateEnv = process.env.ASD_NO_UPDATE_CHECK;
  if (parsed.flags.noUpdateCheck) {
    process.env.ASD_NO_UPDATE_CHECK = "1";
  }

  try {
    if (parsed.flags.version) {
      console.log(`ASD v${ASD_VERSION}`);
      const notice = await checkForRemoteUpdate({
        homeDir: parsed.options.home,
        disableUpdateCheck: parsed.flags.noUpdateCheck,
      });
      if (notice.updateAvailable && notice.latestVersion) {
        console.log(
          formatTerminalUpdateBanner(notice.currentVersion, notice.latestVersion)
        );
      }
      return 0;
    }

    if (!parsed.command) {
      printHelp();
      return 0;
    }

    const { command, subcommand, flags, options } = parsed;
    const projectRoot = path.resolve(options.projectRoot || process.cwd());
    const homeDir = options.home || process.env.ASD_HOME_DIR;

    const printUpdateBannerIfAvailable = async () => {
      if (flags.json || flags.noUpdateCheck || process.env.ASD_SESSION_ROLE === "subagent") return;
      const notice = await checkForRemoteUpdate({
        homeDir,
        disableUpdateCheck: flags.noUpdateCheck,
      });
      if (notice.updateAvailable && notice.latestVersion) {
        console.log(
          formatTerminalUpdateBanner(notice.currentVersion, notice.latestVersion)
        );
      }
    };

    try {
      switch (command) {
        case "update": {
          if (!flags.json) {
            console.log(`Checking for updates (current: v${ASD_VERSION})...`);
          }
          const res = await runAsdUpdate({ homeDir, projectRoot });
          if (flags.json) {
            console.log(JSON.stringify(res, null, 2));
          } else {
            if (res.updated) {
              console.log(
                `New version found: v${res.latestVersion}. Pulling latest changes from GitHub...`
              );
              console.log(`Syncing global harness configurations (asd sync)...`);
            }
            console.log(res.message);
          }
          return res.aborted ? 1 : 0;
        }

        case "sync": {
          if (process.env.ASD_SESSION_ROLE === "subagent") {
            throw new Error("Subagents cannot invoke orchestration tools");
          }
          const res = await runAsdSync({
            homeDir,
            force: flags.force,
            projectRoot,
            noPath: flags.noPath,
            discoverModels: !flags.noModelProbe,
            refreshModels: Boolean(flags.refreshModels),
            skipModelDiscovery: Boolean(flags.noModelProbe),
          });
          if (flags.json) {
            console.log(JSON.stringify(res, null, 2));
          } else {
            console.log(`ASD Harness Configuration Synchronizer`);
            console.log(`Status: ${res.status}`);
            console.log(`Config Hash: ${res.configHash}`);
            console.log(`Harnesses:`);
            for (const [h, s] of Object.entries(res.harnesses)) {
              const files =
                s.filesWritten.length > 0
                  ? ` (${s.filesWritten.length} files)`
                  : "";
              console.log(`  - ${h}: ${s.status}${files}`);
            }
            if (flags.noPath) {
              console.log(`CLI PATH Shims: skipped (--no-path)`);
            } else if (res.cliShimsInstalled && res.cliShimsInstalled.length > 0) {
              console.log(`CLI PATH Shims (${res.cliShimsInstalled.length}):`);
              for (const shim of res.cliShimsInstalled) {
                console.log(`  - ${shim}`);
              }
            }
            if (res.modelsBootstrapped && res.modelsBootstrapped.length > 0) {
              console.log(`Initial Preset Models Auto-Matched (${res.modelsBootstrapped.length}):`);
              for (const item of res.modelsBootstrapped) {
                console.log(
                  `  - ${item.location} (${item.harness}): '${item.fromModel}' -> '${item.toModel}'`
                );
              }
            }
            if (res.modelsRemapped && res.modelsRemapped.length > 0) {
              console.log(`Routing Models Remapped (${res.modelsRemapped.length}):`);
              for (const item of res.modelsRemapped) {
                console.log(
                  `  - ${item.location} (${item.harness}): '${item.fromModel}' -> '${item.toModel}'`
                );
              }
            }
            if (res.modelWarnings && res.modelWarnings.length > 0) {
              console.log(`Model Warnings (${res.modelWarnings.length}):`);
              for (const w of res.modelWarnings) {
                console.log(
                  `  - [WARN] ${w.location} (${w.harness}): '${w.configuredModel}' not found in available models (suggested: '${w.suggestedModel}')`
                );
              }
              console.log(
                `  Tip: Run 'asd sync --refresh-models' to automatically remap missing models in routing.jsonc.`
              );
            }
            printAcpBridgeGuidance(res.acpBridgeHints);
            await printUpdateBannerIfAvailable();
          }
          return 0;
        }

        case "status": {
          const paths = resolveAsdPaths(projectRoot, homeDir);
          let session: SessionRow | undefined;
          let tasks: TaskRow[] = [];

          if (fs.existsSync(paths.dbPath)) {
            let db: SqliteDriver | undefined;
            try {
              db = openProjectDb(projectRoot, homeDir);
              session = resolveDefaultSession(db, projectRoot, homeDir);
              if (session) {
                try {
                  recoverOrphanedTasks({
                    db,
                    projectRoot,
                    sessionId: session.session_id,
                  });
                } catch {
                  // ignore orphan recovery errors during status query
                }
                tasks = db.getSessionTasks(session.session_id);
              }
            } finally {
              if (db) {
                try {
                  db.close();
                } catch {
                  // ignore
                }
              }
            }
          }

          const asyncJob = session
            ? readAsyncDispatchJob(projectRoot, session.session_id, homeDir)
            : null;

          const totalAttempts = tasks.reduce((sum, t) => sum + (t.attempts ?? 0), 0);
          const totalDurationMs = tasks.reduce((sum, t) => sum + (t.duration_ms ?? 0), 0);
          const sumOpt = (getter: (t: TaskRow) => number | null | undefined): number | null => {
            let found = false;
            let total = 0;
            for (const t of tasks) {
              const v = getter(t);
              if (typeof v === "number" && Number.isFinite(v)) {
                found = true;
                total += v;
              }
            }
            return found ? total : null;
          };
          const telemetrySummary = {
            totalRetries: totalAttempts,
            totalDurationMs,
            inputTokens: sumOpt((t) => t.input_tokens),
            outputTokens: sumOpt((t) => t.output_tokens),
            cacheTokens: sumOpt((t) => t.cache_tokens),
            reasoningTokens: sumOpt((t) => t.reasoning_tokens),
            costUsd: sumOpt((t) => t.cost_usd),
          };

          if (flags.json) {
            console.log(
              JSON.stringify(
                {
                  session: session ?? null,
                  tasks,
                  telemetry: telemetrySummary,
                  hasStashedWork: !!session?.stashed_work_sha,
                  ...(asyncJob ? { asyncJob } : {}),
                },
                null,
                2
              )
            );
            return 0;
          }

          if (!session) {
            console.log(
              "No active ASD session found. Run an ASD command or skill to start a session."
            );
            await printUpdateBannerIfAvailable();
            return 0;
          }

          const board = renderProgressBoard(session, tasks);
          console.log(board);
          const metricParts: string[] = [];
          if (telemetrySummary.totalDurationMs > 0) {
            metricParts.push(`duration: ${(telemetrySummary.totalDurationMs / 1000).toFixed(1)}s`);
          }
          if (telemetrySummary.totalRetries > 0) {
            metricParts.push(`retries: ${telemetrySummary.totalRetries}`);
          }
          if (
            telemetrySummary.inputTokens !== null ||
            telemetrySummary.outputTokens !== null
          ) {
            const tokenBits: string[] = [];
            if (telemetrySummary.inputTokens !== null) tokenBits.push(`in=${telemetrySummary.inputTokens}`);
            if (telemetrySummary.outputTokens !== null) tokenBits.push(`out=${telemetrySummary.outputTokens}`);
            if (telemetrySummary.cacheTokens !== null) tokenBits.push(`cache=${telemetrySummary.cacheTokens}`);
            if (telemetrySummary.reasoningTokens !== null) tokenBits.push(`reasoning=${telemetrySummary.reasoningTokens}`);
            metricParts.push(`tokens(${tokenBits.join(", ")})`);
          }
          if (telemetrySummary.costUsd !== null) {
            metricParts.push(`cost: $${telemetrySummary.costUsd.toFixed(4)}`);
          }
          if (metricParts.length > 0) {
            console.log(`\nMetrics: ${metricParts.join(" | ")}`);
          }
          if (asyncJob && asyncJob.status === "running") {
            console.log(
              `\nAsync Dispatch Running: ${asyncJob.jobId} (Turn ${asyncJob.turn}, Worker PID ${asyncJob.workerPid})`
            );
          }
          await printUpdateBannerIfAvailable();

          if (session.stashed_work_sha) {
            console.log(
              "\nWarning: Unapplied auto-stash detected. Run 'asd clean --pop' to restore auto-stashed work."
            );
          }
          return 0;
        }

        case "wait": {
          if (process.env.ASD_SESSION_ROLE === "subagent") {
            throw new Error("Subagents cannot invoke orchestration tools");
          }
          let targetSessionId = options.session || subcommand || "";
          if (!targetSessionId) {
            const paths = resolveAsdPaths(projectRoot, homeDir);
            if (fs.existsSync(paths.dbPath)) {
              let db: SqliteDriver | undefined;
              try {
                db = openProjectDb(projectRoot, homeDir);
                const s = resolveDefaultSession(db, projectRoot, homeDir);
                if (s) targetSessionId = s.session_id;
              } finally {
                db?.close();
              }
            }
          }
          if (!targetSessionId) {
            throw new Error(
              "No active ASD session found. Specify --session <sessionId>."
            );
          }
          const job = await waitForAsyncDispatch(projectRoot, targetSessionId, {
            homeDir,
            ...(options.timeout !== undefined ? { timeoutMs: options.timeout } : {}),
          });
          if (flags.json) {
            console.log(JSON.stringify(job, null, 2));
          } else {
            if (job.progressBoard) {
              console.log(job.progressBoard);
            }
            console.log(
              `\nAsync Dispatch [${job.jobId}]: ${job.status.toUpperCase()} (Turn ${job.turn})`
            );
            if (job.summary) {
              console.log(job.summary);
            }
            if (job.error) {
              console.error(`Error: ${job.error}`);
            }
          }
          return job.status === "done" ? 0 : 1;
        }

        case "resume": {
          const targetSessionId = options.session || subcommand;
          try {
            const demotion = buildSessionDemotion({
              projectRoot,
              homeDir,
              sessionId: targetSessionId,
            });
            const safety = validateSafeResumeArgs(demotion.command, demotion.args);
            if (!safety.ok) {
              const unsafeErr = new Error(safety.reason) as Error & { code?: string };
              unsafeErr.code = "UNSAFE_RESUME_ARGS";
              throw unsafeErr;
            }
            if (flags.json) {
              console.log(JSON.stringify(demotion, null, 2));
              return 0;
            }
            if (flags.print || !process.stdin.isTTY || !process.stdout.isTTY) {
              console.log(demotion.cliString);
              return 0;
            }
            console.log(
              `Resuming ${demotion.harness} session (${demotion.harnessSessionId}): ${demotion.cliString}`
            );
            const child = spawnInteractiveResume(
              demotion.command,
              demotion.args,
              projectRoot
            );
            return child.status ?? (child.error ? 1 : 0);
          } catch (err: unknown) {
            const code = (err as { code?: string })?.code || "RESUME_ERROR";
            const message = err instanceof Error ? err.message : String(err);
            if (flags.json) {
              console.log(JSON.stringify({ error: code, message }, null, 2));
            } else {
              console.error(`Error executing 'asd resume': ${message}`);
            }
            return 1;
          }
        }

      case "logs": {
        const res = runAsdLogs({
          taskId: subcommand,
          projectRoot,
          homeDir,
        });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
          return res.found ? 0 : 1;
        }
        if (!res.found || !res.record) {
          const hint =
            res.availableTaskIds.length > 0
              ? ` Available task logs: ${res.availableTaskIds.join(", ")}`
              : "";
          console.log(
            subcommand
              ? `No subagent log found for task '${subcommand}'.${hint}`
              : "No subagent logs found in .asd/sessions/."
          );
          return 0;
        }
        const r = res.record;
        console.log(`=== ASD Subagent Log [${r.taskId}] ===`);
        console.log(`SubSession : ${r.subSessionId}`);
        console.log(`Harness    : ${r.harness} (${r.model}) | Role: ${r.role}`);
        console.log(`Status     : ${r.status}`);
        if (r.errorSummary) {
          console.log(`Error      : ${r.errorSummary}`);
        }
        console.log(`Log Path   : ${r.dirPath}`);
        console.log(`\n--- Output Log ---\n${r.outputLog.trim() || "(empty)"}`);
        return 0;
      }

      case "ui":
      case "dashboard": {
        const { collectDashboardSnapshot, startDashboardServer } = await import(
          "./dashboard.ts"
        );
        if (flags.json) {
          const snap = await collectDashboardSnapshot({ projectRoot, homeDir });
          console.log(JSON.stringify(snap, null, 2));
          return 0;
        }
        const handle = await startDashboardServer({
          port: options.port ?? 3847,
          projectRoot,
          homeDir,
        });
        console.log(`ASD Web Dashboard running at ${handle.url}`);
        console.log(`Project Root: ${projectRoot}`);
        console.log(`Press Ctrl+C to stop.`);
        await new Promise<void>((resolve) => {
          const shutdown = () => {
            handle.close().then(resolve);
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
        return 0;
      }

      case "doctor": {
        const res = await runAsdDoctor({ homeDir, projectRoot });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log("ASD Doctor Diagnostic Probe");
          console.log(
            `Node.js Version: ${res.nodeVersion.version} (>=22.13.0) - ${
              res.nodeVersion.ok ? "OK" : "FAIL"
            }`
          );
          console.log(
            `SQLite WAL Mode: ${res.sqliteWal.ok ? "OK" : "FAIL"}`
          );
          console.log(
            `Git Repository: ${
              res.gitRepo.isRepo ? "OK" : "Not a git repository"
            }`
          );
          console.log(`Policy Probe: ${res.policyProbe.ok ? "OK" : "FAIL"}`);
          console.log("Harness CLI Availability:");
          const useDoctorColor = shouldUseTerminalColor();
          for (const [h, info] of Object.entries(res.harnesses)) {
            const rawMissingAcp = info.acp
              ? `[ACP: missing ${info.acp.command} -> CLI stream fallback]`
              : "";
            const acpSuffix = info.acp
              ? info.acp.supported
                ? ` [ACP: ${info.acp.mode} ready]`
                : info.installed
                  ? ` ${useDoctorColor ? `${ANSI_YELLOW}${rawMissingAcp}${ANSI_RESET}` : rawMissingAcp}`
                  : ""
              : "";
            const detail = info.installed
              ? `Available (${info.resolvedPath ?? info.binary}) [Headless: ${info.headlessSupported ? "Yes" : "No"}]${acpSuffix}`
              : "Not found";
            console.log(`  - ${h}: ${detail}`);
          }
          printAcpBridgeGuidance(res.acpBridgeHints);
          console.log(`Duration: ${res.durationMs.toFixed(1)}ms`);
          if (!res.ok) {
            console.error("\nErrors detected:");
            for (const err of res.errors) {
              console.error(`  - ${err}`);
            }
          }
        }
        return res.ok ? 0 : 1;
      }

      case "clean": {
        if (process.env.ASD_SESSION_ROLE === "subagent") {
          throw new Error("Subagents cannot invoke orchestration tools");
        }
        const res = runAsdClean({
          pop: flags.pop,
          all: flags.all,
          purgeOrphans: flags.purgeOrphans,
          projectRoot,
          homeDir,
        });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log("ASD Workspace Clean completed.");
          console.log(`  Worktrees removed: ${res.worktreesRemoved.length}`);
          if (res.worktreesRemoved.length > 0) {
            for (const wt of res.worktreesRemoved) {
              console.log(`    - ${wt}`);
            }
          }
          console.log(`  Branches deleted: ${res.branchesDeleted.length}`);
          if (res.branchesDeleted.length > 0) {
            for (const b of res.branchesDeleted) {
              console.log(`    - ${b}`);
            }
          }
          if (flags.purgeOrphans && res.purgedSessions) {
            console.log(
              `  Purged orphaned DB sessions: ${res.purgedSessions.length}`
            );
          }
          if (flags.pop) {
            if (res.stashPopped) {
              console.log(
                `  Restored auto-stashed work (${res.stashSha || "HEAD"}).`
              );
            } else if (res.stashSha) {
              console.warn(
                `  Warning: Could not auto-pop stash ${res.stashSha}. Run 'git stash pop' manually.`
              );
            } else {
              console.log("  No auto-stashed work found to restore.");
            }
          }
        }
        return 0;
      }

      case "handoff": {
        const writeFile = !flags.print || Boolean(options.output);
        const res = runAsdHandoff({
          projectRoot,
          homeDir,
          sessionId: options.session || subcommand,
          outputPath: options.output,
          writeFile,
        });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
        } else if (flags.print) {
          console.log(res.markdown.trimEnd());
        } else {
          console.log(`ASD Session Handoff generated: ${res.outputPath}`);
          if (res.sessionId) {
            console.log(`  Session ID: ${res.sessionId}`);
          }
        }
        return 0;
      }

      case "migrate": {
        if (process.env.ASD_SESSION_ROLE === "subagent") {
          throw new Error("Subagents cannot invoke orchestration tools");
        }
        const res = runAsdMigrate({
          projectRoot,
          homeDir,
          cleanLegacy: flags.cleanLegacy,
        });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(`ASD Legacy Database Migration completed.`);
          console.log(`  Target DB          : ${res.targetDbPath}`);
          console.log(`  Databases migrated : ${res.migratedDatabases.length}`);
          console.log(`  Sessions imported  : ${res.sessionsImported}`);
          console.log(`  Tasks imported     : ${res.tasksImported}`);
          console.log(`  Debates imported   : ${res.debatesImported}`);
          if (flags.cleanLegacy) {
            console.log(`  Legacy files cleaned: ${res.legacyFilesRemoved.length}`);
          }
        }
        return 0;
      }

      case "uninstall": {
        if (process.env.ASD_SESSION_ROLE === "subagent") {
          throw new Error("Subagents cannot invoke orchestration tools");
        }
        const res = await runAsdUninstall({ homeDir });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(
            "ASD Harness Configurations Uninstalled successfully."
          );
          console.log(
            `Restored user backup files (${res.restoredFiles.length}):`
          );
          for (const f of res.restoredFiles) {
            console.log(`  - ${f}`);
          }
          console.log(
            `Removed ASD-managed files (${res.removedFiles.length}):`
          );
          for (const f of res.removedFiles) {
            console.log(`  - ${f}`);
          }
        }
        return 0;
      }

      case "hook": {
        if (
          !subcommand ||
          (subcommand !== "pre-tool-use" &&
            subcommand !== "stop" &&
            subcommand !== "session-start" &&
            subcommand !== "pre-invocation")
        ) {
          console.error(
            "Usage: asd hook <pre-tool-use|stop|session-start|pre-invocation> [--harness <id>]"
          );
          return 1;
        }

        let rawPayload = "";
        if (options.payload && options.payload !== "-") {
          rawPayload = options.payload;
        } else if (parsed.rest.length > 0) {
          const lastArg = parsed.rest[parsed.rest.length - 1]?.trim();
          if (lastArg && lastArg.startsWith("{")) {
            rawPayload = lastArg;
          }
        }
        if (!rawPayload && options.file && fs.existsSync(options.file)) {
          rawPayload = fs.readFileSync(options.file, "utf8");
        }
        if (!rawPayload) {
          rawPayload = readStdin();
        }
        if (!rawPayload) {
          rawPayload = await readStdinAsync();
        }

        let payload: Record<string, unknown> = {};
        if (rawPayload && rawPayload.trim()) {
          try {
            payload = JSON.parse(rawPayload.replace(/^\uFEFF/, "").trim());
          } catch {
            // Fail-closed on malformed JSON for pre-tool-use
            if (subcommand === "pre-tool-use") {
              const hId = (options.harness || "claude-code") as HarnessId;
              const adapter = getAdapter(hId);
              const formatted = adapter.formatPreToolUseDeny(
                "Fail-closed: malformed hook payload JSON"
              );
              if (formatted.stdout) {
                process.stdout.write(formatted.stdout + "\n");
              }
              if (formatted.stderr) {
                process.stderr.write(formatted.stderr + "\n");
              }
              return formatted.exitCode;
            }
          }
        }

        const harnessId = (options.harness ||
          payload.harness ||
          (Array.isArray(payload.workspacePaths) ? "antigravity" : undefined) ||
          "claude-code") as HarnessId;
        if (!payload.harness) {
          payload.harness = harnessId;
        }

        // Resolve actual workspace root from hook payload (`workspacePaths[0]`, `workspace_roots[0]`, `cwd`)
        // before falling back to --project-root or process.cwd()
        const resolvedHookRoot =
          options.projectRoot
            ? path.resolve(options.projectRoot)
            : extractHookProjectRoot(payload, projectRoot) || projectRoot;
        payload.projectRoot = resolvedHookRoot;

        // Normalize Antigravity toolCall.{name,args} into tool_name and tool_input
        if (payload.toolCall && typeof payload.toolCall === "object") {
          const tc = payload.toolCall as Record<string, unknown>;
          if (typeof tc.name === "string" && !payload.tool_name && !payload.toolName) {
            payload.tool_name = tc.name;
            payload.toolName = tc.name;
          }
          if (tc.args && typeof tc.args === "object" && !payload.tool_input && !payload.input) {
            payload.tool_input = tc.args;
            payload.input = tc.args;
          }
        }

        // Normalize target file keys across camelCase and snake_case
        if (payload.filePath && !payload.file_path) {
          payload.file_path = payload.filePath;
        }
        if (payload.file_path && !payload.filePath) {
          payload.filePath = payload.file_path;
        }
        if (payload.path) {
          if (!payload.file_path) payload.file_path = payload.path;
          if (!payload.filePath) payload.filePath = payload.path;
        }

        const adapter = getAdapter(harnessId);
        const rootDir = resolvedHookRoot;

        // CR-04: Hook session tracking & driver session ID binding (no automatic ASD session hijacking)
        const isSubagentHook =
          process.env.ASD_SESSION_ROLE === "subagent" ||
          payload.roleType === "subagent";
        const driverIdEnv = process.env.ASD_DRIVER_ID?.trim() || "";
        const mainSessionIdEnv = process.env.ASD_MAIN_SESSION_ID?.trim() || null;

        if (!isSubagentHook) {
          const hookInfo = extractHookSessionInfo(payload, harnessId);
          if (hookInfo.harnessSessionId) {
            recordCliRecentSession(
              rootDir,
              {
                harnessSessionId: hookInfo.harnessSessionId,
                harness: hookInfo.harness,
                model: hookInfo.model,
                summary: hookInfo.summary,
                transcriptPath: hookInfo.transcriptPath,
                ...(driverIdEnv && mainSessionIdEnv
                  ? { asdSessionId: mainSessionIdEnv }
                  : {}),
              },
              { forceCreateDir: true }
            );

            if (driverIdEnv) {
              try {
                const paths = resolveAsdPaths(rootDir, homeDir);
                if (fs.existsSync(paths.dbPath)) {
                  const db = openProjectDb(rootDir, homeDir);
                  try {
                    const drv = db.getDriver(driverIdEnv);
                    if (drv && !drv.harness_session_id) {
                      setDriverHarnessSessionId(db, {
                        projectRoot: rootDir,
                        driverId: driverIdEnv,
                        harnessSessionId: hookInfo.harnessSessionId,
                      });
                    }
                  } finally {
                    db.close();
                  }
                }
              } catch {
                // Ignore driver session ID binding error in hook
              }
            }
          }
        }

        if (subcommand === "session-start" || subcommand === "pre-invocation") {
          if (harnessId === "antigravity") {
            process.stdout.write("{}\n");
          }
          return 0;
        } else if (subcommand === "pre-tool-use") {
          const decision = evaluatePreToolUse(
            payload as PreToolUsePayload,
            DEFAULT_HARNESS_TOOL_MANIFEST,
            process.env
          );
          if (!decision.allowed) {
            const reason =
              decision.reason || "Tool execution denied by ASD policy";
            const formatted = adapter.formatPreToolUseDeny(reason);
            if (formatted.stdout) {
              process.stdout.write(formatted.stdout + "\n");
            }
            if (formatted.stderr) {
              process.stderr.write(formatted.stderr + "\n");
            }
            return formatted.exitCode;
          }
          if (harnessId === "antigravity") {
            if (
              decision.overwrite &&
              Object.keys(decision.overwrite).length > 0
            ) {
              // Best-effort audit line (stderr keeps stdout JSON protocol intact).
              const ovPayload = payload as PreToolUsePayload;
              const ovInput = (ovPayload.tool_input ??
                ovPayload.input ??
                (typeof ovPayload.toolCall === "object" && ovPayload.toolCall !== null
                  ? (ovPayload.toolCall as Record<string, unknown>).args
                  : undefined) ??
                {}) as Record<string, unknown>;
              const ovTypeName =
                typeof ovInput.TypeName === "string"
                  ? ovInput.TypeName
                  : typeof ovInput.typeName === "string"
                    ? ovInput.typeName
                    : typeof ovInput.Role === "string"
                      ? ovInput.Role
                      : typeof ovInput.role === "string"
                        ? ovInput.role
                        : "";
              process.stderr.write(
                `[asd] invoke_subagent model overwrite: TypeName="${ovTypeName}" -> ${JSON.stringify(decision.overwrite)}\n`
              );
              process.stdout.write(
                JSON.stringify({
                  decision: "allow",
                  overwrite: decision.overwrite,
                }) + "\n"
              );
            } else {
              process.stdout.write(
                JSON.stringify({ decision: "allow" }) + "\n"
              );
            }
          }
          return 0;
        } else if (subcommand === "stop") {
          let db: SqliteDriver | undefined;
          try {
            const rootDir = (payload.projectRoot as string) || projectRoot;
            const paths = resolveAsdPaths(rootDir, homeDir);
            if (fs.existsSync(paths.dbPath)) {
              db = openProjectDb(rootDir, homeDir);
            }
            const decision = evaluateStopHook(
              payload as StopHookPayload,
              process.env,
              db
            );
            if (decision.decision === "block") {
              const reason = decision.reason || "Stop blocked by ASD policy";
              const formatted = adapter.formatStopBlock(reason);
              if (formatted.stdout) {
                process.stdout.write(formatted.stdout + "\n");
              }
              if (formatted.stderr) {
                process.stderr.write(formatted.stderr + "\n");
              }
              return formatted.exitCode;
            }
            if (harnessId === "antigravity") {
              process.stdout.write(
                JSON.stringify({ decision: "allow" }) + "\n"
              );
            }
            return 0;
          } finally {
            if (db) {
              try {
                db.close();
              } catch {
                // ignore
              }
            }
          }
        }
        return 0;
      }

      case "plan":
      case "dispatch":
      case "verify":
      case "debate": {
        if (options.action === "schema" || subcommand === "schema") {
          if (command === "plan") {
            const { PLAN_SCHEMA_DEFINITION } = await import("../orchestrator/index.ts");
            console.log(JSON.stringify(PLAN_SCHEMA_DEFINITION, null, 2));
            return 0;
          }
          if (command === "debate") {
            const { DEBATE_SCHEMA_DEFINITION } = await import("../orchestrator/index.ts");
            console.log(JSON.stringify(DEBATE_SCHEMA_DEFINITION, null, 2));
            return 0;
          }
          if (command === "verify") {
            const { VERIFY_SCHEMA_DEFINITION } = await import("../orchestrator/index.ts");
            console.log(JSON.stringify(VERIFY_SCHEMA_DEFINITION, null, 2));
            return 0;
          }
        }

        const { AsdOrchestrator } = await import("../orchestrator/index.ts");
        const orchestrator = new AsdOrchestrator({
          projectRoot,
          homeDir,
          autoSync: false,
        });

        try {
          let jsonPayload: Record<string, unknown> = {};
          const explicitStdin = options.payload === "-";
          const rawJsonInput =
            (options.payload && !explicitStdin ? options.payload : "") ||
            (options.file && fs.existsSync(options.file)
              ? fs.readFileSync(options.file, "utf8")
              : "") ||
            (explicitStdin ? readStdin() : "");
          if (rawJsonInput && rawJsonInput.trim()) {
            try {
              jsonPayload = JSON.parse(rawJsonInput.trim()) as Record<string, unknown>;
            } catch (e) {
              throw new Error(
                `Invalid JSON payload provided to 'asd ${command}': ${
                  e instanceof Error ? e.message : String(e)
                }`
              );
            }
          }

          if (command === "plan") {
            if (process.env.ASD_SESSION_ROLE === "subagent") {
              throw new Error("Subagents cannot invoke orchestration tools");
            }
            let parsedTasks: unknown[] | undefined = Array.isArray(jsonPayload.tasks)
              ? jsonPayload.tasks
              : undefined;
            if (options.tasks) {
              try {
                const rawTasks = JSON.parse(options.tasks.trim());
                if (Array.isArray(rawTasks)) {
                  parsedTasks = rawTasks;
                }
              } catch (e) {
                throw new Error(
                  `Invalid JSON array passed to --tasks: ${
                    e instanceof Error ? e.message : String(e)
                  }`
                );
              }
            }
            const action = (options.action ||
              (flags.fromMarkdown ? "sync_from_md" : undefined) ||
              subcommand ||
              jsonPayload.action ||
              (Array.isArray(parsedTasks) ? "create" : "get")) as
              | "create"
              | "get"
              | "update"
              | "sync_from_md";
            const input = {
              ...jsonPayload,
              action,
              ...(flags.force ? { force: true } : {}),
              ...(options.title ? { title: options.title } : {}),
              ...(options.track ? { track: options.track } : {}),
              ...(parsedTasks ? { tasks: parsedTasks } : {}),
              ...(options.session ? { sessionId: options.session } : {}),
              ...(options.harness ? { mainHarness: options.harness } : {}),
            };
            const res = await orchestrator.handlePlan(
              input as Parameters<typeof orchestrator.handlePlan>[0]
            );
            if (flags.json) {
              console.log(JSON.stringify(res, null, 2));
            } else {
              console.log(res.progressBoard);
              if (res.warnings && res.warnings.length > 0) {
                console.log("\nPlan Warnings:");
                for (const w of res.warnings) {
                  console.log(`  - ${w}`);
                }
              }
              console.log(`\nSession ID: ${res.sessionId} | Phase: ${res.phase} | Plan: ${res.planMdPath}`);
            }
            return 0;
          }

          if (command === "dispatch") {
            if (process.env.ASD_SESSION_ROLE === "subagent") {
              throw new Error("Subagents cannot invoke orchestration tools");
            }
            const taskIdsFromOpt = options.task
              ? options.task.split(",").map((s) => s.trim()).filter(Boolean)
              : undefined;
            const rawV1SessionId =
              options.openCodeSession ||
              (typeof jsonPayload.openCodeSessionId === "string"
                ? jsonPayload.openCodeSessionId
                : undefined);
            const forwardV1SessionId =
              rawV1SessionId && resolveOpenCodeCapabilityProfile().usesV1SessionCallback
                ? rawV1SessionId
                : undefined;
            const { openCodeSessionId: _ignoredV1SessionId, ...restJsonPayload } =
              jsonPayload;
            const input = {
              sessionId: (options.session || (jsonPayload.sessionId as string) || ""),
              ...restJsonPayload,
              ...(options.turn !== undefined ? { turn: options.turn } : {}),
              ...(options.mode ? { mode: options.mode } : {}),
              ...(options.harness ? { harness: options.harness } : {}),
              ...(options.transport ? { transport: options.transport } : {}),
              ...(forwardV1SessionId ? { openCodeSessionId: forwardV1SessionId } : {}),
              ...(flags.async ? { async: true } : {}),
              ...(taskIdsFromOpt ? { taskIds: taskIdsFromOpt } : {}),
            };
            let res: Awaited<ReturnType<typeof orchestrator.handleDispatch>>;
            try {
              res = await orchestrator.handleDispatch(
                input as Parameters<typeof orchestrator.handleDispatch>[0],
                undefined,
                { detachAsyncWorker: Boolean(flags.async) }
              );
            } catch (dispatchErr: unknown) {
              if (process.env.ASD_ASYNC_WORKER_ACTIVE === "1" && input.sessionId) {
                const existingJob = readAsyncDispatchJob(
                  projectRoot,
                  input.sessionId,
                  homeDir
                );
                if (existingJob) {
                  writeAsyncDispatchJob(
                    projectRoot,
                    {
                      ...existingJob,
                      status: "failed",
                      finishedAt: Date.now(),
                      error:
                        dispatchErr instanceof Error
                          ? dispatchErr.message
                          : String(dispatchErr),
                    },
                    homeDir
                  );
                }
              }
              throw dispatchErr;
            }
            if (flags.json) {
              console.log(JSON.stringify(res, null, 2));
            } else if (res.async && res.asyncJob) {
              console.log(res.progressBoard);
              console.log(
                `\nAsync Dispatch Started: ${res.asyncJob.jobId} (Turn ${res.turn}, Worker PID: ${res.asyncJob.workerPid})`
              );
              console.log(
                `Check status via 'asd status' or block until completion via 'asd wait --session ${res.sessionId}'.`
              );
            } else {
              console.log(res.progressBoard);
              if (res.concurrencyWarnings && res.concurrencyWarnings.length > 0) {
                console.log("\nConcurrency Warnings:");
                for (const w of res.concurrencyWarnings) {
                  console.log(`  - ${w}`);
                }
              }
              for (const r of res.results) {
                const tag =
                  options.mode === "claim_only" || !r.harness
                    ? "LIGHT"
                    : `@${r.harness}/${r.model}`;
                console.log(
                  `- ${r.taskId}: ${r.status} (${tag})${r.error ? ` [Error: ${r.error}]` : ""}${
                    r.logPath ? ` | log: ${r.logPath}` : ""
                  }`
                );
              }
              printAcpBridgeGuidance(res.acpBridgeHints, { leadingNewline: true });
            }
            return 0;
          }

          if (command === "verify") {
            const taskId = options.task || subcommand || (jsonPayload.taskId as string) || "";
            if (!taskId) {
              throw new Error("Missing --task <taskId> for 'asd verify'");
            }
            const changedFiles = options.files
              ? options.files.split(",").map((s) => s.trim()).filter(Boolean)
              : [];
            const summary = options.summary || parsed.rest[0] || "";
            const defaultClaim = {
              summary,
              changed_files: changedFiles,
              key_decisions: [],
              risks: [],
            };
            const input = {
              sessionId: (options.session || (jsonPayload.sessionId as string) || ""),
              taskId,
              doneClaim: (jsonPayload.doneClaim as typeof defaultClaim) ?? defaultClaim,
              ...(options.cmd ? { verifyCmd: options.cmd } : {}),
              ...jsonPayload,
            };
            const res = await orchestrator.handleVerify(
              input as Parameters<typeof orchestrator.handleVerify>[0]
            );
            if (flags.json) {
              console.log(JSON.stringify(res, null, 2));
            } else {
              console.log(res.progressBoard);
              console.log(
                `\nVerify [${res.taskId}]: ${res.verified ? "PASS" : "FAIL"} (status: ${res.status}${
                  typeof res.attempts === "number" ? `, attempts: ${res.attempts}` : ""
                })${res.commitSha ? ` | commit: ${res.commitSha}` : ""}${
                  res.logPath ? ` | log: ${res.logPath}` : ""
                }${res.error ? `\nReason: ${res.error}` : ""}${
                  res.escalationHint ? `\nEscalation: ${res.escalationHint}` : ""
                }`
              );
              printAcpBridgeGuidance(res.acpBridgeHints, { leadingNewline: true });
            }
            return res.verified ? 0 : 1;
          }

          if (command === "debate") {
            if (process.env.ASD_SESSION_ROLE === "subagent") {
              throw new Error("Subagents cannot invoke orchestration tools");
            }
            const topic =
              options.topic ||
              (jsonPayload.topic as string) ||
              subcommand ||
              "";
            let proposal =
              options.proposal ||
              (jsonPayload.proposal as string) ||
              parsed.rest.join(" ") ||
              "";
            if (!proposal && options.proposalFile && fs.existsSync(options.proposalFile)) {
              proposal = fs.readFileSync(options.proposalFile, "utf8");
            }
            if (!topic || !proposal) {
              throw new Error(
                'Usage: asd debate --topic "<topic>" --proposal "<proposal>" [--harnesses "h1,h2,..."] [--roles "r1,r2,..."] [--models "h1:m1,h2:m2"] [--count <N>] [--files "path[:start-end],..."] [--diff] [--task <taskId>] [--session <sessionId>]'
              );
            }
            const debateFiles = options.files
              ? options.files.split(",").map((s) => s.trim()).filter(Boolean)
              : Array.isArray(jsonPayload.files)
                ? (jsonPayload.files as string[])
                : undefined;
            const rawHarnessesOpt =
              options.harnesses ||
              (options.harness && options.harness.includes(",") ? options.harness : undefined);
            const debateHarnesses = rawHarnessesOpt
              ? (rawHarnessesOpt.split(",").map((s) => s.trim()).filter(Boolean) as HarnessId[])
              : Array.isArray(jsonPayload.harnesses)
                ? (jsonPayload.harnesses as HarnessId[])
                : undefined;
            const debateRoles = options.roles
              ? (options.roles.split(",").map((s) => s.trim()).filter(Boolean) as AgentRole[])
              : Array.isArray(jsonPayload.roles)
                ? (jsonPayload.roles as AgentRole[])
                : undefined;
            const debateModels = options.models
              ? options.models.split(",").map((s) => s.trim()).filter(Boolean)
              : Array.isArray(jsonPayload.models)
                ? (jsonPayload.models as string[])
                : undefined;
            const debateCount =
              options.count ??
              (typeof jsonPayload.count === "number" ? jsonPayload.count : undefined);
            const singleHarnessHint =
              options.harness && !options.harness.includes(",")
                ? (options.harness as HarnessId)
                : undefined;
            const includeDiff = Boolean(flags.diff || jsonPayload.includeDiff);
            const res = await orchestrator.handleDebate(
              {
                sessionId: options.session || (jsonPayload.sessionId as string) || "",
                taskId: options.task || (jsonPayload.taskId as string) || undefined,
                topic,
                proposal,
                ...(debateFiles && debateFiles.length > 0 ? { files: debateFiles } : {}),
                ...(includeDiff ? { includeDiff: true } : {}),
                ...(singleHarnessHint ? { harness: singleHarnessHint } : {}),
                ...(debateHarnesses && debateHarnesses.length > 0 ? { harnesses: debateHarnesses } : {}),
                ...(debateRoles && debateRoles.length > 0 ? { roles: debateRoles } : {}),
                ...(debateModels && debateModels.length > 0 ? { models: debateModels } : {}),
                ...(debateCount && debateCount > 0 ? { count: debateCount } : {}),
              },
              undefined,
              (msg) => {
                if (!flags.json) {
                  console.error(msg);
                }
              }
            );
            if (flags.json) {
              console.log(JSON.stringify(res, null, 2));
            } else {
              console.log(`\n=== ASD Debate Verdict [${res.debateId}]: ${res.verdict} ===`);
              if (res.decisions.length > 0) {
                console.log(`Decisions:\n${res.decisions.map((d) => `  - ${d}`).join("\n")}`);
              }
              if (res.hardConstraints.length > 0) {
                console.log(
                  `Hard Constraints:\n${res.hardConstraints.map((c) => `  - ${c}`).join("\n")}`
                );
              }
              if (res.risks.length > 0) {
                console.log(`Risks:\n${res.risks.map((r) => `  - ${r}`).join("\n")}`);
              }
              console.log(`\n${res.progressBoard}`);
            }
            return 0;
          }
          return 0;
        } finally {
          orchestrator.close();
        }
      }

      default: {
        console.error(
          `Unknown command: ${command}\n\nRun 'asd --help' for usage.`
        );
        return 1;
      }
    }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Error executing 'asd ${command}': ${msg}`);
      return 1;
    }
  } finally {
    if (parsed.flags.noUpdateCheck) {
      if (prevNoUpdateEnv === undefined) {
        delete process.env.ASD_NO_UPDATE_CHECK;
      } else {
        process.env.ASD_NO_UPDATE_CHECK = prevNoUpdateEnv;
      }
    }
  }
}

// ============================================================================
// Direct Execution Guard
// ============================================================================

const isDirectRun = (): boolean => {
  if (!process.argv[1]) return false;
  try {
    const entryPath = path.resolve(process.argv[1]);
    const currentPath = path.resolve(fileURLToPath(import.meta.url));
    if (entryPath === currentPath) return true;
    return (
      entryPath.endsWith(path.join("src", "cli", "index.ts")) ||
      entryPath.endsWith(path.join("src", "cli", "index.js")) ||
      entryPath.endsWith(`${path.sep}asd`) ||
      entryPath.endsWith(`${path.sep}asd.cmd`) ||
      entryPath.endsWith(`${path.sep}asd.ps1`)
    );
  } catch {
    return false;
  }
};

if (isDirectRun()) {
  main()
    .then((code) => {
      if (code !== 0) {
        process.exit(code);
      }
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
