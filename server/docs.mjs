// Read-only access to the repository docs/ folder for the canvas doc viewer.
//
// Only top-level Markdown files whose names match NAME_RE are exposed, so a
// request cannot escape the directory or read an arbitrary file. This is a
// local convenience view: it grants nothing the local user cannot already read.

import fs from "node:fs";
import path from "node:path";

const MAX_DOC_BYTES = 512 * 1024;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.md$/;

function titleOf(text, fallback) {
  for (const line of String(text || "")
    .split("\n")
    .slice(0, 40)) {
    const match = line.match(/^#\s+(.+?)\s*$/);
    if (match) return match[1].slice(0, 160);
  }
  return fallback;
}

export function createDocIndex({ root } = {}) {
  if (!root) throw new Error("docs root is required");
  const resolvedRoot = path.resolve(root);

  function list() {
    let entries;
    try {
      entries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const docs = [];
    for (const entry of entries) {
      if (!entry.isFile() || !NAME_RE.test(entry.name)) continue;
      const file = path.join(resolvedRoot, entry.name);
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > MAX_DOC_BYTES) continue;
        const head = fs.readFileSync(file, "utf8").slice(0, 4096);
        docs.push({
          name: entry.name,
          title: titleOf(head, entry.name.replace(/\.md$/i, "")),
          bytes: stat.size,
          updatedAt: Math.round(stat.mtimeMs),
        });
      } catch {
        continue;
      }
    }
    return docs.sort((a, b) => a.name.localeCompare(b.name));
  }

  function read(name) {
    const key = String(name || "").trim();
    if (!NAME_RE.test(key)) return null;
    const file = path.join(resolvedRoot, key);
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_DOC_BYTES) return null;
    const text = fs.readFileSync(file, "utf8");
    return {
      name: key,
      title: titleOf(text, key.replace(/\.md$/i, "")),
      text,
      bytes: stat.size,
      updatedAt: Math.round(stat.mtimeMs),
    };
  }

  return { root: resolvedRoot, list, read };
}
