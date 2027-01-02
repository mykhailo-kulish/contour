// The default example is contour.md's worked example, extended: what the paper and example/ name, the
// engine shows. No database needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = async (file: string) => parse(await fs.readFile(file, "utf8"));
type Named = { name: string; [key: string]: unknown };

test("every element of the worked examples is in the default example, with the same behaviour", async () => {
  for (const file of ["order-management.yaml", "billing.yaml", "inventory.yaml"]) {
    const paper = await read(path.join(root, "../../example", file));
    const shown = await read(path.join(root, "sample", file));
    const groups: Array<[string, Named[], Named[]]> = [
      ...["functions", "dataObjects", "events", "components", "interfaces"].map(
        (k): [string, Named[], Named[]] => [k, paper.System[k] ?? [], shown.System[k] ?? []]),
      ["Actor", paper.Actor ?? [], shown.Actor ?? []],
    ];
    for (const [kind, wanted, have] of groups) {
      for (const want of wanted) {
        const got = have.find((e) => e.name === want.name);
        assert.ok(got, `${file}: ${kind} ${want.name} is missing`);
        for (const field of ["steps", "result", "alternatives", "schema", "serves", "uses"]) {
          if (want[field] !== undefined) assert.deepEqual(got[field], want[field], `${file}: ${want.name}.${field}`);
        }
      }
    }
  }
});
