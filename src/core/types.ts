/**
 * ASD v2.7.0 Core Types
 * Single module exporting all type unions, constants, and interfaces.
 * Uses ONLY erasable TypeScript syntax: type unions and as const arrays.
 * No enum, no parameter properties, no namespace.
 */

// ============================================================================
// Version Constants
// ============================================================================

import * as fs from "node:fs";

function readPackageVersion(): string {
  try {
    const raw = fs.readFileSync(
      new URL("../../package.json", import.meta.url),
      "utf8"
    );
    const parsed = JSON.parse(raw) as { version?: string };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback if package.json is unreadable
  }
  return "2.7.0";
}

export const ASD_VERSION: string = readPackageVersion();

// ============================================================================
// Agent Roles (6 canonical roles)
// ============================================================================

export const AGENT_ROLES = [
  "planner",
  "worker",
  "scout",
  "critic",
  "designer",
  "researcher",
] as const;

export type AgentRole = (typeof AGENT_ROLES)[number];

const ROLE_ALIASES: Record<string, AgentRole> = {
  director: "planner",
  analyst: "planner",
  architect: "planner",
  arbiter: "planner",
  builder: "worker",
  verifier: "scout",
  designer: "designer",
  researcher: "researcher",
  // Legacy category names fold onto their replacement roles.
  "visual-ui": "designer",
  design: "designer",
  research: "researcher",
  writing: "researcher",
};

export function normalizeAgentRole(role?: string | null): AgentRole | undefined {
  if (!role) return undefined;
  const r = role.toLowerCase().trim();
  if (
    r === "planner" ||
    r === "worker" ||
    r === "scout" ||
    r === "critic" ||
    r === "designer" ||
    r === "researcher"
  ) {
    return r;
  }
  return ROLE_ALIASES[r];
}

// ============================================================================
// Harness & Track Types
// ============================================================================

export type HarnessId =
  | "claude-code"
  | "opencode"
  | "codex"
  | "antigravity"
  | "cursor";

export type TaskTrack = "DIRECT" | "LIGHT" | "HEAVY";

export interface TaskTelemetry {
  inputTokens?: number;
  outputTokens?: number;
  cacheTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
}

export type TaskStatus =
  | "pending"
  | "running"
  | "verifying"
  | "done"
  | "escalated"
  | "failed"
  | "merge_conflict";

/**
 * Session lifecycle phase (CR-17.3):
 * - 'planning': Initial state when created via createOrGetSession / asd_plan(create) before task dispatch.
 * - 'running': Active state set when tasks are dispatched via asd_dispatch or resumed.
 * - 'paused': Paused state set when the Stop hook 3-strike circuit breaker trips (no_progress_count >= 3).
 * - 'done': Terminal state set when all session tasks reach 'done' during verification/dispatch, generating .asd/summary.md.
 */
export type SessionPhase = "planning" | "running" | "paused" | "done";

// ============================================================================
// Done Claim Interface
// ============================================================================

export interface CrossScopeRequest {
  target_file: string;
  caller_files?: string[];
  reason: string;
  suggested_change: string;
}

export interface DoneClaim {
  summary: string;
  changed_files: string[];
  key_decisions: string[];
  risks: string[];
  cross_scope_requests?: CrossScopeRequest[];
}

// ============================================================================
// Session Metadata
// ============================================================================

export interface MainSessionMeta {
  sessionId: string;
  roleType: "main";
  harness: HarnessId;
  model?: string;
  harnessSessionId?: string | null;
  autoApprove?: boolean;
  role: "director";
  phase: SessionPhase;
  pid: number;
  startedAt: string;
  memo?: string;
}

export type DriverSource = "cli-asd" | "hook" | "mcp" | "migrated" | "user" | string;
export type DriverDetachReason = "switched" | "user" | "timeout" | "process_exit" | "demoted" | string;

export interface DriverRow {
  driver_id: string;
  session_id: string;
  harness: string;
  model: string | null;
  harness_session_id: string | null;
  source: DriverSource;
  attached_at: number;
  detached_at: number | null;
  detach_reason: DriverDetachReason | null;
  briefing_injected: number;
}

export interface MainSessionDriverMeta {
  driverId: string;
  harness: string;
  model: string | null;
  harnessSessionId: string | null;
  source: DriverSource;
  attachedAt: number;
  detachedAt: number | null;
  detachReason: DriverDetachReason | null;
}

export type SubagentDispatchMode =
  | "parallel_spawn"
  | "claim_only"
  | "control_action"
  | "debate";

export type SubagentTransportMode = "auto" | "acp" | "cli";

export interface SubagentSessionMeta {
  subSessionId: string;
  parentSessionId: string;
  roleType: "subagent";
  role: AgentRole;
  harness: HarnessId;
  model: string;
  harnessSessionId?: string | null;
  transport?: "acp" | "cli";
  taskId: string;
  pid: number;
  ownerPid?: number;
  dispatchMode?: SubagentDispatchMode;
  exitCode?: number;
  worktreePath: string | null;
  allowedFiles: string[];
  status: "running" | "done" | "failed";
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  errorSummary?: string;
}

export interface CliRecentSessionEntry {
  harnessSessionId: string;
  harness: HarnessId;
  model?: string | null;
  summary: string;
  transcriptPath?: string | null;
  asdSessionId?: string | null;
  projectRoot: string;
  startedAt: number;
  updatedAt: number;
}

export interface KnownProjectSummary {
  projectHash: string;
  projectRoot: string;
  dbPath: string;
  existsOnDisk: boolean;
  sessionCount: number;
  latestSessionId: string | null;
  latestHarness: string | null;
  latestMemo: string | null;
  updatedAt: number;
}

// ============================================================================
// Routing Configuration
// ============================================================================

export interface RouteEntry {
  harness: HarnessId;
  model: string;
  modelFamily: "claude" | "gpt" | "gemini" | "glm" | "deepseek" | string;
  thinkingEffort?: string;
  fallbacks: Array<{
    harness: HarnessId;
    model: string;
    modelFamily: string;
    thinkingEffort?: string;
  }>;
}

export interface LightSubagentRoleEntry {
  model: string;
  fallbacks?: string[];
}

export type LightSubagentRoleValue =
  | string
  | string[]
  | LightSubagentRoleEntry;

export interface LightSubagentHarnessConfig {
  planner?: LightSubagentRoleValue;
  designer?: LightSubagentRoleValue;
  researcher?: LightSubagentRoleValue;
  worker?: LightSubagentRoleValue;
  scout?: LightSubagentRoleValue;
  critic?: LightSubagentRoleValue;
  defaultModel?: LightSubagentRoleValue;
  fallbacks?: string[];
  [roleOrType: string]: LightSubagentRoleValue | string[] | undefined;
}

export type LightSubagentsConfig = Partial<
  Record<HarnessId, LightSubagentHarnessConfig>
>;

export interface HeavyRoutingSection {
  /** @deprecated Legacy wrapper kept so old config files still parse. */
  agents?: Record<string, RouteEntry>;
  /** @deprecated Ignored since category routing was removed. */
  categories?: Record<string, RouteEntry>;
}

export interface RoutingConfig {
  _asdVersion: string;
  lightSubagents?: LightSubagentsConfig;
  /** @deprecated Legacy wrapper kept so old config files still parse. */
  heavyRouting?: HeavyRoutingSection;
  agents: Record<string, RouteEntry>;
}

// ============================================================================
// Orchestrator Command I/O Types
// ============================================================================

export interface AsdPlanInput {
  action: "create" | "get" | "update" | "sync_from_md";
  sessionId?: string;
  title?: string;
  projectRoot?: string;
  track?: TaskTrack;
  goal?: string;
  force?: boolean;
  mainHarness?: HarnessId;
  mainModel?: string;
  harnessSessionId?: string;
  autoApprove?: boolean;
  tasks?: Array<{
    taskId: string;
    turn: number;
    title: string;
    track?: TaskTrack;
    role?: AgentRole;
    dependsOn?: string[];
    targetFiles: string[];
    contextHint?: string;
    acceptance?: string;
    verifyCmd?: string;
  }>;
}

export interface AsdPlanOutput {
  sessionId: string;
  stateVersion: number;
  phase: SessionPhase;
  tasks: Array<{
    taskId: string;
    turn: number;
    title: string;
    track: TaskTrack;
    role: AgentRole;
    status: TaskStatus;
    assignedHarness?: HarnessId;
    assignedModel?: string;
    dependsOn: string[];
    targetFiles: string[];
    contextHint?: string;
    acceptance?: string;
    verifyCmd?: string;
  }>;
  planMdPath: string;
  progressBoard: string;
  foreground?: boolean;
  warnings?: string[];
}

export interface AsyncDispatchJobMeta {
  jobId: string;
  sessionId: string;
  turn: number;
  status: "running" | "done" | "failed";
  workerPid: number;
  startedAt: number;
  finishedAt?: number;
  openCodeSessionId?: string;
  notified?: boolean;
  summary?: string;
  progressBoard?: string;
  results?: AsdDispatchOutput["results"];
  autoCreatedTasks?: AutoCreatedCrossScopeTask[];
  deferredCrossScopeRequests?: DeferredCrossScopeRequest[];
  error?: string;
}

export interface AcpHarnessReadiness {
  harness: HarnessId;
  supported: boolean;
  mode: "native" | "bridge" | "missing-bridge";
  command: string;
  args: string[];
  resolvedPath: string | null;
  installHint?: string;
}

export interface AsdDispatchInput {
  sessionId: string;
  turn?: number;
  taskIds?: string[];
  mode?: "parallel_spawn" | "claim_only";
  harness?: HarnessId;
  autoApprove?: boolean;
  async?: boolean;
  transport?: SubagentTransportMode;
  openCodeSessionId?: string;
}

export interface AutoCreatedCrossScopeTask {
  taskId: string;
  turn: number;
  title: string;
  targetFiles: string[];
  dependsOn: string[];
  requestedBy: string[];
}

export interface DeferredCrossScopeRequest {
  requestedByTaskId: string;
  target_file: string;
  caller_files?: string[];
  reason: string;
  suggested_change: string;
  deferReason: string;
}

export interface AsdDispatchOutput {
  sessionId: string;
  turn: number;
  async?: boolean;
  asyncJob?: AsyncDispatchJobMeta;
  dispatchedTasks?: Array<{
    taskId: string;
    status: TaskStatus;
    harness: HarnessId;
    model: string;
    commitSha?: string;
    durationMs: number;
    error?: string;
    crossScopeRequests?: CrossScopeRequest[];
    logPath?: string;
    telemetry?: TaskTelemetry;
  }>;
  results: Array<{
    taskId: string;
    status: TaskStatus;
    harness: HarnessId;
    model: string;
    commitSha?: string;
    durationMs: number;
    error?: string;
    crossScopeRequests?: CrossScopeRequest[];
    logPath?: string;
    telemetry?: TaskTelemetry;
  }>;
  autoCreatedTasks?: AutoCreatedCrossScopeTask[];
  deferredCrossScopeRequests?: DeferredCrossScopeRequest[];
  acpBridgeHints?: string[];
  concurrencyWarnings?: string[];
  progressBoard: string;
}

export interface AsdVerifyInput {
  sessionId: string;
  taskId: string;
  doneClaim: DoneClaim;
  verifyCmd?: string;
}

export interface AsdVerifyOutput {
  verified: boolean;
  taskId: string;
  status: TaskStatus;
  commitSha?: string;
  rollbackPerformed?: boolean;
  violations?: string[];
  testOutput?: string;
  testOutputTruncated?: boolean;
  attempts?: number;
  escalationHint?: string;
  logPath?: string;
  error?: string;
  autoCreatedTasks?: AutoCreatedCrossScopeTask[];
  deferredCrossScopeRequests?: DeferredCrossScopeRequest[];
  acpBridgeHints?: string[];
  progressBoard: string;
}

export interface AsdDebateInput {
  sessionId: string;
  taskId?: string;
  topic: string;
  proposal: string;
  files?: string[];
  includeDiff?: boolean;
  harness?: HarnessId;
  harnesses?: HarnessId[];
  roles?: AgentRole[];
  models?: string[];
  count?: number;
}

export interface AsdDebateOutput {
  debateId: string;
  status: "done";
  verdict: "APPROVE" | "MINOR_AMEND" | "REJECT";
  hardConstraints: string[];
  decisions: string[];
  risks: string[];
  diversityDegraded: boolean;
  updatedAcceptance?: string;
  progressBoard: string;
}

// ============================================================================
// Harness Adapter Contract
// ============================================================================

export interface HarnessAdapter {
  harnessId: HarnessId;
  formatPreToolUseDeny(reason: string): {
    exitCode: number;
    stdout?: string;
    stderr?: string;
  };
  formatStopBlock(reason: string): {
    exitCode: number;
    stdout?: string;
    stderr?: string;
  };
  globalConfigTargets(homeDir: string): string[];
  supportsHeadlessSpawn?: boolean;
}

// ============================================================================
// OpenCode Version & Capability Profile Types
// ============================================================================

export type OpenCodePluginApiVersion = "v1" | "v2" | "unknown";

export type OpenCodeEffectiveProfile = "v1" | "v2";

export interface OpenCodeVersionInfo {
  rawOutput: string | null;
  version: string | null;
  major: number | null;
  pluginApi: OpenCodePluginApiVersion;
  source: "env-override" | "cli-probe" | "fallback";
  degradedWarning?: string;
}

export interface OpenCodeCapabilityProfile {
  version: OpenCodeVersionInfo;
  pluginApi: OpenCodePluginApiVersion;
  effectiveProfile: OpenCodeEffectiveProfile;
  degraded: boolean;
  warning?: string;
  supportsNativeBackground: boolean;
  supportsAcp: boolean;
  acpArgs: string[];
  headlessRunFlags: string[];
  supportsModelsCmd: boolean;
  pluginDirName: "plugin" | "plugins";
  pluginRelativePath: string;
  serverEventPath: string;
  serverAbortPathTemplate: string;
  usesV1SessionCallback: boolean;
}

// ============================================================================
// Harness Plugin Contracts & Core Injection Registry (HC-1)
// ============================================================================

export interface HarnessCapabilities {
  supportsSessionResume: boolean;
  canReadNativeTranscript: boolean;
  transportMode: "cli-stdio" | "daemon-sse";
  supportsNativeMcp: boolean;
  supportsNativeHooks: boolean;
}

export interface SpawnCommandSpec {
  command: string;
  args: string[];
  envOverrides?: Record<string, string | undefined>;
  stdinPayload?: string;
  closeStdinOnSpawn?: boolean;
  cwd?: string;
}

export interface StreamParserContext {
  sessionId?: string;
  harness: HarnessId;
  subSessionId?: string;
}

export interface StatefulStreamParser {
  pushChunk(chunk: string | Buffer): unknown[];
  flush(): unknown[];
}

export interface HarnessRuntimePlugin {
  readonly id: HarnessId;
  getCapabilities(): HarnessCapabilities;
  buildSpawnSpec?(opts: Record<string, unknown>): SpawnCommandSpec;
  buildResumeSpec?(opts: Record<string, unknown>): SpawnCommandSpec | null;
  createStreamParser?(ctx: StreamParserContext): StatefulStreamParser;
  abortSession?(handle: unknown): Promise<void> | void;
  shutdownDaemon?(): Promise<void> | void;
  readTranscript?(sessionId: string, opts?: Record<string, unknown>): unknown;
}

export interface HarnessProvisionerPlugin {
  readonly id: HarnessId;
  doctor?(opts?: { projectRoot?: string; homeDir?: string }): Promise<unknown> | unknown;
  syncAgentModels?(opts?: { homeDir?: string; projectRoot?: string; force?: boolean }): unknown;
  configureEnvironment?(opts?: Record<string, unknown>): Promise<unknown> | unknown;
}

export interface CoreInstallerHooks {
  runAsdDoctor?: (options?: { homeDir?: string; projectRoot?: string }) => Promise<unknown> | unknown;
  syncAgentModelsIfNeeded?: (options?: {
    homeDir?: string;
    projectRoot?: string;
    force?: boolean;
  }) => { updated: boolean; filesWritten: string[] } | unknown;
}

const runtimePluginRegistry = new Map<HarnessId, HarnessRuntimePlugin>();
const provisionerPluginRegistry = new Map<HarnessId, HarnessProvisionerPlugin>();
let coreInstallerHooks: CoreInstallerHooks | null = null;

export function registerHarnessRuntimePlugin(plugin: HarnessRuntimePlugin): void {
  runtimePluginRegistry.set(plugin.id, plugin);
}

export function getHarnessRuntimePlugin(id: HarnessId): HarnessRuntimePlugin | undefined {
  return runtimePluginRegistry.get(id);
}

export function listHarnessRuntimePlugins(): HarnessRuntimePlugin[] {
  return [...runtimePluginRegistry.values()];
}

export function registerHarnessProvisionerPlugin(plugin: HarnessProvisionerPlugin): void {
  provisionerPluginRegistry.set(plugin.id, plugin);
}

export function getHarnessProvisionerPlugin(id: HarnessId): HarnessProvisionerPlugin | undefined {
  return provisionerPluginRegistry.get(id);
}

export function listHarnessProvisionerPlugins(): HarnessProvisionerPlugin[] {
  return [...provisionerPluginRegistry.values()];
}

export function registerCoreInstallerHooks(hooks: CoreInstallerHooks): void {
  coreInstallerHooks = { ...(coreInstallerHooks ?? {}), ...hooks };
}

export function getCoreInstallerHooks(): CoreInstallerHooks | null {
  return coreInstallerHooks;
}

