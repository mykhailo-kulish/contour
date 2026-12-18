// The one-time backfill to self-describing version rows (Requirement: Every Version Carries Its
// Own Provenance). History written before it held, at version N, the note/author/time of the write
// that produced N+1, and no row for the current version.
//
// Runs in its own throwaway database on the server CONTOUR_TEST_DATABASE_URL points at (it re-runs
// the backfill, which must never touch another test's data). Needs a disposable PostgreSQL.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

const url = process.env.CONTOUR_TEST_DATABASE_URL;
const skip = url ? false : "CONTOUR_TEST_DATABASE_URL not set (needs a disposable PostgreSQL)";
const dbName = `contour_backfill_${randomUUID().slice(0, 8)}`;

let admin: pg.Client;
let pool: pg.Pool;
let migrate: () => Promise<void>;

before(async () => {
  if (!url) return;
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  const own = new URL(url);
  own.pathname = `/${dbName}`;
  process.env.CONTOUR_DATABASE_URL = own.toString();
  delete process.env.CONTOUR_DB_IAM_AUTH;
  ({ migrate } = await import("../src/server/migrate.js"));
  ({ pool } = await import("../src/core/db.js"));
  await migrate(); // fresh schema; the backfill runs (on nothing) and is recorded
});

after(async () => {
  if (pool) await pool.end();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  }
});

test("notes, authors and times move onto the version their write created", { skip }, async () => {
  const sys = randomUUID(), fn = randomUUID(), req = randomUUID();
  const t = (d: number) => new Date(Date.UTC(2026, 0, d));
  // An element at version 3, written the old way: snapshots of v1 and v2 only.
  await pool.query(
    `INSERT INTO contour_element (id, name, version, system_id, element_type, created_at, updated_at)
     VALUES ($1, 'Legacy', 1, NULL, 'System', $3, $3),
            ($2, 'Old Function', 3, $1, 'Function', $3, $4)`,
    [sys, fn, t(1), t(3)]);
  await pool.query(
    `INSERT INTO contour_record (id, element_id, body) VALUES ($1, $2, '{"description":"s"}'), ($3, $4, '{"description":"v3"}')`,
    [randomUUID(), sys, randomUUID(), fn]);
  await pool.query(
    `INSERT INTO contour_relationship (id, from_element_id, to_element_id, verb) VALUES ($1, $2, $3, 'references')`,
    [randomUUID(), fn, sys]);
  await pool.query(
    `INSERT INTO contour_element_version (element_id, version, body, change_note, changed_by, created_at) VALUES
       ($1, 1, '{"description":"v1"}', 'made v2', 'Contour Console', $2),
       ($1, 2, '{"description":"v2"}', 'made v3', 'Contour MCP Server', $3)`,
    [fn, t(2), t(3)]);
  // A Requirement at version 2, written the old way: a snapshot of v1 only.
  await pool.query(
    `INSERT INTO contour_requirement (id, name, description, version, created_at, updated_at, system_id)
     VALUES ($1, 'Old Rule', 'now', 2, $2, $3, $4)`, [req, t(1), t(5), sys]);
  await pool.query(
    `INSERT INTO contour_definition_version (definition_id, kind, version, description, change_note, created_at)
     VALUES ($1, 'Requirement', 1, 'before', 'reworded', $2)`, [req, t(5)]);

  await pool.query("DELETE FROM contour_schema_migration");
  await migrate();
  await migrate(); // a second start runs nothing again

  const ev = (await pool.query(
    `SELECT version, body->>'description' AS d, change_note, changed_by, authored_at, name, relationships
     FROM contour_element_version WHERE element_id = $1 ORDER BY version`, [fn])).rows;
  assert.deepEqual(ev.map((r) => [r.version, r.d, r.change_note, r.changed_by]), [
    [1, "v1", null, null],
    [2, "v2", "made v2", "Contour Console"],
    [3, "v3", "made v3", "Contour MCP Server"],
  ]);
  assert.deepEqual(ev.map((r) => r.authored_at?.toISOString()), [t(1), t(2), t(3)].map((d) => d.toISOString()));
  assert.equal(ev[0].name, null, "a past version's name was never recorded");
  assert.equal(ev[2].name, "Old Function");
  assert.deepEqual(ev[2].relationships, [{ verb: "references", toElementId: sys }]);

  const sv = (await pool.query(
    "SELECT version, change_note FROM contour_element_version WHERE element_id = $1", [sys])).rows;
  assert.deepEqual(sv, [{ version: 1, change_note: null }], "a never-updated element gains its current row");

  const dv = (await pool.query(
    `SELECT version, description, change_note, authored_at, name
     FROM contour_definition_version WHERE definition_id = $1 ORDER BY version`, [req])).rows;
  assert.deepEqual(dv.map((r) => [r.version, r.description, r.change_note]), [[1, "before", null], [2, "now", "reworded"]]);
  assert.deepEqual(dv.map((r) => r.authored_at?.toISOString()), [t(1), t(5)].map((d) => d.toISOString()));
  assert.equal(dv[1].name, "Old Rule");
});
