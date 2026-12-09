import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCoworkHarness, validateCoworkInput } from "../server/cowork.mjs";
import { createWorktreeManager } from "../server/worktrees.mjs";

async function initRepo(repo) {
  execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  await fs.writeFile(path.join(repo, ".gitignore"), ".melon/\n");
  execFileSync("git", ["-C", repo, "add", ".gitignore"]);
  execFileSync("git", ["-C", repo, "commit", "-m", "init"], { stdio: "ignore" });
}

async function waitForTask(harness, id, predicate, timeout = 5000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const task = await harness.get(id);
    if (predicate(task)) return task;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for co-work task");
}

test("co-work input validation rejects traversal, binary and oversized inputs", () => {
  assert.throws(() => validateCoworkInput({ prompt: " " }), /prompt is required/);
  assert.throws(
    () => validateCoworkInput({ prompt: "task", attachments: [{ name: "../secret", content: "x" }] }),
    /safe relative|traversal/,
  );
  assert.throws(
    () => validateCoworkInput({ prompt: "task", attachments: [{ name: "bad.txt", content: "\u0000" }] }),
    /not a text file/,
  );
  assert.throws(
    () =>
      validateCoworkInput({
        prompt: "task",
        attachments: [{ name: "large.txt", content: "x".repeat(256 * 1024 + 1) }],
      }),
    /256 KiB/,
  );
  assert.deepEqual(
    validateCoworkInput({
      prompt: "  fix it  ",
      attachments: [{ name: "notes/spec.md", content: "requirements" }],
    }),
    {
      prompt: "fix it",
      attachments: [{ name: "notes/spec.md", content: "requirements", bytes: 12 }],
    },
  );
});

test("co-work creates a task worktree, stages inputs, reviews changes and exports artifacts", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "melon-cowork-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  await fs.mkdir(repo);
  await initRepo(repo);
  const worktrees = createWorktreeManager({ root: path.join(dir, "worktrees"), repo });
  const events = [];
  const calls = [];
  const runner = {
    async run({ prompt, cwd, onChunk }) {
      calls.push({ prompt, cwd });
      onChunk(calls.length === 1 ? "Implementing." : "No blocking issues.");
      if (calls.length === 1) {
        await fs.writeFile(path.join(cwd, "feature.js"), "export const ready = true;\n");
        return "Added feature.";
      }
      return "No blocking issues found. The changed file is covered by the task.";
    },
  };
  const harness = createCoworkHarness({
    worktrees,
    runner,
    artifactRoot: path.join(dir, "artifacts"),
    emit: (event) => events.push(event),
    idFactory: () => "cowork_0123456789abcdef",
  });

  const started = await harness.start({
    prompt: "Add a feature module",
    attachments: [{ name: "spec/requirements.md", content: "Use an exported boolean." }],
  });
  assert.equal(started.status, "queued");
  const done = await waitForTask(
    harness,
    started.id,
    (task) => task && ["done", "error", "cancelled"].includes(task.status),
  );

  assert.equal(done.status, "done");
  assert.equal(done.workspace.name, "task-0123456789abcdef");
  assert.deepEqual(done.changedFiles, ["feature.js"]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cwd, calls[1].cwd);
  assert.match(calls[0].prompt, /Add a feature module/);
  assert.match(calls[0].prompt, /\.melon\/cowork-inputs/);
  assert.match(calls[1].prompt, /Do not edit files/);
  assert.equal(
    await fs.readFile(
      path.join(calls[0].cwd, ".melon", "cowork-inputs", started.id, "spec", "requirements.md"),
      "utf8",
    ),
    "Use an exported boolean.",
  );
  assert.ok(events.some((event) => event.type === "cowork.progress" && event.task.phase === "implement"));
  assert.ok(events.some((event) => event.type === "cowork.output" && event.phase === "review"));
  assert.ok(events.some((event) => event.type === "cowork.artifacts" && event.artifacts.length === 3));
  assert.ok(events.some((event) => event.type === "cowork.completed" && event.task.status === "done"));
  const patch = await harness.readArtifact(started.id, "patch.diff");
  const review = await harness.readArtifact(started.id, "review.md");
  const summary = await harness.readArtifact(started.id, "summary.json");
  assert.match(patch.content.toString(), /feature\.js/);
  assert.match(review.content.toString(), /No blocking issues/);
  assert.deepEqual(JSON.parse(summary.content.toString()).changedFiles, ["feature.js"]);
  assert.equal(await harness.readArtifact(started.id, "../../outside"), null);
});

test("co-work cancellation aborts the active agent and records a terminal cancelled status", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "melon-cowork-cancel-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  await fs.mkdir(repo);
  await initRepo(repo);
  const worktrees = createWorktreeManager({ root: path.join(dir, "worktrees"), repo });
  let entered;
  const running = new Promise((resolve) => {
    entered = resolve;
  });
  const runner = {
    run({ signal }) {
      return new Promise((_, reject) => {
        entered();
        signal.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          {
            once: true,
          },
        );
      });
    },
  };
  const harness = createCoworkHarness({
    worktrees,
    runner,
    artifactRoot: path.join(dir, "artifacts"),
    idFactory: () => "cowork_fedcba9876543210",
  });
  const started = await harness.start({ prompt: "Long running task" });
  await running;
  assert.equal(harness.cancel(started.id), true);
  const cancelled = await waitForTask(harness, started.id, (task) => task?.status === "cancelled");
  assert.equal(cancelled.phase, "cancelled");
  assert.equal(harness.cancel(started.id), false);
});
