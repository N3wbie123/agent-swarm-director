/**
 * ASD v2.7.0 2-Path configuration.
 *
 * globalStateDir (~/.asd): single SQLite DB (state/core.db) + global routing/mcp config.
 * localViewDir (<project>/.asd): PLAN.md, sessions, worktrees, local routing override.
 *
 * All projects share one DB; rows are scoped by sessions.project_root.
 * projectHash is still computed (case-normalized, win32/darwin) for callers
 * that key projects (GUI lists), but it no longer maps to a directory.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseJsonc } from "./jsonc.ts";
import { ASD_VERSION, type RouteEntry, type RoutingConfig } from "./types.ts";

/** Resolve the closest EXISTING ancestor of targetPath via realpathSync.native,
 * then re-join the remaining (possibly non-existent) segments.
 * Never throws ENOENT; if even the root doesn't exist, returns input unchanged.
 */
export function resolveExistingAncestorRealpath(targetPath: string): string {
  let current = path.resolve(targetPath);
  const remainder: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return remainder.length === 0
        ? real
        : path.resolve(real, ...[...remainder].reverse());
    } catch {
      // Ancestor missing/unreadable — walk up one segment.
    }
    const parent = path.dirname(current);
    if (parent === current) return targetPath; // reached root without a hit
    remainder.push(path.basename(current));
    current = parent;
  }
}

/**
 * Normalize a path for comparison/hashing:
 * realpath-resolve existing ancestors, then lexically normalize the remaining
 * non-existent suffix (resolve . and .., lowercase on win32/darwin, convert backslashes).
 * Detect and reject 8.3 short-name segments (e.g., PROGRA~1) — treat as unresolvable.
 */
export function normalizePathForCompare(p: string): string {
  // First, resolve existing ancestors
  let current = path.resolve(p);
  const remainder: string[] = [];
  let realPath: string;
  for (;;) {
    try {
      realPath = fs.realpathSync.native(current);
      break;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        // Even root doesn't exist — treat entire path as non-existent, normalize lexically
        realPath = current;
        break;
      }
      remainder.push(path.basename(current));
      current = parent;
    }
  }

  // Reconstruct path: realPath + remaining segments (in correct order)
  let reconstructed = remainder.length === 0
    ? realPath
    : path.resolve(realPath, ...[...remainder].reverse());

  // Lexically normalize the non-existent suffix: resolve . and .., convert backslashes
  let s = reconstructed.replaceAll("\\", "/");
  
  // Split into segments and resolve . and .. lexically
  const segments = s.split("/");
  const resolvedSegments: string[] = [];
  for (const seg of segments) {
    if (seg === "" || seg === ".") {
      // Skip empty (from leading //) and .
      continue;
    }
    if (seg === "..") {
      if (resolvedSegments.length > 0) {
        resolvedSegments.pop();
      }
      // If at root, ignore .. (can't go above root)
      continue;
    }
    // Detect 8.3 short-name segments (e.g., PROGRA~1, FOOBAR~2)
    // Pattern: 1-6 non-dot chars, followed by ~, followed by digits
    if (/^[^.]{1,6}~\d+$/i.test(seg)) {
      // 8.3 short name detected — treat as unresolvable, fail-closed
      // Return a sentinel that will fail prefix comparison
      return "\0UNRESOLVABLE_8DOT3\0";
    }
    resolvedSegments.push(seg);
  }
  s = resolvedSegments.join("/");

  // Handle trailing slash for roots
  if (s.length > 1 && s.endsWith("/")) {
    const stripped = s.replace(/\/+$/, "");
    if (stripped === "") s = "/"; // bare POSIX root
    else if (/^[A-Za-z]:$/.test(stripped)) s = stripped + "/"; // bare drive root
    else s = stripped;
  }
  if (process.platform === "win32" || process.platform === "darwin") {
    s = s.toLowerCase();
  }
  return s;
}

/** <project-hash> = sha256(normalizedRoot).hex.slice(0, 12) */
export function computeProjectHash(projectRoot: string): string {
  return crypto
    .createHash("sha256")
    .update(normalizePathForCompare(projectRoot))
    .digest("hex")
    .slice(0, 12);
}

export interface AsdPaths {
  projectHash: string;
  /** <home>/.asd — single shared DB + global config only */
  globalStateDir: string;
  dbPath: string;
  lastSyncPath: string;
  globalRoutingPath: string;
  globalMcpPath: string;
  /** <projectRoot>/.asd — docs view, sessions, worktrees */
  localViewDir: string;
  localRoutingPath: string;
  planMdPath: string;
  worktreesDir: string;
  sessionsDir: string;
}

/**
 * Home dir resolution: explicit arg > ASD_HOME_DIR env (test/sandbox isolation)
 * > os.homedir(). ASD_HOME_DIR at this single choke point keeps every consumer
 * (CLI, MCP, hooks, GUI) isolated without per-callsite changes.
 */
export function resolveHomeDir(explicit?: string): string {
  return explicit ?? process.env.ASD_HOME_DIR ?? os.homedir();
}

/** Resolve the 2-Path layout for a project. Pure computation; creates nothing. */
export function resolveAsdPaths(projectRoot: string, homeDir?: string): AsdPaths {
  const home = resolveHomeDir(homeDir);
  const projectHash = computeProjectHash(projectRoot);
  const globalStateDir = path.join(home, ".asd");
  const localViewDir = path.join(projectRoot, ".asd");
  return {
    projectHash,
    globalStateDir,
    // Single shared DB: all projects in state/core.db, scoped by project_root.
    dbPath: path.join(globalStateDir, "state", "core.db"),
    lastSyncPath: path.join(globalStateDir, "state", "last-sync.json"),
    globalRoutingPath: path.join(globalStateDir, "routing.jsonc"),
    globalMcpPath: path.join(globalStateDir, "mcp.jsonc"),
    localViewDir,
    localRoutingPath: path.join(localViewDir, "routing.jsonc"),
    planMdPath: path.join(localViewDir, "PLAN.md"),
    worktreesDir: path.join(localViewDir, "wt"),
    sessionsDir: path.join(localViewDir, "sessions"),
  };
}

/**
 * Load routing config. Owner Decision #3:
 * 1st priority: <projectRoot>/.asd/routing.jsonc (local override).
 * Fallback: <home>/.asd/routing.jsonc, bootstrapped from presets/default-routing.jsonc
 * on first use (parent dirs created, preset content copied).
 */
export function normalizeRoutingConfigObject(raw: RoutingConfig): RoutingConfig {
  if (!raw || typeof raw !== "object") return raw;
  const rawAgents = (raw.agents ??
    raw.heavyRouting?.agents ??
    {}) as Record<string, RouteEntry>;
  const legacyCategories = (raw.heavyRouting?.categories ??
    (raw as { categories?: Record<string, RouteEntry> }).categories ??
    {}) as Record<string, RouteEntry>;

  // Fold legacy role keys / category routes onto the current role set so old
  // routing.jsonc files keep working without edits:
  //   architect -> planner, visual-ui/design -> designer, research/writing -> researcher
  const agents: Record<string, RouteEntry> = { ...rawAgents };
  const pick = (...keys: string[]): RouteEntry | undefined => {
    for (const key of keys) {
      const entry = agents[key] ?? legacyCategories[key];
      if (entry) return entry;
    }
    return undefined;
  };
  if (!agents["planner"]) {
    const legacy = pick("architect");
    if (legacy) agents["planner"] = legacy;
  }
  if (!agents["designer"]) {
    const legacy = pick("visual-ui", "design");
    if (legacy) agents["designer"] = legacy;
  }
  if (!agents["researcher"]) {
    const legacy = pick("research", "writing");
    if (legacy) agents["researcher"] = legacy;
  }

  // Fold legacy lightSubagents role keys the same way.
  const lightSubagents = raw.lightSubagents
    ? Object.fromEntries(
        Object.entries(raw.lightSubagents).map(([harness, cfg]) => {
          if (!cfg || typeof cfg !== "object") return [harness, cfg];
          const folded = { ...cfg } as Record<string, unknown>;
          const fold = (from: string, to: string) => {
            if (folded[to] === undefined && folded[from] !== undefined) {
              folded[to] = folded[from];
            }
            delete folded[from];
          };
          fold("architect", "planner");
          return [harness, folded];
        })
      )
    : raw.lightSubagents;

  return {
    ...raw,
    agents: agents as RoutingConfig["agents"],
    ...(lightSubagents ? { lightSubagents: lightSubagents as RoutingConfig["lightSubagents"] } : {}),
  };
}

export function loadRoutingConfig(
  projectRoot: string,
  homeDir?: string
): RoutingConfig {
  const paths = resolveAsdPaths(projectRoot, homeDir);
  if (fs.existsSync(paths.localRoutingPath)) {
    return normalizeRoutingConfigObject(
      parseJsonc<RoutingConfig>(
        fs.readFileSync(paths.localRoutingPath, "utf8")
      )
    );
  }
  if (!fs.existsSync(paths.globalRoutingPath)) {
    const presetPath = path.join(
      import.meta.dirname,
      "..",
      "..",
      "presets",
      "default-routing.jsonc"
    );
    fs.mkdirSync(path.dirname(paths.globalRoutingPath), { recursive: true });
    const content = fs.readFileSync(presetPath, "utf8").replace(/"_asdVersion":\s*"[^"]*"/, `"_asdVersion": "${ASD_VERSION}"`);
    fs.writeFileSync(paths.globalRoutingPath, content, "utf8");
  }
  return normalizeRoutingConfigObject(
    parseJsonc<RoutingConfig>(
      fs.readFileSync(paths.globalRoutingPath, "utf8")
    )
  );
}

/**
 * Resolves the path to git exclude file for both normal repositories (.git/info/exclude)
 * and worktrees (.git/worktrees/<wt>/info/exclude or linked gitdir).
 */
export function getGitExcludePath(dir: string): string | null {
  const gitPath = path.join(dir, ".git");
  if (!fs.existsSync(gitPath)) return null;

  try {
    const stat = fs.statSync(gitPath);
    let gitDir = gitPath;
    if (stat.isFile()) {
      const content = fs.readFileSync(gitPath, "utf8");
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (match && match[1]) {
        gitDir = path.resolve(dir, match[1].trim());
      }
    }
    return path.join(gitDir, "info", "exclude");
  } catch {
    return null;
  }
}

/**
 * Ensures a specific pattern is added to git exclude if not already present.
 */
export function ensureGitExclude(dir: string, pattern: string): void {
  const excludePath = getGitExcludePath(dir);
  if (!excludePath) return;

  try {
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    let content = "";
    if (fs.existsSync(excludePath)) {
      content = fs.readFileSync(excludePath, "utf8");
      const lines = content.split(/\r?\n/).map((l) => l.trim());
      if (lines.includes(pattern.trim())) return;
    }
    const sep = content === "" || content.endsWith("\n") ? "" : "\n";
    fs.writeFileSync(excludePath, `${content}${sep}${pattern.trim()}\n`, "utf8");
  } catch {
    // best-effort
  }
}

/**
 * Lazy Project Auto-Init: create <project>/.asd/{wt,sessions} and the shared
 * <home>/.asd/state/ dir, and register `.asd/` in .git/info/exclude when the
 * project is a git repo. Idempotent.
 */
export function ensureProjectInitialized(
  projectRoot: string,
  homeDir?: string
): void {
  const paths = resolveAsdPaths(projectRoot, homeDir);
  fs.mkdirSync(paths.worktreesDir, { recursive: true });
  fs.mkdirSync(paths.sessionsDir, { recursive: true });
  fs.mkdirSync(path.dirname(paths.dbPath), { recursive: true });
  ensureGitExclude(projectRoot, ".asd/");
}

// ============================================================================
// Version Comparison & Cached Remote Update Check
// ============================================================================

export const DEFAULT_REMOTE_PKG_URL =
  "https://raw.githubusercontent.com/yjsjs0987/agent-swarm-director/main/package.json";
const UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export interface UpdateCheckNotice {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  checkedAt: number;
}

export function compareSemver(a: string, b: string): number {
  const cleanA = a.replace(/^v/i, "").trim().split("-")[0] ?? "";
  const cleanB = b.replace(/^v/i, "").trim().split("-")[0] ?? "";
  const partsA = cleanA.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const partsB = cleanB.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(partsA.length, partsB.length, 3);
  for (let i = 0; i < len; i++) {
    const va = partsA[i] ?? 0;
    const vb = partsB[i] ?? 0;
    if (va < vb) return -1;
    if (va > vb) return 1;
  }
  return 0;
}

function getUpdateCachePath(homeDir?: string): string {
  const home = resolveHomeDir(homeDir);
  return path.join(home, ".asd", "state", "update-check.json");
}

export function isUpdateCheckDisabled(explicitDisable?: boolean): boolean {
  if (explicitDisable) return true;
  const raw = (process.env.ASD_NO_UPDATE_CHECK || "").trim();
  return /^(?:1|true|yes)$/i.test(raw);
}

export function readCachedUpdateNotice(homeDir?: string): UpdateCheckNotice | null {
  if (isUpdateCheckDisabled()) return null;
  try {
    const cachePath = getUpdateCachePath(homeDir);
    if (!fs.existsSync(cachePath)) return null;
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8")) as {
      latestVersion?: string;
      checkedAt?: number;
    };
    if (typeof raw.latestVersion !== "string" || !raw.latestVersion.trim()) {
      return null;
    }
    const latestVersion = raw.latestVersion.trim();
    return {
      currentVersion: ASD_VERSION,
      latestVersion,
      updateAvailable: compareSemver(ASD_VERSION, latestVersion) < 0,
      checkedAt: typeof raw.checkedAt === "number" ? raw.checkedAt : 0,
    };
  } catch {
    return null;
  }
}

export async function checkForRemoteUpdate(options?: {
  homeDir?: string;
  force?: boolean;
  timeoutMs?: number;
  remoteUrl?: string;
  disableUpdateCheck?: boolean;
}): Promise<{
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
}> {
  if (isUpdateCheckDisabled(options?.disableUpdateCheck)) {
    return {
      currentVersion: ASD_VERSION,
      latestVersion: null,
      updateAvailable: false,
    };
  }
  const cached = readCachedUpdateNotice(options?.homeDir);
  if (
    !options?.force &&
    cached &&
    Date.now() - cached.checkedAt < UPDATE_CHECK_TTL_MS
  ) {
    return {
      currentVersion: ASD_VERSION,
      latestVersion: cached.latestVersion,
      updateAvailable: cached.updateAvailable,
    };
  }

  const url =
    options?.remoteUrl ||
    process.env.ASD_UPDATE_CHECK_URL ||
    DEFAULT_REMOTE_PKG_URL;
  const isTempTestHome =
    !options?.force &&
    !options?.remoteUrl &&
    !process.env.ASD_UPDATE_CHECK_URL &&
    Boolean(
      options?.homeDir &&
        path
          .resolve(options.homeDir)
          .toLowerCase()
          .startsWith(path.resolve(os.tmpdir()).toLowerCase())
    );
  if (isTempTestHome) {
    return {
      currentVersion: ASD_VERSION,
      latestVersion: cached?.latestVersion ?? null,
      updateAvailable: cached?.updateAvailable ?? false,
    };
  }
  const timeoutMs = options?.timeoutMs ?? 1500;

  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      return {
        currentVersion: ASD_VERSION,
        latestVersion: cached?.latestVersion ?? null,
        updateAvailable: cached?.updateAvailable ?? false,
      };
    }
    const pkg = (await res.json()) as { version?: string };
    const latestVersion =
      typeof pkg.version === "string" && pkg.version.trim()
        ? pkg.version.trim()
        : null;
    if (!latestVersion) {
      return {
        currentVersion: ASD_VERSION,
        latestVersion: null,
        updateAvailable: false,
      };
    }

    const cachePath = getUpdateCachePath(options?.homeDir);
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(
        cachePath,
        JSON.stringify({ latestVersion, checkedAt: Date.now() }, null, 2) + "\n",
        "utf8"
      );
    } catch {
      // Ignore cache write errors
    }

    return {
      currentVersion: ASD_VERSION,
      latestVersion,
      updateAvailable: compareSemver(ASD_VERSION, latestVersion) < 0,
    };
  } catch {
    return {
      currentVersion: ASD_VERSION,
      latestVersion: cached?.latestVersion ?? null,
      updateAvailable: cached?.updateAvailable ?? false,
    };
  }
}

export function formatTerminalUpdateBanner(
  currentVersion: string,
  latestVersion: string
): string {
  const line1 = `💡 ASD update available: v${currentVersion} -> v${latestVersion}`;
  const line2 = `Run \`asd update\` to download the latest version and sync configs.`;
  return [
    "",
    "╭────────────────────────────────────────────────────────────────────╮",
    `│ ${line1.padEnd(65, " ")} │`,
    `│ ${line2.padEnd(66, " ")} │`,
    "╰────────────────────────────────────────────────────────────────────╯",
  ].join("\n");
}
