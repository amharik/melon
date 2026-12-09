import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDocIndex } from "../server/docs.mjs";

test("doc index lists Markdown docs and reads their titles", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "melon-docs-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "ARCHITECTURE.md"), "# Architecture\n\nBody.\n");
  await fs.writeFile(path.join(dir, "ARCHITECTURE-REVIEW.md"), "# Architecture review\n\nFindings.\n");
  await fs.writeFile(path.join(dir, "notes.txt"), "not a doc");

  const index = createDocIndex({ root: dir });
  const docs = index.list();
  const names = docs.map((doc) => doc.name).sort();
  assert.deepEqual(names, ["ARCHITECTURE-REVIEW.md", "ARCHITECTURE.md"]);
  assert.equal(docs.length, 2);
  assert.ok(docs.every((doc) => doc.bytes > 0 && doc.title));

  const doc = index.read("ARCHITECTURE-REVIEW.md");
  assert.equal(doc.title, "Architecture review");
  assert.match(doc.text, /Findings\./);
});

test("doc reader rejects traversal, non-Markdown names and symlinks", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "melon-docs-safe-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "MILESTONES.md"), "# Milestones\n");
  await fs.writeFile(path.join(dir, "secret.md"), "# Secret\n");
  await fs.symlink(path.join(dir, "secret.md"), path.join(dir, "LINKED.md"));

  const index = createDocIndex({ root: dir });
  assert.equal(index.read("../package.json"), null);
  assert.equal(index.read("/etc/passwd"), null);
  assert.equal(index.read("notes.txt"), null);
  assert.equal(index.read("LINKED.md"), null);
  assert.equal(index.read(""), null);

  // The symlink is a real file but not exposed by name or by listing.
  assert.ok(!index.list().some((doc) => doc.name === "LINKED.md"));
  assert.match(index.read("MILESTONES.md").text, /Milestones/);
});

test("doc index tolerates a missing directory", () => {
  const index = createDocIndex({ root: path.join(os.tmpdir(), "melon-docs-absent", String(Date.now())) });
  assert.deepEqual(index.list(), []);
  assert.equal(index.read("README.md"), null);
});
