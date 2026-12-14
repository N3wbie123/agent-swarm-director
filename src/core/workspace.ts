/**
 * ASD v2.7.0 Workspace & Worktree Lifecycle Engine (src/core/workspace.ts)
 *
 * Implements:
 * 1. Unborn HEAD Safeguard & Baseline Prep (`prepareBaseline`):
 *    - Ensures .git/info/exclude contains `.asd/`.
 *    - If repo has no commits yet, creates root baseline empty commit.
 *    - If working tree has uncommitted user files, stashes with asd-auto-stash and records stash SHA.
 * 2. Changed Files Listing (`getChangedFiles`):
 *    - Uses `git -c core.quotePath=false status --porcelain -uall` (ignoring `.asd/` and `node_modules`).
 * 3. LIGHT Track Lifecycle (`verifyAndCommitLightTask`, `rollbackLightChanges`):
 *    - In-place boundary check (`policy.ts`) & secret scan (`redact.ts`).
 *    - verifyCmd priority resolution (explicit -> package.json typecheck/test -> tsconfig.json -> skip).
 *    - On pass: clean content-only commit (`summary` if provided, else `title`) with --no-verify; no-op tasks skip fake SHA.
 *    - On failure: preserves working tree edits on verifyCmd failure; rolls back scoped files on boundary/secret violations.
 * 4. HEAVY Track Worktree Lifecycle (`createTaskWorktree`, `verifyAndMergeHeavyTask`, `cleanupWorktree`):
 *    - Isolated worktree with node_modules junction.
 *    - Strict ordering: boundary check -> test with junction intact -> unlink junction -> commit in wt -> merge with mutex.
 * 5. Process-Internal Async Merge Mutex (`withMergeLock`, `AsyncMutex`):
 *    - Serializes main branch merges preventing .git/index.lock contention across concurrent tasks.
 *
 * Must NOT import anything from src/adapters/*.
 */

import * as child_process from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensureGitExclude, ensureProjectInitialized, getGitExcludePath, normalizePathForCompare } from "./config.ts";
import type { SqliteDriver } from "./db.ts";
import {
  isPidAlive,
  sleepSync,
  withFileLockAsync,
  withFileLockSync,
} from "./file-lock.ts";
import { isProtectedEnvBasename, verifyChangedFilesBoundary } from "./policy.ts";
import { hasLeakedSecrets } from "./redact.ts";
import { renderPlanMd, renderSessionSummaryMd } from "./render.ts";
import { finalizeSubagentArtifacts } from "./spawner.ts";
import type { DoneClaim, TaskStatus, TaskTrack } from "./types.ts";

export { ensureGitExclude, getGitExcludePath };

// ============================================================================
// Types & Interfaces
// ============================================================================

export interface GitExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface PrepareBaselineOptions {
  sessionId?: string;
  db?: SqliteDriver;
}

export interface PrepareBaselineResult {
  baseSha: string;
  stashedWorkSha?: string;
}

export interface TaskWorktreeInfo {
  wtPath: string;
  branchName: string;
  turn: number;
  taskId: string;
  hasNodeModulesJunction: boolean;
  mirroredEnvFiles?: string[];
  warning?: string;
}

export interface VerifyLightTaskOptions {
  projectRoot: string;
  taskId: string;
  title: string;
  track?: TaskTrack;
  summary?: string | null;
  allowedFiles?: string[];
  verifyCmd?: string | null;
  verifyTimeoutMs?: number;
  testOutputLogPath?: string;
  rollbackOnVerifyFailure?: boolean;
  sessionId?: string;
  db?: SqliteDriver;
  autoApprove?: boolean;
}

export interface VerifyTaskResult {
  verified: boolean;
  status?: TaskStatus;
  pendingApproval?: boolean;
  commitSha?: string;
  rollbackPerformed?: boolean;
  violations?: string[];
  testOutput?: string;
  testOutputTruncated?: boolean;
  testOutputLogPath?: string;
  error?: string;
  changedFiles?: string[];
  untouchedFiles?: string[];
}

export interface VerifyHeavyTaskOptions {
  projectRoot: string;
  turn: number;
  taskId: string;
  title: string;
  summary?: string | null;
  wtPath?: string;
  branchName?: string;
  allowedFiles?: string[];
  verifyCmd?: string | null;
  verifyTimeoutMs?: number;
  testOutputLogPath?: string;
  smokeCmd?: string | null;
  sessionId?: string;
  db?: SqliteDriver;
  autoApprove?: boolean;
}

export interface VerifyHeavyTaskResult {
  verified: boolean;
  status: TaskStatus;
  pendingApproval?: boolean;
  commitSha?: string;
  violations?: string[];
  testOutput?: string;
  testOutputTruncated?: boolean;
  testOutputLogPath?: string;
  error?: string;
  rolledBackTo?: string;
  changedFiles?: string[];
}

export interface SummarizeTestOutputOptions {
  maxLines?: number;
  maxChars?: number;
  logPath?: string;
}

export interface SummarizeTestOutputResult {
  output: string;
  truncated: boolean;
  logPath?: string;
}

export interface BoundaryAndSecretCheckResult {
  valid: boolean;
  violations: string[];
}

// ============================================================================
// 1. Process-Internal Async Merge Mutex
// ============================================================================

export class AsyncMutex {
  private queue: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release: () => void = () => {};
    const lockPromise = new Promise<void>((resolve) => {
      release = resolve;
    });

    const currentQueue = this.queue;
    this.queue = currentQueue.then(() => lockPromise, () => lockPromise);

    await currentQueue;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export const mergeMutex = new AsyncMutex();

export interface MergeLockOptions {
  projectRoot?: string;
  purpose?: string;
  timeoutMs?: number;
}

export type { LockFilePayload as MergeLockFilePayload } from "./file-lock.ts";

const DEFAULT_MERGE_LOCK_TIMEOUT_MS = 120_000;
const STALE_MERGE_LOCK_MAX_AGE_MS = 10 * 60 * 1000;

export { isPidAlive };

function withFileMergeLockSync<T>(
  projectRoot: string,
  purpose: string,
  fn: () => T,
  timeoutMs = DEFAULT_MERGE_LOCK_TIMEOUT_MS
): T {
  return withFileLockSync(
    {
      lockPath: path.join(projectRoot, ".asd", "merge.lock"),
      staleMaxAgeMs: STALE_MERGE_LOCK_MAX_AGE_MS,
      timeoutError: "MERGE_LOCK_TIMEOUT",
      backoffBaseMs: 200,
      backoffFactor: 2,
      backoffCapMs: 1000,
    },
    purpose,
    timeoutMs,
    fn
  );
}

/**
 * 2-stage merge lock:
 * 1. Process-internal AsyncMutex (`mergeMutex`).
 * 2. Cross-process `.asd/merge.lock` file lock when `options.projectRoot` is provided.
 *
 * Known limitation: On Windows, OS PID reuse within the 10-minute stale window
 * could theoretically match an unrelated live process.
 */
export async function withMergeLock<T>(
  fn: () => Promise<T>,
  options?: MergeLockOptions
): Promise<T> {
  return mergeMutex.runExclusive(() => {
    const projectRoot = options?.projectRoot;
    if (!projectRoot) {
      return fn();
    }
    return withFileLockAsync(
      {
        lockPath: path.join(projectRoot, ".asd", "merge.lock"),
        staleMaxAgeMs: STALE_MERGE_LOCK_MAX_AGE_MS,
        timeoutError: "MERGE_LOCK_TIMEOUT",
        backoffBaseMs: 200,
        backoffFactor: 2,
        backoffCapMs: 1000,
      },
      options?.purpose ?? "merge",
      options?.timeoutMs ?? DEFAULT_MERGE_LOCK_TIMEOUT_MS,
      fn
    );
  });
}

// ============================================================================
// 2. Git Helper Functions
// ============================================================================

export function runGit(
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string> }
): GitExecResult {
  const finalArgs = ["-c", "core.quotePath=false", ...args];
  const res = child_process.spawnSync("git", finalArgs, {
    cwd: opts?.cwd,
    env: { ...process.env, ...opts?.env },
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    exitCode: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? String(res.error) : ""),
  };
}

/**
 * Strips AI / sub-harness commit attribution lines (`Co-authored-by:`,
 * `Generated with [Claude Code]`, `Ultraworked with [Sisyphus]`) so commits
 * are attributed solely to the repository owner.
 */
export function stripAiAttributionTrailers(message: string): string {
  return message
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^\s*co-authored-by\s*:/i.test(line) &&
        !/generated\s+with\s+\[?claude(?:\s+code)?\]?/i.test(line) &&
        !/ultraworked\s+with\s+\[?sisyphus\]?/i.test(line)
    )
    .join("\n")
    .trim();
}

/**
 * Ensures git local config has user.name and user.email set so automated
 * commits and merges never fail with "Author identity unknown" in headless
 * CI or fresh test directories. Inherits identity from fallbackRepoRoot when
 * provided, and does not overwrite existing identities.
 */
export function ensureGitUserIdentity(
  cwd: string,
  fallbackRepoRoot?: string
): void {
  const nameRes = runGit(["config", "user.name"], { cwd });
  if (!nameRes.stdout.trim()) {
    const fallbackName = fallbackRepoRoot
      ? runGit(["config", "user.name"], { cwd: fallbackRepoRoot }).stdout.trim()
      : "";
    runGit(["config", "user.name", fallbackName || "ASD Agent"], { cwd });
  }
  const emailRes = runGit(["config", "user.email"], { cwd });
  if (!emailRes.stdout.trim()) {
    const fallbackEmail = fallbackRepoRoot
      ? runGit(["config", "user.email"], { cwd: fallbackRepoRoot }).stdout.trim()
      : "";
    runGit(["config", "user.email", fallbackEmail || "asd@local"], { cwd });
  }
}

/**
 * Rewrites any intermediate subagent commits inside a worktree (`mainHead..HEAD`)
 * that contain `Co-authored-by:` / AI footers or foreign author/committer identities
 * so `--no-ff` merges never leak sub-harness contributor attribution into main.
 */
function sanitizeWorktreeCommitsForOwner(
  projectRoot: string,
  wtPath: string,
  cleanCommitMessage: string
): void {
  const ownerName = runGit(["config", "user.name"], { cwd: projectRoot }).stdout.trim();
  const ownerEmail = runGit(["config", "user.email"], { cwd: projectRoot }).stdout.trim();
  const mainHead = runGit(["rev-parse", "HEAD"], { cwd: projectRoot }).stdout.trim();
  if (!mainHead || !ownerName || !ownerEmail) return;

  const logRes = runGit(
    ["log", `${mainHead}..HEAD`, "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e"],
    { cwd: wtPath }
  );
  if (logRes.exitCode !== 0 || !logRes.stdout.trim()) return;

  const entries = logRes.stdout
    .split("\x1e")
    .map((s) => s.trim())
    .filter(Boolean);
  if (entries.length === 0) return;

  let hasMergeCommit = false;
  let needsSanitize = false;
  for (const entry of entries) {
    const [sha, parents = "", an = "", ae = "", cn = "", ce = "", body = ""] =
      entry.split("\x1f");
    void sha;
    if (parents.trim().split(/\s+/).filter(Boolean).length > 1) {
      hasMergeCommit = true;
    }
    if (
      an !== ownerName ||
      ae !== ownerEmail ||
      cn !== ownerName ||
      ce !== ownerEmail ||
      stripAiAttributionTrailers(body) !== body.trim()
    ) {
      needsSanitize = true;
    }
  }

  if (!needsSanitize) return;

  const authorOverride = [
    "-c",
    `user.name=${ownerName}`,
    "-c",
    `user.email=${ownerEmail}`,
  ];

  if (!hasMergeCommit) {
    const mergeBase = runGit(["merge-base", mainHead, "HEAD"], {
      cwd: wtPath,
    }).stdout.trim();
    if (!mergeBase) return;
    const resetRes = runGit(["reset", "--soft", mergeBase], { cwd: wtPath });
    if (resetRes.exitCode === 0) {
      runGit(
        [
          ...authorOverride,
          "commit",
          "-m",
          stripAiAttributionTrailers(cleanCommitMessage),
          "--no-verify",
        ],
        { cwd: wtPath }
      );
    }
  } else {
    const headBody = runGit(["log", "-1", "--format=%B"], { cwd: wtPath }).stdout;
    const cleanedHead = stripAiAttributionTrailers(headBody) || stripAiAttributionTrailers(cleanCommitMessage);
    runGit(
      [
        ...authorOverride,
        "commit",
        "--amend",
        "--reset-author",
        "-m",
        cleanedHead,
        "--no-verify",
      ],
      { cwd: wtPath }
    );
  }
}

// ============================================================================
// 3. Changed Files Listing
// ============================================================================

/**
 * Lists uncommitted / changed files in cwd using git status --porcelain -uall.
 * Strips porcelain status prefixes and handles renames.
 * Preserves Korean / non-ASCII paths verbatim via core.quotePath=false.
 * Explicitly ignores `.asd/` and `node_modules` junction/directories.
 */
export function getChangedFiles(cwd: string): string[] {
  const res = runGit(["status", "--porcelain", "-uall"], { cwd });
  if (res.exitCode !== 0) {
    return [];
  }

  const lines = res.stdout.split(/\r?\n/);
  const files: string[] = [];
  const mirroredEnvManifest = getMirroredWorktreeEnvManifest(cwd);

  for (const line of lines) {
    if (!line || line.trim() === "") continue;
    // Porcelain status line: 2 status characters + space + path
    const statusCode = line.length >= 2 ? line.slice(0, 2) : "";
    let filePath = line.length > 3 ? line.slice(3).trim() : line.trim();

    // Strip wrapping quotes if git returned them
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }

    // Handle renames (R  old -> new)
    if (filePath.includes(" -> ")) {
      const parts = filePath.split(" -> ");
      filePath = (parts[1] ?? filePath).trim();
      if (filePath.startsWith('"') && filePath.endsWith('"')) {
        filePath = filePath.slice(1, -1);
      }
    }

    const normalized = filePath.replaceAll("\\", "/");

    // Ignore .asd/ and node_modules
    if (
      normalized === ".asd" ||
      normalized.startsWith(".asd/") ||
      normalized === "node_modules" ||
      normalized.startsWith("node_modules/") ||
      normalized === ".omo" ||
      normalized.startsWith(".omo/")
    ) {
      continue;
    }

    // Ignore unmodified ASD-mirrored runtime `.env*` files placed inside worktrees
    if (statusCode === "??" && mirroredEnvManifest[normalized]) {
      const currentHash = computeFileSha256(path.join(cwd, normalized));
      if (currentHash && currentHash === mirroredEnvManifest[normalized]) {
        continue;
      }
    }

    files.push(normalized);
  }

  return files;
}

function filterIgnoredRelPaths(rawOutput: string): string[] {
  const out: string[] = [];
  for (const line of rawOutput.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const normalized = trimmed.replaceAll("\\", "/");
    if (
      normalized === ".asd" ||
      normalized.startsWith(".asd/") ||
      normalized === "node_modules" ||
      normalized.startsWith("node_modules/") ||
      normalized === ".omo" ||
      normalized.startsWith(".omo/")
    ) {
      continue;
    }
    out.push(normalized);
  }
  return out;
}

/**
 * CR-08: Computes files committed in a worktree relative to projectRoot HEAD,
 * excluding files that came strictly from merging main into the worktree.
 */
export function getCommittedWorktreeChanges(
  projectRoot: string,
  wtPath: string
): string[] {
  const mainHead = runGit(["rev-parse", "HEAD"], { cwd: projectRoot }).stdout.trim();
  const wtHead = runGit(["rev-parse", "HEAD"], { cwd: wtPath }).stdout.trim();
  if (!mainHead || !wtHead || mainHead === wtHead) {
    return [];
  }

  const mbRes = runGit(["merge-base", mainHead, wtHead], { cwd: wtPath });
  const mergeBase = mbRes.exitCode === 0 ? mbRes.stdout.trim() : "";
  if (!mergeBase || mergeBase === wtHead) {
    return [];
  }

  // Files changed along the worktree branch since merge-base
  const sinceMbRes = runGit(["diff", "--name-only", mergeBase, wtHead], {
    cwd: wtPath,
  });
  const sinceMb = new Set(
    sinceMbRes.exitCode === 0 ? filterIgnoredRelPaths(sinceMbRes.stdout) : []
  );

  // Files whose tree state in wtHead actually differs from current mainHead
  const vsMainRes = runGit(["diff", "--name-only", mainHead, wtHead], {
    cwd: wtPath,
  });
  const vsMain = new Set(
    vsMainRes.exitCode === 0 ? filterIgnoredRelPaths(vsMainRes.stdout) : []
  );

  // Intersection excludes files modified only on main (whether merged into wt or not)
  const result: string[] = [];
  for (const f of sinceMb) {
    if (vsMain.has(f)) {
      result.push(f);
    }
  }
  return result;
}

// ============================================================================
// 4. Verification Command Resolution & Execution
// ============================================================================

/**
 * Resolves verifyCmd by priority:
 * 1. Explicit verifyCmd override if non-empty string.
 * 2. package.json scripts: "typecheck" -> `npm run typecheck`, "test" -> `npm test`.
 * 3. tsconfig.json exists -> `npx tsc --noEmit`.
 * 4. skip (null).
 */
export function resolveVerifyCmd(
  projectRoot: string,
  explicitCmd?: string | null
): string | null {
  if (explicitCmd && explicitCmd.trim()) {
    return explicitCmd.trim();
  }

  const pkgJsonPath = path.join(projectRoot, "package.json");
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const raw = fs.readFileSync(pkgJsonPath, "utf8");
      const pkg = JSON.parse(raw);
      if (pkg.scripts && typeof pkg.scripts === "object") {
        if (typeof pkg.scripts.typecheck === "string") {
          return "npm run typecheck";
        }
        if (typeof pkg.scripts.test === "string") {
          return "npm test";
        }
      }
    } catch {
      // invalid package.json, continue to tsconfig
    }
  }

  const tsconfigPath = path.join(projectRoot, "tsconfig.json");
  if (fs.existsSync(tsconfigPath)) {
    return "npx tsc --noEmit";
  }

  return null;
}

export const DEFAULT_VERIFY_TIMEOUT_MS = 300_000;
export const DEFAULT_TEST_OUTPUT_MAX_LINES = 40;
export const DEFAULT_TEST_OUTPUT_MAX_CHARS = 4096;

/**
 * Returns true if the track executes in-place in projectRoot (DIRECT or LIGHT),
 * as opposed to an isolated worktree (HEAVY).
 */
export function isInPlaceTrack(track?: TaskTrack | string | null): boolean {
  return track === "DIRECT" || track === "LIGHT";
}

/**
 * Caps returned test output to a clean tail window (default 40 lines / 4KB)
 * and optionally writes the full raw output to `opts.logPath`.
 */
export function summarizeTestOutput(
  raw: string,
  opts?: SummarizeTestOutputOptions
): SummarizeTestOutputResult {
  const maxLines = Math.max(1, opts?.maxLines ?? DEFAULT_TEST_OUTPUT_MAX_LINES);
  const maxChars = Math.max(1, opts?.maxChars ?? DEFAULT_TEST_OUTPUT_MAX_CHARS);
  let writtenLogPath: string | undefined;

  if (opts?.logPath) {
    try {
      fs.mkdirSync(path.dirname(opts.logPath), { recursive: true });
      fs.writeFileSync(opts.logPath, raw, "utf8");
      writtenLogPath = opts.logPath;
    } catch {
      // Best-effort log persistence; never fail verification due to log write error
    }
  }

  const lines = raw.split(/\r?\n/);
  const exceedsLines = lines.length > maxLines;
  const exceedsChars = raw.length > maxChars;

  if (!exceedsLines && !exceedsChars) {
    return {
      output: raw,
      truncated: false,
      ...(writtenLogPath ? { logPath: writtenLogPath } : {}),
    };
  }

  let tail = exceedsLines ? lines.slice(-maxLines).join("\n") : raw;
  if (tail.length > maxChars) {
    tail = tail.slice(-maxChars);
  }

  const header = writtenLogPath
    ? `[ASD] test output truncated (showing tail; full log: ${writtenLogPath})`
    : `[ASD] test output truncated (showing tail of ${lines.length} lines / ${raw.length} chars)`;

  return {
    output: `${header}\n${tail}`,
    truncated: true,
    ...(writtenLogPath ? { logPath: writtenLogPath } : {}),
  };
}

function resolveDefaultVerifyTimeoutMs(): number {
  const envVal = Number(process.env.ASD_VERIFY_TIMEOUT_MS);
  if (Number.isFinite(envVal) && envVal >= 1000) {
    return Math.floor(envVal);
  }
  return DEFAULT_VERIFY_TIMEOUT_MS;
}

/**
 * Formats a clean, human-readable commit message without `asd(...)` or task ID prefixes.
 * Prefers explicit `summary` when provided, falling back to `title`.
 */
export function formatTaskCommitMessage(
  title: string,
  summary?: string | null
): string {
  const cleanSummary = summary ? stripAiAttributionTrailers(summary).trim() : "";
  const cleanTitle = stripAiAttributionTrailers(title).trim();
  const chosen = cleanSummary || cleanTitle || "Update project files";
  return chosen.replace(/^asd\([^)]*\):\s*/i, "").trim() || "Update project files";
}

/**
 * Executes a verification command in cwd, capturing combined stdout/stderr.
 */
export function runVerifyCmd(
  verifyCmd: string,
  cwd: string,
  timeoutMs = resolveDefaultVerifyTimeoutMs()
): { success: boolean; output: string; exitCode: number } {
  try {
    const res = child_process.spawnSync(verifyCmd, {
      cwd,
      shell: true,
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
    });
    const timedOut =
      (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
    const baseOutput = (res.stdout ?? "") + (res.stderr ?? "");
    const output = timedOut
      ? `${baseOutput}\n[ASD] Verification command timed out after ${timeoutMs}ms: ${verifyCmd}`.trim()
      : baseOutput;
    const exitCode = res.status ?? (res.error ? 1 : 0);
    return {
      success: !timedOut && exitCode === 0,
      output,
      exitCode: timedOut && exitCode === 0 ? 124 : exitCode,
    };
  } catch (err: unknown) {
    return {
      success: false,
      output: String(err),
      exitCode: 1,
    };
  }
}

// ============================================================================
// 5. Boundary & Secret Scanning
// ============================================================================

const DEDICATED_REDACTOR_TEST_FILES = new Set([
  "tests/redact.test.ts",
  "tests/jsonc-and-toml.test.ts",
]);

function scrubSafeTestFixtures(content: string): string {
  return content
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]*?(?:EXAMPLE|DUMMY|TEST|FAKE|MOCK)[0-9A-Z]*\b/gi, "[FIXTURE]")
    .replace(
      /\b(?:sk|ghp|gho|ghu|ghs|ghr|npm|pypi|AIza)[-_][A-Za-z0-9_-]*?(?:example|dummy|test|fake|mock|sample|placeholder|12345678|abcdef)[A-Za-z0-9_-]*\b/gi,
      "[FIXTURE]"
    );
}

export function checkChangedFilesAndSecrets(
  changedFiles: string[],
  allowedFiles: string[] | undefined,
  targetDir: string
): BoundaryAndSecretCheckResult {
  const violations: string[] = [];

  // 1. Boundary inspection via policy.ts
  const boundaryResult = verifyChangedFilesBoundary(
    changedFiles,
    allowedFiles ?? [],
    targetDir
  );
  if (!boundaryResult.valid) {
    violations.push(...boundaryResult.violations);
  }

  // 2. Secret scan via redact.ts (only exempt dedicated redactor unit tests or explicit marker;
  //    regular test files are still scanned after scrubbing obvious dummy/example fixture strings)
  for (const relFile of changedFiles) {
    const normRel = relFile.replaceAll("\\", "/").toLowerCase();
    if (DEDICATED_REDACTOR_TEST_FILES.has(normRel)) {
      continue;
    }
    const isTestFile =
      normRel.startsWith("tests/") ||
      normRel.endsWith(".test.ts") ||
      normRel.endsWith(".spec.ts");

    const absPath = path.resolve(targetDir, relFile);
    try {
      if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
        const content = fs.readFileSync(absPath, "utf8");
        if (isTestFile && content.includes("asd-allow-secret-fixtures")) {
          continue;
        }
        const scanTarget = isTestFile ? scrubSafeTestFixtures(content) : content;
        if (hasLeakedSecrets(scanTarget)) {
          violations.push(
            `File '${relFile}' contains leaked secrets or credentials matching redact patterns`
          );
        }
      }
    } catch {
      // Non-text file or read error; ignore
    }
  }

  return {
    valid: violations.length === 0,
    violations,
  };
}

// ============================================================================
// 6. Unborn HEAD Safeguard & Baseline Prep
// ============================================================================

/**
 * Prepares baseline before session or task execution:
 * 1. Ensures project initialized and .git/info/exclude contains `.asd/`.
 * 2. If repo has no commits yet (unborn HEAD), creates initial empty baseline commit.
 * 3. If working tree has uncommitted user files, stashes them and records stash SHA.
 */
export function prepareBaseline(
  projectRoot: string,
  options?: PrepareBaselineOptions
): PrepareBaselineResult {
  // Ensure git repo exists or initialize if missing
  const repoCheck = runGit(["rev-parse", "--is-inside-work-tree"], {
    cwd: projectRoot,
  });
  if (repoCheck.exitCode !== 0) {
    runGit(["init"], { cwd: projectRoot });
  }

  // Ensure git user identity is configured locally
  ensureGitUserIdentity(projectRoot);

  // Ensure .asd/ is initialized and excluded
  ensureProjectInitialized(projectRoot);
  ensureGitExclude(projectRoot, ".asd/");

  // Check unborn HEAD
  const headCheck = runGit(["rev-parse", "--verify", "HEAD"], {
    cwd: projectRoot,
  });
  if (headCheck.exitCode !== 0) {
    runGit(
      [
        "commit",
        "--allow-empty",
        "-m",
        "asd(init): root baseline",
        "--no-verify",
      ],
      { cwd: projectRoot }
    );
  }

  // Check dirty working tree (uncommitted user files)
  const changed = getChangedFiles(projectRoot);
  let stashedWorkSha: string | undefined;

  if (changed.length > 0) {
    const stashRes = runGit(["stash", "push", "-u", "-m", "asd-auto-stash"], {
      cwd: projectRoot,
    });
    if (stashRes.exitCode === 0) {
      const parseStash = runGit(["rev-parse", "refs/stash"], {
        cwd: projectRoot,
      });
      if (parseStash.exitCode === 0 && parseStash.stdout.trim()) {
        stashedWorkSha = parseStash.stdout.trim();
        if (options?.db && options?.sessionId) {
          options.db.recordStashedWork(options.sessionId, stashedWorkSha);
        }
      }
    }
  }

  const baseSha = runGit(["rev-parse", "HEAD"], {
    cwd: projectRoot,
  }).stdout.trim();

  return {
    baseSha,
    stashedWorkSha,
  };
}

// ============================================================================
// 7. LIGHT Track Lifecycle
// ============================================================================

/**
 * Rolls back uncommitted edits in projectRoot while preserving prior checkpoint commits.
 */
function partitionFilesByScope(
  changedFiles: string[],
  allowedFiles: string[] | undefined,
  projectRoot: string
): { scopedFiles: string[]; untouchedFiles: string[] } {
  if (!allowedFiles || allowedFiles.length === 0) {
    return { scopedFiles: [...changedFiles], untouchedFiles: [] };
  }
  const scopedFiles: string[] = [];
  const untouchedFiles: string[] = [];
  for (const file of changedFiles) {
    const check = verifyChangedFilesBoundary([file], allowedFiles, projectRoot);
    if (check.valid) {
      scopedFiles.push(file);
    } else {
      untouchedFiles.push(file);
    }
  }
  return { scopedFiles, untouchedFiles };
}

/**
 * Rolls back uncommitted edits in projectRoot while preserving prior checkpoint commits.
 * When options.files is provided, only those specific files are restored/cleaned.
 */
export function rollbackLightChanges(
  projectRoot: string,
  options?: { files?: string[] }
): void {
  withFileMergeLockSync(projectRoot, "rollbackLightChanges", () => {
    if (options?.files !== undefined) {
      const targetFiles = options.files
        .map((f) => (f ? f.trim().replaceAll("\\", "/") : ""))
        .filter((f) => f.length > 0);
      if (targetFiles.length === 0) {
        return;
      }

      // Boundary validation: reject any file that resolves outside projectRoot
      const normalizedRoot = normalizePathForCompare(projectRoot);
      const validatedFiles: string[] = [];
      for (const f of targetFiles) {
        const abs = path.resolve(projectRoot, f);
        const normalizedAbs = normalizePathForCompare(abs);
        // Check if resolved path is strictly inside projectRoot
        // Must start with normalizedRoot + "/" or be exactly normalizedRoot (but files can't be the root)
        if (!normalizedAbs.startsWith(normalizedRoot + "/")) {
          console.warn(
            `[ASD] rollbackLightChanges: skipping out-of-bounds file "${f}" (resolves to "${abs}")`
          );
          continue;
        }
        validatedFiles.push(f);
      }
      if (validatedFiles.length === 0) {
        return;
      }

      runGit(["reset", "HEAD", "--", ...validatedFiles], { cwd: projectRoot });
      const checkoutHeadRes = runGit(["checkout", "HEAD", "--", ...validatedFiles], {
        cwd: projectRoot,
      });
      if (checkoutHeadRes.exitCode !== 0) {
        for (const f of validatedFiles) {
          const resetRes = runGit(["reset", "HEAD", "--", f], { cwd: projectRoot });
          void resetRes;
          const coRes = runGit(["checkout", "HEAD", "--", f], { cwd: projectRoot });
          if (coRes.exitCode !== 0) {
            runGit(["checkout", "--", f], { cwd: projectRoot });
          }
        }
      }
      runGit(["clean", "-fd", "--", ...validatedFiles], { cwd: projectRoot });
      for (const f of validatedFiles) {
        const trackedCheck = runGit(["ls-files", "--error-unmatch", "--", f], {
          cwd: projectRoot,
        });
        if (trackedCheck.exitCode !== 0) {
          const abs = path.resolve(projectRoot, f);
          try {
            if (fs.existsSync(abs)) {
              fs.rmSync(abs, { recursive: true, force: true });
            }
          } catch {
            // ignore
          }
        }
      }
      return;
    }

    runGit(["reset", "HEAD", "--", "."], { cwd: projectRoot });
    runGit(["checkout", "--", "."], { cwd: projectRoot });
    runGit(["clean", "-fd", "-e", ".asd", "-e", ".omo"], { cwd: projectRoot });
  });
}

/**
 * LIGHT Track single worker in-place verification & checkpoint commit:
 * 1. Inspects changed files against boundary & secret scan.
 * 2. Runs verifyCmd.
 * 3. On Pass: creates local checkpoint commit `asd(<taskId>): <title>` with --no-verify.
 * 4. On Failure: rolls back only scoped uncommitted edits, preserving user edits outside scope and prior checkpoints.
 */
export function verifyAndCommitLightTask(
  options: VerifyLightTaskOptions
): VerifyTaskResult {
  const {
    projectRoot,
    taskId,
    title,
    allowedFiles,
    verifyCmd,
    sessionId,
    db,
    autoApprove = true,
  } = options;

  ensureGitUserIdentity(projectRoot);

  const changedFiles = getChangedFiles(projectRoot);
  const { scopedFiles, untouchedFiles } = partitionFilesByScope(
    changedFiles,
    allowedFiles,
    projectRoot
  );

  // 1. Check boundary & secrets
  const check = checkChangedFilesAndSecrets(
    changedFiles,
    allowedFiles,
    projectRoot
  );
  if (!check.valid) {
    rollbackLightChanges(projectRoot, { files: scopedFiles });
    if (db && sessionId) {
      db.updateTaskStatus(sessionId, taskId, "failed");
    }
    return {
      verified: false,
      status: "failed",
      rollbackPerformed: true,
      violations: check.violations,
      error: "Boundary or secret check failed",
      changedFiles,
      untouchedFiles,
    };
  }

  // 2. Run verify command (in LIGHT mode, preserve working tree edits on test failure unless rollbackOnVerifyFailure === true)
  const resolvedCmd = resolveVerifyCmd(projectRoot, verifyCmd);
  if (resolvedCmd) {
    const cmdRes = runVerifyCmd(
      resolvedCmd,
      projectRoot,
      options.verifyTimeoutMs ?? resolveDefaultVerifyTimeoutMs()
    );
    if (!cmdRes.success) {
      const shouldRollback = options.rollbackOnVerifyFailure === true;
      if (shouldRollback) {
        rollbackLightChanges(projectRoot, { files: scopedFiles });
      }
      if (db && sessionId) {
        db.updateTaskStatus(sessionId, taskId, "failed");
      }
      const logPath =
        options.testOutputLogPath ??
        (sessionId
          ? path.join(projectRoot, ".asd", "sessions", sessionId, "logs", `${taskId}-verify.log`)
          : path.join(projectRoot, ".asd", "logs", `${taskId}-verify.log`));
      const summarized = summarizeTestOutput(cmdRes.output, { logPath });
      return {
        verified: false,
        status: "failed",
        rollbackPerformed: shouldRollback,
        testOutput: summarized.output,
        testOutputTruncated: summarized.truncated,
        ...(summarized.logPath ? { testOutputLogPath: summarized.logPath } : {}),
        error: `Verification command failed with exit code ${cmdRes.exitCode}: ${resolvedCmd}`,
        changedFiles,
        untouchedFiles,
      };
    }
  }

  // Re-evaluate changed files after verifyCmd (which might have generated/mutated files)
  let postChangedFiles = getChangedFiles(projectRoot);
  const postPartition = partitionFilesByScope(
    postChangedFiles,
    allowedFiles,
    projectRoot
  );
  const postCheck = checkChangedFilesAndSecrets(
    postChangedFiles,
    allowedFiles,
    projectRoot
  );
  if (!postCheck.valid) {
    rollbackLightChanges(projectRoot, { files: postPartition.scopedFiles });
    if (db && sessionId) {
      db.updateTaskStatus(sessionId, taskId, "failed");
    }
    return {
      verified: false,
      status: "failed",
      rollbackPerformed: true,
      violations: postCheck.violations,
      error: "Post-verification boundary or secret check failed",
      changedFiles: postChangedFiles,
      untouchedFiles: postPartition.untouchedFiles,
    };
  }

  // 2b. Manual Approval Gate: if autoApprove is false, pause at 'verifying' before committing
  if (autoApprove === false) {
    if (db && sessionId) {
      db.updateTaskStatus(sessionId, taskId, "verifying");
    }
    return {
      verified: true,
      status: "verifying",
      pendingApproval: true,
      rollbackPerformed: false,
      changedFiles: postChangedFiles,
    };
  }

  // 3. Pass: create checkpoint commit under cross-process merge lock
  let createdCommit = false;
  const commitMessage = formatTaskCommitMessage(title, options.summary);
  const lightCommitFailure = withFileMergeLockSync(
    projectRoot,
    `verifyAndCommitLightTask:${taskId}`,
    (): VerifyTaskResult | null => {
      postChangedFiles = getChangedFiles(projectRoot);
      const lockedPartition = partitionFilesByScope(
        postChangedFiles,
        allowedFiles,
        projectRoot
      );
      const lockedCheck = checkChangedFilesAndSecrets(
        postChangedFiles,
        allowedFiles,
        projectRoot
      );
      if (!lockedCheck.valid) {
        rollbackLightChanges(projectRoot, { files: lockedPartition.scopedFiles });
        if (db && sessionId) {
          db.updateTaskStatus(sessionId, taskId, "failed");
        }
        return {
          verified: false,
          status: "failed",
          rollbackPerformed: true,
          violations: lockedCheck.violations,
          error: "Boundary or secret check failed before commit",
          changedFiles: postChangedFiles,
          untouchedFiles: lockedPartition.untouchedFiles,
        };
      }

      if (postChangedFiles.length > 0) {
        const addRes = runGit(["add", "--", ...postChangedFiles], { cwd: projectRoot });
        if (addRes.exitCode !== 0) {
          const addErr = addRes.stderr || addRes.stdout;
          rollbackLightChanges(projectRoot, { files: lockedPartition.scopedFiles });
          if (db && sessionId) {
            db.updateTaskStatus(sessionId, taskId, "failed");
          }
          return {
            verified: false,
            status: "failed",
            rollbackPerformed: true,
            error: `git add failed: ${addErr}`,
            changedFiles: postChangedFiles,
            untouchedFiles: lockedPartition.untouchedFiles,
          };
        }
        const commitRes = runGit(
          ["commit", "-m", commitMessage, "--no-verify"],
          { cwd: projectRoot }
        );
        if (commitRes.exitCode !== 0) {
          const commitErr = commitRes.stderr || commitRes.stdout;
          if (db && sessionId) {
            db.updateTaskStatus(sessionId, taskId, "failed");
          }
          return {
            verified: false,
            status: "failed",
            rollbackPerformed: false,
            error: `Checkpoint commit failed: ${commitErr}`,
            changedFiles: postChangedFiles,
          };
        }
        createdCommit = true;
      }
      return null;
    }
  );
  if (lightCommitFailure) {
    return lightCommitFailure;
  }

  const commitSha = createdCommit
    ? runGit(["rev-parse", "HEAD"], {
        cwd: projectRoot,
      }).stdout.trim()
    : undefined;

  if (db && sessionId) {
    db.updateTaskStatus(sessionId, taskId, "done", {
      commitSha: commitSha ?? null,
    });
  }

  return {
    verified: true,
    status: "done",
    ...(commitSha ? { commitSha } : {}),
    rollbackPerformed: false,
    changedFiles: postChangedFiles,
  };
}

// ============================================================================
// 8. HEAVY Track Worktree Lifecycle
// ============================================================================

/**
 * Creates an isolated worktree for a HEAVY parallel task at:
 * <projectRoot>/.asd/wt/<turn>-<taskId> on branch `asd/wt-<turn>-<taskId>`.
 * Links node_modules via directory junction if present at root, and excludes it.
 */
export function createTaskWorktree(
  projectRoot: string,
  turn: number,
  taskId: string
): TaskWorktreeInfo {
  ensureProjectInitialized(projectRoot);
  ensureGitUserIdentity(projectRoot);

  const wtPath = path.join(projectRoot, ".asd", "wt", `${turn}-${taskId}`);
  const branchName = `asd/wt-${turn}-${taskId}`;

  fs.mkdirSync(path.dirname(wtPath), { recursive: true });

  // CR-12: If a preserved/orphaned worktree or branch from a prior attempt exists, clean it up before recreating
  const branchCheck = runGit(["rev-parse", "--verify", `refs/heads/${branchName}`], {
    cwd: projectRoot,
  });
  if (fs.existsSync(wtPath) || branchCheck.exitCode === 0) {
    cleanupWorktree(projectRoot, wtPath, branchName, {
      forceBranchDelete: true,
    });
    runGit(["worktree", "prune"], { cwd: projectRoot });
  }

  // Add worktree branching from HEAD
  const addRes = runGit(
    ["worktree", "add", "-b", branchName, wtPath, "HEAD"],
    { cwd: projectRoot }
  );
  if (addRes.exitCode !== 0) {
    throw new Error(
      `Failed to create worktree at '${wtPath}': ${addRes.stderr || addRes.stdout}`
    );
  }

  // Worktree inherits git user identity
  ensureGitUserIdentity(wtPath, projectRoot);

  // Link node_modules junction if present in projectRoot
  const rootNm = path.join(projectRoot, "node_modules");
  const wtNm = path.join(wtPath, "node_modules");
  let hasNodeModulesJunction = false;
  let junctionWarning: string | undefined;

  if (fs.existsSync(rootNm)) {
    // Remove if already exists (stale link)
    try {
      const stat = fs.lstatSync(wtNm);
      if (stat.isSymbolicLink() || stat.isDirectory()) {
        try {
          fs.unlinkSync(wtNm);
        } catch {
          fs.rmSync(wtNm, { recursive: false, force: true });
        }
      }
    } catch {
      // not existing
    }

    const symlinkType = process.platform === "win32" ? "junction" : "dir";
    try {
      fs.symlinkSync(rootNm, wtNm, symlinkType);
      hasNodeModulesJunction = true;
    } catch (err) {
      // W4: Junction creation failed - emit visible warning and return it
      const msg = `Failed to create node_modules junction at ${wtNm}: ${err instanceof Error ? err.message : String(err)}`;
      console.warn(`[ASD] createTaskWorktree: ${msg}`);
      junctionWarning = msg;
    }

    // Exclude /node_modules from worktree git status
    ensureGitExclude(wtPath, "/node_modules");
  }

  // Mirror untracked root `.env*` files into the worktree for runtime execution
  // (tracked for integrity verification and deleted before git add -A / cleanup).
  const mirroredEnvFiles = mirrorRootEnvFilesToWorktree(projectRoot, wtPath);

  return {
    wtPath,
    branchName,
    turn,
    taskId,
    hasNodeModulesJunction,
    ...(mirroredEnvFiles.length > 0 ? { mirroredEnvFiles } : {}),
    warning: junctionWarning,
  };
}

const MIRRORED_ENV_MANIFEST_NAME = "asd-mirrored-env.json";

function computeFileSha256(filePath: string): string | null {
  try {
    const buf = fs.readFileSync(filePath);
    return crypto.createHash("sha256").update(buf).digest("hex");
  } catch {
    return null;
  }
}

function getMirroredEnvManifestPath(wtPath: string): string | null {
  const gitDir = resolveWorktreeGitDir(wtPath);
  if (!gitDir) return null;
  return path.join(gitDir, MIRRORED_ENV_MANIFEST_NAME);
}

/**
 * Reads the map of ASD-mirrored runtime `.env*` filenames -> original SHA-256 hashes
 * stored inside the worktree's git metadata directory.
 */
export function getMirroredWorktreeEnvManifest(wtPath: string): Record<string, string> {
  const manifestPath = getMirroredEnvManifestPath(wtPath);
  if (!manifestPath || !fs.existsSync(manifestPath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      files?: Record<string, string>;
    };
    if (raw && raw.files && typeof raw.files === "object") {
      return raw.files;
    }
  } catch {
    // ignore corrupt manifest
  }
  return {};
}

/**
 * Copies untracked root `.env` / `.env.*` secret files (excluding `.env.example`/`.sample`/`.template`)
 * from `projectRoot` into `wtPath` so apps and tests running inside HEAVY worktrees can load
 * runtime environment variables without modifying `projectRoot/.env`.
 */
export function mirrorRootEnvFilesToWorktree(
  projectRoot: string,
  wtPath: string
): string[] {
  const mirrored: Record<string, string> = {};
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(projectRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (!isProtectedEnvBasename(entry.name)) continue;
    const srcPath = path.join(projectRoot, entry.name);
    const destPath = path.join(wtPath, entry.name);
    // Never overwrite git-tracked or pre-existing files inside the worktree
    if (fs.existsSync(destPath)) continue;
    try {
      const stat = fs.statSync(srcPath);
      if (!stat.isFile()) continue;
      fs.copyFileSync(srcPath, destPath);
      const hash = computeFileSha256(destPath);
      if (hash) {
        mirrored[entry.name] = hash;
      }
    } catch {
      // best-effort copy
    }
  }

  const names = Object.keys(mirrored);
  if (names.length > 0) {
    const manifestPath = getMirroredEnvManifestPath(wtPath);
    if (manifestPath) {
      try {
        fs.writeFileSync(
          manifestPath,
          JSON.stringify({ files: mirrored }, null, 2) + "\n",
          "utf8"
        );
      } catch {
        // best-effort
      }
    }
  }

  return names;
}

/**
 * Returns any ASD-mirrored `.env*` files in `wtPath` whose content was modified or deleted
 * during task execution (catches tampering even when `.env` is in `.gitignore`).
 */
export function findModifiedMirroredEnvFiles(wtPath: string): string[] {
  const manifest = getMirroredWorktreeEnvManifest(wtPath);
  const tampered: string[] = [];
  for (const [name, expectedHash] of Object.entries(manifest)) {
    const filePath = path.join(wtPath, name);
    const currentHash = computeFileSha256(filePath);
    if (!currentHash || currentHash !== expectedHash) {
      tampered.push(name);
    }
  }
  return tampered;
}

/**
 * Removes all ASD-mirrored `.env*` files from `wtPath` and clears the manifest.
 * Must be called immediately before `git add -A` and during worktree cleanup
 * so runtime `.env` copies can never be committed.
 */
export function cleanupMirroredWorktreeEnvFiles(wtPath: string): void {
  const manifestPath = getMirroredEnvManifestPath(wtPath);
  const manifest = getMirroredWorktreeEnvManifest(wtPath);
  for (const name of Object.keys(manifest)) {
    const filePath = path.join(wtPath, name);
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // best-effort
    }
  }
  if (manifestPath) {
    try {
      if (fs.existsSync(manifestPath)) {
        fs.unlinkSync(manifestPath);
      }
    } catch {
      // best-effort
    }
  }
}

/**
 * Safely unlinks a node_modules junction without deleting target directory contents.
 * W2 Guard: Before rmSync fallback, verify the junction target is INSIDE the worktree.
 * If target is outside (points to real node_modules), skip rmSync with warning.
 */
export function unlinkNodeModulesJunction(wtNm: string): void {
  const wtPath = path.dirname(wtNm); // worktree root = parent of node_modules

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (!fs.existsSync(wtNm)) {
        try {
          if (!fs.lstatSync(wtNm).isSymbolicLink()) return;
        } catch {
          return;
        }
      }
      const stat = fs.lstatSync(wtNm);
      if (stat.isSymbolicLink() || (process.platform === "win32" && stat.isDirectory())) {
        try {
          fs.unlinkSync(wtNm);
          return;
        } catch {
          try {
            fs.rmdirSync(wtNm);
            return;
          } catch {
            // W2 Guard: Before rmSync, verify junction target is inside worktree
            let targetPath: string;
            try {
              targetPath = fs.realpathSync(wtNm);
            } catch {
              // Cannot resolve target - assume unsafe, skip rmSync
              console.warn(
                `[ASD] unlinkNodeModulesJunction: cannot resolve target of ${wtNm}, skipping rmSync to protect potential outside target`
              );
              return;
            }

            // Normalize paths for comparison
            const normalizedWtPath = path.resolve(wtPath);
            const normalizedTarget = path.resolve(targetPath);

            // Check if target is strictly inside worktree
            // Must start with worktree path + separator
            if (!normalizedTarget.startsWith(normalizedWtPath + path.sep)) {
              console.warn(
                `[ASD] unlinkNodeModulesJunction: junction target "${targetPath}" is outside worktree "${wtPath}", skipping rmSync to prevent data loss`
              );
              return;
            }

            // Target is inside worktree - safe to rmSync
            fs.rmSync(wtNm, { recursive: false, force: true });
            return;
          }
        }
      }
      return;
    } catch {
      if (attempt < 2) {
        sleepSync(50 * Math.pow(2, attempt));
      }
    }
  }
}

/**
 * Resolves the actual git directory for a worktree (HC-5).
 * In a git worktree, <wtPath>/.git is either a pointer file containing 'gitdir: <path>'
 * or a directory.
 */
export function resolveWorktreeGitDir(wtPath: string): string | null {
  const gitPath = path.join(wtPath, ".git");
  try {
    if (!fs.existsSync(gitPath)) return null;
    const stat = fs.statSync(gitPath);
    if (stat.isDirectory()) {
      return path.resolve(gitPath);
    }
    if (stat.isFile()) {
      const raw = fs.readFileSync(gitPath, "utf8").trim();
      if (raw.startsWith("gitdir:")) {
        const rawTarget = raw.slice("gitdir:".length).trim();
        return path.resolve(wtPath, rawTarget);
      }
    }
  } catch {
    // ignore filesystem read error
  }
  return null;
}

/**
 * Cleans up a stale index.lock file in a worktree's git directory (HC-5).
 * If maxAgeMs <= 0, deletes index.lock immediately if present.
 */
export function cleanStaleWorktreeLock(wtPath: string, maxAgeMs = 30_000): boolean {
  const gitDir = resolveWorktreeGitDir(wtPath);
  if (!gitDir) return false;
  const lockPath = path.join(gitDir, "index.lock");
  try {
    if (fs.existsSync(lockPath)) {
      if (maxAgeMs <= 0) {
        fs.unlinkSync(lockPath);
        return true;
      }
      const stat = fs.statSync(lockPath);
      if (Date.now() - stat.mtimeMs >= maxAgeMs) {
        fs.unlinkSync(lockPath);
        return true;
      }
    }
  } catch {
    // ignore unlink error
  }
  return false;
}

/**
 * Verifies if a process ID is alive and belongs to the expected process (HC-5).
 */
export function verifyPidIdentity(pid: number): boolean {
  return isPidAlive(pid);
}

/**
 * Cleans up a worktree:
 * 1. Cleans stale worktree index.lock via gitdir pointer.
 * 2. Unlinks node_modules junction if present.
 * 3. Removes worktree via `git worktree remove --force`.
 * 4. Removes disk directory if anything remains.
 * 5. Runs `git worktree prune`.
 * 6. Deletes temporary branch.
 */
export function cleanupWorktree(
  projectRoot: string,
  wtPath: string,
  branchName?: string,
  options?: { forceBranchDelete?: boolean }
): void {
  cleanStaleWorktreeLock(wtPath, 0);
  const wtNm = path.join(wtPath, "node_modules");
  unlinkNodeModulesJunction(wtNm);
  cleanupMirroredWorktreeEnvFiles(wtPath);

  // Remove worktree in git
  runGit(["worktree", "remove", "--force", wtPath], { cwd: projectRoot });

  // Clean directory on disk if remaining
  if (fs.existsSync(wtPath)) {
    try {
      fs.rmSync(wtPath, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  }

  // Prune worktree metadata
  runGit(["worktree", "prune"], { cwd: projectRoot });

  // Delete branch under cross-process merge lock
  if (branchName) {
    withFileMergeLockSync(projectRoot, `cleanupWorktree:${branchName}`, () => {
      const flag = options?.forceBranchDelete ? "-D" : "-d";
      const delRes = runGit(["branch", flag, branchName], { cwd: projectRoot });
      if (delRes.exitCode !== 0 && !options?.forceBranchDelete) {
        // Fallback to -D if -d failed
        runGit(["branch", "-D", branchName], { cwd: projectRoot });
      }
    });
  }
}

/**
 * HEAVY Track Worktree verification, commit & mutexed merge:
 *
 * Strict Ordering:
 * 1. Check changed files against boundary & secret scan.
 * 2. Run verifyCmd inside wtPath while node_modules junction is intact.
 * 3. Remove node_modules junction immediately before git add -A.
 * 4. If boundary/test failed: clean up worktree and return failure.
 * 5. Commit inside worktree: `git add -A && git commit -m "asd(<taskId>): <title>" --no-verify`.
 * 6. Process-Internal Async Merge Mutex (withMergeLock):
 *    - Record pre_merge_sha.
 *    - `git merge --no-ff asd/wt-<turn>-<taskId> -m "asd(merge): <taskId>"`.
 * 7. On merge conflict: `git merge --abort`, mark "merge_conflict", preserve worktree.
 * 8. On merge success: run optional smoke check:
 *    - If smoke check fails: `git reset --hard <pre_merge_sha>`, mark failed.
 *    - If smoke check passes: `git worktree remove --force <wtPath>` and `git branch -d asd/wt-...`.
 */
export async function verifyAndMergeHeavyTask(
  options: VerifyHeavyTaskOptions
): Promise<VerifyHeavyTaskResult> {
  const {
    projectRoot,
    turn,
    taskId,
    title,
    allowedFiles,
    verifyCmd,
    smokeCmd,
    sessionId,
    db,
    autoApprove = true,
  } = options;

  const wtPath =
    options.wtPath ?? path.join(projectRoot, ".asd", "wt", `${turn}-${taskId}`);
  const branchName = options.branchName ?? `asd/wt-${turn}-${taskId}`;
  const wtNm = path.join(wtPath, "node_modules");

  ensureGitUserIdentity(wtPath, projectRoot);

  // 1. Boundary & Secret scan inside worktree (working tree union committed worktree changes + mirrored env integrity)
  const workingChanges = getChangedFiles(wtPath);
  const committedChanges = getCommittedWorktreeChanges(projectRoot, wtPath);
  const tamperedEnvFiles = findModifiedMirroredEnvFiles(wtPath);
  const changedFiles = Array.from(
    new Set([...workingChanges, ...committedChanges, ...tamperedEnvFiles])
  );
  const check = checkChangedFilesAndSecrets(changedFiles, allowedFiles, wtPath);

  if (!check.valid) {
    // Step 4: Boundary failed - clean up worktree and return failure
    cleanupWorktree(projectRoot, wtPath, branchName, {
      forceBranchDelete: true,
    });
    if (db && sessionId) {
      db.updateTaskStatus(sessionId, taskId, "failed");
    }
    return {
      verified: false,
      status: "failed",
      violations: check.violations,
      error: "Boundary or secret check failed",
    };
  }

  // 2. Run verifyCmd inside wtPath while node_modules junction is intact
  const resolvedCmd = resolveVerifyCmd(wtPath, verifyCmd);
  if (resolvedCmd) {
    const cmdRes = runVerifyCmd(
      resolvedCmd,
      wtPath,
      options.verifyTimeoutMs ?? resolveDefaultVerifyTimeoutMs()
    );
    if (!cmdRes.success) {
      // Step 4: Test failed - clean up worktree and return failure
      cleanupWorktree(projectRoot, wtPath, branchName, {
        forceBranchDelete: true,
      });
      if (db && sessionId) {
        db.updateTaskStatus(sessionId, taskId, "failed");
      }
      const logPath =
        options.testOutputLogPath ??
        (sessionId
          ? path.join(projectRoot, ".asd", "sessions", sessionId, "logs", `${taskId}-verify.log`)
          : path.join(projectRoot, ".asd", "logs", `${taskId}-verify.log`));
      const summarized = summarizeTestOutput(cmdRes.output, { logPath });
      return {
        verified: false,
        status: "failed",
        testOutput: summarized.output,
        testOutputTruncated: summarized.truncated,
        ...(summarized.logPath ? { testOutputLogPath: summarized.logPath } : {}),
        error: `Verification command failed with exit code ${cmdRes.exitCode}: ${resolvedCmd}`,
      };
    }
  }

  // 2b. Manual Approval Gate: if autoApprove is false, pause at 'verifying' and preserve worktree for GUI diff inspection
  if (autoApprove === false) {
    if (db && sessionId) {
      db.updateTaskStatus(sessionId, taskId, "verifying", {
        worktreePath: wtPath,
      });
    }
    return {
      verified: true,
      status: "verifying",
      pendingApproval: true,
      changedFiles,
    };
  }

  // 3. Remove node_modules junction and mirrored runtime .env files immediately before git add -A
  unlinkNodeModulesJunction(wtNm);
  cleanupMirroredWorktreeEnvFiles(wtPath);

  // 5. Commit inside worktree (content-only commit message, no task ID prefix)
  const cleanTaskCommitMsg = formatTaskCommitMessage(title, options.summary);
  runGit(["add", "-A"], { cwd: wtPath });
  const commitRes = runGit(
    ["commit", "-m", cleanTaskCommitMsg, "--no-verify"],
    { cwd: wtPath }
  );
  if (commitRes.exitCode !== 0) {
    // If nothing changed, we still check HEAD commit
    const headSha = runGit(["rev-parse", "HEAD"], { cwd: wtPath }).stdout.trim();
    if (!headSha) {
      cleanupWorktree(projectRoot, wtPath, branchName, {
        forceBranchDelete: true,
      });
      return {
        verified: false,
        status: "failed",
        error: `Failed to commit inside worktree: ${commitRes.stderr || commitRes.stdout}`,
      };
    }
  }

  // Strip any sub-harness Co-authored-by trailers or foreign authors committed inside wtPath
  sanitizeWorktreeCommitsForOwner(projectRoot, wtPath, cleanTaskCommitMsg);

  // 6. Mutex-serialized merge into main branch (2-stage: process mutex + .asd/merge.lock)
  return await withMergeLock(
    async () => {
    ensureGitUserIdentity(projectRoot);

    const preMergeSha = runGit(["rev-parse", "HEAD"], {
      cwd: projectRoot,
    }).stdout.trim();

    // Run git merge --no-ff
    const mergeRes = runGit(
      ["merge", "--no-ff", branchName, "-m", cleanTaskCommitMsg],
      { cwd: projectRoot }
    );

    if (mergeRes.exitCode !== 0) {
      // 7. On merge conflict: git merge --abort, mark merge_conflict, PRESERVE worktree
      runGit(["merge", "--abort"], { cwd: projectRoot });
      if (db && sessionId) {
        db.updateTaskStatus(sessionId, taskId, "merge_conflict");
      }
      return {
        verified: false,
        status: "merge_conflict",
        error: `Merge conflict while merging branch '${branchName}': ${mergeRes.stderr || mergeRes.stdout}`,
      };
    }

    // 8. On merge success: run optional smoke check
    if (smokeCmd && smokeCmd.trim()) {
      const smokeRes = runVerifyCmd(smokeCmd.trim(), projectRoot);
      if (!smokeRes.success) {
        // Smoke check failed: rollback main branch to pre_merge_sha while preserving pre-existing uncommitted changes
        const keepRes = runGit(["reset", "--keep", preMergeSha], {
          cwd: projectRoot,
        });
        if (keepRes.exitCode !== 0) {
          const mergeDiff = runGit(
            ["diff", "--name-only", preMergeSha, "HEAD"],
            { cwd: projectRoot }
          )
            .stdout.split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
          if (mergeDiff.length > 0) {
            runGit(["checkout", "--", ...mergeDiff], { cwd: projectRoot });
          }
          runGit(["reset", "--keep", preMergeSha], { cwd: projectRoot });
        }
        if (db && sessionId) {
          db.updateTaskStatus(sessionId, taskId, "failed");
        }
        const logPath =
          options.testOutputLogPath ??
          (sessionId
            ? path.join(projectRoot, ".asd", "sessions", sessionId, "logs", `${taskId}-smoke.log`)
            : path.join(projectRoot, ".asd", "logs", `${taskId}-smoke.log`));
        const summarized = summarizeTestOutput(smokeRes.output, { logPath });
        return {
          verified: false,
          status: "failed",
          testOutput: summarized.output,
          testOutputTruncated: summarized.truncated,
          ...(summarized.logPath ? { testOutputLogPath: summarized.logPath } : {}),
          error: `Smoke check failed after merge: ${summarized.output}`,
          rolledBackTo: preMergeSha,
        };
      }
    }

    // Smoke check passed (or skipped): clean up worktree and branch
    cleanupWorktree(projectRoot, wtPath, branchName, {
      forceBranchDelete: false,
    });

    const postMergeHead = runGit(["rev-parse", "HEAD"], {
      cwd: projectRoot,
    }).stdout.trim();
    const finalCommitSha =
      postMergeHead && postMergeHead !== preMergeSha ? postMergeHead : undefined;

    if (db && sessionId) {
      db.updateTaskStatus(sessionId, taskId, "done", {
        commitSha: finalCommitSha ?? null,
      });
    }

    return {
      verified: true,
      status: "done",
      ...(finalCommitSha ? { commitSha: finalCommitSha } : {}),
      changedFiles,
    };
  },
  { projectRoot, purpose: `verifyAndMergeHeavyTask:${taskId}` }
  );
}

// ============================================================================
// 9. Worktree Diff Inspection & Manual Approval / Rejection Helpers (GUI Gate)
// ============================================================================

export interface WorktreeDiffSnapshot {
  targetDir: string;
  exists: boolean;
  changedFiles: string[];
  statusShort: string;
  diff: string;
  mode: "working" | "committed";
  baseRef?: string;
}

/**
 * @public
 * Collects changed files, `git status --short`, and unified diff
 * (including untracked file contents and committed worktree changes in merge-base mode)
 * for either a task worktree or projectRoot.
 */
export function getWorktreeDiff(
  projectRoot: string,
  options?: {
    wtPath?: string | null;
    turn?: number;
    taskId?: string;
    base?: "HEAD" | "merge-base";
  }
): WorktreeDiffSnapshot & { mode: "working" | "committed"; baseRef?: string } {
  const resolvedRoot = path.resolve(projectRoot);
  const inferredWt =
    options?.wtPath ||
    (options?.turn !== undefined && options?.taskId
      ? path.join(resolvedRoot, ".asd", "wt", `${options.turn}-${options.taskId}`)
      : null);
  const targetDir =
    inferredWt && fs.existsSync(inferredWt)
      ? path.resolve(inferredWt)
      : resolvedRoot;

  if (!fs.existsSync(targetDir)) {
    return {
      targetDir,
      exists: false,
      changedFiles: [],
      statusShort: "",
      diff: "",
      mode: "working",
    };
  }

  const mainHead = runGit(["rev-parse", "HEAD"], { cwd: resolvedRoot }).stdout.trim();
  const wtHead = runGit(["rev-parse", "HEAD"], { cwd: targetDir }).stdout.trim();

  let useMergeBase = false;
  if (options?.base === "merge-base") {
    useMergeBase = true;
  } else if (options?.base === "HEAD") {
    useMergeBase = false;
  } else if (mainHead && wtHead && mainHead !== wtHead) {
    const aheadRes = runGit(["rev-list", "--count", `${mainHead}..HEAD`], {
      cwd: targetDir,
    });
    const aheadCount = Number.parseInt(aheadRes.stdout.trim(), 10) || 0;
    if (aheadCount > 0) {
      useMergeBase = true;
    }
  }

  let mode: "working" | "committed" = "working";
  let baseRef: string | undefined = wtHead || undefined;
  let diffTarget = "HEAD";
  let committedFiles: string[] = [];

  if (useMergeBase && mainHead && wtHead) {
    const mbRes = runGit(["merge-base", mainHead, "HEAD"], { cwd: targetDir });
    const mb = mbRes.exitCode === 0 ? mbRes.stdout.trim() : "";
    if (mb) {
      mode = "committed";
      baseRef = mb;
      diffTarget = mb;
      const nameOnlyRes = runGit(["diff", "--name-only", mb], { cwd: targetDir });
      if (nameOnlyRes.exitCode === 0) {
        committedFiles = filterIgnoredRelPaths(nameOnlyRes.stdout);
      }
    }
  }

  const workingChanged = getChangedFiles(targetDir);
  const changedFiles = Array.from(new Set([...committedFiles, ...workingChanged]));
  const statusRes = runGit(["status", "--short", "-uall"], { cwd: targetDir });
  const diffRes = runGit(["diff", diffTarget], { cwd: targetDir });

  // Also include diffs for newly created untracked files so GUI diff viewer sees new files
  const untrackedDiffs: string[] = [];
  const statusLines = statusRes.stdout.split(/\r?\n/);
  for (const line of statusLines) {
    if (!line.startsWith("?? ")) continue;
    const relPath = line.slice(3).trim().replace(/^"(.*)"$/, "$1");
    const norm = relPath.replaceAll("\\", "/");
    if (
      norm === ".asd" ||
      norm.startsWith(".asd/") ||
      norm === "node_modules" ||
      norm.startsWith("node_modules/")
    ) {
      continue;
    }
    const absFile = path.join(targetDir, relPath);
    try {
      if (fs.existsSync(absFile) && fs.statSync(absFile).isFile()) {
        const content = fs.readFileSync(absFile, "utf8");
        const contentLines = content.split(/\r?\n/);
        untrackedDiffs.push(
          [
            `diff --git a/${norm} b/${norm}`,
            `new file mode 100644`,
            `--- /dev/null`,
            `+++ b/${norm}`,
            `@@ -0,0 +1,${contentLines.length} @@`,
            ...contentLines.map((l) => `+${l}`),
          ].join("\n")
        );
      }
    } catch {
      // Ignore binary/unreadable untracked file
    }
  }

  const combinedDiff = [diffRes.stdout.trim(), ...untrackedDiffs]
    .filter(Boolean)
    .join("\n\n");

  return {
    targetDir,
    exists: true,
    changedFiles,
    statusShort: statusRes.stdout.trim(),
    diff: combinedDiff,
    mode,
    ...(baseRef ? { baseRef } : {}),
  };
}

/**
 * Approves and merges/commits a task that was paused at `'verifying'` status
 * when `autoApprove` was disabled.
 */
export async function approvePendingTask(options: {
  projectRoot: string;
  sessionId: string;
  taskId: string;
  db: SqliteDriver;
  smokeCmd?: string | null;
}): Promise<{
  ok: boolean;
  status: TaskStatus;
  commitSha?: string;
  changedFiles?: string[];
  error?: string;
}> {
  const { projectRoot, sessionId, taskId, db, smokeCmd } = options;
  const task = db.getTask(sessionId, taskId);
  if (!task) {
    throw new Error(`Task not found: ${sessionId}/${taskId}`);
  }

  let allowedFiles: string[] = [];
  try {
    allowedFiles = JSON.parse(task.target_files_json || "[]");
  } catch {
    allowedFiles = [];
  }
  if (allowedFiles.length > 0 && !allowedFiles.includes("tests/**")) {
    allowedFiles = [...allowedFiles, "tests/**", "**/*.test.ts", "**/*.spec.ts"];
  }

  const parseSavedDoneClaim = (fallbackSummary: string, changedFiles?: string[]): DoneClaim => {
    if (task.done_claim_json) {
      try {
        const parsed = JSON.parse(task.done_claim_json) as Partial<DoneClaim>;
        if (parsed && typeof parsed === "object") {
          return {
            summary: typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary : fallbackSummary,
            changed_files: Array.isArray(parsed.changed_files) && parsed.changed_files.length > 0 ? parsed.changed_files : (changedFiles ?? allowedFiles),
            key_decisions: Array.isArray(parsed.key_decisions) ? parsed.key_decisions : ["Approved via manual review gate"],
            risks: Array.isArray(parsed.risks) ? parsed.risks : [],
            ...(Array.isArray(parsed.cross_scope_requests) ? { cross_scope_requests: parsed.cross_scope_requests } : {}),
          };
        }
      } catch {
        // Fallback below
      }
    }
    return {
      summary: fallbackSummary,
      changed_files: changedFiles ?? allowedFiles,
      key_decisions: ["Approved via manual review gate"],
      risks: [],
    };
  };

  const finalizeSessionAfterApproval = (): void => {
    const sessionRow = db.getSession(sessionId);
    if (!sessionRow) return;
    const allTasks = db.getSessionTasks(sessionId);
    const allDone = allTasks.length > 0 && allTasks.every((t) => t.status === "done");
    if (allDone) {
      db.updateSessionPhase(sessionId, "done");
      const updatedSession = db.getSession(sessionId) ?? sessionRow;
      const sessionDebates = db.getSessionDebates(sessionId);
      renderSessionSummaryMd(
        updatedSession,
        allTasks,
        sessionDebates,
        path.join(projectRoot, ".asd", "summary.md")
      );
      renderSessionSummaryMd(
        updatedSession,
        allTasks,
        sessionDebates,
        path.join(projectRoot, ".asd", "sessions", sessionId, "summary.md")
      );
      renderPlanMd(updatedSession, allTasks);
    } else {
      renderPlanMd(sessionRow, allTasks);
    }
  };

  if (
    task.track === "HEAVY" ||
    (!isInPlaceTrack(task.track) && task.worktree_path && fs.existsSync(task.worktree_path))
  ) {
    const res = await verifyAndMergeHeavyTask({
      projectRoot,
      turn: task.turn,
      taskId: task.task_id,
      title: task.title,
      wtPath: task.worktree_path ?? undefined,
      allowedFiles,
      verifyCmd: task.verify_cmd,
      smokeCmd,
      sessionId,
      db,
      autoApprove: true,
    });
    if (res.verified) {
      db.recordTaskVerified(
        sessionId,
        taskId,
        res.commitSha || "",
        parseSavedDoneClaim(`Approved and merged task ${task.task_id}: ${task.title}`, res.changedFiles),
        task.duration_ms ?? 0
      );
      finalizeSessionAfterApproval();
    }
    if ((res.status === "done" || res.status === "failed") && task.sub_session_id) {
      finalizeSubagentArtifacts({
        projectRoot,
        sessionId,
        subSessionId: task.sub_session_id,
      });
    }
    return {
      ok: res.verified,
      status: res.status,
      commitSha: res.commitSha,
      changedFiles: res.changedFiles,
      error: res.error,
    };
  }

  const res = verifyAndCommitLightTask({
    projectRoot,
    taskId: task.task_id,
    title: task.title,
    track: task.track as TaskTrack,
    allowedFiles,
    verifyCmd: task.verify_cmd,
    sessionId,
    db,
    autoApprove: true,
  });
  if (res.verified) {
    db.recordTaskVerified(
      sessionId,
      taskId,
      res.commitSha || "",
      parseSavedDoneClaim(`Approved and committed task ${task.task_id}: ${task.title}`, res.changedFiles),
      task.duration_ms ?? 0
    );
    finalizeSessionAfterApproval();
  }
  const finalLightStatus = res.status ?? (res.verified ? "done" : "failed");
  if ((finalLightStatus === "done" || finalLightStatus === "failed") && task.sub_session_id) {
    finalizeSubagentArtifacts({
      projectRoot,
      sessionId,
      subSessionId: task.sub_session_id,
    });
  }
  return {
    ok: res.verified,
    status: finalLightStatus,
    commitSha: res.commitSha,
    changedFiles: res.changedFiles,
    error: res.error,
  };
}

export function rejectPendingTask(options: {
  projectRoot: string;
  sessionId: string;
  taskId: string;
  db: SqliteDriver;
}): { ok: boolean; status: TaskStatus; untouchedFiles?: string[] } {
  const { projectRoot, sessionId, taskId, db } = options;
  const task = db.getTask(sessionId, taskId);
  if (!task) {
    throw new Error(`Task not found: ${sessionId}/${taskId}`);
  }

  const wtPath =
    task.worktree_path ||
    path.join(projectRoot, ".asd", "wt", `${task.turn}-${task.task_id}`);
  const branchName = `asd/wt-${task.turn}-${task.task_id}`;

  let untouchedFiles: string[] | undefined;

  withFileMergeLockSync(projectRoot, `rejectPendingTask:${taskId}`, () => {
    if (
      task.track === "HEAVY" ||
      (!isInPlaceTrack(task.track) && fs.existsSync(wtPath))
    ) {
      cleanupWorktree(projectRoot, wtPath, branchName, {
        forceBranchDelete: true,
      });
    } else {
      let allowedFiles: string[] = [];
      try {
        allowedFiles = JSON.parse(task.target_files_json || "[]");
      } catch {
        allowedFiles = [];
      }
      if (allowedFiles.length > 0 && !allowedFiles.includes("tests/**")) {
        allowedFiles = [...allowedFiles, "tests/**", "**/*.test.ts", "**/*.spec.ts"];
      }
      const allChanged = getChangedFiles(projectRoot);
      const partitioned = partitionFilesByScope(
        allChanged,
        allowedFiles,
        projectRoot
      );
      untouchedFiles = partitioned.untouchedFiles;
      rollbackLightChanges(projectRoot, { files: partitioned.scopedFiles });
    }
  });

  db.updateTaskStatus(sessionId, taskId, "failed");
  if (task.sub_session_id) {
    finalizeSubagentArtifacts({
      projectRoot,
      sessionId,
      subSessionId: task.sub_session_id,
    });
  }
  return {
    ok: true,
    status: "failed",
    ...(untouchedFiles !== undefined ? { untouchedFiles } : {}),
  };
}

// ============================================================================
// CR-12 & v2.5.0: Orphaned Task Recovery & Worktree Reconciliation (HC-3~HC-5)
// ============================================================================

/**
 * HC-3: Finds if a commit for a task was already recorded on HEAD within the current session (baseSha..HEAD).
 * Prevents false positives from previous sessions that contained identical task IDs (e.g. T1.1).
 */
export function findSessionTaskCommitSha(
  projectRoot: string,
  taskId: string,
  baseSha?: string | null,
  options?: {
    title?: string | null;
    summary?: string | null;
    recordedCommitSha?: string | null;
  }
): string | null {
  const cleanBase = baseSha?.trim();
  const headRes = runGit(["rev-parse", "HEAD"], { cwd: projectRoot });
  if (headRes.exitCode !== 0) return null;
  const currentHead = headRes.stdout.trim();
  if (cleanBase && cleanBase === currentHead) {
    return null;
  }

  let rangeSpec = "HEAD";
  if (cleanBase) {
    const baseVerify = runGit(["rev-parse", "--verify", cleanBase], { cwd: projectRoot });
    if (baseVerify.exitCode === 0) {
      rangeSpec = `${cleanBase}..HEAD`;
    } else {
      return null;
    }
  }

  const logRes = runGit(["log", rangeSpec, "--format=%H %s"], { cwd: projectRoot });
  if (logRes.exitCode !== 0) return null;

  const escapedTaskId = taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const legacyPattern = new RegExp(
    `^asd\\(${escapedTaskId}\\):|^asd\\(merge\\):\\s*${escapedTaskId}(?:\\b|\\s|$)`
  );
  const expectedSubjects = new Set<string>();
  if (options?.title && options.title.trim()) {
    expectedSubjects.add(formatTaskCommitMessage(options.title, null).split(/\r?\n/)[0]!.trim());
  }
  if (options?.summary && options.summary.trim()) {
    expectedSubjects.add(formatTaskCommitMessage("", options.summary).split(/\r?\n/)[0]!.trim());
  }
  const recordedSha = options?.recordedCommitSha?.trim() || "";

  for (const rawLine of logRes.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const spaceIdx = line.indexOf(" ");
    if (spaceIdx === -1) continue;
    const sha = line.slice(0, spaceIdx).trim();
    const subject = line.slice(spaceIdx + 1).trim();
    if (recordedSha && sha.startsWith(recordedSha)) {
      return sha;
    }
    if (legacyPattern.test(subject) || expectedSubjects.has(subject)) {
      return sha;
    }
  }
  return null;
}

/**
 * HC-4 & Risk 7: Inspects a preserved worktree to check if a completed execution report
 * and changed files exist.
 */
export function inspectOrphanedWorktree(options: {
  projectRoot: string;
  wtPath: string;
  meta?: Record<string, unknown> | null;
  outputLogPath?: string | null;
}): {
  hasWorktree: boolean;
  hasCompletedReport: boolean;
  summary?: string;
  changedFiles: string[];
} {
  const hasWorktree = fs.existsSync(options.wtPath);
  if (!hasWorktree) {
    return {
      hasWorktree: false,
      hasCompletedReport: false,
      changedFiles: [],
    };
  }

  let hasCompletedReport = false;
  let summary: string | undefined;

  if (options.meta?.exitCode === 0 || options.meta?.status === "done") {
    hasCompletedReport = true;
  }

  if (options.outputLogPath && fs.existsSync(options.outputLogPath)) {
    try {
      const logText = fs.readFileSync(options.outputLogPath, "utf8");
      const match = /```(?:asd-report|json)\s*([\s\S]*?)```/gi;
      let m: RegExpExecArray | null;
      while ((m = match.exec(logText)) !== null) {
        try {
          const parsed = JSON.parse(m[1]!) as Record<string, unknown>;
          if (typeof parsed.summary === "string" && parsed.summary.trim()) {
            hasCompletedReport = true;
            summary = parsed.summary.trim();
          }
        } catch {
          // ignore parse error
        }
      }
    } catch {
      // ignore read error
    }
  }

  cleanStaleWorktreeLock(options.wtPath, 0);
  const workingChanges = getChangedFiles(options.wtPath);
  const committedChanges = getCommittedWorktreeChanges(options.projectRoot, options.wtPath);
  const tamperedEnvFiles = findModifiedMirroredEnvFiles(options.wtPath);
  const changedFiles = Array.from(
    new Set([...workingChanges, ...committedChanges, ...tamperedEnvFiles])
  );

  return {
    hasWorktree,
    hasCompletedReport,
    ...(summary ? { summary } : {}),
    changedFiles,
  };
}

/**
 * Recovers running tasks whose subagent and owner processes have died:
 * - HC-3: If task commit already exists in session.base_sha..HEAD -> done (reason='already_committed').
 * - HC-4: If worktree has completed report + changes -> auto-promote ('worktree_promoted') if verifyCmd & boundary pass,
 *         or escalate ('verification_failed_preserved') while preserving worktree if verifyCmd/boundary fails.
 * - parallel_spawn / control_action: if both sub pid and ownerPid are dead -> failed (reason='orphaned'),
 *   updating meta.json.status='failed' and preserving worktree.
 * - claim_only: untouched (main AI may still be working on it).
 * - legacy / missing meta or dispatchMode: failed only if pid is dead and startedAt > 24 hours ago.
 */
export function recoverOrphanedTasks(input: {
  db: SqliteDriver;
  projectRoot: string;
  sessionId?: string;
  now?: number;
}): Array<{
  sessionId: string;
  taskId: string;
  from: TaskStatus;
  to: TaskStatus;
  reason: string;
}> {
  const now = input.now ?? Date.now();
  const projectRoot = path.resolve(input.projectRoot);
  const runningTasks = (
    input.sessionId
      ? input.db.getSessionTasks(input.sessionId)
      : input.db.getAllTasks()
  ).filter((t) => t.status === "running");

  const recovered: Array<{
    sessionId: string;
    taskId: string;
    from: TaskStatus;
    to: TaskStatus;
    reason: string;
  }> = [];

  for (const t of runningTasks) {
    const subagentsDir = path.join(
      projectRoot,
      ".asd",
      "sessions",
      t.session_id,
      "subagents"
    );
    let metaPath: string | null = null;
    if (t.sub_session_id) {
      const candidate = path.join(subagentsDir, t.sub_session_id, "meta.json");
      if (fs.existsSync(candidate)) {
        metaPath = candidate;
      }
    }
    if (!metaPath && fs.existsSync(subagentsDir)) {
      try {
        let bestStarted = -1;
        for (const entry of fs.readdirSync(subagentsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const p = path.join(subagentsDir, entry.name, "meta.json");
          if (!fs.existsSync(p)) continue;
          try {
            const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
            if (parsed.taskId === t.task_id) {
              const s = typeof parsed.startedAt === "number" ? parsed.startedAt : 0;
              if (s >= bestStarted) {
                bestStarted = s;
                metaPath = p;
              }
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }

    let meta: Record<string, unknown> | null = null;
    if (metaPath && fs.existsSync(metaPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
      } catch {
        meta = null;
      }
    }

    const dispatchMode =
      typeof meta?.dispatchMode === "string" ? meta.dispatchMode : undefined;

    if (dispatchMode === "claim_only") {
      continue;
    }

    const subPid = typeof meta?.pid === "number" ? meta.pid : undefined;
    const ownerPid = typeof meta?.ownerPid === "number" ? meta.ownerPid : undefined;
    const startedAt = typeof meta?.startedAt === "number" ? meta.startedAt : undefined;
    const subAlive = subPid !== undefined && subPid > 0 ? verifyPidIdentity(subPid) : false;
    const ownerAlive =
      ownerPid !== undefined && ownerPid > 0 ? verifyPidIdentity(ownerPid) : false;

    let shouldFail = false;
    if (
      dispatchMode === "parallel_spawn" ||
      dispatchMode === "control_action" ||
      dispatchMode === "debate"
    ) {
      if (!subAlive && !ownerAlive) {
        shouldFail = true;
      }
    } else {
      // Legacy or missing meta / dispatchMode: fail only if meta has a recorded startedAt > 24h ago and pid is dead
      const twentyFourHoursMs = 24 * 60 * 60 * 1000;
      if (!subAlive && startedAt !== undefined && startedAt > 0 && now - startedAt > twentyFourHoursMs) {
        shouldFail = true;
      }
    }

    if (!shouldFail) {
      continue;
    }

    const sessionRow = input.db.getSession(t.session_id);
    const wtPath =
      t.worktree_path ||
      path.join(projectRoot, ".asd", "wt", `${t.turn}-${t.task_id}`);
    const branchName = `asd/wt-${t.turn}-${t.task_id}`;
    const outputLogPath = metaPath ? path.join(path.dirname(metaPath), "output.log") : null;

    // 1. HC-3: Check if task was already committed to main within session.base_sha..HEAD
    const existingCommitSha = findSessionTaskCommitSha(
      projectRoot,
      t.task_id,
      sessionRow?.base_sha,
      {
        title: t.title,
        recordedCommitSha: t.commit_sha,
      }
    );
    if (existingCommitSha) {
      if (meta && metaPath) {
        try {
          meta.status = "done";
          meta.finishedAt = now;
          fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
          const subId =
            typeof meta.subSessionId === "string"
              ? meta.subSessionId
              : path.basename(path.dirname(metaPath));
          finalizeSubagentArtifacts({
            projectRoot,
            sessionId: t.session_id,
            subSessionId: subId,
          });
        } catch {
          // ignore
        }
      }
      if (fs.existsSync(wtPath)) {
        cleanupWorktree(projectRoot, wtPath, branchName, { forceBranchDelete: true });
      }
      input.db.updateTaskStatus(t.session_id, t.task_id, "done", {
        commitSha: existingCommitSha,
      });
      input.db.incrementStateVersion(t.session_id);
      recovered.push({
        sessionId: t.session_id,
        taskId: t.task_id,
        from: "running",
        to: "done",
        reason: "already_committed",
      });
      continue;
    }

    // 2. HC-4 & Risk 7: Inspect orphaned worktree for completed execution
    const inspection = inspectOrphanedWorktree({
      projectRoot,
      wtPath,
      meta,
      outputLogPath,
    });

    if (
      inspection.hasWorktree &&
      inspection.hasCompletedReport &&
      inspection.changedFiles.length > 0
    ) {
      let allowedFiles: string[] = [];
      try {
        allowedFiles = JSON.parse(t.target_files_json || "[]");
      } catch {
        allowedFiles = [];
      }
      const boundaryCheck = checkChangedFilesAndSecrets(
        inspection.changedFiles,
        allowedFiles,
        wtPath
      );
      const resolvedCmd = resolveVerifyCmd(wtPath, t.verify_cmd);
      const verifyOk =
        boundaryCheck.valid &&
        (!resolvedCmd || runVerifyCmd(resolvedCmd, wtPath).success);

      if (!verifyOk) {
        // HC-4: Preserve worktree and escalate — never destroy completed code!
        if (meta && metaPath) {
          try {
            meta.status = "escalated";
            meta.finishedAt = now;
            fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
          } catch {
            // ignore
          }
        }
        input.db.updateTaskStatus(t.session_id, t.task_id, "escalated", {
          worktreePath: wtPath,
        });
        input.db.incrementStateVersion(t.session_id);
        recovered.push({
          sessionId: t.session_id,
          taskId: t.task_id,
          from: "running",
          to: "escalated",
          reason: "verification_failed_preserved",
        });
        continue;
      }

      // Boundary and verifyCmd passed -> auto-promote worktree into main branch
      const promoteResult = withFileMergeLockSync(
        projectRoot,
        `recoverOrphanedTasks:promote:${t.task_id}`,
        (): { status: "done" | "merge_conflict"; commitSha?: string } => {
          ensureGitUserIdentity(wtPath, projectRoot);
          ensureGitUserIdentity(projectRoot);
          cleanStaleWorktreeLock(wtPath, 0);
          unlinkNodeModulesJunction(path.join(wtPath, "node_modules"));
          cleanupMirroredWorktreeEnvFiles(wtPath);

          const promoMsg = formatTaskCommitMessage(t.title, inspection.summary);
          runGit(["add", "-A"], { cwd: wtPath });
          runGit(["commit", "-m", promoMsg, "--no-verify"], {
            cwd: wtPath,
          });

          const mergeRes = runGit(
            ["merge", "--no-ff", branchName, "-m", promoMsg],
            { cwd: projectRoot }
          );
          if (mergeRes.exitCode !== 0) {
            runGit(["merge", "--abort"], { cwd: projectRoot });
            return { status: "merge_conflict" };
          }

          cleanupWorktree(projectRoot, wtPath, branchName, { forceBranchDelete: false });
          const finalSha = runGit(["rev-parse", "HEAD"], { cwd: projectRoot }).stdout.trim();
          return { status: "done", commitSha: finalSha };
        }
      );

      if (promoteResult.status === "done") {
        if (meta && metaPath) {
          try {
            meta.status = "done";
            meta.finishedAt = now;
            fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
            const subId =
              typeof meta.subSessionId === "string"
                ? meta.subSessionId
                : path.basename(path.dirname(metaPath));
            finalizeSubagentArtifacts({
              projectRoot,
              sessionId: t.session_id,
              subSessionId: subId,
            });
          } catch {
            // ignore
          }
        }
        input.db.updateTaskStatus(t.session_id, t.task_id, "done", {
          commitSha: promoteResult.commitSha,
        });
        input.db.incrementStateVersion(t.session_id);
        recovered.push({
          sessionId: t.session_id,
          taskId: t.task_id,
          from: "running",
          to: "done",
          reason: "worktree_promoted",
        });
      } else {
        input.db.updateTaskStatus(t.session_id, t.task_id, "merge_conflict", {
          worktreePath: wtPath,
        });
        input.db.incrementStateVersion(t.session_id);
        recovered.push({
          sessionId: t.session_id,
          taskId: t.task_id,
          from: "running",
          to: "merge_conflict",
          reason: "merge_conflict",
        });
      }
      continue;
    }

    // 3. Default incomplete/mid-flight crash recovery: mark failed and preserve worktree
    if (meta && metaPath) {
      try {
        meta.status = "failed";
        meta.finishedAt = now;
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
        const subId =
          typeof meta.subSessionId === "string"
            ? meta.subSessionId
            : path.basename(path.dirname(metaPath));
        finalizeSubagentArtifacts({
          projectRoot,
          sessionId: t.session_id,
          subSessionId: subId,
        });
      } catch {
        // ignore
      }
    }

    input.db.updateTaskStatus(t.session_id, t.task_id, "failed");
    input.db.incrementStateVersion(t.session_id);
    recovered.push({
      sessionId: t.session_id,
      taskId: t.task_id,
      from: "running",
      to: "failed",
      reason: "orphaned",
    });
  }

  return recovered;
}
