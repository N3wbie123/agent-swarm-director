/**
 * ASD v2.2 Router & Diversity Tests (tests/router-diversity.test.ts).
 *
 * Covers:
 * 1. 2-tier model resolution:
 *    - Tier 1: Explicit pin override (harness, model).
 *    - Tier 2: Role match against routingConfig.agents (planner, worker, scout, critic, designer, researcher).
 *    - Unknown/unconfigured roles fall back to `agents.worker`.
 *    - Legacy role names and legacy category names are aliased onto canonical roles.
 * 2. @ag non-headless fallback:
 *    - isSubagentSpawn: true with @ag falls back to CLI harness when headless unsupported.
 *    - Preserves @ag when headlessSupported is true.
 *    - Preserves @ag when mainHarness === "antigravity" and mode === "claim_only".
 *    - Preserves @ag when isSubagentSpawn is false (main session).
 * 3. 3-attempt escalation:
 *    - Attempt 1 (attempts = 0): initial route, pending.
 *    - Attempt 2 (attempts = 1): same model after rollback retry.
 *    - Attempt 3 (attempts = 2): status = 'escalated', upgraded to the planner route.
 *    - After Attempt 3 failure (attempts >= 3): status = 'failed', route = null.
 * 4. Cross-model diversity selection + DIVERSITY_DEGRADED warning:
 *    - Selects different modelFamily first, different harness second.
 *    - DIVERSITY_DEGRADED warning when restricted to a single model family.
 * 5. resolveFallback:
 *    - Fallback step-through with runtime capability filtering.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseJsonc } from "../src/core/jsonc.ts";
import type { RoutingConfig } from "../src/core/types.ts";
import {
  DEFAULT_LIGHT_SUBAGENTS,
  DIVERSITY_DEGRADED_TAG,
  canonicalizeAntigravityModelEnum,
  detectLiveRuntimeCapabilities,
  escalateTaskRoute,
  inferModelFamily,
  isFallbackTriggerOutput,
  normalizeAntigravityModel,
  resolveFallback,
  resolveLightSubagentModel,
  resolveLightSubagentRoute,
  resolveNextLightSubagentFallback,
  resolveRoute,
  runWithFallbacks,
  selectDiverseReviewer,
} from "../src/core/router.ts";

// Load the canonical default-routing preset
const defaultRoutingPath = path.join(
  import.meta.dirname,
  "..",
  "presets",
  "default-routing.jsonc"
);
const defaultRouting: RoutingConfig = parseJsonc<RoutingConfig>(
  fs.readFileSync(defaultRoutingPath, "utf8")
);

// ============================================================================
// 1. Four-Tier Model Resolution
// ============================================================================

test("Tier 1: explicit pin override overrides all roles", () => {
  // Pinned harness and model
  const route = resolveRoute(
    {
      role: "director", // legacy alias -> planner; would normally be claude-opus-5-5
      harness: "opencode",
      model: "glm-5",
    },
    defaultRouting
  );

  assert.equal(route.tier, 1);
  assert.equal(route.harness, "opencode");
  assert.equal(route.model, "glm-5");
  assert.equal(route.modelFamily, "glm");
});

test("Tier 1: model-only pin infers harness and modelFamily", () => {
  const route = resolveRoute(
    {
      role: "worker",
      model: "gpt-5-codex",
    },
    defaultRouting
  );

  assert.equal(route.tier, 1);
  assert.equal(route.model, "gpt-5-codex");
  assert.equal(route.harness, "codex");
  assert.equal(route.modelFamily, "gpt");
});

test("Tier 1: harness-only pin adapts base route to target harness", () => {
  const route = resolveRoute(
    {
      role: "planner", // default is claude-code / claude-sonnet-5-5
      harness: "codex",
    },
    defaultRouting
  );

  assert.equal(route.tier, 1);
  assert.equal(route.harness, "codex");
  assert.equal(route.model, "gpt-6-luna");
  assert.equal(route.modelFamily, "gpt");
});

test("Tier 2: every role routes via routingConfig.agents[role]", () => {
  const roles = ["planner", "worker", "scout", "critic", "designer", "researcher"] as const;
  for (const role of roles) {
    const route = resolveRoute({ role }, defaultRouting);
    const expected = defaultRouting.agents[role];

    assert.ok(expected, `agents.${role} must be configured in the default preset`);
    assert.equal(route.tier, 2, `role ${role} should resolve to Tier 2`);
    assert.equal(route.harness, expected.harness);
    assert.equal(route.model, expected.model);
    assert.equal(route.modelFamily, expected.modelFamily);
  }
});

test("Tier 2: legacy role names are no longer folded — they fall back to agents.worker", () => {
  // No alias folding: legacy names resolve like any unknown role (worker fallback).
  const workerExpected = defaultRouting.agents["worker"]!;
  for (const legacyRole of ["builder", "visual-ui", "design", "research", "writing", "architect"]) {
    const route = resolveRoute({ role: legacyRole }, defaultRouting);
    assert.equal(route.harness, workerExpected.harness, `role ${legacyRole} should fall back to the worker harness`);
    assert.equal(route.model, workerExpected.model, `role ${legacyRole} should fall back to the worker model`);
  }
});

test("Tier 2: unknown / unconfigured roles fall back to agents.worker", () => {
  const unknownRoute = resolveRoute({ role: "nonexistent-role" }, defaultRouting);
  const workerExpected = defaultRouting.agents["worker"]!;
  assert.equal(unknownRoute.harness, workerExpected.harness);
  assert.equal(unknownRoute.model, workerExpected.model);

  const emptyAgents: typeof defaultRouting = { ...defaultRouting, agents: {} };
  const fallbackRoute = resolveRoute({ role: "planner" }, emptyAgents);
  assert.equal(fallbackRoute.model, "z-ai/glm-5.3-flash");
});

// ============================================================================
// 2. @ag Headless Spawn Asymmetry Fallback
// ============================================================================

test("@ag fallback: falls back to first CLI harness in fallbacks when headless unsupported", () => {
  // Scout role default in presets is antigravity / gemini-3.8-flash-low
  // Fallback 1: codex / gpt-6-luna, Fallback 2: opencode / z-ai/glm-5.3-flash
  const route = resolveRoute(
    {
      role: "scout",
      isSubagentSpawn: true,
      mainHarness: "claude-code",
    },
    defaultRouting,
    { antigravityHeadlessSupported: false }
  );

  assert.equal(route.harness, "codex");
  assert.equal(route.model, "gpt-6-luna");
  assert.equal(route.modelFamily, "gpt");
  assert.equal(route.fallbackApplied, true);
});

test("@ag fallback: retains antigravity when headless is supported", () => {
  const route = resolveRoute(
    {
      role: "scout",
      isSubagentSpawn: true,
      mainHarness: "claude-code",
    },
    defaultRouting,
    { antigravityHeadlessSupported: true }
  );

  assert.equal(route.harness, "antigravity");
  assert.equal(route.model, "gemini-3.8-flash-low");
  assert.equal(route.fallbackApplied, undefined);
});

test("@ag fallback: retains antigravity when mainHarness is antigravity and mode is claim_only", () => {
  const route = resolveRoute(
    {
      role: "scout",
      isSubagentSpawn: true,
      mainHarness: "antigravity",
      mode: "claim_only",
    },
    defaultRouting,
    { antigravityHeadlessSupported: false }
  );

  assert.equal(route.harness, "antigravity");
  assert.equal(route.model, "gemini-3.8-flash-low");
  assert.equal(route.fallbackApplied, undefined);
});

test("@ag fallback: retains antigravity when isSubagentSpawn is false (main host session)", () => {
  const route = resolveRoute(
    {
      role: "scout",
      isSubagentSpawn: false,
    },
    defaultRouting,
    { antigravityHeadlessSupported: false }
  );

  assert.equal(route.harness, "antigravity");
  assert.equal(route.model, "gemini-3.8-flash-low");
});

test("@ag fallback: respects availableHarnesses constraint during fallback", () => {
  // Scout fallbacks: codex, opencode. If codex is unavailable, picks opencode.
  const route = resolveRoute(
    {
      role: "scout",
      isSubagentSpawn: true,
      mainHarness: "claude-code",
    },
    defaultRouting,
    {
      antigravityHeadlessSupported: false,
      availableHarnesses: ["claude-code", "opencode"], // codex NOT available
    }
  );

  assert.equal(route.harness, "opencode");
  assert.equal(route.model, "z-ai/glm-5.3-flash");
  assert.equal(route.fallbackApplied, true);
});

// ============================================================================
// 3. 3-Attempt Task Escalation
// ============================================================================

test("escalateTaskRoute: Attempt 1 (attempts = 0) returns initial route as pending", () => {
  const task = {
    taskId: "T1.1",
    role: "worker",
    status: "pending",
  };

  const res = escalateTaskRoute(task, 0, defaultRouting);
  assert.equal(res.status, "pending");
  assert.equal(res.escalated, false);
  assert.equal(res.failed, false);
  assert.equal(res.attempts, 0);
  assert.ok(res.route);
  assert.equal(res.harness, "opencode");
  assert.equal(res.model, "z-ai/glm-5.3-flash");
});

test("escalateTaskRoute: Attempt 2 (attempts = 1) keeps same model after rollback retry", () => {
  const task = {
    taskId: "T1.1",
    role: "worker",
    assignedHarness: "opencode" as const,
    assignedModel: "glm-5",
    status: "running",
  };

  const res = escalateTaskRoute(task, 1, defaultRouting);
  assert.equal(res.status, "running");
  assert.equal(res.escalated, false);
  assert.equal(res.failed, false);
  assert.equal(res.attempts, 1);
  assert.ok(res.route);
  assert.equal(res.harness, "opencode");
  assert.equal(res.model, "glm-5");
});

test("escalateTaskRoute: Attempt 3 (attempts = 2) sets status 'escalated' and upgrades to the planner route", () => {
  const task = {
    taskId: "T1.1",
    role: "worker",
    assignedHarness: "opencode" as const,
    assignedModel: "glm-5",
  };

  const res = escalateTaskRoute(task, 2, defaultRouting);
  assert.equal(res.status, "escalated");
  assert.equal(res.escalated, true);
  assert.equal(res.failed, false);
  assert.equal(res.attempts, 2);
  assert.ok(res.route);
  // Upgraded to the planner route (claude-code / claude-opus-5-5)
  assert.equal(res.harness, "claude-code");
  assert.equal(res.model, "claude-opus-5-5");
  assert.equal(res.modelFamily, "claude");
});

test("escalateTaskRoute: after Attempt 3 failure (attempts >= 3) sets status 'failed'", () => {
  const task = {
    taskId: "T1.1",
    role: "worker",
  };

  const res3 = escalateTaskRoute(task, 3, defaultRouting);
  assert.equal(res3.status, "failed");
  assert.equal(res3.escalated, false);
  assert.equal(res3.failed, true);
  assert.equal(res3.route, null);
  assert.equal(res3.harness, null);
  assert.equal(res3.model, null);

  const res4 = escalateTaskRoute(task, 4, defaultRouting);
  assert.equal(res4.status, "failed");
  assert.equal(res4.failed, true);
});

// ============================================================================
// 4. Cross-Model Diversity Selection & Degraded Warning
// ============================================================================

test("selectDiverseReviewer: prioritizes different modelFamily and different harness", () => {
  // Proposer is codex / gpt-6-luna (family: gpt, harness: codex)
  // Critic primary is codex / gpt-6-luna (same family, same harness)
  // Critic fallback 1 is claude-code / claude-opus-5-5 (different family: claude, different harness: claude-code)
  const sel = selectDiverseReviewer(
    {
      harness: "codex",
      model: "gpt-6-luna",
      modelFamily: "gpt",
    },
    "critic",
    defaultRouting
  );

  assert.equal(sel.diversityDegraded, false);
  assert.equal(sel.modelFamily, "claude");
  assert.equal(sel.harness, "claude-code");
  assert.equal(sel.model, "claude-opus-5-5");
  assert.equal(sel.tag, undefined);
  assert.equal(sel.warning, undefined);
});

test("selectDiverseReviewer: selects primary when primary already has different modelFamily", () => {
  // Proposer is claude-code / claude-sonnet-5-5 (family: claude)
  // Critic primary is codex / gpt-6-luna (family: gpt)
  const sel = selectDiverseReviewer(
    {
      harness: "claude-code",
      model: "claude-sonnet-5-5",
      modelFamily: "claude",
    },
    "critic",
    defaultRouting
  );

  assert.equal(sel.diversityDegraded, false);
  assert.equal(sel.modelFamily, "gpt");
  assert.equal(sel.harness, "codex");
  assert.equal(sel.model, "gpt-6-luna");
});

test("selectDiverseReviewer: sets diversityDegraded: true and warning tag when single model family available", () => {
  // Restrict available model families to 'gpt' only
  const sel = selectDiverseReviewer(
    {
      harness: "codex",
      model: "gpt-6-luna",
      modelFamily: "gpt",
    },
    "critic",
    defaultRouting,
    { availableModelFamilies: ["gpt"] }
  );

  assert.equal(sel.diversityDegraded, true);
  assert.equal(sel.tag, DIVERSITY_DEGRADED_TAG);
  assert.equal(sel.warning, "[DIVERSITY_DEGRADED: single_model_family]");
  assert.equal(sel.modelFamily, "gpt");
  assert.equal(sel.harness, "codex");
});

test("selectDiverseReviewer: planner (alias-folded ``arbiter``) selects diverse reviewer from claude proposer", () => {
  // Planner primary (legacy alias ``arbiter``) is claude-code / claude-opus-5-5 (family: claude)
  // Proposer is claude
  // Fallback 1: codex / gpt-6-luna (family: gpt)
  const sel = selectDiverseReviewer(
    {
      harness: "claude-code",
      model: "claude-opus-5-5",
      modelFamily: "claude",
    },
    "arbiter",
    defaultRouting
  );

  assert.equal(sel.diversityDegraded, false);
  assert.equal(sel.modelFamily, "gpt");
  assert.equal(sel.harness, "codex");
  assert.equal(sel.model, "gpt-6-luna");
});

// ============================================================================
// 5. Fallback Resolution (resolveFallback)
// ============================================================================

test("resolveFallback: steps through available fallbacks in order", () => {
  const primary = defaultRouting.agents["critic"]!;
  // Fallbacks: [0] claude-code / claude-opus-5-5, [1] opencode / z-ai/glm-5.3-flash

  const fb1 = resolveFallback(primary, defaultRouting);
  assert.ok(fb1);
  assert.equal(fb1.harness, "claude-code");
  assert.equal(fb1.model, "claude-opus-5-5");
  assert.equal(fb1.fallbacks.length, 1);

  const fb2 = resolveFallback(fb1, defaultRouting);
  assert.ok(fb2);
  assert.equal(fb2.harness, "opencode");
  assert.equal(fb2.model, "z-ai/glm-5.3-flash");
  assert.equal(fb2.fallbacks.length, 0);

  const fb3 = resolveFallback(fb2, defaultRouting);
  assert.equal(fb3, null);
});

test("resolveFallback: skips unavailable harnesses based on runtimeCapabilities", () => {
  const primary = defaultRouting.agents["critic"]!;
  // Fallbacks: [0] claude-code, [1] opencode

  const fb = resolveFallback(primary, defaultRouting, {
    availableHarnesses: ["opencode"], // claude-code not available
  });

  assert.ok(fb);
  assert.equal(fb.harness, "opencode");
  assert.equal(fb.model, "z-ai/glm-5.3-flash");
});

// ============================================================================
// 6. inferModelFamily helper
// ============================================================================

test("inferModelFamily: correctly identifies model families from names", () => {
  assert.equal(inferModelFamily("claude-3-5-sonnet"), "claude");
  assert.equal(inferModelFamily("claude-opus-4-6"), "claude");
  assert.equal(inferModelFamily("gpt-5-codex"), "gpt");
  assert.equal(inferModelFamily("o3-mini"), "gpt");
  assert.equal(inferModelFamily("gemini-3-pro"), "gemini");
  assert.equal(inferModelFamily("gemini-3.8-flash"), "gemini");
  assert.equal(inferModelFamily("flash_lite"), "gemini");
  assert.equal(inferModelFamily("flash"), "gemini");
  assert.equal(inferModelFamily("pro"), "gemini");
  assert.equal(inferModelFamily("inherit"), "gemini");
  assert.equal(inferModelFamily("inherent"), "gemini");
  assert.equal(inferModelFamily("glm-5"), "glm");
  assert.equal(inferModelFamily("deepseek-r1"), "deepseek");
});

test("normalizeAntigravityModel: maps arbitrary Gemini/Antigravity names to native tiers", () => {
  assert.equal(normalizeAntigravityModel("gemini-3-flash-lite"), "flash_lite");
  assert.equal(normalizeAntigravityModel("gemini-3.8-flash-lite"), "flash_lite");
  assert.equal(normalizeAntigravityModel("flash-lite"), "flash_lite");
  assert.equal(normalizeAntigravityModel("flash_lite"), "flash_lite");
  assert.equal(normalizeAntigravityModel("gemini-3.8-flash"), "flash");
  assert.equal(normalizeAntigravityModel("gemini-3-flash"), "flash");
  assert.equal(normalizeAntigravityModel("flash"), "flash");
  assert.equal(normalizeAntigravityModel("gemini-3-pro"), "pro");
  assert.equal(normalizeAntigravityModel("gemini-3.1-pro"), "pro");
  assert.equal(normalizeAntigravityModel("pro"), "pro");
  assert.equal(normalizeAntigravityModel("inherit"), "inherit");
  assert.equal(normalizeAntigravityModel("inherent"), "inherit");
  assert.equal(normalizeAntigravityModel(""), "inherit");
  assert.equal(normalizeAntigravityModel(undefined), "inherit");
});

test("resolveLightSubagentModel: resolves per-harness LIGHT subagent tiers from lightSubagents and normalizes Antigravity models", () => {
  assert.ok(defaultRouting.lightSubagents, "default-routing.jsonc must include lightSubagents");
  assert.ok(DEFAULT_LIGHT_SUBAGENTS.antigravity);

  // Antigravity roles resolve to the preset's modern Model enum display names
  // (canonicalized); unknown/legacy names resolve to the harness defaultModel
  // (no alias folding)
  assert.equal(resolveLightSubagentModel("antigravity", "scout", defaultRouting), "Gemini Hydrogen (Low)");
  assert.equal(resolveLightSubagentModel("antigravity", "asd-scout", defaultRouting), "Gemini Hydrogen (Low)");
  assert.equal(resolveLightSubagentModel("antigravity", "explore", defaultRouting), "Gemini Neon (Medium)");
  assert.equal(resolveLightSubagentModel("antigravity", "research", defaultRouting), "Gemini Neon (Medium)");
  assert.equal(resolveLightSubagentModel("antigravity", "worker", defaultRouting), "Gemini Helium (Medium)");
  assert.equal(resolveLightSubagentModel("antigravity", "asd-worker", defaultRouting), "Gemini Helium (Medium)");
  assert.equal(resolveLightSubagentModel("antigravity", "planner", defaultRouting), "Gemini Carbon (High)");
  assert.equal(resolveLightSubagentModel("antigravity", "architect", defaultRouting), "Gemini Neon (Medium)");
  assert.equal(resolveLightSubagentModel("antigravity", "critic", defaultRouting), "Gemini Carbon (High)");
  assert.equal(resolveLightSubagentModel("antigravity", "designer", defaultRouting), "Gemini Helium (Medium)");
  assert.equal(resolveLightSubagentModel("antigravity", "researcher", defaultRouting), "Gemini Hydrogen (Low)");
  assert.equal(resolveLightSubagentModel("antigravity", "sisyphus-junior", defaultRouting), "Gemini Neon (Medium)");

  // Claude Code roles resolve to lightSubagents tiers
  assert.equal(resolveLightSubagentModel("claude-code", "scout", defaultRouting), "haiku");
  assert.equal(resolveLightSubagentModel("claude-code", "worker", defaultRouting), "sonnet");
  assert.equal(resolveLightSubagentModel("claude-code", "architect", defaultRouting), "sonnet");
  assert.equal(resolveLightSubagentModel("claude-code", "planner", defaultRouting), "sonnet");
  assert.equal(resolveLightSubagentModel("claude-code", "designer", defaultRouting), "sonnet");
  assert.equal(resolveLightSubagentModel("claude-code", "researcher", defaultRouting), "haiku");

  // Legacy config without lightSubagents still normalizes Antigravity models and never returns inherit
  const legacyCfg: RoutingConfig = {
    _asdVersion: "2.4.1",
    agents: defaultRouting.agents,
  };
  assert.equal(resolveLightSubagentModel("antigravity", "worker", legacyCfg), "flash");
  assert.equal(resolveLightSubagentModel("antigravity", "scout", legacyCfg), "flash_lite");
  assert.equal(resolveLightSubagentModel("antigravity", "planner", legacyCfg), "pro");
  assert.equal(resolveLightSubagentModel("antigravity", "architect", legacyCfg), "flash");
});

test("modern Antigravity Model enum display names are first-class routing values", () => {
  // Canonicalization: casing/whitespace-insensitive, exact display form out.
  assert.equal(canonicalizeAntigravityModelEnum("gemini helium (medium)"), "Gemini Helium (Medium)");
  assert.equal(canonicalizeAntigravityModelEnum("GEMINI  NEON  (XHIGH)"), "Gemini Neon (XHigh)");
  assert.equal(canonicalizeAntigravityModelEnum("orchestrator (neon)"), "Orchestrator (Neon)");
  assert.equal(canonicalizeAntigravityModelEnum("gemini carbon (xhigh)"), null); // Carbon has no XHigh
  assert.equal(canonicalizeAntigravityModelEnum("flash"), null);
  assert.equal(canonicalizeAntigravityModelEnum("gemini-4-helium-medium"), null); // CLI ids are not hook-enum values
  assert.equal(canonicalizeAntigravityModelEnum(""), null);

  // normalizeAntigravityModel passes modern values through canonically
  assert.equal(normalizeAntigravityModel("gemini helium (medium)"), "Gemini Helium (Medium)");
  assert.equal(normalizeAntigravityModel("Gemini Hydrogen (Low)"), "Gemini Hydrogen (Low)");
  // ...and still folds legacy strings onto the 4 tiers (compat)
  assert.equal(normalizeAntigravityModel("gemini-3-pro"), "pro");
  assert.equal(normalizeAntigravityModel("flash"), "flash");

  // lightSubagents config values accept modern display names (any casing)
  const modernCfg: RoutingConfig = {
    _asdVersion: "2.7.0",
    agents: defaultRouting.agents,
    lightSubagents: {
      antigravity: {
        worker: "gemini helium (medium)",
        planner: { model: "Orchestrator (Neon)", fallbacks: ["Gemini Hydrogen (Low)", "flash"] },
        scout: ["GEMINI HYDROGEN (LOW)", "flash_lite"],
        defaultModel: "gemini neon (medium)",
      },
    },
  };
  assert.equal(resolveLightSubagentModel("antigravity", "asd-worker", modernCfg), "Gemini Helium (Medium)");
  assert.equal(resolveLightSubagentModel("antigravity", "asd-planner", modernCfg), "Orchestrator (Neon)");
  assert.equal(resolveLightSubagentModel("antigravity", "asd-scout", modernCfg), "Gemini Hydrogen (Low)");

  // Fallback chains preserve modern names and step through them in order
  const plannerRoute = resolveLightSubagentRoute("antigravity", "asd-planner", modernCfg)!;
  assert.deepEqual(
    plannerRoute.fallbacks.map((f) => f.model),
    ["Gemini Hydrogen (Low)", "flash"]
  );

  // Unregistered asd-* names still fall back to defaultModel (modern form canonicalized)
  assert.equal(resolveLightSubagentModel("antigravity", "asd-regression-verifier", modernCfg), "Gemini Neon (Medium)");
});

test("resolveLightSubagentRoute & resolveNextLightSubagentFallback: supports string, array, and object fallback notations", () => {
  const customCfg: RoutingConfig = {
    _asdVersion: "2.4.1",
    lightSubagents: {
      antigravity: {
        // Object notation with fallbacks
        worker: { model: "flash", fallbacks: ["flash_lite", "pro"] },
        // Array notation [primary, ...fallbacks]
        scout: ["flash_lite", "flash"],
        // String notation + harness-level fallbacks
        planner: "flash",
        fallbacks: ["pro"],
      },
      "claude-code": {
        worker: ["sonnet", "haiku", "opus"],
        defaultModel: { model: "sonnet", fallbacks: ["haiku"] },
      },
      opencode: {
        defaultModel: "nvidia/z-ai/glm-5.3-flash",
        fallbacks: ["nvidia/deepseek-ai/deepseek-v4.1-flash", "glm-5"],
      },
    },
    agents: defaultRouting.agents,
  };

  // 1. Object notation + harness-level fallback deduplication
  const agWorker = resolveLightSubagentRoute("antigravity", "worker", customCfg);
  assert.ok(agWorker);
  assert.equal(agWorker.model, "flash");
  assert.deepEqual(
    agWorker.fallbacks.map((f) => f.model),
    ["flash_lite", "pro"]
  );
  assert.equal(
    resolveNextLightSubagentFallback("antigravity", "worker", "flash", customCfg),
    "flash_lite"
  );
  assert.equal(
    resolveNextLightSubagentFallback("antigravity", "worker", "flash_lite", customCfg),
    "pro"
  );

  // 2. Array notation + harness-level fallback appended
  const agScout = resolveLightSubagentRoute("antigravity", "scout", customCfg);
  assert.ok(agScout);
  assert.equal(agScout.model, "flash_lite");
  assert.deepEqual(
    agScout.fallbacks.map((f) => f.model),
    ["flash", "pro"]
  );

  // 3. String notation inherits harness-level fallbacks
  const agPlanner = resolveLightSubagentRoute("antigravity", "planner", customCfg);
  assert.ok(agPlanner);
  assert.equal(agPlanner.model, "flash");
  assert.deepEqual(
    agPlanner.fallbacks.map((f) => f.model),
    ["pro"]
  );

  // 4. Claude Code array & defaultModel object notation
  const ccWorker = resolveLightSubagentRoute("claude-code", "worker", customCfg);
  assert.ok(ccWorker);
  assert.equal(ccWorker.model, "sonnet");
  assert.deepEqual(
    ccWorker.fallbacks.map((f) => f.model),
    ["haiku", "opus"]
  );

  // 5. OpenCode defaultModel + harness-level fallbacks
  const ocWorker = resolveLightSubagentRoute("opencode", "worker", customCfg);
  assert.ok(ocWorker);
  assert.equal(ocWorker.model, "nvidia/z-ai/glm-5.3-flash");
  assert.deepEqual(
    ocWorker.fallbacks.map((f) => f.model),
    ["nvidia/deepseek-ai/deepseek-v4.1-flash", "glm-5"]
  );
});

test("detectLiveRuntimeCapabilities enables antigravity parallel_spawn when agy is on PATH and isFallbackTriggerOutput catches Cursor plan gate", () => {
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), "asd-live-caps-"));
  const ext = process.platform === "win32" ? ".cmd" : "";
  try {
    const writeBin = (name: string) => {
      const p = path.join(tmpBin, `${name}${ext}`);
      fs.writeFileSync(p, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", {
        encoding: "utf8",
        mode: 0o755,
      });
    };

    writeBin("opencode");
    const withoutAgy = detectLiveRuntimeCapabilities({ PATH: tmpBin, Path: tmpBin });
    assert.equal(withoutAgy.antigravityHeadlessSupported, false);
    assert.deepEqual(withoutAgy.availableHarnesses, ["opencode"]);

    writeBin("agy");
    writeBin("cursor-agent");
    const withAgy = detectLiveRuntimeCapabilities({ PATH: tmpBin, Path: tmpBin });
    assert.equal(withAgy.antigravityHeadlessSupported, true);
    assert.ok(withAgy.availableHarnesses?.includes("antigravity"));
    assert.ok(withAgy.availableHarnesses?.includes("opencode"));
    assert.ok(withAgy.availableHarnesses?.includes("cursor"));

    const agRoute = resolveRoute(
      {
        role: "scout", // scout heavy route = antigravity / gemini-3.8-flash-low
        isSubagentSpawn: true,
        mode: "parallel_spawn",
      },
      defaultRouting,
      withAgy
    );
    assert.equal(agRoute.harness, "antigravity");
    assert.equal(agRoute.fallbackApplied, undefined);

    assert.equal(isFallbackTriggerOutput("\n\nUpgrade your plan to continue"), true);
  } finally {
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }
});

test("selectDiverseReviewer: honors cumulative excludedFamilies without falsely flagging single_model_family", () => {
  // Proposer is claude, Reviewer 1 was gpt -> Reviewer 2 (planner) must pick glm (3rd family) instead of bouncing back to claude
  const selThird = selectDiverseReviewer(
    { harness: "claude-code", model: "claude-opus-5-5", modelFamily: "claude" },
    "planner",
    defaultRouting,
    undefined,
    ["claude", "gpt"]
  );
  assert.equal(selThird.modelFamily, "glm");
  assert.equal(selThird.harness, "opencode");
  assert.equal(selThird.diversityDegraded, false);

  // When all 3 families in defaultRouting (claude, gpt, glm) are already excluded, degrades gracefully
  // without throwing or falsely setting diversityDegraded (still avoids proposer family 'claude')
  const selExhausted = selectDiverseReviewer(
    { harness: "claude-code", model: "claude-opus-5-5", modelFamily: "claude" },
    "arbiter",
    defaultRouting,
    undefined,
    ["claude", "gpt", "glm"]
  );
  assert.notEqual(selExhausted.modelFamily, "claude");
  assert.equal(selExhausted.diversityDegraded, false);
});

test("runWithFallbacks: enforces maxRetries cap across fallback hops and default-model retry", async () => {
  const attempts: string[] = [];
  const res = await runWithFallbacks({
    initialRoute: {
      harness: "codex",
      model: "gpt-6-luna",
      modelFamily: "gpt",
      tier: 2,
      fallbacks: [
        { harness: "claude-code", model: "claude-opus-5-5", modelFamily: "claude" },
        { harness: "opencode", model: "z-ai/glm-5.3-flash", modelFamily: "glm" },
        { harness: "cursor", model: "claude-sonnet-5-5-high", modelFamily: "claude" },
      ],
    },
    baseSubSessionId: "sub-cap",
    allowDefaultModelRetry: true,
    maxRetries: 2,
    shouldRetry: () => true,
    attempt: async (route, sid) => {
      attempts.push(`${sid}:${route.harness}/${route.model}`);
      return { exitCode: 0, metaPath: `${sid}/meta.json` };
    },
  });

  // 1 initial attempt + 2 fallback retries = 3 total (3rd fallback & default-model retry are skipped)
  assert.equal(attempts.length, 3);
  assert.equal(res.fallbackCount, 2);
  assert.equal(attempts[2]?.includes("-fb2:"), true);
});




