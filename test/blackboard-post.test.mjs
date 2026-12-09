import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "blackboard-post-token";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, timeout = 6000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      if (await fn()) return;
    } catch {}
    await sleep(40);
  }
  throw new Error("timed out waiting for hub");
}

test("POST /api/blackboard stores a channel board over HTTP", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "melon-bb-post-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server/hub.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      MELON_TOKEN: TOKEN,
      OPENCODE_URL: "http://127.0.0.1:1",
      MELON_SANDBOX: "off",
      MELON_WORKTREE_ROOT: path.join(dir, "worktrees"),
      MELON_MESSAGES_DB: path.join(dir, "messages.db"),
      MELON_BLACKBOARD: path.join(dir, "blackboard.md"),
      MELON_TELEMETRY_LOG: path.join(dir, "telemetry.jsonl"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGTERM"));

  await waitFor(async () => (await fetch(`${base}/api/health`)).ok);

  const saved = await fetch(`${base}/api/blackboard`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ channel: "architecture", topic: "Auth design", round: 2 }),
  });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.equal(savedBody.blackboard.channelId, "architecture");
  assert.equal(savedBody.blackboard.topic, "Auth design");

  const read = await (await fetch(`${base}/api/blackboard?channel=architecture`)).json();
  assert.equal(read.blackboard.round, 2);

  const wrongType = await fetch(`${base}/api/blackboard`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify({ channel: "architecture" }),
  });
  assert.equal(wrongType.status, 415);
});
