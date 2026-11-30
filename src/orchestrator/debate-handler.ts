/**
 * ASD Orchestrator — Debate Handler (`src/orchestrator/debate-handler.ts`).
 *
 * Delegates blind cross-model adversarial review to the core debate broker.
 */

import { resolveAsdPaths } from "../core/config.ts";
import { runDebateBroker } from "../core/debate.ts";
import { getForegroundSessionId } from "../core/render.ts";
import { linkHarnessSessionToAsdSession } from "../core/session-tracker.ts";
import {
  AGENT_ROLES,
  type AsdDebateInput,
  type AsdDebateOutput,
} from "../core/types.ts";
import type { OrchestratorContext } from "./index.ts";

// ============================================================================
// Canonical Debate Schema (for `asd debate schema`)
// ============================================================================

export const DEBATE_SCHEMA_DEFINITION = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "ASD Debate Payload",
  description:
    "Canonical JSON payload accepted by `asd debate --file <debate.json>` or `--payload -`.",
  type: "object",
  properties: {
    topic: {
      type: "string",
      description: "Required debate topic / title (or pass via `--topic`).",
    },
    proposal: {
      type: "string",
      description:
        "Required proposal text to critique (or pass via `--proposal` / `--proposal-file <path>`).",
    },
    files: {
      type: "array",
      items: { type: "string" },
      description: "Optional context file slices in `path` or `path:start-end` form (or `--files`).",
    },
    includeDiff: {
      type: "boolean",
      description: "Embed `git diff HEAD` into the debate prompt (equivalent to `--diff`).",
    },
    harnesses: {
      type: "array",
      items: {
        type: "string",
        enum: ["claude-code", "opencode", "codex", "antigravity", "cursor"],
      },
      description: "Explicit reviewer harnesses (or `--harnesses h1,h2`).",
    },
    roles: {
      type: "array",
      items: {
        type: "string",
        enum: [...AGENT_ROLES],
      },
      description: "Role-based reviewer slots from routing.jsonc (or `--roles critic,architect`).",
    },
    models: {
      type: "array",
      items: { type: "string" },
      description: "Explicit `harness:model` reviewer overrides (or `--models h1:m1,h2:m2`).",
    },
    count: {
      type: "integer",
      minimum: 1,
      maximum: 5,
      description: "Number of blind reviewers to spawn (or `--count <N>`).",
    },
    taskId: {
      type: "string",
      description:
        "Optional planned task ID (or `--task <id>`); auto-injects non-REJECT decisions/constraints into `tasks.acceptance` and `.asd/PLAN.md`.",
    },
    sessionId: {
      type: "string",
      description: "Optional ASD session ID (defaults to active foreground session).",
    },
    harness: {
      type: "string",
      enum: ["claude-code", "opencode", "codex", "antigravity", "cursor"],
      description: "Optional single-harness constraint hint.",
    },
  },
  required: ["topic", "proposal"],
} as const;

export async function executeDebate(
  ctx: OrchestratorContext,
  input: AsdDebateInput,
  signal?: AbortSignal,
  onProgress?: (msg: string) => void
): Promise<AsdDebateOutput> {
  if (ctx.isSubagent()) {
    throw new Error("Subagents cannot invoke orchestration tools");
  }
  let sessionId = input.sessionId?.trim() || "";
  if (!sessionId) {
    if (input.taskId) {
      sessionId =
        ctx.resolveImplicitSessionId({ mutating: false, action: "debate" }) ||
        `${Date.now()}-debate`;
    } else {
      const fgId = getForegroundSessionId(
        ctx.projectRoot,
        resolveAsdPaths(ctx.projectRoot, ctx.homeDir).planMdPath
      );
      const fgSession = fgId ? ctx.db.getSession(fgId) : undefined;
      sessionId =
        fgSession && fgSession.phase !== "done"
          ? fgSession.session_id
          : `${Date.now()}-debate`;
    }
  }
  linkHarnessSessionToAsdSession({
    projectRoot: ctx.projectRoot,
    homeDir: ctx.homeDir,
    asdSessionId: sessionId,
    harness: input.harness,
    db: ctx.db,
  });
  const brokerResult = await runDebateBroker({
    projectRoot: ctx.projectRoot,
    homeDir: ctx.homeDir,
    sessionId,
    taskId: input.taskId,
    topic: input.topic,
    proposal: input.proposal,
    files: input.files,
    includeDiff: input.includeDiff,
    harnesses: input.harnesses,
    roles: input.roles,
    models: input.models,
    count: input.count,
    ...(input.harness
      ? { runtimeCapabilities: { availableHarnesses: [input.harness] } }
      : {}),
    commandRunner: ctx.commandRunner,
    acpCommandOverride: ctx.acpCommandOverride,
    db: ctx.db,
    signal,
    onProgress: (msg) => {
      onProgress?.(msg);
    },
  });

  return {
    debateId: brokerResult.debateId,
    status: "done",
    verdict: brokerResult.verdict,
    hardConstraints: brokerResult.hardConstraints,
    decisions: brokerResult.decisions,
    risks: brokerResult.risks,
    diversityDegraded: brokerResult.diversityDegraded,
    updatedAcceptance: brokerResult.updatedAcceptance,
    progressBoard: brokerResult.progressBoard,
  };
}
