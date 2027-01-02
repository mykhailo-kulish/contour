// The runtime image installs without devDependencies (Dockerfile), so every package the server
// imports has to be a dependency: a devDependency works here and fails when the container starts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("everything the server imports is installed in the runtime image", async () => {
  const { dependencies } = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  const missing = new Set<string>();
  for (const dir of ["src/core", "src/server"]) {
    const files = await fs.readdir(path.join(root, dir), { recursive: true });
    for (const f of files.filter((x) => /\.(ts|js)$/.test(x))) {
      const text = await fs.readFile(path.join(root, dir, f), "utf8");
      for (const [, spec] of text.matchAll(/^\s*(?:import(?!\s+type\b)\s[^;]*?\bfrom\s+|import\s+|export\s+(?!type\b)[^;]*?\bfrom\s+)"([^".][^"]*)"|\bimport\("([^".][^"]*)"\)/gm)
        .map((m) => [m[0], m[1] ?? m[2]] as const)) {
        const name = spec!.split("/").slice(0, spec!.startsWith("@") ? 2 : 1).join("/");
        if (!spec!.startsWith("node:") && !builtinModules.includes(name) && !dependencies[name]) missing.add(`${name} (${dir}/${f})`);
      }
    }
  }
  assert.deepEqual([...missing], []);
});
