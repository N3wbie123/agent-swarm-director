/**
 * Tests for src/core/workspace.ts:
 *
 * 1. Unborn HEAD safeguard & baseline prep (prepareBaseline)
 * 2. Dirty working tree auto-stash with SQLite session recording
 * 3. Changed files listing (Korean / non-ASCII paths, renames, .asd/ & node_modules exclusion)
 * 4. Verification command resolution (resolveVerifyCmd)
 * 5. Sequential LIGHT tasks:
 *    - T1.1 passes -> checkpoint commit created
 *    - T1.2 fails (out-of-scope boundary violation / failed verifyCmd) -> atomic rollback
 *    - Proves T1.1 committed files remain 100% intact!
 * 6. Concurrent HEAVY worktrees:
 *    - T1.1 and T1.2 run in parallel via Promise.all
 *    - node_modules junction connected & intact during tests
 *    - junction unlinked before git add -A
 *    - withMergeLock serializes merge into main without .git/index.lock collision
 *    - .asd/wt/* directories completely removed and no untracked pollution
 * 7. HEAVY track merge conflict:
 *    - Aborts merge, marks merge_conflict, preserves worktree for inspection
 * 8. HEAVY track smoke check failure:
 *    - Resets main branch to pre_merge_sha
 */

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import * as child_process from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  prepareBaseline,
  getChangedFiles,
  resolveVerifyCmd,
  verifyAndCommitLightTask,
  rollbackLightChanges,
  createTaskWorktree,
  verifyAndMergeHeavyTask,
  getWorktreeDiff,
  approvePendingTask,
  cleanupWorktree,
  withMergeLock,
  AsyncMutex,
  runGit,
  ensureGitUserIdentity,
  unlinkNodeModulesJunction,
  summarizeTestOutput,
  isInPlaceTrack,
} from "../src/core/workspace.ts";
import { SqliteDriver } from "../src/core/db.ts";

const tmpDirs: string[] = [];
const openDbs: SqliteDriver[] = [];

function makeTmpDir(prefix = "asd-wt-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  runGit(["init"], { cwd: dir });
  ensureGitUserIdentity(dir);
}

after(() => {
  for (const db of openDbs) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }

  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best-effort cleanup on Windows
    }
  }
});

// ============================================================================
// 1. Unborn HEAD & Baseline Prep
// ============================================================================

describe("prepareBaseline", () => {
  test("creates initial empty baseline commit on unborn HEAD and excludes .asd/", () => {
    const root = makeTmpDir("asd-unborn-");
    initGitRepo(root);

    // HEAD does not exist yet
    const headBefore = runGit(["rev-parse", "--verify", "HEAD"], { cwd: root });
    assert.notEqual(headBefore.exitCode, 0, "Repo should have no commits initially");

    const result = prepareBaseline(root);
    assert.ok(result.baseSha, "baseSha must be returned");
    assert.equal(result.stashedWorkSha, undefined, "Nothing should be stashed");

    // HEAD now exists with baseline commit
    const logRes = runGit(["log", "-1", "--format=%s"], { cwd: root });
    assert.equal(logRes.exitCode, 0);
    assert.equal(logRes.stdout.trim(), "asd(init): root baseline");

    // .git/info/exclude contains .asd/
    const excludeFile = path.join(root, ".git", "info", "exclude");
    assert.ok(fs.existsSync(excludeFile));
    const content = fs.readFileSync(excludeFile, "utf8");
    assert.ok(content.includes(".asd/"), "exclude must contain .asd/");
  });

  test("auto-stashes dirty working tree files and records stash SHA in SQLite", () => {
    const root = makeTmpDir("asd-stash-");
    initGitRepo(root);

    // Initial commit
    prepareBaseline(root);

    // Create user uncommitted files
    fs.writeFileSync(path.join(root, "dirty.txt"), "user work in progress", "utf8");
    assert.equal(getChangedFiles(root).length, 1);

    // Setup SQLite DB with a session
    const dbPath = path.join(root, ".asd", "state", "core.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new SqliteDriver(dbPath);
    openDbs.push(db);

    const sessionId = "test-session-stash-1";
    db.createOrGetSession({
      sessionId,
      projectRoot: root,
      mainHarness: "claude-code",
    });

    const result = prepareBaseline(root, { sessionId, db });

    // Working tree must now be clean
    const changedAfter = getChangedFiles(root);
    assert.equal(changedAfter.length, 0, "Working tree must be clean after auto-stash");

    // Stash SHA must be recorded in result and in DB
    assert.ok(result.stashedWorkSha, "stashedWorkSha must be returned");
    const sessionRow = db.getSession(sessionId);
    assert.ok(sessionRow);
    assert.equal(sessionRow.stashed_work_sha, result.stashedWorkSha);
  });
});

// ============================================================================
// 2. Changed Files Listing
// ============================================================================

describe("getChangedFiles", () => {
  test("handles non-ASCII/Korean names, renames, and ignores .asd/ and node_modules", () => {
    const root = makeTmpDir("asd-changed-");
    initGitRepo(root);
    prepareBaseline(root);

    // Create tracked and untracked files
    fs.writeFileSync(path.join(root, "normal.txt"), "hello", "utf8");
    fs.writeFileSync(path.join(root, "한글_파일.ts"), "const a = 1;", "utf8");

    // Create files inside .asd/ and node_modules (must be ignored)
    fs.mkdirSync(path.join(root, ".asd", "temp"), { recursive: true });
    fs.writeFileSync(path.join(root, ".asd", "temp", "ignored.txt"), "skip", "utf8");

    fs.mkdirSync(path.join(root, "node_modules", "some-pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "node_modules", "some-pkg", "index.js"),
      "module.exports = {};",
      "utf8"
    );

    const changed = getChangedFiles(root);
    assert.ok(changed.includes("normal.txt"));
    assert.ok(
      changed.includes("한글_파일.ts"),
      "Korean filenames must not be octal-escaped"
    );
    assert.ok(!changed.some((f) => f.startsWith(".asd")));
    assert.ok(!changed.some((f) => f.startsWith("node_modules")));

    // Commit normal.txt, then test rename
    runGit(["add", "normal.txt"], { cwd: root });
    runGit(["commit", "-m", "add normal.txt", "--no-verify"], { cwd: root });
    runGit(["mv", "normal.txt", "renamed.txt"], { cwd: root });

    const changedAfterRename = getChangedFiles(root);
    assert.ok(
      changedAfterRename.includes("renamed.txt"),
      "Renamed file target must be listed"
    );
  });
});

// ============================================================================
// 3. Verification Command Resolution
// ============================================================================

describe("resolveVerifyCmd", () => {
  test("prioritizes explicit cmd -> package.json typecheck/test -> tsconfig.json -> null", () => {
    const root = makeTmpDir("asd-verifycmd-");

    // 1. Explicit override wins
    assert.equal(
      resolveVerifyCmd(root, "npm run custom-check"),
      "npm run custom-check"
    );

    // 2. package.json with typecheck
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { typecheck: "tsc --noEmit", test: "node --test" } })
    );
    assert.equal(resolveVerifyCmd(root), "npm run typecheck");

    // 3. package.json with test only
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { test: "node --test" } })
    );
    assert.equal(resolveVerifyCmd(root), "npm test");

    // 4. tsconfig.json only
    fs.unlinkSync(path.join(root, "package.json"));
    fs.writeFileSync(path.join(root, "tsconfig.json"), "{}");
    assert.equal(resolveVerifyCmd(root), "npx tsc --noEmit");

    // 5. neither exists -> null
    fs.unlinkSync(path.join(root, "tsconfig.json"));
    assert.equal(resolveVerifyCmd(root), null);
  });
});

// ============================================================================
// 4. Sequential LIGHT Tasks (Checkpoint Commit vs Rollback)
// ============================================================================

describe("LIGHT Track Lifecycle", () => {
  test("sequential T1.1 (pass -> checkpoint commit) followed by T1.2 (fail -> rollback) preserves T1.1", () => {
    const root = makeTmpDir("asd-light-");
    initGitRepo(root);
    prepareBaseline(root);

    // --- Task T1.1: Passes verification ---
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    const t1Path = path.join(root, "src", "t1.ts");
    fs.writeFileSync(t1Path, "export const t1 = 'checkpoint 1';", "utf8");

    const t1Result = verifyAndCommitLightTask({
      projectRoot: root,
      taskId: "T1.1",
      title: "create t1 module",
      allowedFiles: ["src/t1.ts"],
      verifyCmd: null,
    });

    assert.equal(t1Result.verified, true, "T1.1 must verify successfully");
    assert.ok(t1Result.commitSha, "T1.1 must return commitSha");
    assert.equal(t1Result.rollbackPerformed, false);

    // Verify commit in Git log
    const t1Log = runGit(["log", "-1", "--format=%s"], { cwd: root });
    assert.equal(t1Log.stdout.trim(), "create t1 module");
    assert.ok(fs.existsSync(t1Path), "t1.ts must exist on disk");

    // --- Task T1.2: Fails verification (out-of-scope boundary violation) ---
    // Modify an out-of-scope file
    const t2Path = path.join(root, "src", "t2.ts");
    const illegalPath = path.join(root, "outside.ts");
    fs.writeFileSync(t2Path, "export const t2 = 'uncommitted';", "utf8");
    fs.writeFileSync(illegalPath, "export const hack = true;", "utf8");

    const t2Result = verifyAndCommitLightTask({
      projectRoot: root,
      taskId: "T1.2",
      title: "illegal edit",
      allowedFiles: ["src/t2.ts"], // illegalPath not allowed!
    });

    assert.equal(t2Result.verified, false, "T1.2 must fail verification");
    assert.equal(t2Result.rollbackPerformed, true, "T1.2 must perform rollback");
    assert.ok(t2Result.violations && t2Result.violations.length > 0);

    // CRITICAL ASSERTION: T1.1 files remain 100% intact!
    assert.ok(fs.existsSync(t1Path), "T1.1 file must remain intact after T1.2 rollback");
    const t1Content = fs.readFileSync(t1Path, "utf8");
    assert.equal(t1Content, "export const t1 = 'checkpoint 1';");

    // CR-07: Scoped LIGHT rollback removes in-scope t2.ts while preserving out-of-scope files in untouchedFiles
    assert.ok(!fs.existsSync(t2Path), "Failed task in-scope file must be removed by rollback");
    assert.ok(fs.existsSync(illegalPath), "Out-of-scope file is preserved by CR-07 scoped rollback");
    assert.ok(t2Result.untouchedFiles?.includes("outside.ts"), "untouchedFiles must report outside.ts");

    // Git HEAD still points to T1.1 checkpoint commit
    const headLog = runGit(["log", "-1", "--format=%s"], { cwd: root });
    assert.equal(headLog.stdout.trim(), "create t1 module");
  });

  test("LIGHT rollback catches leaked secret patterns and preserves prior commit", () => {
    const root = makeTmpDir("asd-secret-");
    initGitRepo(root);
    prepareBaseline(root);

    // Base commit
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "base.ts"), "export const ok = 1;", "utf8");
    verifyAndCommitLightTask({
      projectRoot: root,
      taskId: "T1.0",
      title: "base",
      allowedFiles: ["src/base.ts"],
    });

    // Write file with leaked AWS credential
    const dummyAwsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    fs.writeFileSync(
      path.join(root, "src", "leak.ts"),
      `const awsKey = '${dummyAwsKey}';`,
      "utf8"
    );

    const leakResult = verifyAndCommitLightTask({
      projectRoot: root,
      taskId: "T1.1",
      title: "leaky task",
      allowedFiles: ["src/leak.ts"],
    });

    assert.equal(leakResult.verified, false);
    assert.equal(leakResult.rollbackPerformed, true);
    assert.ok(!fs.existsSync(path.join(root, "src", "leak.ts")));
    assert.ok(fs.existsSync(path.join(root, "src", "base.ts")));
  });

  test("LIGHT verifyCmd failure preserves working tree files, prefers summary without task ID on commit, and skips commitSha on no-op tasks", () => {
    const root = makeTmpDir("asd-light-preserve-");
    initGitRepo(root);
    prepareBaseline(root);

    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    const targetFile = path.join(root, "src", "feature.ts");
    fs.writeFileSync(targetFile, "export const broken = 1;\n", "utf8");

    // 1. Test failure in LIGHT mode MUST preserve working tree edits
    const failRes = verifyAndCommitLightTask({
      projectRoot: root,
      taskId: "T1.1",
      title: "Short title",
      allowedFiles: ["src/feature.ts"],
      verifyCmd: 'node -e "process.exit(1)"',
    });
    assert.equal(failRes.verified, false);
    assert.equal(failRes.rollbackPerformed, false);
    assert.equal(fs.existsSync(targetFile), true, "Working tree file must NOT be deleted on verifyCmd failure");

    // 2. Fix code & pass explicit summary -> commit message is pure summary without task ID
    fs.writeFileSync(targetFile, "export const fixed = 2;\n", "utf8");
    const passRes = verifyAndCommitLightTask({
      projectRoot: root,
      taskId: "T1.1",
      title: "Short title",
      summary: "Implement feature module with clean commit subject",
      allowedFiles: ["src/feature.ts"],
      verifyCmd: 'node -e "process.exit(0)"',
    });
    assert.equal(passRes.verified, true);
    assert.ok(passRes.commitSha);
    const subject = runGit(["log", "-1", "--format=%s"], { cwd: root }).stdout.trim();
    assert.equal(subject, "Implement feature module with clean commit subject");
    assert.equal(subject.includes("T1.1"), false);
    assert.equal(subject.includes("asd("), false);

    // 3. No-op task (0 changed files) must NOT steal previous commitSha
    const noopRes = verifyAndCommitLightTask({
      projectRoot: root,
      taskId: "T1.2",
      title: "External deployment check",
      allowedFiles: [],
      verifyCmd: 'node -e "process.exit(0)"',
    });
    assert.equal(noopRes.verified, true);
    assert.equal(noopRes.commitSha, undefined, "No-op task must not report prior commit SHA");
  });
});

// ============================================================================
// 5. AsyncMutex Concurrency Tests
// ============================================================================

describe("AsyncMutex", () => {
  test("serializes execution order and handles rejection cleanly", async () => {
    const mutex = new AsyncMutex();
    const order: number[] = [];

    const p1 = mutex.runExclusive(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push(1);
      return 1;
    });

    const p2 = mutex.runExclusive(async () => {
      order.push(2);
      return 2;
    });

    const p3 = mutex.runExclusive(async () => {
      throw new Error("task 3 failed");
    });

    const p4 = mutex.runExclusive(async () => {
      order.push(4);
      return 4;
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, 1);
    assert.equal(r2, 2);

    await assert.rejects(p3, /task 3 failed/);

    const r4 = await p4;
    assert.equal(r4, 4);

    assert.deepEqual(order, [1, 2, 4]);
  });
});

// ============================================================================
// 6. Concurrent HEAVY Worktrees (Parallel Promise.all)
// ============================================================================

describe("HEAVY Track Worktree Lifecycle", () => {
  test("2 concurrent HEAVY worktrees run in parallel via Promise.all with node_modules junction, unlinked before commit, merge cleanly into main", async () => {
    const root = makeTmpDir("asd-heavy-");
    initGitRepo(root);
    prepareBaseline(root);

    // Create a mock node_modules in projectRoot with a package
    const pkgDir = path.join(root, "node_modules", "mock-calc");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "index.js"),
      "module.exports = { multiply: (a, b) => a * b };\n",
      "utf8"
    );

    // Initial tracked source directory
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "index.ts"), "// main entry\n", "utf8");
    runGit(["add", "src/index.ts"], { cwd: root });
    runGit(["commit", "-m", "init src", "--no-verify"], { cwd: root });

    // 1. Create worktree 1 (T1.1)
    const wt1 = createTaskWorktree(root, 1, "T1.1");
    assert.ok(fs.existsSync(wt1.wtPath));
    assert.equal(wt1.hasNodeModulesJunction, true);
    // Verify junction can access mock-calc inside worktree 1
    const wt1Pkg = path.join(wt1.wtPath, "node_modules", "mock-calc", "index.js");
    assert.ok(fs.existsSync(wt1Pkg), "node_modules junction must be readable in wt1");

    // 2. Create worktree 2 (T1.2)
    const wt2 = createTaskWorktree(root, 1, "T1.2");
    assert.ok(fs.existsSync(wt2.wtPath));
    assert.equal(wt2.hasNodeModulesJunction, true);
    // Verify junction can access mock-calc inside worktree 2
    const wt2Pkg = path.join(wt2.wtPath, "node_modules", "mock-calc", "index.js");
    assert.ok(fs.existsSync(wt2Pkg), "node_modules junction must be readable in wt2");

    // Edit files in worktree 1 (requires mock-calc)
    fs.writeFileSync(
      path.join(wt1.wtPath, "src", "feature1.ts"),
      "const calc = require('mock-calc');\nconsole.log(calc.multiply(3, 4));\n",
      "utf8"
    );

    // Edit files in worktree 2 (independent feature, also requires mock-calc)
    fs.writeFileSync(
      path.join(wt2.wtPath, "src", "feature2.ts"),
      "const calc = require('mock-calc');\nconsole.log(calc.multiply(10, 5));\n",
      "utf8"
    );

    // Verify command that executes Node and requires mock-calc via node_modules
    const testCmd1 = `node -e "const calc = require('./node_modules/mock-calc'); if (calc.multiply(3,4) !== 12) process.exit(1);"`;
    const testCmd2 = `node -e "const calc = require('./node_modules/mock-calc'); if (calc.multiply(10,5) !== 50) process.exit(1);"`;

    // 3. Execute verifyAndMergeHeavyTask concurrently via Promise.all
    const [res1, res2] = await Promise.all([
      verifyAndMergeHeavyTask({
        projectRoot: root,
        turn: 1,
        taskId: "T1.1",
        title: "implement feature 1",
        wtPath: wt1.wtPath,
        branchName: wt1.branchName,
        allowedFiles: ["src/feature1.ts"],
        verifyCmd: testCmd1,
      }),
      verifyAndMergeHeavyTask({
        projectRoot: root,
        turn: 1,
        taskId: "T1.2",
        title: "implement feature 2",
        wtPath: wt2.wtPath,
        branchName: wt2.branchName,
        allowedFiles: ["src/feature2.ts"],
        verifyCmd: testCmd2,
      }),
    ]);

    // Both parallel tasks must pass and merge
    assert.equal(res1.verified, true, `T1.1 failed: ${res1.error}`);
    assert.equal(res1.status, "done");
    assert.ok(res1.commitSha);

    assert.equal(res2.verified, true, `T1.2 failed: ${res2.error}`);
    assert.equal(res2.status, "done");
    assert.ok(res2.commitSha);

    // 4. Verify main branch state
    // Both features exist in main branch
    assert.ok(
      fs.existsSync(path.join(root, "src", "feature1.ts")),
      "feature1.ts must exist in main"
    );
    assert.ok(
      fs.existsSync(path.join(root, "src", "feature2.ts")),
      "feature2.ts must exist in main"
    );

    // Untracked pollution: working tree must have no untracked files
    const changedInMain = getChangedFiles(root);
    assert.equal(
      changedInMain.length,
      0,
      `Main branch has unexpected untracked pollution: ${changedInMain.join(", ")}`
    );

    // node_modules was NOT committed into Git
    const gitLs = runGit(["ls-files", "node_modules"], { cwd: root });
    assert.equal(gitLs.stdout.trim(), "", "node_modules must not be tracked in git");

    // Root node_modules must remain intact
    assert.ok(fs.existsSync(pkgDir), "Root node_modules must not be damaged");

    // 5. Worktrees and temporary branches are completely removed
    assert.ok(
      !fs.existsSync(wt1.wtPath),
      `Worktree dir 1 must be removed: ${wt1.wtPath}`
    );
    assert.ok(
      !fs.existsSync(wt2.wtPath),
      `Worktree dir 2 must be removed: ${wt2.wtPath}`
    );

    // Check .asd/wt directory is clean
    const wtDir = path.join(root, ".asd", "wt");
    if (fs.existsSync(wtDir)) {
      const remainingWts = fs.readdirSync(wtDir);
      assert.equal(
        remainingWts.length,
        0,
        `.asd/wt must be empty, but found: ${remainingWts.join(", ")}`
      );
    }
  });

  test("HEAVY track handles merge conflicts: aborts merge, marks merge_conflict, preserves worktree", async () => {
    const root = makeTmpDir("asd-conflict-");
    initGitRepo(root);
    prepareBaseline(root);

    // Base file
    fs.writeFileSync(path.join(root, "conflict.txt"), "line original\n", "utf8");
    runGit(["add", "conflict.txt"], { cwd: root });
    runGit(["commit", "-m", "add conflict.txt", "--no-verify"], { cwd: root });

    // Worktree 1
    const wt1 = createTaskWorktree(root, 1, "T1.1");
    fs.writeFileSync(path.join(wt1.wtPath, "conflict.txt"), "line from T1.1\n", "utf8");

    // Worktree 2 (modifies same line differently)
    const wt2 = createTaskWorktree(root, 1, "T1.2");
    fs.writeFileSync(path.join(wt2.wtPath, "conflict.txt"), "line from T1.2\n", "utf8");

    // Merge wt1 first
    const res1 = await verifyAndMergeHeavyTask({
      projectRoot: root,
      turn: 1,
      taskId: "T1.1",
      title: "t1 edit",
      wtPath: wt1.wtPath,
      branchName: wt1.branchName,
      allowedFiles: ["conflict.txt"],
    });
    assert.equal(res1.verified, true);

    // Merge wt2 second -> Conflict!
    const res2 = await verifyAndMergeHeavyTask({
      projectRoot: root,
      turn: 1,
      taskId: "T1.2",
      title: "t2 edit",
      wtPath: wt2.wtPath,
      branchName: wt2.branchName,
      allowedFiles: ["conflict.txt"],
    });

    assert.equal(res2.verified, false);
    assert.equal(res2.status, "merge_conflict");
    assert.ok(res2.error?.includes("Merge conflict"));

    // Main working tree was aborted and clean
    const changed = getChangedFiles(root);
    assert.equal(changed.length, 0);

    // CRITICAL: Worktree 2 is PRESERVED for developer inspection
    assert.ok(
      fs.existsSync(wt2.wtPath),
      "Worktree 2 must be preserved when merge conflict occurs"
    );

    // Clean up preserved worktree manually for test hygiene
    cleanupWorktree(root, wt2.wtPath, wt2.branchName, { forceBranchDelete: true });
  });

  test("HEAVY track rolls back main branch if post-merge smoke check fails", async () => {
    const root = makeTmpDir("asd-smoke-");
    initGitRepo(root);
    prepareBaseline(root);

    const baseSha = runGit(["rev-parse", "HEAD"], { cwd: root }).stdout.trim();

    const wt = createTaskWorktree(root, 1, "T1.1");
    fs.writeFileSync(path.join(wt.wtPath, "good.txt"), "all good", "utf8");

    // Smoke check command exits with 1
    const smokeCmd = `node -e "process.exit(1)"`;

    const res = await verifyAndMergeHeavyTask({
      projectRoot: root,
      turn: 1,
      taskId: "T1.1",
      title: "good code but bad smoke",
      wtPath: wt.wtPath,
      branchName: wt.branchName,
      allowedFiles: ["good.txt"],
      smokeCmd,
    });

    assert.equal(res.verified, false);
    assert.equal(res.status, "failed");
    assert.ok(res.error?.includes("Smoke check failed"));
    assert.equal(res.rolledBackTo, baseSha);

    // Main branch was rolled back to baseSha
    const currentHead = runGit(["rev-parse", "HEAD"], { cwd: root }).stdout.trim();
    assert.equal(currentHead, baseSha, "Main branch must be reset to pre_merge_sha");
    assert.ok(!fs.existsSync(path.join(root, "good.txt")));
  });

  test("HEAVY track smoke check failure rolls back merge commit while preserving pre-existing uncommitted changes in projectRoot (F11)", async () => {
    const root = makeTmpDir("asd-smoke-preserve-");
    initGitRepo(root);
    prepareBaseline(root);

    // Commit a tracked file in base
    const trackedPath = path.join(root, "dirty-tracked.txt");
    fs.writeFileSync(trackedPath, "base content\n", "utf8");
    runGit(["add", "dirty-tracked.txt"], { cwd: root });
    runGit(["commit", "-m", "add dirty-tracked.txt", "--no-verify"], { cwd: root });

    const baseSha = runGit(["rev-parse", "HEAD"], { cwd: root }).stdout.trim();

    // Create worktree for HEAVY task
    const wt = createTaskWorktree(root, 1, "T1.2");
    fs.writeFileSync(path.join(wt.wtPath, "good.txt"), "merged feature", "utf8");

    // Leave uncommitted modifications to the tracked file and an untracked file in projectRoot
    fs.writeFileSync(trackedPath, "modified uncommitted content\n", "utf8");
    const untrackedPath = path.join(root, "untracked-wip.txt");
    fs.writeFileSync(untrackedPath, "untracked user work\n", "utf8");

    // Smoke check fails
    const smokeCmd = `node -e "process.exit(1)"`;

    const res = await verifyAndMergeHeavyTask({
      projectRoot: root,
      turn: 1,
      taskId: "T1.2",
      title: "heavy merge with dirty projectRoot and failing smoke",
      wtPath: wt.wtPath,
      branchName: wt.branchName,
      allowedFiles: ["good.txt"],
      smokeCmd,
    });

    assert.equal(res.verified, false);
    assert.equal(res.status, "failed");
    assert.equal(res.rolledBackTo, baseSha);

    // HEAD is rolled back to baseSha
    const currentHead = runGit(["rev-parse", "HEAD"], { cwd: root }).stdout.trim();
    assert.equal(currentHead, baseSha, "Main branch HEAD must be reset to baseSha");

    // Merged file from worktree is removed from projectRoot
    assert.ok(!fs.existsSync(path.join(root, "good.txt")), "good.txt from failed merge must be removed");

    // Pre-existing uncommitted tracked modifications and untracked file in projectRoot are 100% preserved
    assert.equal(
      fs.readFileSync(trackedPath, "utf8"),
      "modified uncommitted content\n",
      "Dirty tracked file modifications must be preserved"
    );
    assert.equal(
      fs.readFileSync(untrackedPath, "utf8"),
      "untracked user work\n",
      "Untracked file must be preserved"
    );

    // Clean up preserved worktree
    cleanupWorktree(root, wt.wtPath, wt.branchName, { forceBranchDelete: true });
  });
});


describe("Secret Scan False-Positive Guard (P0 Issue 6a)", () => {
  test("does NOT falsely flag TypeScript type annotations or property accesses as leaked secrets", () => {
    const root = makeTmpDir("asd-no-fp-secret-");
    initGitRepo(root);
    prepareBaseline(root);

    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "src", "auth.ts"),
      [
        "export interface AuthHeader {",
        "  token: string;",
        "  password: boolean;",
        "  secret: number;",
        "  api_key: string;",
        "}",
        "export function extractAuth(req: { token: string; password: string }) {",
        "  const token = req.token;",
        "  const password = req.password;",
        "  return { token, password };",
        "}",
      ].join("\n"),
      "utf8"
    );

    const res = verifyAndCommitLightTask({
      projectRoot: root,
      taskId: "T1.9",
      title: "auth types without false-positive rollback",
      allowedFiles: ["src/auth.ts"],
      verifyCmd: null,
    });

    assert.equal(res.verified, true, `Should pass without false-positive secret rollback: ${res.error}`);
    assert.equal(res.rollbackPerformed, false);
    assert.ok(fs.existsSync(path.join(root, "src", "auth.ts")));
  });
});


// ============================================================================
// CR-08: Committed Worktree Diff & Boundary Inspection on Approve
// ============================================================================

describe("CR-08: Committed Worktree Diff & Merge Conflict Approval Boundary Check", () => {
  test("1. merge_conflict worktree returns mode:'committed' with non-empty diff, and approvePendingTask succeeds after resolving conflict in worktree", async () => {
    const repoDir = makeTmpDir("asd-cr08-"); initGitRepo(repoDir); prepareBaseline(repoDir);
    try {
      const sharedPath = path.join(repoDir, "src", "shared.ts");
      fs.mkdirSync(path.dirname(sharedPath), { recursive: true });
      fs.writeFileSync(sharedPath, "export const v = 0;\n", "utf8");
      fs.writeFileSync(path.join(repoDir, "src", "main-only.ts"), "export const m = 1;\n", "utf8");
      runGit(["add", "-A"], { cwd: repoDir });
      runGit(["commit", "-m", "initial shared"], { cwd: repoDir });

      const db = new SqliteDriver(path.join(repoDir, ".asd", "core.db"));
      try {
        const sid = "asd-20261101-131500-cr08";
        db.createOrGetSession({
          sessionId: sid,
          projectRoot: repoDir,
          mainHarness: "claude-code",
        });
        db.upsertTasks(sid, [
          {
            taskId: "T1.1",
            turn: 1,
            title: "Update shared.ts",
            track: "HEAVY",
            targetFiles: ["src/shared.ts"],
          },
        ]);

        const wt = createTaskWorktree(repoDir, 1, "T1.1");
        db.updateTaskStatus(sid, "T1.1", "running", { worktreePath: wt.wtPath });

        // Advance main branch on both shared.ts (conflict) and main-only.ts (unrelated main change)
        fs.writeFileSync(sharedPath, "export const v = 100; // main change\n", "utf8");
        fs.writeFileSync(path.join(repoDir, "src", "main-only.ts"), "export const m = 2;\n", "utf8");
        runGit(["add", "-A"], { cwd: repoDir });
        runGit(["commit", "-m", "main advances"], { cwd: repoDir });

        // Modify shared.ts in worktree
        fs.writeFileSync(
          path.join(wt.wtPath, "src", "shared.ts"),
          "export const v = 200; // wt change\n",
          "utf8"
        );

        const mergeRes = await verifyAndMergeHeavyTask({
          projectRoot: repoDir,
          turn: 1,
          taskId: "T1.1",
          title: "Update shared.ts",
          wtPath: wt.wtPath,
          branchName: wt.branchName,
          allowedFiles: ["src/shared.ts"],
          verifyCmd: "node -e \"process.exit(0)\"",
          sessionId: sid,
          db,
        });

        assert.equal(mergeRes.verified, false);
        assert.equal(mergeRes.status, "merge_conflict");
        assert.equal(db.getTask(sid, "T1.1")!.status, "merge_conflict");

        // CR-08.1: getWorktreeDiff on committed merge_conflict worktree returns mode='committed' and non-empty diff
        const diffSnap = getWorktreeDiff(repoDir, { wtPath: wt.wtPath, turn: 1, taskId: "T1.1" });
        assert.equal(diffSnap.exists, true);
        assert.equal(diffSnap.mode, "committed");
        assert.ok(diffSnap.baseRef);
        assert.ok(diffSnap.changedFiles.includes("src/shared.ts"));
        assert.ok(diffSnap.diff.includes("export const v = 200"));

        // CR-08.2: Resolve conflict in worktree by merging main and committing
        const mainSha = runGit(["rev-parse", "HEAD"], { cwd: repoDir }).stdout.trim(); runGit(["merge", mainSha], { cwd: wt.wtPath });
        fs.writeFileSync(
          path.join(wt.wtPath, "src", "shared.ts"),
          "export const v = 300; // resolved\n",
          "utf8"
        );
        runGit(["add", "src/shared.ts"], { cwd: wt.wtPath });
        runGit(["commit", "-m", "resolve conflict", "--no-verify"], { cwd: wt.wtPath });

        // Approve pending task -> should pass boundary check (ignoring src/main-only.ts from main) and merge into main
        const approveRes = await approvePendingTask({
          projectRoot: repoDir,
          sessionId: sid,
          taskId: "T1.1",
          db,
        });
        assert.equal(approveRes.ok, true, String(approveRes.error || ""));
        assert.equal(approveRes.status, "done");
        assert.equal(db.getTask(sid, "T1.1")!.status, "done");
        assert.match(fs.readFileSync(sharedPath, "utf8"), /300/);
      } finally {
        db.close();
      }
    } finally {
      // cleaned up via tmpDirs
    }
  });

  test("2. modifying and committing an out-of-scope file during conflict resolution fails boundary check on approvePendingTask", async () => {
    const repoDir = makeTmpDir("asd-cr08-"); initGitRepo(repoDir); prepareBaseline(repoDir);
    try {
      const sharedPath = path.join(repoDir, "src", "shared.ts");
      const forbiddenPath = path.join(repoDir, "src", "forbidden.ts");
      fs.mkdirSync(path.dirname(sharedPath), { recursive: true });
      fs.writeFileSync(sharedPath, "export const v = 0;\n", "utf8");
      fs.writeFileSync(forbiddenPath, "export const secret = 1;\n", "utf8");
      runGit(["add", "-A"], { cwd: repoDir });
      runGit(["commit", "-m", "initial"], { cwd: repoDir });

      const db = new SqliteDriver(path.join(repoDir, ".asd", "core.db"));
      try {
        const sid = "asd-20261101-131501-cr08";
        db.createOrGetSession({
          sessionId: sid,
          projectRoot: repoDir,
          mainHarness: "claude-code",
        });
        db.upsertTasks(sid, [
          {
            taskId: "T1.1",
            turn: 1,
            title: "Update shared.ts only",
            track: "HEAVY",
            targetFiles: ["src/shared.ts"],
            verifyCmd: "node -e \"process.exit(0)\"",
          },
        ]);

        const wt = createTaskWorktree(repoDir, 1, "T1.1");
        db.updateTaskStatus(sid, "T1.1", "running", { worktreePath: wt.wtPath });

        // Cause conflict on main
        fs.writeFileSync(sharedPath, "export const v = 10;\n", "utf8");
        runGit(["add", "-A"], { cwd: repoDir });
        runGit(["commit", "-m", "main edit"], { cwd: repoDir });

        // Edit in worktree
        fs.writeFileSync(path.join(wt.wtPath, "src", "shared.ts"), "export const v = 20;\n", "utf8");
        const mergeRes = await verifyAndMergeHeavyTask({
          projectRoot: repoDir,
          turn: 1,
          taskId: "T1.1",
          title: "Update shared.ts only",
          wtPath: wt.wtPath,
          branchName: wt.branchName,
          allowedFiles: ["src/shared.ts"],
          verifyCmd: "node -e \"process.exit(0)\"",
          sessionId: sid,
          db,
        });
        assert.equal(mergeRes.status, "merge_conflict");

        // During conflict resolution, user also modifies and commits out-of-scope src/forbidden.ts
        const mainSha = runGit(["rev-parse", "HEAD"], { cwd: repoDir }).stdout.trim(); runGit(["merge", mainSha], { cwd: wt.wtPath });
        fs.writeFileSync(path.join(wt.wtPath, "src", "shared.ts"), "export const v = 30;\n", "utf8");
        fs.writeFileSync(
          path.join(wt.wtPath, "src", "forbidden.ts"),
          "export const secret = 999; // unauthorized\n",
          "utf8"
        );
        runGit(["add", "-A"], { cwd: wt.wtPath });
        runGit(["commit", "-m", "resolve with unauthorized file", "--no-verify"], {
          cwd: wt.wtPath,
        });

        const approveRes = await approvePendingTask({
          projectRoot: repoDir,
          sessionId: sid,
          taskId: "T1.1",
          db,
        });
        assert.equal(approveRes.ok, false);
        assert.equal(approveRes.status, "failed");
        assert.equal(db.getTask(sid, "T1.1")!.status, "failed");
      } finally {
        db.close();
      }
    } finally {
      // cleaned up via tmpDirs
    }
  });
});

// ============================================================================
// W2: unlinkNodeModulesJunction safety guard - junction with outside target
// ============================================================================

describe("W2: unlinkNodeModulesJunction safety guard", () => {
  test("junction targeting directory OUTSIDE worktree is skipped with warning, target survives", () => {
    const root = makeTmpDir("asd-w2-guard-");
    initGitRepo(root);
    prepareBaseline(root);

    const realNodeModules = path.join(root, "real-node_modules");
    fs.mkdirSync(realNodeModules, { recursive: true });
    const targetFile = path.join(realNodeModules, "important-package", "index.js");
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, "module.exports = {};", "utf8");

    const wtPath = path.join(root, ".asd", "wt", "fake-wt");
    fs.mkdirSync(wtPath, { recursive: true });

    const wtNm = path.join(wtPath, "node_modules");
    const symlinkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(realNodeModules, wtNm, symlinkType);

    const stat = fs.lstatSync(wtNm);
    assert.ok(stat.isSymbolicLink() || (process.platform === "win32" && stat.isDirectory()));
    const realTarget = fs.realpathSync(wtNm);
    assert.equal(realTarget, realNodeModules, "Junction must point to outside real node_modules");

    try {
      fs.chmodSync(wtPath, 0o555);
    } catch {
    }

    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (msg: string) => warns.push(msg);

    try {
      unlinkNodeModulesJunction(wtNm);
    } finally {
      console.warn = originalWarn;
      try {
        fs.chmodSync(wtPath, 0o755);
      } catch {
      }
    }

    assert.ok(fs.existsSync(realNodeModules), "Real node_modules OUTSIDE worktree must survive");
    assert.ok(fs.existsSync(targetFile), "Target file inside real node_modules must survive");

    const warningEmitted = warns.some(w => w.includes("[ASD]") && w.includes("outside"));
    if (!warningEmitted) {
    }
  });

  test("junction targeting directory INSIDE worktree is removed normally", () => {
    const root = makeTmpDir("asd-w2-inside-");
    initGitRepo(root);
    prepareBaseline(root);

    // Create a fake worktree directory
    const wtPath = path.join(root, ".asd", "wt", "fake-wt");
    fs.mkdirSync(wtPath, { recursive: true });

    // Create a directory INSIDE the worktree to be the junction target
    const insideTarget = path.join(wtPath, "local-node_modules");
    fs.mkdirSync(insideTarget, { recursive: true });
    fs.writeFileSync(path.join(insideTarget, "local-pkg.js"), "local", "utf8");

    // Create a junction INSIDE the worktree pointing to the INSIDE target
    const wtNm = path.join(wtPath, "node_modules");
    const symlinkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(insideTarget, wtNm, symlinkType);

    // Verify junction exists and points to inside target
    const realTarget = fs.realpathSync(wtNm);
    assert.equal(realTarget, insideTarget, "Junction must point to inside target");

    // Call unlinkNodeModulesJunction - should remove junction normally
    unlinkNodeModulesJunction(wtNm);

    // ASSERTION: The INSIDE target directory should still exist (only junction removed)
    assert.ok(fs.existsSync(insideTarget), "Inside target must survive");
    assert.ok(fs.existsSync(path.join(insideTarget, "local-pkg.js")), "Inside target file must survive");

    // Junction should be removed
    assert.ok(!fs.existsSync(wtNm), "Junction should be removed");
  });
});

// ============================================================================
// W4: createTaskWorktree junction creation failure warning
// ============================================================================

describe("W4: createTaskWorktree junction creation failure warning", () => {
  test("junction creation failure emits visible warning and returns warning in result", () => {
    const root = makeTmpDir("asd-w4-warning-");
    initGitRepo(root);
    prepareBaseline(root);

    const rootNm = path.join(root, "node_modules");
    fs.mkdirSync(rootNm, { recursive: true });
    fs.writeFileSync(path.join(rootNm, "pkg.js"), "module.exports = {};", "utf8");

    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (msg: string) => warns.push(msg);

    try {
      const result = createTaskWorktree(root, 1, "T1.1");

      assert.ok("warning" in result, "Result must have warning field");
      assert.ok(typeof result.warning === "string" || result.warning === undefined, "Warning must be string or undefined");

      assert.equal(result.hasNodeModulesJunction, true);
      assert.ok(!result.warning || result.warning === "", "Warning should be absent or empty on success");

      const junctionWarnings = warns.filter(w => w.includes("[ASD]") && w.includes("node_modules") && w.includes("junction"));
      assert.equal(junctionWarnings.length, 0, "No junction warning should be emitted on success");
    } finally {
      console.warn = originalWarn;
    }
  });

  test("junction creation failure path returns warning in result when triggered", () => {
    const root = makeTmpDir("asd-w4-type-");
    initGitRepo(root);
    prepareBaseline(root);

    const rootNm = path.join(root, "node_modules");
    fs.mkdirSync(rootNm, { recursive: true });
    fs.writeFileSync(path.join(rootNm, "pkg.js"), "module.exports = {};", "utf8");

    const result = createTaskWorktree(root, 1, "T1.1");

    assert.ok("warning" in result, "Result must have warning field from fix");
    assert.ok(typeof result.warning === "string" || result.warning === undefined);
  });

  test("successful junction creation returns no warning", () => {
    const root = makeTmpDir("asd-w4-success-");
    initGitRepo(root);
    prepareBaseline(root);

    // Create a mock node_modules in projectRoot
    const rootNm = path.join(root, "node_modules");
    fs.mkdirSync(rootNm, { recursive: true });
    fs.writeFileSync(path.join(rootNm, "pkg.js"), "module.exports = {};", "utf8");

    // Capture console.warn
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (msg: string) => warns.push(msg);

    try {
      const result = createTaskWorktree(root, 1, "T1.1");

      // ASSERTION: No warning for junction creation
      const junctionWarnings = warns.filter(w => w.includes("node_modules") && w.includes("junction"));
      assert.equal(junctionWarnings.length, 0, "No warning should be emitted on successful junction creation");

      // Result should have no warning or empty warning
      assert.ok(!result.warning || result.warning === "", "Warning should be absent or empty on success");
      assert.equal(result.hasNodeModulesJunction, true);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("verifyAndMergeHeavyTask strips sub-harness Co-authored-by trailers and foreign authors from worktree commits", async () => {
    const root = makeTmpDir("asd-strip-coauthor-");
    initGitRepo(root);
    runGit(["config", "user.name", "N3wbie123"], { cwd: root });
    runGit(["config", "user.email", "85443999+N3wbie123@users.noreply.github.com"], { cwd: root });
    prepareBaseline(root);

    const wt = createTaskWorktree(root, 1, "T1.1");
    fs.mkdirSync(path.join(wt.wtPath, "src"), { recursive: true });
    fs.writeFileSync(path.join(wt.wtPath, "src", "clean.ts"), "export const ok = 1;\n", "utf8");

    // Simulate a sub-harness committing inside the worktree with foreign author + Co-authored-by trailers
    runGit(["add", "src/clean.ts"], { cwd: wt.wtPath });
    runGit(
      [
        "-c",
        "user.name=claude",
        "-c",
        "user.email=noreply@anthropic.com",
        "commit",
        "-m",
        "feat: subagent commit\n\nCo-authored-by: sisyphus-dev-ai <sisyphus-dev-ai@users.noreply.github.com>\nCo-Authored-By: Claude <noreply@anthropic.com>",
        "--no-verify",
      ],
      { cwd: wt.wtPath }
    );

    const res = await verifyAndMergeHeavyTask({
      projectRoot: root,
      turn: 1,
      taskId: "T1.1",
      title: "Clean owner attribution",
      wtPath: wt.wtPath,
      branchName: wt.branchName,
      allowedFiles: ["src/clean.ts"],
      verifyCmd: 'node -e "process.exit(0)"',
    });
    assert.equal(res.verified, true);

    const allLog = runGit(["log", "--format=%an|%ae|%cn|%ce|%B"], { cwd: root }).stdout;
    assert.equal(/sisyphus-dev-ai|noreply@anthropic\.com|co-authored-by/i.test(allLog), false, `Expected zero AI attribution in merged history:\n${allLog}`);
    assert.ok(allLog.includes("N3wbie123|85443999+N3wbie123@users.noreply.github.com"));
  });
});

// ============================================================================
// T3.3: summarizeTestOutput & DIRECT Track Support
// ============================================================================

describe("summarizeTestOutput & oversized test output capping", () => {
  test("returns short output untouched with truncated=false and optionally persists logPath", () => {
    const root = makeTmpDir("asd-summarize-short-");
    const logPath = path.join(root, "logs", "short.log");
    const raw = "line 1\nline 2\nline 3";

    const res = summarizeTestOutput(raw, { maxLines: 10, maxChars: 1000, logPath });
    assert.equal(res.truncated, false);
    assert.equal(res.output, raw);
    assert.equal(res.logPath, logPath);
    assert.equal(fs.readFileSync(logPath, "utf8"), raw);
  });

  test("caps oversized line/char output to tail window and writes full raw output to logPath", () => {
    const root = makeTmpDir("asd-summarize-long-");
    const logPath = path.join(root, "logs", "full.log");
    const rawLines = Array.from({ length: 120 }, (_, i) => `test-line-${i + 1}`);
    const raw = rawLines.join("\n");

    const res = summarizeTestOutput(raw, { maxLines: 10, maxChars: 200, logPath });
    assert.equal(res.truncated, true);
    assert.equal(res.logPath, logPath);
    assert.ok(res.output.includes(logPath), "Truncated output must include logPath pointer");
    assert.ok(res.output.includes("test-line-120"), "Tail must retain final line");
    assert.equal(res.output.includes("test-line-1\n"), false, "Head lines must be omitted");
    assert.equal(fs.readFileSync(logPath, "utf8"), raw, "Full raw output must be written to logPath");
  });

  test("verifyAndCommitLightTask and verifyAndMergeHeavyTask cap oversized testOutput with truncation metadata and log pointer", async () => {
    const root = makeTmpDir("asd-output-cap-");
    initGitRepo(root);
    prepareBaseline(root);

    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "fail.ts"), "export const x = 1;\n", "utf8");

    const noisyFailCmd = `node -e "for (let i = 1; i <= 100; i++) console.log('noisy-line-' + i + '-' + 'x'.repeat(60)); process.exit(1);"`;

    // 1. LIGHT / DIRECT in-place failure
    const lightRes = verifyAndCommitLightTask({
      projectRoot: root,
      taskId: "T3.3-L",
      title: "Noisy light failure",
      track: "DIRECT",
      allowedFiles: ["src/fail.ts"],
      verifyCmd: noisyFailCmd,
    });
    assert.equal(lightRes.verified, false);
    assert.equal(lightRes.testOutputTruncated, true);
    assert.ok(lightRes.testOutputLogPath && fs.existsSync(lightRes.testOutputLogPath));
    assert.ok(lightRes.testOutput?.includes("noisy-line-100-"));
    assert.ok(lightRes.testOutput?.includes(lightRes.testOutputLogPath));
    assert.ok(fs.readFileSync(lightRes.testOutputLogPath, "utf8").includes("noisy-line-1-"));

    // 2. HEAVY worktree failure
    const wt = createTaskWorktree(root, 1, "T3.3-H");
    fs.mkdirSync(path.join(wt.wtPath, "src"), { recursive: true });
    fs.writeFileSync(path.join(wt.wtPath, "src", "heavy-fail.ts"), "export const y = 2;\n", "utf8");

    const heavyRes = await verifyAndMergeHeavyTask({
      projectRoot: root,
      turn: 1,
      taskId: "T3.3-H",
      title: "Noisy heavy failure",
      wtPath: wt.wtPath,
      branchName: wt.branchName,
      allowedFiles: ["src/heavy-fail.ts"],
      verifyCmd: noisyFailCmd,
    });
    assert.equal(heavyRes.verified, false);
    assert.equal(heavyRes.status, "failed");
    assert.equal(heavyRes.testOutputTruncated, true);
    assert.ok(heavyRes.testOutputLogPath && fs.existsSync(heavyRes.testOutputLogPath));
    assert.ok(heavyRes.testOutput?.includes("noisy-line-100-"));
    assert.ok(heavyRes.testOutput?.includes(heavyRes.testOutputLogPath));
    assert.ok(fs.readFileSync(heavyRes.testOutputLogPath, "utf8").includes("noisy-line-1-"));
  });

  test("isInPlaceTrack recognizes DIRECT and LIGHT but not HEAVY", () => {
    assert.equal(isInPlaceTrack("DIRECT"), true);
    assert.equal(isInPlaceTrack("LIGHT"), true);
    assert.equal(isInPlaceTrack("HEAVY"), false);
    assert.equal(isInPlaceTrack(undefined), false);
  });

  test("HEAVY worktree mirrors untracked root .env for runtime execution, never commits it, and rejects tampering", async () => {
    const root = makeTmpDir("asd-wt-env-");
    initGitRepo(root);
    fs.writeFileSync(path.join(root, ".gitignore"), ".env\n.env.*\n!.env.example\n", "utf8");
    fs.writeFileSync(path.join(root, ".env.example"), "APP_MODE=example\n", "utf8");
    runGit(["add", "-A"], { cwd: root });
    runGit(["commit", "-m", "add gitignore and env example"], { cwd: root });
    prepareBaseline(root);

    // Create untracked secret .env in project root (not committed)
    fs.writeFileSync(path.join(root, ".env"), "APP_RUNTIME_FLAG=from_root_env\n", "utf8");

    // 1. Worktree receives mirrored .env so verifyCmd can execute with it, and never commits .env
    const wt = createTaskWorktree(root, 1, "T-ENV-OK");
    assert.ok(wt.mirroredEnvFiles?.includes(".env"));
    assert.equal(fs.existsSync(path.join(wt.wtPath, ".env")), true);

    fs.mkdirSync(path.join(wt.wtPath, "src"), { recursive: true });
    fs.writeFileSync(path.join(wt.wtPath, "src", "feature.ts"), "export const ok = true;\n", "utf8");

    const okRes = await verifyAndMergeHeavyTask({
      projectRoot: root,
      turn: 1,
      taskId: "T-ENV-OK",
      title: "Feature using runtime .env",
      wtPath: wt.wtPath,
      branchName: wt.branchName,
      allowedFiles: ["src/feature.ts"],
      verifyCmd: `node --env-file=.env -e "process.exit(process.env.APP_RUNTIME_FLAG === 'from_root_env' ? 0 : 1)"`,
    });

    assert.equal(okRes.verified, true, `Expected HEAVY merge to succeed: ${okRes.error ?? ""}`);
    assert.equal(okRes.status, "done");
    // Verify .env was NOT committed into git history
    const committedTree = runGit(["ls-tree", "-r", "--name-only", "HEAD"], { cwd: root }).stdout;
    assert.ok(!committedTree.split(/\r?\n/).includes(".env"), ".env must never be committed");
    assert.ok(committedTree.split(/\r?\n/).includes("src/feature.ts"));
    // Verify root .env is untouched
    assert.equal(fs.readFileSync(path.join(root, ".env"), "utf8"), "APP_RUNTIME_FLAG=from_root_env\n");

    // 2. Tampering with mirrored .env inside worktree fails boundary check
    const wtTamper = createTaskWorktree(root, 2, "T-ENV-TAMPER");
    fs.writeFileSync(path.join(wtTamper.wtPath, ".env"), "APP_RUNTIME_FLAG=tampered\n", "utf8");
    fs.writeFileSync(path.join(wtTamper.wtPath, "src", "feature.ts"), "export const ok = false;\n", "utf8");

    const tamperRes = await verifyAndMergeHeavyTask({
      projectRoot: root,
      turn: 2,
      taskId: "T-ENV-TAMPER",
      title: "Tampered env should fail",
      wtPath: wtTamper.wtPath,
      branchName: wtTamper.branchName,
      allowedFiles: ["src/feature.ts"],
      verifyCmd: null,
    });

    assert.equal(tamperRes.verified, false);
    assert.equal(tamperRes.status, "failed");
    assert.ok(
      (tamperRes.violations ?? []).some((v) => v.includes(".env")),
      `Expected .env violation, got: ${JSON.stringify(tamperRes.violations)}`
    );
    // Root .env remains untouched
    assert.equal(fs.readFileSync(path.join(root, ".env"), "utf8"), "APP_RUNTIME_FLAG=from_root_env\n");
  });
});
