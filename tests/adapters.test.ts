/**
 * Tests for ASD v2.2 Harness Adapters (tests/adapters.test.ts)
 *
 * Verifies:
 * 1. All 4 adapters instantiate and satisfy HarnessAdapter contract.
 * 2. Headless CLI command builders match expected flags and parameters.
 * 3. Hook translation formats adhere to Table 3.2 of ARCHITECTURE_PLAN.md.
 * 4. Global configuration path resolution respects homeDir argument.
 * 5. Antigravity headless probing handles absence cleanly without throwing.
 * 6. Configuration helpers (settings merge, TOML fence, opencode json) behave correctly.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  AntigravityAdapter,
  antigravityAdapter,
  probeAntigravityHeadless,
} from "../src/adapters/antigravity.ts";
import {
  ASD_SKILLS,
  ClaudeCodeAdapter,
  claudeCodeAdapter,
  createClaudeHookConfig,
  mergeClaudeSettings,
} from "../src/adapters/claude-code.ts";
import {
  CodexAdapter,
  codexAdapter,
} from "../src/adapters/codex.ts";
import { removeTomlFence, upsertTomlFence } from "../src/core/jsonc.ts";
import {
  OpencodeAdapter,
  opencodeAdapter,
  createOpencodeConfig,
  generateOpencodeGuardPlugin,
} from "../src/adapters/opencode.ts";
import {
  CursorAdapter,
  cursorAdapter,
  probeCursorHeadless,
} from "../src/adapters/cursor.ts";
import { AGENT_ROLES, ASD_VERSION, type HarnessAdapter, type HarnessId } from "../src/core/types.ts";
import { getSkillTemplate } from "../src/adapters/installer.ts";

describe("Harness Adapters", () => {
  describe("1. Adapter Instantiation & HarnessAdapter Contract", () => {
    test("all 4 adapters instantiate via constructor and satisfy HarnessAdapter", () => {
      const cc: HarnessAdapter = new ClaudeCodeAdapter();
      const oc: HarnessAdapter = new OpencodeAdapter();
      const cx: HarnessAdapter = new CodexAdapter();
      const ag: HarnessAdapter = new AntigravityAdapter({ supportsHeadlessSpawn: false });

      assert.equal(cc.harnessId, "claude-code");
      assert.equal(oc.harnessId, "opencode");
      assert.equal(cx.harnessId, "codex");
      assert.equal(ag.harnessId, "antigravity");

      assert.equal(typeof cc.formatPreToolUseDeny, "function");
      assert.equal(typeof oc.formatPreToolUseDeny, "function");
      assert.equal(typeof cx.formatPreToolUseDeny, "function");
      assert.equal(typeof ag.formatPreToolUseDeny, "function");

      assert.equal(typeof cc.formatStopBlock, "function");
      assert.equal(typeof oc.formatStopBlock, "function");
      assert.equal(typeof cx.formatStopBlock, "function");
      assert.equal(typeof ag.formatStopBlock, "function");

      assert.equal(typeof cc.globalConfigTargets, "function");
      assert.equal(typeof oc.globalConfigTargets, "function");
      assert.equal(typeof cx.globalConfigTargets, "function");
      assert.equal(typeof ag.globalConfigTargets, "function");
    });

    test("singleton adapter exports conform to HarnessAdapter", () => {
      assert.equal(claudeCodeAdapter.harnessId, "claude-code");
      assert.equal(opencodeAdapter.harnessId, "opencode");
      assert.equal(codexAdapter.harnessId, "codex");
      assert.equal(antigravityAdapter.harnessId, "antigravity");
      assert.equal(cursorAdapter.harnessId, "cursor");
    });

    test("headless spawn capability is accurately reported", () => {
      const cc = new ClaudeCodeAdapter();
      const oc = new OpencodeAdapter();
      const cx = new CodexAdapter();

      assert.equal(cc.supportsHeadlessSpawn, true);
      assert.equal(oc.supportsHeadlessSpawn, true);
      assert.equal(cx.supportsHeadlessSpawn, true);

      const agExplicitTrue = new AntigravityAdapter({ supportsHeadlessSpawn: true });
      assert.equal(agExplicitTrue.supportsHeadlessSpawn, true);

      const agExplicitFalse = new AntigravityAdapter({ supportsHeadlessSpawn: false });
      assert.equal(agExplicitFalse.supportsHeadlessSpawn, false);
    });
  });

  describe("3. Hook Translation Formats", () => {
    test("claude-code: PreToolUse deny -> exitCode 2 + stderr; Stop block -> stdout block JSON", () => {
      const adapter = new ClaudeCodeAdapter();

      const preDeny = adapter.formatPreToolUseDeny("Path out of bounds");
      assert.equal(preDeny.exitCode, 2);
      assert.equal(preDeny.stderr, "Path out of bounds");
      assert.equal(preDeny.stdout, undefined);

      const stopBlock = adapter.formatStopBlock("Unfinished acceptance criteria");
      assert.equal(stopBlock.exitCode, 0);
      assert.equal(
        stopBlock.stdout,
        JSON.stringify({ decision: "block", reason: "Unfinished acceptance criteria" })
      );
    });

    test("opencode: PreToolUse deny -> exitCode 2 + stderr & stdout; Stop block -> stdout block JSON", () => {
      const adapter = new OpencodeAdapter();

      const preDeny = adapter.formatPreToolUseDeny("Modification denied");
      assert.equal(preDeny.exitCode, 2);
      assert.equal(preDeny.stderr, "Modification denied");
      const parsed = JSON.parse(preDeny.stdout ?? "{}");
      assert.deepEqual(parsed, { decision: "deny", reason: "Modification denied" });

      const stopBlock = adapter.formatStopBlock("Turn limit not reached");
      assert.equal(stopBlock.exitCode, 0);
      assert.deepEqual(JSON.parse(stopBlock.stdout ?? "{}"), {
        decision: "block",
        reason: "Turn limit not reached",
      });
    });

    test("codex: PreToolUse deny -> exitCode 2 + stderr & stdout; Stop block -> stdout block JSON", () => {
      const adapter = new CodexAdapter();

      const preDeny = adapter.formatPreToolUseDeny("Outside sandbox");
      assert.equal(preDeny.exitCode, 2);
      assert.equal(preDeny.stderr, "Outside sandbox");
      assert.deepEqual(JSON.parse(preDeny.stdout ?? "{}"), {
        decision: "deny",
        reason: "Outside sandbox",
      });

      const stopBlock = adapter.formatStopBlock("Loop guard active");
      assert.equal(stopBlock.exitCode, 0);
      assert.deepEqual(JSON.parse(stopBlock.stdout ?? "{}"), {
        decision: "block",
        reason: "Loop guard active",
      });
    });

    test("antigravity: PreToolUse deny -> stdout deny JSON; Stop continue -> stdout continue JSON", () => {
      const adapter = new AntigravityAdapter({ supportsHeadlessSpawn: false });

      const preDeny = adapter.formatPreToolUseDeny("Subagent Shield triggered");
      assert.equal(preDeny.exitCode, 0);
      assert.deepEqual(JSON.parse(preDeny.stdout ?? "{}"), {
        decision: "deny",
        reason: "Subagent Shield triggered",
      });

      const stopBlock = adapter.formatStopBlock("Keep working on subtask");
      assert.equal(stopBlock.exitCode, 0);
      assert.deepEqual(JSON.parse(stopBlock.stdout ?? "{}"), {
        decision: "continue",
        reason: "Keep working on subtask",
      });
    });
  });

  describe("4. Global Configuration Target Paths", () => {
    const mockHome = path.join(os.tmpdir(), "asd-mock-home");

    test("all adapters prefix targets with specified homeDir", () => {
      const adapters: HarnessAdapter[] = [
        new ClaudeCodeAdapter(),
        new OpencodeAdapter(),
        new CodexAdapter(),
        new AntigravityAdapter({ supportsHeadlessSpawn: false }),
      ];

      for (const adapter of adapters) {
        const targets = adapter.globalConfigTargets(mockHome);
        assert.ok(targets.length > 0, `${adapter.harnessId} targets list is not empty`);
        for (const t of targets) {
          assert.ok(
            t.startsWith(mockHome),
            `${t} does not start with mock home ${mockHome}`
          );
        }
      }
    });

    test("claude-code targets include all 10 roles, 5 skills, settings.json, and mcp configs", () => {
      const adapter = new ClaudeCodeAdapter();
      const targets = adapter.globalConfigTargets(mockHome);

      for (const role of AGENT_ROLES) {
        const expected = path.join(mockHome, ".claude", "agents", `asd-${role}.md`);
        assert.ok(targets.includes(expected), `Missing agent target: ${expected}`);
      }

      for (const skill of ASD_SKILLS) {
        const expected = path.join(mockHome, ".claude", "skills", skill, "SKILL.md");
        assert.ok(targets.includes(expected), `Missing skill target: ${expected}`);
      }

      assert.ok(targets.includes(path.join(mockHome, ".claude", "settings.json")));
      assert.ok(targets.includes(path.join(mockHome, ".claude.json")));
      assert.ok(targets.includes(path.join(mockHome, ".claude", ".mcp.json")));
    });

    test("opencode targets include opencode.json, 5 commands, 10 roles, and AGENTS.md", () => {
      const adapter = new OpencodeAdapter();
      const targets = adapter.globalConfigTargets(mockHome);

      assert.ok(targets.includes(path.join(mockHome, ".config", "opencode", "opencode.json")));
      for (const skill of ASD_SKILLS) {
        const expected = path.join(mockHome, ".config", "opencode", "command", `${skill}.md`);
        assert.ok(targets.includes(expected), `Missing command target: ${expected}`);
      }
      for (const role of AGENT_ROLES) {
        const expected = path.join(mockHome, ".config", "opencode", "agent", `asd-${role}.md`);
        assert.ok(targets.includes(expected), `Missing agent target: ${expected}`);
      }
      assert.ok(targets.includes(path.join(mockHome, ".config", "opencode", "AGENTS.md")));
    });

    test("codex targets include config.toml, 5 skills, and AGENTS.md", () => {
      const adapter = new CodexAdapter();
      const targets = adapter.globalConfigTargets(mockHome);

      assert.ok(targets.includes(path.join(mockHome, ".codex", "config.toml")));
      for (const skill of ASD_SKILLS) {
        const expected = path.join(mockHome, ".codex", "skills", skill, "SKILL.md");
        assert.ok(targets.includes(expected), `Missing skill target: ${expected}`);
      }
      assert.ok(targets.includes(path.join(mockHome, ".codex", "AGENTS.md")));
    });

    test("antigravity targets include 5 roles under config/agents, skills, config/hooks.json, and both mcp_config.json paths", () => {
      const adapter = new AntigravityAdapter({ supportsHeadlessSpawn: false });
      const targets = adapter.globalConfigTargets(mockHome);

      for (const role of AGENT_ROLES) {
        const expected = path.join(mockHome, ".gemini", "config", "agents", `asd-${role}.md`);
        assert.ok(targets.includes(expected), `Missing agent target: ${expected}`);
      }
      for (const skill of ASD_SKILLS) {
        const expected = path.join(mockHome, ".gemini", "skills", skill, "SKILL.md");
        assert.ok(targets.includes(expected), `Missing skill target: ${expected}`);
      }
      assert.ok(targets.includes(path.join(mockHome, ".gemini", "config", "hooks.json")));
      assert.equal(targets.includes(path.join(mockHome, ".gemini", "hooks.json")), false);
      assert.ok(targets.includes(path.join(mockHome, ".gemini", "mcp_config.json")));
      assert.ok(targets.includes(path.join(mockHome, ".gemini", "config", "mcp_config.json")));
    });

    test("cursor targets include agents, skills, hooks.json, mcp.json, and cli-config.json", () => {
      const adapter = new CursorAdapter();
      const targets = adapter.globalConfigTargets(mockHome);

      for (const role of AGENT_ROLES) {
        const expected = path.join(mockHome, ".cursor", "agents", `asd-${role}.md`);
        assert.ok(targets.includes(expected), `Missing agent target: ${expected}`);
      }
      for (const skill of ASD_SKILLS) {
        const expected = path.join(mockHome, ".cursor", "skills", skill, "SKILL.md");
        assert.ok(targets.includes(expected), `Missing skill target: ${expected}`);
      }
      assert.ok(targets.includes(path.join(mockHome, ".cursor", "hooks.json")));
      assert.ok(targets.includes(path.join(mockHome, ".cursor", "mcp.json")));
      assert.ok(targets.includes(path.join(mockHome, ".cursor", "cli-config.json")));
    });
  });

  describe("5. Antigravity & Cursor Headless CLI Detection & Failure Handling", () => {
    test("probeAntigravityHeadless returns false cleanly for non-existent binary without throwing", () => {
      const result = probeAntigravityHeadless("definitely-non-existent-binary-12345");
      assert.equal(result, false);
    });

    test("probeCursorHeadless returns false cleanly for non-existent binary without throwing", () => {
      const result = probeCursorHeadless("definitely-non-existent-cursor-binary-12345");
      assert.equal(result, false);
    });

    test("AntigravityAdapter defaults to probe without throwing when binary absent", () => {
      // Testing with a guaranteed non-existent binary via options
      const adapter = new AntigravityAdapter({ binaryName: "non-existent-agy-binary-999" });
      assert.equal(adapter.supportsHeadlessSpawn, false);
    });
  });

  describe("6. Configuration Helpers", () => {
    test("claude-code: mergeClaudeSettings merges hooks non-destructively using official matcher+hooks schema", () => {
      const existing = {
        theme: "dark",
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "my-custom-audit-tool" }],
            },
          ],
        },
      };

      const merged = mergeClaudeSettings(existing, "/path/to/asd-cli");
      const hooks = merged.hooks as {
        PreToolUse: Array<{
          matcher: string;
          hooks: Array<{ type: string; command: string }>;
        }>;
        Stop: Array<{
          matcher: string;
          hooks: Array<{ type: string; command: string }>;
        }>;
      };

      // Custom tool preserved
      assert.equal(hooks.PreToolUse.length, 2);
      assert.equal(hooks.PreToolUse[0]?.matcher, "Bash");
      assert.equal(hooks.PreToolUse[0]?.hooks[0]?.command, "my-custom-audit-tool");

      // Managed tool added in official matcher+hooks schema
      assert.equal(
        hooks.PreToolUse[1]?.matcher,
        "Read|Write|Edit|MultiEdit|NotebookEdit|Bash"
      );
      assert.equal(hooks.PreToolUse[1]?.hooks[0]?.type, "command");
      assert.ok(hooks.PreToolUse[1]?.hooks[0]?.command.includes("/path/to/asd-cli"));

      // Stop hook added
      assert.equal(hooks.Stop.length, 1);
      assert.equal(hooks.Stop[0]?.matcher, "");
      assert.equal(hooks.Stop[0]?.hooks[0]?.type, "command");
      assert.ok(hooks.Stop[0]?.hooks[0]?.command.includes("hook stop"));

      // Idempotent re-merge does not duplicate
      const reMerged = mergeClaudeSettings(merged, "/path/to/asd-cli");
      const reHooks = reMerged.hooks as typeof hooks;
      assert.equal(reHooks.PreToolUse.length, 2);
      assert.equal(reHooks.Stop.length, 1);
    });

    test("opencode: createOpencodeConfig creates valid payload with version", () => {
      const cfg = createOpencodeConfig(
        { "asd-core": { command: "node", args: ["server.ts"] } },
        { director: { harness: "claude-code", model: "claude-opus-4-6" } }
      );

      assert.equal(cfg._asdVersion, ASD_VERSION);
      assert.ok(cfg.mcpServers);
      assert.ok(cfg.agentRouting);
    });

    test("codex: upsertTomlFence and removeTomlFence manage fence blocks", () => {
      const original = 'model = "gpt-5"\ntemperature = 0.2';
      const managed = '[mcp_servers.asd-core]\ncommand = "node"';

      const merged = upsertTomlFence(original, managed, "2.2.0");
      assert.ok(merged.includes("# >>> BEGIN MANAGED BY ASD-V2 (v2.2.0) >>>"));
      assert.ok(merged.includes('[mcp_servers.asd-core]'));
      assert.ok(merged.includes("# <<< END MANAGED BY ASD-V2 <<<"));
      assert.ok(merged.includes('model = "gpt-5"'));

      const cleaned = removeTomlFence(merged);
      assert.equal(cleaned, original);
    });

    test("cursor: formatPreToolUseDeny and formatStopBlock follow JSON decision contract", () => {
      const adapter = new CursorAdapter({ binaryName: "agent" });
      const deny = adapter.formatPreToolUseDeny("Restricted file");
      assert.equal(deny.exitCode, 2);
      assert.deepEqual(JSON.parse(deny.stdout ?? "{}"), {
        decision: "deny",
        reason: "Restricted file",
      });

      const stop = adapter.formatStopBlock("Continue working");
      assert.equal(stop.exitCode, 0);
      assert.deepEqual(JSON.parse(stop.stdout ?? "{}"), {
        decision: "block",
        reason: "Continue working",
      });
    });
  });

  describe("7. OpenCode Async Dispatch Plugin (`generateOpencodeGuardPlugin`)", () => {
    test("captures OpenCode sessionID, polls async-dispatch.json, defers while busy, and calls client.session.prompt once without duplicates", async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "asd-oc-plugin-test-"));
      try {
        // Point CLI path to a non-existent path so runAsdHook fast-paths with status 0 during unit test
        const nonExistentCli = path.join(tmpRoot, "missing-cli.ts");
        const pluginSource = generateOpencodeGuardPlugin(nonExistentCli, process.execPath, 25);
        const pluginFile = path.join(tmpRoot, "asd-guard.mjs");
        fs.writeFileSync(pluginFile, pluginSource, "utf8");

        const mod = (await import(pathToFileURL(pluginFile).href)) as {
          AsdPolicyGuardPlugin: (ctx?: {
            client?: {
              session?: {
                prompt?: (arg: {
                  path: { id: string };
                  body: { noReply: boolean; parts: Array<{ type: string; text: string }> };
                }) => Promise<unknown>;
              };
            };
            directory?: string;
          }) => Promise<{
            "tool.execute.before": (input: Record<string, unknown>, output?: Record<string, unknown>) => Promise<void>;
            event: (arg?: { event?: Record<string, unknown> }) => Promise<void>;
          }>;
        };

        const promptCalls: Array<{
          path: { id: string };
          body: { noReply: boolean; parts: Array<{ type: string; text: string }> };
        }> = [];

        const plugin = await mod.AsdPolicyGuardPlugin({
          directory: tmpRoot,
          client: {
            session: {
              prompt: async (payload) => {
                promptCalls.push(payload);
                return {};
              },
            },
          },
        });

        const sessionDir = path.join(tmpRoot, ".asd", "sessions", "asd-wave-1");
        fs.mkdirSync(sessionDir, { recursive: true });
        const jobPath = path.join(sessionDir, "async-dispatch.json");
        fs.writeFileSync(
          jobPath,
          JSON.stringify(
            {
              jobId: "job-1",
              sessionId: "asd-wave-1",
              turn: 2,
              status: "running",
              workerPid: 12345,
              startedAt: Date.now(),
            },
            null,
            2
          ),
          "utf8"
        );

        // 1. Mark session busy while OpenCode executes bash `asd dispatch --async`
        await plugin.event({
          event: {
            type: "session.status",
            properties: { sessionID: "oc-session-abc", status: { type: "busy" } },
          },
        });
        await plugin["tool.execute.before"](
          {
            tool: "bash",
            sessionID: "oc-session-abc",
            args: { command: "asd dispatch --turn 2 --mode parallel_spawn --async" },
          },
          {
            args: { command: "asd dispatch --turn 2 --mode parallel_spawn --async" },
          }
        );

        // 2. Async worker completes while main session is STILL busy -> must defer prompt
        fs.writeFileSync(
          jobPath,
          JSON.stringify(
            {
              jobId: "job-1",
              sessionId: "asd-wave-1",
              turn: 2,
              status: "done",
              workerPid: 12345,
              startedAt: Date.now() - 500,
              finishedAt: Date.now(),
              summary: "Turn 2 completed (2/2 tasks done).",
              progressBoard: "## Progress\n- [x] T2.1\n- [x] T2.2",
            },
            null,
            2
          ),
          "utf8"
        );
        await new Promise((r) => setTimeout(r, 70));
        assert.equal(promptCalls.length, 0, "Must wait until OpenCode session becomes idle");

        // 3. OpenCode transitions to session.idle -> delivers immediately once
        await plugin.event({
          event: {
            type: "session.idle",
            properties: { sessionID: "oc-session-abc" },
          },
        });

        assert.equal(promptCalls.length, 1);
        assert.equal(promptCalls[0]?.path.id, "oc-session-abc");
        assert.equal(promptCalls[0]?.body.noReply, false);
        assert.ok(promptCalls[0]?.body.parts[0]?.text.includes("[ASD Async Dispatch DONE]"));
        assert.ok(promptCalls[0]?.body.parts[0]?.text.includes("Turn 2 completed"));

        const updatedJob = JSON.parse(fs.readFileSync(jobPath, "utf8")) as {
          notified?: boolean;
          openCodeSessionId?: string;
        };
        assert.equal(updatedJob.notified, true);
        assert.equal(updatedJob.openCodeSessionId, "oc-session-abc");

        // 4. Subsequent idle events or poll ticks must NOT re-notify
        await plugin.event({
          event: {
            type: "session.idle",
            properties: { sessionID: "oc-session-abc" },
          },
        });
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(promptCalls.length, 1, "Must never emit duplicate notifications");

        // 5. Never crashes when client is absent
        const headlessPlugin = await mod.AsdPolicyGuardPlugin({ directory: tmpRoot });
        await headlessPlugin.event({
          event: { type: "session.idle", properties: { sessionID: "oc-no-client" } },
        });
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  describe("8. Harness-Targeted Skill Rendering Across All 5 Adapters", () => {
    test("all 5 harness adapters receive clean harness-scoped skills for every ASD_SKILLS entry", () => {
      const harnesses: HarnessId[] = [
        "claude-code",
        "opencode",
        "codex",
        "antigravity",
        "cursor",
      ];
      for (const harnessId of harnesses) {
        for (const skill of ASD_SKILLS) {
          const content = getSkillTemplate(skill, { harnessId });
          assert.ok(content.length > 0, `${harnessId}/${skill} should render non-empty content`);
          assert.equal(content.includes("<!-- @harness:"), false);
          assert.equal(content.includes("<!-- @end -->"), false);
          assert.equal(/\{\{LIGHT_[A-Z]+_MODEL\}\}/.test(content), false);
          assert.equal(/official ASD MCP|or MCP tool/i.test(content), false);
        }
      }
    });
  });
});
